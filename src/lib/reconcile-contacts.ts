/** Additive HubSpot contact & record reconciler (pure planner).
 *
 * Scans candidates gathered from every source the organization uses (Read.ai,
 * Calendly, Quo calls/texts/contacts, Meta leads, FlyTech sheet, Stripe,
 * PostHog app users, cases, HubSpot logged emails, waitlist/website notes)
 * against live HubSpot contacts and companies, and produces an ADDITIVE-ONLY
 * plan:
 *   - `toCreate`: contacts whose email (and phone) do not exist in HubSpot
 *   - `toEnrich`: existing HubSpot contacts missing a phone, email, name,
 *     company name, or company association that another source has
 *
 * Hard invariants (owner, 2026-12-12: "dont delete any records just add
 * anything new like emails etc"):
 *   1. ZERO deletes - structurally impossible here.
 *   2. NEVER overwrite a non-empty field on an existing contact.
 *   3. NEVER create duplicates - checks primary email, `hs_additional_emails`,
 *      contact `phone` + `mobilephone`, AND company `phone` (so a Quo dial to
 *      an existing HubSpot company's main line is not duplicated as an orphan
 *      phone-only contact).
 *   4. NEVER resurrect human-deleted tombstones or create internal staff,
 *      interview candidates, automated/no-reply notifications, or test rows. */
import { isTestCaseActor } from "@/lib/cases/provider";

export type ReconcileSource =
  | "stripe"
  | "cases"
  | "posthog"
  | "meta_leads"
  | "flytech_sheet"
  | "calendly"
  | "readai"
  | "quo_contact"
  | "quo_sms"
  | "quo_call"
  | "hs_email"
  | "hs_note";

export interface RawCandidate {
  source: ReconcileSource;
  email?: string | null;
  phone?: string | null;
  name?: string | null;
  company?: string | null;
  companyHubspotId?: string | null;
  ownerId?: string | null;
  detail?: string | null;
}

export interface ExistingContact {
  id: string;
  email: string | null;
  additionalEmails: string[];
  phone: string | null;
  mobilephone: string | null;
  firstname: string | null;
  lastname: string | null;
  company: string | null;
  companyHubspotId: string | null;
  ownerId: string | null;
}

export interface ExistingHubSpotState {
  contactsByEmail: Map<string, ExistingContact>;
  contactsByPhone: Map<string, ExistingContact>;
  /** Normalized non-consumer domain -> HubSpot company id. */
  companyByDomain: Map<string, { id: string; name: string | null; ownerId: string | null }>;
  /** Normalized phones already sitting on a HubSpot company record. */
  companyPhones: Set<string>;
}

export interface PlannedCreate {
  keyType: "email" | "phone";
  keyValue: string;
  sources: ReconcileSource[];
  properties: Record<string, string>;
  companyHubspotId: string | null;
  detail: string | null;
}

export interface PlannedEnrich {
  contactId: string;
  keyType: "email" | "phone";
  keyValue: string;
  sources: ReconcileSource[];
  properties: Record<string, string>;
  associateCompanyId: string | null;
  detail: string | null;
}

export interface ReconcilePlan {
  toCreate: PlannedCreate[];
  toEnrich: PlannedEnrich[];
  skipped: {
    excludedEmail: number;
    tombstoned: number;
    excludedPhone: number;
    alreadyOnContact: number;
    alreadyOnCompanyPhone: number;
    empty: number;
  };
}

/** Source rank for merging names/companies and ordering writes (lower = higher
 * confidence & higher priority). */
const SOURCE_RANK: Record<ReconcileSource, number> = {
  stripe: 1,
  cases: 2,
  posthog: 3,
  meta_leads: 4,
  calendly: 5,
  readai: 6,
  flytech_sheet: 7,
  quo_contact: 8,
  hs_email: 9,
  quo_sms: 10,
  hs_note: 11,
  quo_call: 12,
};

const ALEX_OWNER_ID = "36480771";
const CHRIS_OWNER_ID = "36148171";
const CUSTOMER_SOURCES = new Set<ReconcileSource>(["stripe", "cases", "posthog"]);

const INTERNAL_DOMAINS = new Set([
  "silentwitness.ai", "das.es", "read.ai", "flytech.ai", "flytechinc.com",
]);

const EXCLUDED_EMAILS = new Set([
  "csanz2121@gmail.com",
  "silentwitnessdemo@gmail.com",
  "diegodf@gmail.com",
  "sheikhrobertomanagement@gmail.com",
  "lst.clair45@gmail.com",
  "nathanpavel92@yahoo.com",
]);

const GENERIC_DOMAINS = new Set([
  "gmail.com", "yahoo.com", "outlook.com", "hotmail.com", "aol.com",
  "icloud.com", "me.com", "comcast.net", "sbcglobal.net", "prodigy.net",
  "live.com", "msn.com", "att.net", "verizon.net", "ymail.com",
  "protonmail.com", "proton.me", "mac.com", "cox.net", "charter.net",
  "bellsouth.net", "earthlink.net",
]);

/** System / automated local parts that are never a real person to put in CRM.
 * Intentionally allows `info@`, `intake@`, `office@`, `contact@` because small
 * PI firms routinely use those as their real firm contact address. */
const AUTOMATED_LOCAL = /^(no-?reply|donotreply|notifications?|mailer-daemon|postmaster|bounces?|support|billing|invoices?|receipts?|alerts?|automated|calendar-notification|invitations?|updates?|news|newsletter|admin|help|service|orders?|sales-?ops|daemon|robot|bot|system|security|privacy|abuse|feedback|unsubscribe|notetaker)([+._-]|$)/i;

const AUTOMATED_DOMAIN = /(?:^|\.)(calendly\.com|google\.com|zoom\.us|hubspot\.com|stripe\.com|docusign\.(?:net|com)|read\.ai|openphone\.co|quo\.com|slack\.com|linkedin\.com|facebookmail\.com|meta\.com|intuit\.com|mercury\.com|vercel\.com|github\.com|posthog\.com|resend\.(?:dev|com)|apollo\.io|instantly\.ai|loom\.com|microsoft\.com|apple\.com|adobe\.com|dropbox\.com|box\.com|cloudflare\.com|amazonaws\.com|sendgrid\.(?:net|com)|mailgun\.org|intercom\.io|zendesk\.com|freshdesk\.com|canva\.com|figma\.com|notion\.so|asana\.com|monday\.com|zapier\.com|make\.com|airtable\.com|atlassian\.com|twilio\.com|godaddy\.com|namecheap\.com|wix\.com|squarespace\.com|example\.(?:com|org|net)|mailinator\.com|yopmail\.com|guerrillamail\.com|tempmail\.com)$/i;

const FAKE_PHONES = new Set([
  "0000000000", "1111111111", "2222222222", "3333333333", "4444444444",
  "5555555555", "6666666666", "7777777777", "8888888888", "9999999999",
  "1234567890", "0123456789", "9876543210",
]);

export function normEmail(raw: string | null | undefined): string {
  const s = String(raw ?? "")
    .trim()
    .replace(/^[<("']+|[>)"',.;:]+$/g, "")
    .trim()
    .toLowerCase();
  if (!s || s.length > 254) return "";
  return /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(s) ? s : "";
}

/** Normalize a phone number to US 10-digit when North American (+1 / 10 digits)
 * or bare 10..15 digits for international. Strips extensions like `ext 204`. */
export function normPhone(raw: string | null | undefined): string {
  const base = String(raw ?? "").split(/\b(?:ext\.?|x|#)\s*\d+/i)[0] ?? "";
  const digits = base.replace(/\D/g, "");
  const d = digits.length === 11 && digits.startsWith("1") ? digits.slice(1) : digits;
  if (d.length < 10 || d.length > 15) return "";
  if (FAKE_PHONES.has(d) || /^(\d)\1+$/.test(d)) return "";
  // US 555-01xx fictional range
  if (d.length === 10 && d.slice(3, 8) === "55501") return "";
  return d;
}

export function formatE164(normalized: string): string {
  if (!normalized) return "";
  return normalized.length === 10 ? `+1${normalized}` : `+${normalized}`;
}

export function emailDomain(email: string): string {
  const at = email.indexOf("@");
  return at >= 0 ? email.slice(at + 1).toLowerCase() : "";
}

export function isGenericDomain(domain: string): boolean {
  return !domain || GENERIC_DOMAINS.has(domain.toLowerCase());
}

export function isExcludedEmail(
  raw: string | null | undefined,
  tombstones?: Set<string>,
): { excluded: boolean; reason?: "invalid" | "tombstoned" | "internal" | "automated" | "test" } {
  const email = normEmail(raw);
  if (!email) return { excluded: true, reason: "invalid" };
  if (tombstones?.has(email)) return { excluded: true, reason: "tombstoned" };
  if (EXCLUDED_EMAILS.has(email)) return { excluded: true, reason: "internal" };
  if (isTestCaseActor(email, null)) return { excluded: true, reason: "internal" };
  const [local, domain] = email.split("@");
  if (INTERNAL_DOMAINS.has(domain)) return { excluded: true, reason: "internal" };
  if (AUTOMATED_LOCAL.test(local) || AUTOMATED_DOMAIN.test(domain)) return { excluded: true, reason: "automated" };
  if (/^<test lead:/i.test(String(raw ?? "")) || /dummydata|fakeemail/i.test(local)) {
    return { excluded: true, reason: "test" };
  }
  return { excluded: false };
}

export function isExcludedPhone(raw: string | null | undefined, ownPhones?: Set<string>): boolean {
  const p = normPhone(raw);
  if (!p) return true;
  if (ownPhones?.has(p)) return true;
  return false;
}

export function splitName(raw: string | null | undefined): { firstname: string; lastname: string } {
  const clean = String(raw ?? "").trim().replace(/\s+/g, " ");
  if (!clean || clean.includes("@") || /^[\d\s()+-]+$/.test(clean) || /^<test lead:/i.test(clean)) {
    return { firstname: "", lastname: "" };
  }
  const parts = clean.split(" ");
  if (parts.length === 1) return { firstname: parts[0].slice(0, 80), lastname: "" };
  return { firstname: parts[0].slice(0, 80), lastname: parts.slice(1).join(" ").slice(0, 80) };
}

export function extractEmailsFromText(text: string | null | undefined): string[] {
  const matches = String(text ?? "").match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  return [...new Set(matches.map(normEmail).filter(Boolean))];
}

export function extractPhonesFromText(text: string | null | undefined): string[] {
  const matches = String(text ?? "").match(/(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}/g) ?? [];
  return [...new Set(matches.map(normPhone).filter(Boolean))];
}

function leadSourceFor(sources: ReconcileSource[]): string {
  if (sources.includes("meta_leads") || sources.includes("flytech_sheet")) return "meta_ads";
  if (sources.includes("calendly")) return "calendly";
  return "other";
}

interface MergedCandidate {
  email: string;
  phone: string;
  name: string;
  nameRank: number;
  company: string;
  companyRank: number;
  companyHubspotId: string | null;
  ownerId: string | null;
  ownerRank: number;
  sources: Set<ReconcileSource>;
  detail: string | null;
}

function mergeInto(target: MergedCandidate, c: RawCandidate, normEm: string, normPh: string) {
  const rank = SOURCE_RANK[c.source];
  target.sources.add(c.source);
  if (normEm && !target.email) target.email = normEm;
  if (normPh && !target.phone) target.phone = normPh;
  const cleanName = (c.name ?? "").trim();
  if (cleanName && (!target.name || rank < target.nameRank)) {
    const { firstname } = splitName(cleanName);
    if (firstname) { target.name = cleanName; target.nameRank = rank; }
  }
  const cleanCo = (c.company ?? "").trim();
  if (cleanCo && (!target.company || rank < target.companyRank)) {
    target.company = cleanCo; target.companyRank = rank;
  }
  if (c.companyHubspotId && !target.companyHubspotId) target.companyHubspotId = c.companyHubspotId;
  if (c.ownerId && (!target.ownerId || rank < target.ownerRank)) {
    target.ownerId = c.ownerId; target.ownerRank = rank;
  }
  if (c.detail && !target.detail) target.detail = c.detail;
}

function blankMerged(): MergedCandidate {
  return {
    email: "", phone: "", name: "", nameRank: 99, company: "", companyRank: 99,
    companyHubspotId: null, ownerId: null, ownerRank: 99, sources: new Set(), detail: null,
  };
}

/** Build an additive-only reconciliation plan for HubSpot contacts. */
export function planReconciliation(
  candidates: RawCandidate[],
  state: ExistingHubSpotState,
  opts: { tombstones?: Set<string>; ownPhones?: Set<string> } = {},
): ReconcilePlan {
  const skipped = {
    excludedEmail: 0,
    tombstoned: 0,
    excludedPhone: 0,
    alreadyOnContact: 0,
    alreadyOnCompanyPhone: 0,
    empty: 0,
  };

  const byEmail = new Map<string, MergedCandidate>();
  const phoneOnly = new Map<string, MergedCandidate>();

  for (const c of candidates) {
    const hasRawEmail = Boolean((c.email ?? "").trim());
    const emCheck = hasRawEmail ? isExcludedEmail(c.email, opts.tombstones) : null;
    if (emCheck?.excluded) {
      if (emCheck.reason === "tombstoned") skipped.tombstoned++;
      else skipped.excludedEmail++;
      // If a row carried an excluded email (e.g. staff or tombstoned person),
      // do NOT turn its phone into a phone-only contact either.
      continue;
    }
    const em = hasRawEmail ? normEmail(c.email) : "";
    const phRaw = (c.phone ?? "").trim();
    const ph = phRaw && !isExcludedPhone(phRaw, opts.ownPhones) ? normPhone(phRaw) : "";
    if (!em && !ph) {
      if (phRaw) skipped.excludedPhone++;
      else skipped.empty++;
      continue;
    }
    if (em) {
      const m = byEmail.get(em) ?? blankMerged();
      mergeInto(m, c, em, ph);
      byEmail.set(em, m);
    } else {
      const m = phoneOnly.get(ph) ?? blankMerged();
      mergeInto(m, c, "", ph);
      phoneOnly.set(ph, m);
    }
  }

  // Fold any phone-only candidate whose phone also appears on an email candidate
  // into that email candidate so we never plan two actions for the same person.
  for (const m of byEmail.values()) {
    if (m.phone && phoneOnly.has(m.phone)) {
      const extra = phoneOnly.get(m.phone)!;
      for (const s of extra.sources) m.sources.add(s);
      if (!m.name && extra.name) { m.name = extra.name; m.nameRank = extra.nameRank; }
      if (!m.company && extra.company) { m.company = extra.company; m.companyRank = extra.companyRank; }
      if (!m.ownerId && extra.ownerId) { m.ownerId = extra.ownerId; m.ownerRank = extra.ownerRank; }
      phoneOnly.delete(m.phone);
    }
  }

  const toCreate: PlannedCreate[] = [];
  const toEnrich: PlannedEnrich[] = [];
  const claimedPhones = new Set<string>();

  const bestRank = (sources: Set<ReconcileSource>) =>
    Math.min(...[...sources].map((s) => SOURCE_RANK[s]));
  const orderedSources = (sources: Set<ReconcileSource>) =>
    [...sources].sort((a, b) => SOURCE_RANK[a] - SOURCE_RANK[b]);

  const enrichExisting = (existing: ExistingContact, m: MergedCandidate, keyType: "email" | "phone", keyValue: string) => {
    const props: Record<string, string> = {};
    if (m.email && !existing.email && !existing.additionalEmails.includes(m.email)) {
      props.email = m.email;
    }
    if (m.phone && !existing.phone && !existing.mobilephone && !state.contactsByPhone.has(m.phone)) {
      props.phone = formatE164(m.phone);
      claimedPhones.add(m.phone);
    }
    const { firstname, lastname } = splitName(m.name);
    if (firstname && !existing.firstname) props.firstname = firstname;
    if (lastname && !existing.lastname) props.lastname = lastname;
    if (m.company && !existing.company) props.company = m.company;

    const dom = m.email ? emailDomain(m.email) : "";
    const coByDom = dom && !isGenericDomain(dom) ? state.companyByDomain.get(dom) : undefined;
    const assocCompany = !existing.companyHubspotId ? (m.companyHubspotId ?? coByDom?.id ?? null) : null;

    if (Object.keys(props).length || assocCompany) {
      toEnrich.push({
        contactId: existing.id,
        keyType,
        keyValue,
        sources: orderedSources(m.sources),
        properties: props,
        associateCompanyId: assocCompany,
        detail: m.detail,
      });
    } else {
      skipped.alreadyOnContact++;
    }
  };

  // 1. Email-backed candidates first
  const sortedEmails = [...byEmail.values()].sort((a, b) => bestRank(a.sources) - bestRank(b.sources));
  for (const m of sortedEmails) {
    const existingByEmail = state.contactsByEmail.get(m.email);
    if (existingByEmail) {
      enrichExisting(existingByEmail, m, "email", m.email);
      continue;
    }
    // If the phone already belongs to a phone-only HubSpot contact (no email),
    // add the email onto that contact rather than creating a duplicate!
    const existingByPhone = m.phone ? state.contactsByPhone.get(m.phone) : undefined;
    if (existingByPhone && !existingByPhone.email) {
      enrichExisting(existingByPhone, m, "email", m.email);
      continue;
    }

    const sources = orderedSources(m.sources);
    const dom = emailDomain(m.email);
    const coMatch = dom && !isGenericDomain(dom) ? state.companyByDomain.get(dom) : undefined;
    const companyHubspotId = m.companyHubspotId ?? coMatch?.id ?? null;
    const { firstname, lastname } = splitName(m.name);
    const props: Record<string, string> = {
      email: m.email,
      sw_lead_source: leadSourceFor(sources),
      sw_lead_source_detail: `reconcile:${sources.join(",")}`,
    };
    if (firstname) props.firstname = firstname;
    if (lastname) props.lastname = lastname;
    if (m.phone && !state.contactsByPhone.has(m.phone) && !claimedPhones.has(m.phone)) {
      props.phone = formatE164(m.phone);
      claimedPhones.add(m.phone);
    }
    const companyName = m.company || coMatch?.name || "";
    if (companyName) props.company = companyName;

    const ownerId = m.ownerId
      ?? coMatch?.ownerId
      ?? (sources.some((s) => CUSTOMER_SOURCES.has(s)) ? CHRIS_OWNER_ID : ALEX_OWNER_ID);
    props.hubspot_owner_id = ownerId;

    toCreate.push({
      keyType: "email",
      keyValue: m.email,
      sources,
      properties: props,
      companyHubspotId,
      detail: m.detail,
    });
  }

  // 2. Phone-only candidates (e.g. Quo calls / texts / manual Quo contacts)
  const sortedPhones = [...phoneOnly.values()].sort((a, b) => {
    const aNamed = a.name || a.company ? 0 : 1;
    const bNamed = b.name || b.company ? 0 : 1;
    if (aNamed !== bNamed) return aNamed - bNamed;
    return bestRank(a.sources) - bestRank(b.sources);
  });
  for (const m of sortedPhones) {
    if (claimedPhones.has(m.phone)) {
      skipped.alreadyOnContact++;
      continue;
    }
    const existing = state.contactsByPhone.get(m.phone);
    if (existing) {
      enrichExisting(existing, m, "phone", formatE164(m.phone));
      continue;
    }
    if (state.companyPhones.has(m.phone)) {
      skipped.alreadyOnCompanyPhone++;
      continue;
    }
    const sources = orderedSources(m.sources);
    const { firstname, lastname } = splitName(m.name);
    const e164 = formatE164(m.phone);
    const props: Record<string, string> = {
      phone: e164,
      sw_lead_source: "other",
      sw_lead_source_detail: `reconcile:${sources.join(",")}`,
      hubspot_owner_id: m.ownerId ?? ALEX_OWNER_ID,
    };
    if (firstname) props.firstname = firstname;
    if (lastname) props.lastname = lastname;
    if (m.company) props.company = m.company;

    claimedPhones.add(m.phone);
    toCreate.push({
      keyType: "phone",
      keyValue: e164,
      sources,
      properties: props,
      companyHubspotId: null,
      detail: m.detail,
    });
  }

  return { toCreate, toEnrich, skipped };
}
