/** Continuous, additive HubSpot record reconciler.
 *
 * Scans every source our organization uses (Read.ai, Calendly, Quo calls /
 * texts / manual contacts, Meta leads + FlyTech sheet, Stripe, PostHog app
 * users + cases, HubSpot logged emails, and Waitlist / Contact Form deal
 * notes), compares against live HubSpot contacts and companies, and:
 *   - creates new HubSpot contacts for any missing email or phone number
 *   - fills missing phone / email / name / company fields on existing contacts
 *   - associates contacts to existing HubSpot companies when matched
 *
 * NEVER deletes records. NEVER overwrites non-empty fields. Every write is
 * logged to `hubspot_reconcile_log`. */
import { PostHogProvider } from "@/lib/cases/provider";
import { env } from "@/lib/env";
import {
  hsAssociate,
  hsCreateObject,
  hsListAll,
  hsRequest,
  hsUpdateProperties,
  type HsObject,
} from "@/lib/hubspot/client";
import { loadMetaSheetRows } from "@/lib/meta-leads";
import { listPhoneNumbers, listQuoContacts } from "@/lib/quo/client";
import {
  extractEmailsFromText,
  normEmail,
  normPhone,
  planReconciliation,
  type ExistingContact,
  type ExistingHubSpotState,
  type RawCandidate,
  type ReconcileSource,
} from "@/lib/reconcile-contacts";
import { listCustomers } from "@/lib/stripe/client";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";
import { isInterviewEvent } from "@/lib/sync/calendly";

export type SourceGroup = "readai" | "calendly" | "quo" | "meta" | "stripe" | "posthog" | "hs_email" | "hs_note";
const ALL_GROUPS: SourceGroup[] = ["readai", "calendly", "quo", "meta", "stripe", "posthog", "hs_email", "hs_note"];

export interface ReconcileOptions {
  dryRun?: boolean;
  full?: boolean;
  limit?: number;
  sources?: SourceGroup[];
  deadlineMs?: number;
}

const CONTACT_PROPS = [
  "email", "hs_additional_emails", "phone", "mobilephone",
  "firstname", "lastname", "company", "hubspot_owner_id",
];
const COMPANY_PROPS = ["name", "domain", "phone", "hubspot_owner_id"];

async function pagedQuery<T>(
  label: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string; details?: string | null } | null }>,
): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data } = await must(label, page(from, from + PAGE - 1));
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

async function loadHubSpotState(): Promise<{ state: ExistingHubSpotState; counts: { contacts: number; companies: number; emails: number; phones: number; companyPhones: number } }> {
  const [contacts, companies] = await Promise.all([
    hsListAll("contacts", CONTACT_PROPS, ["companies"]),
    hsListAll("companies", COMPANY_PROPS),
  ]);
  const contactsByEmail = new Map<string, ExistingContact>();
  const contactsByPhone = new Map<string, ExistingContact>();

  for (const c of contacts) {
    const p = c.properties ?? {};
    const primaryEmail = normEmail(p.email);
    const additionalEmails = (p.hs_additional_emails ?? "").split(";").map(normEmail).filter(Boolean);
    const ph = normPhone(p.phone);
    const mob = normPhone(p.mobilephone);
    const companyHubspotId = c.associations?.companies?.results?.[0]?.id ?? null;
    const rec: ExistingContact = {
      id: c.id,
      email: primaryEmail || null,
      additionalEmails,
      phone: ph || null,
      mobilephone: mob || null,
      firstname: (p.firstname ?? "").trim() || null,
      lastname: (p.lastname ?? "").trim() || null,
      company: (p.company ?? "").trim() || null,
      companyHubspotId,
      ownerId: (p.hubspot_owner_id ?? "").trim() || null,
    };
    if (primaryEmail) contactsByEmail.set(primaryEmail, rec);
    for (const extra of additionalEmails) if (!contactsByEmail.has(extra)) contactsByEmail.set(extra, rec);
    if (ph && !contactsByPhone.has(ph)) contactsByPhone.set(ph, rec);
    if (mob && !contactsByPhone.has(mob)) contactsByPhone.set(mob, rec);
  }

  const companyByDomain = new Map<string, { id: string; name: string | null; ownerId: string | null }>();
  const companyPhones = new Set<string>();
  for (const co of companies) {
    const p = co.properties ?? {};
    const dom = (p.domain ?? "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    if (dom && !companyByDomain.has(dom)) {
      companyByDomain.set(dom, {
        id: co.id,
        name: (p.name ?? "").trim() || null,
        ownerId: (p.hubspot_owner_id ?? "").trim() || null,
      });
    }
    const cph = normPhone(p.phone);
    if (cph) companyPhones.add(cph);
  }

  return {
    state: { contactsByEmail, contactsByPhone, companyByDomain, companyPhones },
    counts: {
      contacts: contacts.length,
      companies: companies.length,
      emails: contactsByEmail.size,
      phones: contactsByPhone.size,
      companyPhones: companyPhones.size,
    },
  };
}

async function loadTombstones(): Promise<Set<string>> {
  const sb = supabaseService();
  const { data } = await sb.from("settings").select("value").eq("key", "reconcile_tombstoned_emails").maybeSingle();
  const list = Array.isArray(data?.value) ? data.value : [];
  return new Set(list.map((e) => normEmail(String(e))).filter(Boolean));
}

// ---------------------------------------------------------------------------
// Source collectors
// ---------------------------------------------------------------------------

async function collectReadAi(): Promise<RawCandidate[]> {
  const sb = supabaseService();
  const rows = await pagedQuery<{
    status: string;
    hubspot_company_id: string | null;
    participants: { name?: string | null; first_name?: string | null; last_name?: string | null; email?: string | null }[] | null;
    extracted: {
      is_sales_or_cs_call?: boolean;
      firm_name?: string | null;
      primary_contact?: { name?: string | null; email?: string | null } | null;
      other_firm_attendees?: { name?: string | null; email?: string | null }[];
    } | null;
  }>("reconcile readai read", (from, to) =>
    sb.from("readai_meetings")
      .select("status, hubspot_company_id, participants, extracted")
      .order("session_id", { ascending: true })
      .range(from, to));

  const out: RawCandidate[] = [];
  for (const m of rows) {
    // Only real sales/CS calls — skipped rows hold Saif's job interviews,
    // vendor calls, investor calls and internal meetings.
    if (m.status !== "synced" && !m.extracted?.is_sales_or_cs_call) continue;
    const firm = m.extracted?.firm_name ?? null;
    const coId = m.hubspot_company_id ?? null;
    for (const p of m.participants ?? []) {
      if (!p?.email) continue;
      const name = (p.name ?? `${p.first_name ?? ""} ${p.last_name ?? ""}`).trim() || null;
      out.push({ source: "readai", email: p.email, name, company: firm, companyHubspotId: coId });
    }
    if (m.extracted?.primary_contact?.email) {
      out.push({
        source: "readai",
        email: m.extracted.primary_contact.email,
        name: m.extracted.primary_contact.name ?? null,
        company: firm,
        companyHubspotId: coId,
      });
    }
    for (const a of m.extracted?.other_firm_attendees ?? []) {
      if (!a?.email) continue;
      out.push({ source: "readai", email: a.email, name: a.name ?? null, company: firm, companyHubspotId: coId });
    }
  }
  return out;
}

async function collectCalendly(full: boolean): Promise<RawCandidate[]> {
  const token = (process.env.CALENDLY_TOKEN ?? "").trim();
  const org = (process.env.CALENDLY_ORG ?? "").trim();
  if (!token || !org) return [];

  const minStart = full
    ? "2026-05-01T00:00:00Z"
    : new Date(Date.now() - 30 * 86400_000).toISOString();

  const calGet = async <T>(url: string): Promise<T> => {
    for (let attempt = 0; attempt < 4; attempt++) {
      const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
      if (res.status === 429) {
        await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
        continue;
      }
      if (!res.ok) throw new Error(`Calendly -> ${res.status}`);
      return (await res.json()) as T;
    }
    throw new Error("Calendly -> repeated 429");
  };

  interface CalEvent {
    uri: string; start_time: string; end_time?: string; status: string;
    event_type?: string; event_memberships?: { user?: string; user_email?: string; user_name?: string }[];
  }
  const events: CalEvent[] = [];
  let next: string | null = `https://api.calendly.com/scheduled_events?organization=${encodeURIComponent(org)}&count=100&min_start_time=${encodeURIComponent(minStart)}`;
  while (next) {
    const page: { collection?: CalEvent[]; pagination?: { next_page?: string | null } } = await calGet(next);
    events.push(...(page.collection ?? []));
    next = page.pagination?.next_page ?? null;
  }

  const nonInterview = events.filter((ev) => !isInterviewEvent(ev));
  const out: RawCandidate[] = [];
  for (let i = 0; i < nonInterview.length; i += 8) {
    const batch = nonInterview.slice(i, i + 8);
    await Promise.all(batch.map(async (ev) => {
      try {
        const j = await calGet<{
          collection?: {
            email?: string;
            name?: string;
            text_reminder_number?: string | null;
            questions_and_answers?: { question?: string; answer?: string }[];
          }[];
        }>(`${ev.uri}/invitees?count=50`);
        for (const inv of j.collection ?? []) {
          const qaPhone = (inv.questions_and_answers ?? [])
            .find((q) => /phone|number|cell|mobile/i.test(q.question ?? ""))?.answer ?? null;
          const qaFirm = (inv.questions_and_answers ?? [])
            .find((q) => /firm|company|organization|practice/i.test(q.question ?? ""))?.answer ?? null;
          out.push({
            source: "calendly",
            email: inv.email ?? null,
            name: inv.name ?? null,
            phone: inv.text_reminder_number || qaPhone || null,
            company: qaFirm,
          });
        }
      } catch { /* skip one event if Calendly glitches */ }
    }));
  }
  return out;
}

async function collectQuo(full: boolean): Promise<{ candidates: RawCandidate[]; ownPhones: Set<string> }> {
  const ownPhones = new Set<string>();
  const out: RawCandidate[] = [];

  if ((process.env.QUO_API_KEY ?? "").trim()) {
    const lines = await listPhoneNumbers();
    for (const l of lines) {
      const p = normPhone(l.number ?? l.formattedNumber);
      if (p) ownPhones.add(p);
    }
    // Manual Quo contacts only — skip `openphone-hubspot`, which mirrors
    // HubSpot contacts AND HubSpot companies back into Quo.
    const contacts = await listQuoContacts(full ? 120 : 20);
    for (const c of contacts) {
      if (c.source === "openphone-hubspot") continue;
      const df = c.defaultFields ?? {};
      const name = `${df.firstName ?? ""} ${df.lastName ?? ""}`.trim() || null;
      const company = (df.company ?? "").trim() || null;
      const email = df.emails?.[0]?.value ?? null;
      const phone = df.phoneNumbers?.[0]?.value ?? null;
      if (email || phone) {
        out.push({ source: "quo_contact", email, phone, name, company });
      }
    }
  }

  const sb = supabaseService();
  const sinceIso = full ? "2020-01-01T00:00:00Z" : new Date(Date.now() - 14 * 86400_000).toISOString();

  const [calls, msgs] = await Promise.all([
    pagedQuery<{ participant: string | null; direction: string | null; duration_sec: number | null; hubspot_owner_id: string | null }>(
      "reconcile quo calls read",
      (from, to) => sb.from("quo_calls")
        .select("participant, direction, duration_sec, hubspot_owner_id")
        .gte("created_at", sinceIso)
        .order("call_id", { ascending: true })
        .range(from, to),
    ),
    pagedQuery<{ participant: string | null; body: string | null; hubspot_owner_id: string | null }>(
      "reconcile quo messages read",
      (from, to) => sb.from("quo_messages")
        .select("participant, body, hubspot_owner_id")
        .gte("created_at", sinceIso)
        .order("message_id", { ascending: true })
        .range(from, to),
    ),
  ]);

  for (const c of calls) {
    if (!c.participant) continue;
    // Skip 0-second unanswered inbound calls (robocalls/spam); keep every
    // outbound dial and every answered inbound call.
    if (c.direction === "incoming" && (!c.duration_sec || c.duration_sec <= 0)) continue;
    out.push({ source: "quo_call", phone: c.participant, ownerId: c.hubspot_owner_id });
  }
  for (const m of msgs) {
    if (m.participant) {
      out.push({ source: "quo_sms", phone: m.participant, ownerId: m.hubspot_owner_id });
    }
    for (const email of extractEmailsFromText(m.body)) {
      out.push({ source: "quo_sms", email, phone: m.participant, ownerId: m.hubspot_owner_id });
    }
  }

  return { candidates: out, ownPhones };
}

async function collectMeta(full: boolean): Promise<RawCandidate[]> {
  const sb = supabaseService();
  const sinceIso = full ? "2020-01-01T00:00:00Z" : new Date(Date.now() - 14 * 86400_000).toISOString();
  const [archive, sheet] = await Promise.all([
    pagedQuery<{ email: string | null; phone: string | null; full_name: string | null; company: string | null }>(
      "reconcile meta_leads read",
      (from, to) => sb.from("meta_leads")
        .select("email, phone, full_name, company")
        .eq("is_test", false)
        .gte("created_time", sinceIso)
        .order("leadgen_id", { ascending: true })
        .range(from, to),
    ),
    loadMetaSheetRows(),
  ]);
  const out: RawCandidate[] = [];
  for (const r of archive) {
    if (r.email || r.phone) {
      out.push({ source: "meta_leads", email: r.email, phone: r.phone, name: r.full_name, company: r.company });
    }
  }
  for (const s of sheet ?? []) {
    if (s.email || s.phone) {
      out.push({ source: "flytech_sheet", email: s.email, phone: s.phone ?? null, name: s.name });
    }
  }
  return out;
}

async function collectStripe(): Promise<RawCandidate[]> {
  if (!(process.env.STRIPE_API_KEY ?? "").trim()) return [];
  const [live, cached] = await Promise.all([
    listCustomers(),
    selectAll<{ customer_id: string; is_internal: boolean; company_hubspot_id: string | null }>(
      "stripe_customers", "customer_id, is_internal, company_hubspot_id", "customer_id"),
  ]);
  const metaById = new Map(cached.map((c) => [c.customer_id, c]));
  const out: RawCandidate[] = [];
  for (const cu of live) {
    const m = metaById.get(cu.id);
    if (m?.is_internal) continue;
    if (!cu.email && !cu.phone) continue;
    out.push({
      source: "stripe",
      email: cu.email ?? null,
      phone: cu.phone ?? null,
      name: cu.name ?? null,
      companyHubspotId: m?.company_hubspot_id ?? null,
    });
  }
  return out;
}

async function collectPostHogAndCases(): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];

  const cases = await selectAll<{ creator_email: string | null; company_hubspot_id: string | null }>(
    "cases", "creator_email, company_hubspot_id", "sw_id");
  for (const c of cases) {
    if (c.creator_email) {
      out.push({ source: "cases", email: c.creator_email, companyHubspotId: c.company_hubspot_id });
    }
  }

  if (env.posthogKey() && env.posthogProjectId()) {
    const provider = new PostHogProvider(env.posthogKey(), env.posthogProjectId(), env.posthogHost());
    const persons = await provider.listPersonContacts();
    for (const p of persons) {
      out.push({ source: "posthog", email: p.email, name: p.name, phone: p.phone });
    }
  }
  return out;
}

async function collectHubSpotEmails(full: boolean): Promise<RawCandidate[]> {
  const props = ["hs_email_from_email", "hs_email_to_email", "hs_email_cc_email", "hubspot_owner_id"];
  const emails: HsObject[] = [];
  let after: string | undefined;

  if (full) {
    for (let page = 0; page < 150; page++) {
      const params: Record<string, string> = { limit: "100", properties: props.join(",") };
      if (after) params.after = after;
      const res = await hsRequest<{ results: HsObject[]; paging?: { next?: { after?: string } } }>(
        "GET", "/crm/v3/objects/emails", undefined, params);
      emails.push(...(res.results ?? []));
      after = res.paging?.next?.after;
      if (!after) break;
    }
  } else {
    const sinceMs = String(Date.now() - 14 * 86400_000);
    for (let page = 0; page < 30; page++) {
      const res = await hsRequest<{ results: HsObject[]; paging?: { next?: { after?: string } } }>(
        "POST", "/crm/v3/objects/emails/search", {
          limit: 100,
          properties: props,
          filterGroups: [{ filters: [{ propertyName: "hs_timestamp", operator: "GTE", value: sinceMs }] }],
          sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }],
          ...(after ? { after } : {}),
        });
      emails.push(...(res.results ?? []));
      after = res.paging?.next?.after;
      if (!after) break;
    }
  }

  const out: RawCandidate[] = [];
  for (const e of emails) {
    const p = e.properties ?? {};
    const ownerId = (p.hubspot_owner_id ?? "").trim() || null;
    const raw = [p.hs_email_from_email, p.hs_email_to_email, p.hs_email_cc_email].filter(Boolean).join(";");
    for (const part of raw.split(/[;,\s]+/)) {
      const em = normEmail(part);
      if (em) out.push({ source: "hs_email", email: em, ownerId });
    }
  }
  return out;
}

async function collectWaitlistAndDealNotes(full: boolean): Promise<RawCandidate[]> {
  const sb = supabaseService();
  // Scan Wait list / Contact form deal notes and recent notes for emails that
  // were pasted into a note without creating a contact.
  const deals = await selectAll<{ hubspot_id: string; name: string | null; company_hubspot_id: string | null; primary_contact_id: string | null }>(
    "deals", "hubspot_id, name, company_hubspot_id, primary_contact_id", "hubspot_id");
  const targetDeals = new Map<string, { companyId: string | null }>();
  for (const d of deals) {
    if (!d.primary_contact_id || /wait\s*list|contact\s*form/i.test(d.name ?? "")) {
      targetDeals.set(d.hubspot_id, { companyId: d.company_hubspot_id });
    }
  }
  const sinceIso = full ? "2020-01-01T00:00:00Z" : new Date(Date.now() - 14 * 86400_000).toISOString();
  const notes = await pagedQuery<{ deal_hubspot_id: string | null; company_hubspot_id: string | null; body: string | null; owner_id: string | null }>(
    "reconcile deal notes read",
    (from, to) => sb.from("activities")
      .select("deal_hubspot_id, company_hubspot_id, body, owner_id")
      .eq("kind", "note")
      .gte("occurred_at", sinceIso)
      .order("hubspot_id", { ascending: true })
      .range(from, to),
  );
  const out: RawCandidate[] = [];
  for (const n of notes) {
    if (!n.deal_hubspot_id || !targetDeals.has(n.deal_hubspot_id)) continue;
    const companyHubspotId = n.company_hubspot_id ?? targetDeals.get(n.deal_hubspot_id)?.companyId ?? null;
    for (const email of extractEmailsFromText(n.body)) {
      out.push({ source: "hs_note", email, companyHubspotId, ownerId: n.owner_id });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

function countBySource(items: { sources: ReconcileSource[] }[]): Record<string, number> {
  const out: Record<string, number> = {};
  for (const it of items) {
    const primary = it.sources[0] ?? "unknown";
    out[primary] = (out[primary] ?? 0) + 1;
  }
  return out;
}

function existingIdFromConflict(err: string | undefined): string | null {
  const m = String(err ?? "").match(/Existing ID:\s*(\d+)/i);
  return m ? m[1] : null;
}

export async function syncReconcileContacts(opts: ReconcileOptions = {}) {
  const dryRun = Boolean(opts.dryRun);
  const full = Boolean(opts.full);
  const limit = opts.limit ?? (full ? 400 : 150);
  const groups = new Set<SourceGroup>(opts.sources?.length ? opts.sources : ALL_GROUPS);
  const deadline = Date.now() + (opts.deadlineMs ?? 230_000);

  const [{ state, counts: hsCounts }, tombstones] = await Promise.all([
    loadHubSpotState(),
    loadTombstones(),
  ]);

  const candidates: RawCandidate[] = [];
  let ownPhones = new Set<string>();
  const sourceStats: Record<string, { candidates: number; error?: string }> = {};

  const gather = async (group: SourceGroup, fn: () => Promise<RawCandidate[]>) => {
    if (!groups.has(group)) return;
    try {
      const list = await fn();
      candidates.push(...list);
      sourceStats[group] = { candidates: list.length };
    } catch (e) {
      sourceStats[group] = { candidates: 0, error: e instanceof Error ? e.message : String(e) };
    }
  };

  await Promise.all([
    gather("readai", collectReadAi),
    gather("calendly", () => collectCalendly(full)),
    groups.has("quo")
      ? (async () => {
          try {
            const q = await collectQuo(full);
            ownPhones = q.ownPhones;
            candidates.push(...q.candidates);
            sourceStats.quo = { candidates: q.candidates.length };
          } catch (e) {
            sourceStats.quo = { candidates: 0, error: e instanceof Error ? e.message : String(e) };
          }
        })()
      : Promise.resolve(),
    gather("meta", () => collectMeta(full)),
    gather("stripe", collectStripe),
    gather("posthog", collectPostHogAndCases),
    gather("hs_email", () => collectHubSpotEmails(full)),
    gather("hs_note", () => collectWaitlistAndDealNotes(full)),
  ]);

  const plan = planReconciliation(candidates, state, { tombstones, ownPhones });
  const plannedEmailCreates = plan.toCreate.filter((c) => c.keyType === "email").length;
  const plannedPhoneCreates = plan.toCreate.filter((c) => c.keyType === "phone").length;

  const summary = {
    dryRun,
    full,
    hubspot: hsCounts,
    tombstones: tombstones.size,
    sources: sourceStats,
    planned: {
      createTotal: plan.toCreate.length,
      createEmail: plannedEmailCreates,
      createPhoneOnly: plannedPhoneCreates,
      enrichExisting: plan.toEnrich.length,
      createBySource: countBySource(plan.toCreate),
      enrichBySource: countBySource(plan.toEnrich),
    },
    skipped: plan.skipped,
  };

  if (dryRun) return summary;

  // Apply writes up to `limit` and within the serverless deadline.
  // Order: enrich existing contacts first (fills missing phone/email/company),
  // then new email contacts, then new phone-only contacts.
  let writes = 0;
  let created = 0;
  let createdEmail = 0;
  let createdPhone = 0;
  let enriched = 0;
  let associated = 0;
  let conflicts = 0;
  let errors = 0;
  const errorSamples: string[] = [];
  const logRows: Record<string, unknown>[] = [];

  for (const item of plan.toEnrich) {
    if (writes >= limit || Date.now() >= deadline) break;
    let didWrite = false;
    const fieldsWritten: string[] = [];
    if (Object.keys(item.properties).length) {
      const r = await hsUpdateProperties("contacts", item.contactId, item.properties);
      if (r.ok) {
        didWrite = true;
        fieldsWritten.push(...Object.keys(item.properties));
      } else if (r.skipped) {
        errors++;
        if (errorSamples.length < 5) errorSamples.push(`enrich skipped: ${r.skipped}`);
        break;
      } else {
        errors++;
        if (errorSamples.length < 5) errorSamples.push(`enrich ${item.contactId}: ${r.error}`);
      }
    }
    let linkedCo: string | null = null;
    if (item.associateCompanyId) {
      const r = await hsAssociate("contacts", item.contactId, "companies", item.associateCompanyId);
      if (r.ok) {
        didWrite = true;
        associated++;
        linkedCo = item.associateCompanyId;
      } else if (!r.skipped) {
        errors++;
        if (errorSamples.length < 5) errorSamples.push(`assoc ${item.contactId}: ${r.error}`);
      }
    }
    if (didWrite) {
      writes++;
      enriched++;
      logRows.push({
        action: fieldsWritten.length ? "enriched_contact" : "associated_company",
        hubspot_contact_id: item.contactId,
        source: item.sources.join(","),
        key_type: item.keyType,
        key_value: item.keyValue,
        fields_written: fieldsWritten,
        company_hubspot_id: linkedCo,
        note: item.detail,
      });
    }
  }

  for (const item of plan.toCreate) {
    if (writes >= limit || Date.now() >= deadline) break;
    const r = await hsCreateObject("contacts", item.properties);
    let contactId = r.ok ? r.id ?? null : null;
    if (!r.ok) {
      if (r.skipped) {
        errors++;
        if (errorSamples.length < 5) errorSamples.push(`create skipped: ${r.skipped}`);
        break;
      }
      const existingId = existingIdFromConflict(r.error);
      if (existingId) {
        conflicts++;
        contactId = existingId;
        if (item.companyHubspotId) {
          const ar = await hsAssociate("contacts", existingId, "companies", item.companyHubspotId);
          if (ar.ok) associated++;
        }
        continue;
      }
      errors++;
      if (errorSamples.length < 5) errorSamples.push(`create ${item.keyType}: ${r.error}`);
      continue;
    }
    writes++;
    created++;
    if (item.keyType === "email") createdEmail++;
    else createdPhone++;

    let linkedCo: string | null = null;
    if (contactId && item.companyHubspotId) {
      const ar = await hsAssociate("contacts", contactId, "companies", item.companyHubspotId);
      if (ar.ok) { associated++; linkedCo = item.companyHubspotId; }
    }
    if (contactId) {
      logRows.push({
        action: "created_contact",
        hubspot_contact_id: contactId,
        source: item.sources.join(","),
        key_type: item.keyType,
        key_value: item.keyValue,
        fields_written: Object.keys(item.properties),
        company_hubspot_id: linkedCo,
        note: item.detail,
      });
    }
  }

  if (logRows.length) {
    const sb = supabaseService();
    for (let i = 0; i < logRows.length; i += 200) {
      await must("hubspot_reconcile_log insert", sb.from("hubspot_reconcile_log").insert(logRows.slice(i, i + 200)));
    }
  }

  const remaining = Math.max(0, (plan.toEnrich.length + plan.toCreate.length) - writes - conflicts);
  return {
    ...summary,
    applied: {
      writes,
      created,
      createdEmail,
      createdPhone,
      enriched,
      associated,
      conflicts,
      errors,
      remaining,
      ...(errorSamples.length ? { errorSamples } : {}),
    },
  };
}
