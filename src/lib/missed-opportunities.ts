import { SALES_STAGES } from "@/lib/hubspot/stages";
import type { SlackBlock, SlackMessagePayload } from "@/lib/slack/client";

export type MissedOpportunityCategory =
  | "unanswered_email"
  | "no_show_unfollowed"
  | "cold_lead"
  | "needs_attention";

export interface MissedOpportunity {
  id: string;
  entityKey: string;
  category: MissedOpportunityCategory;
  /** Higher = more urgent / shown first. */
  urgency: number;
  firmOrName: string;
  contactName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  dealName: string | null;
  dealStage: string | null;
  ownerEmail: string | null;
  ownerName: string | null;
  waitingLabel: string;
  summary: string;
  recommendedAction: string;
  hubspotUrl: string | null;
  dashboardUrl: string | null;
}

export interface MissedOpportunitiesReport {
  generatedAt: string;
  total: number;
  counts: Record<MissedOpportunityCategory, number>;
  items: MissedOpportunity[];
}

export interface MissedOwner {
  ownerId: string;
  email: string | null;
  name: string;
}

export interface MissedCompany {
  id: string;
  name: string | null;
  domain: string | null;
}

export interface MissedContact {
  id: string;
  name: string | null;
  email: string | null;
  additionalEmails: string[];
  phones: string[];
  companyId: string | null;
  ownerId: string | null;
}

export interface MissedDeal {
  id: string;
  name: string | null;
  stage: string | null;
  stageLabel: string | null;
  ownerId: string | null;
  companyId: string | null;
  primaryContactId: string | null;
  createdAtMs: number | null;
  updatedAtMs: number | null;
  demoDateMs: number | null;
  demoOutcome: string | null;
}

export interface MissedEmail {
  id: string;
  ts: number;
  direction: "inbound" | "outbound";
  fromEmail: string | null;
  toEmails: string[];
  subject: string | null;
  snippet: string;
  ownerId: string | null;
}

export interface MissedSms {
  id: string;
  ts: number;
  direction: "inbound" | "outbound";
  phone: string;
  body: string;
}

export interface MissedTouch {
  ts: number;
  channel: string;
  contactId: string | null;
  dealId: string | null;
  companyId: string | null;
  phone?: string | null;
}

export interface MissedTask {
  id: string;
  subject: string;
  dueAtMs: number;
  ownerId: string | null;
  contactId: string | null;
  dealId: string | null;
  companyId: string | null;
}

export interface MissedReadAiCall {
  sessionId: string;
  ts: number;
  title: string | null;
  firmName: string | null;
  nextStep: string | null;
  priceConcerns: string | null;
  companyId: string | null;
  dealId: string | null;
  contactIds: string[];
  ownerEmail: string | null;
}

export interface MissedOpportunitiesInput {
  nowMs: number;
  portalId: string;
  dashboardBase: string;
  owners: MissedOwner[];
  companies: MissedCompany[];
  contacts: MissedContact[];
  deals: MissedDeal[];
  emails: MissedEmail[];
  sms: MissedSms[];
  touches: MissedTouch[];
  openTasks: MissedTask[];
  readaiCalls: MissedReadAiCall[];
  /** Entity keys already on today's call schedule so we don't flag them as cold/no-show. */
  scheduledEntityKeys?: Set<string>;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

const CLOSED_OR_EXCLUDED_STAGES = new Set<string>([
  SALES_STAGES.closedWon,
  SALES_STAGES.closedLost,
  SALES_STAGES.nurture,
  SALES_STAGES.firstCaseNurture,
  SALES_STAGES.notAFit,
  SALES_STAGES.unqualified,
]);

const LATE_ACTIVE_STAGES = new Set<string>([
  SALES_STAGES.connected,
  SALES_STAGES.demoCompleted,
  SALES_STAGES.postDemo,
  SALES_STAGES.expectedFirstCase,
  SALES_STAGES.onboardingNoShow,
  SALES_STAGES.onboardingCompleted,
]);

const EARLY_ACTIVE_STAGES = new Set<string>([
  SALES_STAGES.mql,
  SALES_STAGES.attemptingContact,
]);

const AUTOMATED_EMAIL_RE = /(no-?reply|noreply|donotreply|mailer-daemon|postmaster|calendar-notification|notifications?@|bounce|automated|support@|billing@|receipts@|invoice@|updates@|marketing@|newsletter@)/i;
const AUTOMATED_DOMAIN_RE = /(silentwitness\.ai|calendly\.com|read\.ai|stripe\.com|hubspot\.com|google\.com|zoom\.us|docusign\.|openphone\.com|quo\.com|facebookmail\.com|linkedin\.com|slack\.com)$/i;
const AUTO_REPLY_SUBJECT_RE = /^(automatic reply|auto-?reply|out of office|ooo\b|undeliverable|delivery status notification|mail delivery|accepted:|declined:|tentative:|canceled:|cancelled:|invitation:|updated invitation:)/i;
const SMS_OPTOUT_RE = /^\s*(stop|stopall|unsubscribe|cancel|end|quit|opt\s*out|remove|wrong number)\b/i;

export const MISSED_OPPS_DEFAULT_RECIPIENTS = [
  "alex@silentwitness.ai",
  "chris@silentwitness.ai",
] as const;

export function parseQuoSmsDirection(raw: string | null | undefined): "inbound" | "outbound" {
  const s = (raw ?? "").trim().toLowerCase();
  if (s === "incoming" || s === "inbound" || s.startsWith("in")) return "inbound";
  return "outbound";
}

export function isSmsOptOut(body: string | null | undefined): boolean {
  return SMS_OPTOUT_RE.test((body ?? "").trim());
}

/** Daily 7:00 AM America/Los_Angeles schedule guard (handles PST = 15:00 UTC
 * and PDT = 14:00 UTC when cron is `0 14,15 * * *`). */
export function shouldRunMissedOpportunities(
  now: Date,
  lastSentDay: string | null | undefined,
): { run: boolean; day: string; reason?: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  const day = `${get("year")}-${get("month")}-${get("day")}`;
  const hour = Number(get("hour"));
  if (hour !== 7) return { run: false, day, reason: `outside 7 AM PT window (hour=${hour})` };
  if (lastSentDay === day) return { run: false, day, reason: `already sent for ${day}` };
  return { run: true, day };
}

export function normPhoneDigits(raw: string | null | undefined): string {
  const digits = (raw ?? "").replace(/\D/g, "");
  if (digits.length === 10) return `1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return digits;
  return digits.length >= 10 ? digits : "";
}

export function isAutomatedInboundEmail(fromEmail: string | null | undefined, subject: string | null | undefined): boolean {
  const em = (fromEmail ?? "").trim().toLowerCase();
  if (!em || !em.includes("@")) return true;
  if (AUTOMATED_EMAIL_RE.test(em)) return true;
  const dom = em.split("@")[1] ?? "";
  if (AUTOMATED_DOMAIN_RE.test(dom)) return true;
  const subj = (subject ?? "").trim();
  if (subj && AUTO_REPLY_SUBJECT_RE.test(subj)) return true;
  return false;
}

export function formatWaitDuration(ms: number): string {
  const hrs = Math.max(1, Math.round(ms / HOUR_MS));
  if (hrs < 36) return `${hrs}h`;
  return `${Math.round(hrs / 24)}d`;
}

function stageRank(stage: string | null): number {
  switch (stage) {
    case SALES_STAGES.onboardingCompleted: return 7;
    case SALES_STAGES.onboardingScheduled:
    case SALES_STAGES.onboardingNoShow:
    case SALES_STAGES.expectedFirstCase: return 6;
    case SALES_STAGES.demoCompleted:
    case SALES_STAGES.postDemo: return 5;
    case SALES_STAGES.demoScheduled:
    case SALES_STAGES.demoNoShow: return 4;
    case SALES_STAGES.connected: return 2;
    case SALES_STAGES.mql: return 1;
    case SALES_STAGES.attemptingContact: return 0;
    default: return -1;
  }
}

export function detectMissedOpportunities(input: MissedOpportunitiesInput): MissedOpportunitiesReport {
  const { nowMs, portalId, dashboardBase } = input;
  const scheduled = input.scheduledEntityKeys ?? new Set<string>();

  const ownerById = new Map(input.owners.map((o) => [o.ownerId, o]));
  const ownerByEmail = new Map(
    input.owners.filter((o) => o.email).map((o) => [o.email!.toLowerCase(), o]),
  );
  const companyById = new Map(input.companies.map((c) => [c.id, c]));
  const contactById = new Map(input.contacts.map((c) => [c.id, c]));
  const dealById = new Map(input.deals.map((d) => [d.id, d]));

  const contactByEmail = new Map<string, MissedContact>();
  const contactByPhone = new Map<string, MissedContact>();
  for (const ct of input.contacts) {
    for (const raw of [ct.email, ...ct.additionalEmails]) {
      const em = (raw ?? "").trim().toLowerCase();
      if (em && !contactByEmail.has(em)) contactByEmail.set(em, ct);
    }
    for (const ph of ct.phones) {
      const p = normPhoneDigits(ph);
      if (p && !contactByPhone.has(p)) contactByPhone.set(p, ct);
    }
  }

  // Active deals index by contact & company (highest-stage active deal wins)
  const activeDeals = input.deals.filter((d) => d.stage && !CLOSED_OR_EXCLUDED_STAGES.has(d.stage));
  const bestDealByContact = new Map<string, MissedDeal>();
  const bestDealByCompany = new Map<string, MissedDeal>();
  const considerDeal = (map: Map<string, MissedDeal>, key: string | null, deal: MissedDeal) => {
    if (!key) return;
    const prev = map.get(key);
    if (
      !prev ||
      stageRank(deal.stage) > stageRank(prev.stage) ||
      (stageRank(deal.stage) === stageRank(prev.stage) && (deal.updatedAtMs ?? 0) > (prev.updatedAtMs ?? 0))
    ) {
      map.set(key, deal);
    }
  };
  for (const d of activeDeals) {
    considerDeal(bestDealByContact, d.primaryContactId, d);
    considerDeal(bestDealByCompany, d.companyId, d);
  }

  // Latest meaningful touch timestamp by deal / company / contact / email / phone
  const lastTouchByDeal = new Map<string, number>();
  const lastTouchByCompany = new Map<string, number>();
  const lastTouchByContact = new Map<string, number>();
  const lastTouchByPhone = new Map<string, number>();
  const lastOutboundEmailByAddr = new Map<string, number>();

  const bump = (map: Map<string, number>, key: string | null | undefined, ts: number) => {
    if (!key || !Number.isFinite(ts) || ts <= 0) return;
    const prev = map.get(key) ?? 0;
    if (ts > prev) map.set(key, ts);
  };

  for (const t of input.touches) {
    bump(lastTouchByDeal, t.dealId, t.ts);
    bump(lastTouchByCompany, t.companyId, t.ts);
    bump(lastTouchByContact, t.contactId, t.ts);
    const p = normPhoneDigits(t.phone);
    if (p) {
      bump(lastTouchByPhone, p, t.ts);
      const ct = contactByPhone.get(p);
      if (ct) {
        bump(lastTouchByContact, ct.id, t.ts);
        bump(lastTouchByCompany, ct.companyId, t.ts);
        const dl = bestDealByContact.get(ct.id) ?? (ct.companyId ? bestDealByCompany.get(ct.companyId) : undefined);
        if (dl) bump(lastTouchByDeal, dl.id, t.ts);
      }
    }
  }

  for (const s of input.sms) {
    if (s.direction !== "outbound") continue;
    const p = normPhoneDigits(s.phone);
    if (!p) continue;
    bump(lastTouchByPhone, p, s.ts);
    const ct = contactByPhone.get(p);
    if (ct) {
      bump(lastTouchByContact, ct.id, s.ts);
      bump(lastTouchByCompany, ct.companyId, s.ts);
      const dl = bestDealByContact.get(ct.id) ?? (ct.companyId ? bestDealByCompany.get(ct.companyId) : undefined);
      if (dl) bump(lastTouchByDeal, dl.id, s.ts);
    }
  }

  for (const e of input.emails) {
    if (e.direction !== "outbound") continue;
    for (const raw of e.toEmails) {
      const addr = raw.trim().toLowerCase();
      if (!addr) continue;
      bump(lastOutboundEmailByAddr, addr, e.ts);
      const ct = contactByEmail.get(addr);
      if (ct) {
        bump(lastTouchByContact, ct.id, e.ts);
        bump(lastTouchByCompany, ct.companyId, e.ts);
        const dl = bestDealByContact.get(ct.id) ?? (ct.companyId ? bestDealByCompany.get(ct.companyId) : undefined);
        if (dl) bump(lastTouchByDeal, dl.id, e.ts);
      }
    }
  }

  for (const r of input.readaiCalls) {
    bump(lastTouchByDeal, r.dealId, r.ts);
    bump(lastTouchByCompany, r.companyId, r.ts);
    for (const cid of r.contactIds) bump(lastTouchByContact, cid, r.ts);
  }

  // Future tasks index (a deal with a future open task is covered for cold-lead checks)
  const hasFutureTaskByDeal = new Set<string>();
  const hasFutureTaskByCompany = new Set<string>();
  const hasFutureTaskByContact = new Set<string>();
  for (const t of input.openTasks) {
    if (t.dueAtMs > nowMs) {
      if (t.dealId) hasFutureTaskByDeal.add(t.dealId);
      if (t.companyId) hasFutureTaskByCompany.add(t.companyId);
      if (t.contactId) hasFutureTaskByContact.add(t.contactId);
    }
  }

  const latestTouchFor = (
    dealId: string | null,
    companyId: string | null,
    contactId: string | null,
    email?: string | null,
    phones?: string[],
  ): number => {
    let latest = 0;
    if (dealId) latest = Math.max(latest, lastTouchByDeal.get(dealId) ?? 0);
    if (companyId) latest = Math.max(latest, lastTouchByCompany.get(companyId) ?? 0);
    if (contactId) {
      latest = Math.max(latest, lastTouchByContact.get(contactId) ?? 0);
      const ct = contactById.get(contactId);
      if (ct) {
        for (const em of [ct.email, ...ct.additionalEmails]) {
          if (em) latest = Math.max(latest, lastOutboundEmailByAddr.get(em.toLowerCase()) ?? 0);
        }
        for (const ph of ct.phones) {
          const p = normPhoneDigits(ph);
          if (p) latest = Math.max(latest, lastTouchByPhone.get(p) ?? 0);
        }
      }
    }
    if (email) latest = Math.max(latest, lastOutboundEmailByAddr.get(email.toLowerCase()) ?? 0);
    for (const ph of phones ?? []) {
      const p = normPhoneDigits(ph);
      if (p) latest = Math.max(latest, lastTouchByPhone.get(p) ?? 0);
    }
    return latest;
  };

  const makeEntityKey = (dealId: string | null, companyId: string | null, contactId: string | null, fallback: string) =>
    dealId ? `deal:${dealId}` : companyId ? `co:${companyId}` : contactId ? `ct:${contactId}` : fallback;

  const isScheduledToday = (dealId: string | null, companyId: string | null, contactId: string | null) =>
    Boolean(
      (dealId && scheduled.has(`deal:${dealId}`)) ||
      (companyId && scheduled.has(`co:${companyId}`)) ||
      (contactId && scheduled.has(`ct:${contactId}`)),
    );

  const hubspotLink = (dealId: string | null, companyId: string | null, contactId: string | null) => {
    if (dealId) return `https://app.hubspot.com/contacts/${portalId}/record/0-3/${dealId}`;
    if (companyId) return `https://app.hubspot.com/contacts/${portalId}/record/0-2/${companyId}`;
    if (contactId) return `https://app.hubspot.com/contacts/${portalId}/record/0-1/${contactId}`;
    return null;
  };

  const resolveOwner = (ownerId: string | null | undefined, emailHint?: string | null) => {
    if (ownerId && ownerById.has(ownerId)) {
      const o = ownerById.get(ownerId)!;
      return { email: o.email ? o.email.toLowerCase() : null, name: o.name };
    }
    if (emailHint && ownerByEmail.has(emailHint.toLowerCase())) {
      const o = ownerByEmail.get(emailHint.toLowerCase())!;
      return { email: o.email ? o.email.toLowerCase() : null, name: o.name };
    }
    return { email: null, name: null };
  };

  const candidates: MissedOpportunity[] = [];

  // -------------------------------------------------------------------------
  // 1. Unanswered inbound emails (last 14d, waiting >= 4h, known CRM contact)
  // -------------------------------------------------------------------------
  const latestInboundBySender = new Map<string, MissedEmail>();
  for (const e of input.emails) {
    if (e.direction !== "inbound") continue;
    if (nowMs - e.ts < 4 * HOUR_MS || nowMs - e.ts > 14 * DAY_MS) continue;
    if (isAutomatedInboundEmail(e.fromEmail, e.subject)) continue;
    const sender = e.fromEmail!.trim().toLowerCase();
    const prev = latestInboundBySender.get(sender);
    if (!prev || e.ts > prev.ts) latestInboundBySender.set(sender, e);
  }

  for (const [sender, em] of latestInboundBySender) {
    const ct = contactByEmail.get(sender);
    if (!ct) continue; // Only known CRM contacts so random inbox spam never pollutes reports
    const deal = bestDealByContact.get(ct.id) ?? (ct.companyId ? bestDealByCompany.get(ct.companyId) : undefined) ?? null;
    const company = (deal?.companyId ? companyById.get(deal.companyId) : null) ?? (ct.companyId ? companyById.get(ct.companyId) : null);
    const dealId = deal?.id ?? null;
    const companyId = company?.id ?? ct.companyId ?? null;

    if (deal?.demoDateMs && deal.demoDateMs > nowMs) continue;
    if (isScheduledToday(dealId, companyId, ct.id)) continue;

    const latestReply = latestTouchFor(dealId, companyId, ct.id, sender, ct.phones);
    if (latestReply > em.ts) continue;

    const waitMs = nowMs - em.ts;
    const owner = resolveOwner(em.ownerId ?? deal?.ownerId ?? ct.ownerId);
    const subj = em.subject ? `"${em.subject.slice(0, 70)}"` : "email";
    const snip = em.snippet ? ` — ${em.snippet.slice(0, 110)}` : "";

    candidates.push({
      id: `email:${em.id}`,
      entityKey: makeEntityKey(dealId, companyId, ct.id, `email:${sender}`),
      category: "unanswered_email",
      urgency: 100 + Math.min(20, Math.round(waitMs / DAY_MS)),
      firmOrName: company?.name ?? ct.name ?? sender,
      contactName: ct.name,
      contactEmail: sender,
      contactPhone: ct.phones[0] ?? null,
      dealName: deal?.name ?? null,
      dealStage: deal?.stageLabel ?? null,
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: `${formatWaitDuration(waitMs)} unanswered`,
      summary: `Inbound ${subj}${snip}`,
      recommendedAction: "Reply to their email (or call to close the loop)",
      hubspotUrl: hubspotLink(dealId, companyId, ct.id),
      dashboardUrl: companyId ? `${dashboardBase}/firms/${companyId}` : null,
    });
  }

  // -------------------------------------------------------------------------
  // 1b. Unanswered inbound Quo SMS (last 7d, waiting >= 4h, known CRM contact)
  // -------------------------------------------------------------------------
  const latestInboundSmsByPhone = new Map<string, MissedSms>();
  for (const s of input.sms) {
    if (s.direction !== "inbound") continue;
    if (nowMs - s.ts < 4 * HOUR_MS || nowMs - s.ts > 7 * DAY_MS) continue;
    if (!s.body.trim() || isSmsOptOut(s.body)) continue;
    const p = normPhoneDigits(s.phone);
    if (!p) continue;
    const prev = latestInboundSmsByPhone.get(p);
    if (!prev || s.ts > prev.ts) latestInboundSmsByPhone.set(p, s);
  }

  for (const [phone, sms] of latestInboundSmsByPhone) {
    const ct = contactByPhone.get(phone);
    if (!ct) continue;
    const deal = bestDealByContact.get(ct.id) ?? (ct.companyId ? bestDealByCompany.get(ct.companyId) : undefined) ?? null;
    const company = (deal?.companyId ? companyById.get(deal.companyId) : null) ?? (ct.companyId ? companyById.get(ct.companyId) : null);
    const dealId = deal?.id ?? null;
    const companyId = company?.id ?? ct.companyId ?? null;
    if (deal?.demoDateMs && deal.demoDateMs > nowMs) continue;
    if (isScheduledToday(dealId, companyId, ct.id)) continue;

    const latestReply = latestTouchFor(dealId, companyId, ct.id, ct.email, [phone]);
    if (latestReply > sms.ts) continue;

    const waitMs = nowMs - sms.ts;
    const owner = resolveOwner(deal?.ownerId ?? ct.ownerId);
    candidates.push({
      id: `sms:${sms.id}`,
      entityKey: makeEntityKey(dealId, companyId, ct.id, `phone:${phone}`),
      category: "unanswered_email",
      urgency: 95 + Math.min(15, Math.round(waitMs / DAY_MS)),
      firmOrName: company?.name ?? ct.name ?? sms.phone,
      contactName: ct.name,
      contactEmail: ct.email,
      contactPhone: sms.phone,
      dealName: deal?.name ?? null,
      dealStage: deal?.stageLabel ?? null,
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: `${formatWaitDuration(waitMs)} unanswered SMS`,
      summary: `Texted: "${sms.body.slice(0, 120)}"`,
      recommendedAction: "Text or call back to respond",
      hubspotUrl: hubspotLink(dealId, companyId, ct.id),
      dashboardUrl: companyId ? `${dashboardBase}/firms/${companyId}` : null,
    });
  }

  // -------------------------------------------------------------------------
  // 2. Demo no-shows not rebooked / not followed up (last 21d)
  // -------------------------------------------------------------------------
  for (const d of activeDeals) {
    const missed = d.stage === SALES_STAGES.demoNoShow ||
      (d.stage === SALES_STAGES.demoScheduled && d.demoOutcome === "no_show");
    if (!missed) continue;
    if (d.demoDateMs && d.demoDateMs > nowMs) continue;
    if (isScheduledToday(d.id, d.companyId, d.primaryContactId)) continue;

    const refMs = d.demoDateMs ?? d.updatedAtMs ?? 0;
    if (!refMs || nowMs - refMs > 21 * DAY_MS) continue;

    const lastTouch = latestTouchFor(d.id, d.companyId, d.primaryContactId);
    if (lastTouch > nowMs - 2 * DAY_MS) continue; // Actively being chased in last 48h

    const company = d.companyId ? companyById.get(d.companyId) : undefined;
    const contact = d.primaryContactId ? contactById.get(d.primaryContactId) : undefined;
    const owner = resolveOwner(d.ownerId ?? contact?.ownerId);
    const waitMs = nowMs - Math.max(refMs, lastTouch);

    candidates.push({
      id: `noshow:${d.id}`,
      entityKey: makeEntityKey(d.id, d.companyId, d.primaryContactId, `deal:${d.id}`),
      category: "no_show_unfollowed",
      urgency: 85 + Math.min(10, Math.round(waitMs / DAY_MS)),
      firmOrName: company?.name ?? d.name ?? contact?.name ?? "Unknown firm",
      contactName: contact?.name ?? null,
      contactEmail: contact?.email ?? null,
      contactPhone: contact?.phones[0] ?? null,
      dealName: d.name,
      dealStage: d.stageLabel ?? "Demo Scheduled",
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: `${formatWaitDuration(waitMs)} since no-show`,
      summary: `Missed demo${d.demoDateMs ? ` (${new Date(d.demoDateMs).toISOString().slice(0, 10)})` : ""}${lastTouch > refMs ? ` · last touch ${formatWaitDuration(nowMs - lastTouch)} ago` : " · no follow-up logged since"}`,
      recommendedAction: "Call + SMS to rebook their demo slot",
      hubspotUrl: hubspotLink(d.id, d.companyId, d.primaryContactId),
      dashboardUrl: d.companyId ? `${dashboardBase}/firms/${d.companyId}` : null,
    });
  }

  // -------------------------------------------------------------------------
  // 3. Cold leads & stalled active deals
  // -------------------------------------------------------------------------
  for (const d of activeDeals) {
    if (!d.stage || d.stage === SALES_STAGES.demoScheduled) continue;
    if (d.demoDateMs && d.demoDateMs > nowMs) continue;
    if (isScheduledToday(d.id, d.companyId, d.primaryContactId)) continue;

    // Standing rule: a future open task means follow-up is planned/covered
    const hasFutureTask =
      hasFutureTaskByDeal.has(d.id) ||
      (d.companyId ? hasFutureTaskByCompany.has(d.companyId) : false) ||
      (d.primaryContactId ? hasFutureTaskByContact.has(d.primaryContactId) : false);
    if (hasFutureTask) continue;

    const lastTouch = latestTouchFor(d.id, d.companyId, d.primaryContactId);
    const refMs = Math.max(lastTouch, d.createdAtMs ?? 0);
    if (!refMs) continue;

    const silentMs = nowMs - refMs;
    const isLate = LATE_ACTIVE_STAGES.has(d.stage);
    const isEarly = EARLY_ACTIVE_STAGES.has(d.stage);
    if (!isLate && !isEarly) continue;

    // Bounds so ancient dead pipeline doesn't drown out live opportunities
    if (isLate) {
      if (silentMs < 5 * DAY_MS || (d.updatedAtMs && nowMs - d.updatedAtMs > 45 * DAY_MS)) continue;
    } else {
      const ageMs = d.createdAtMs ? nowMs - d.createdAtMs : silentMs;
      if (ageMs > 21 * DAY_MS) continue;
      // Untouched MQL > 24h OR touched lead silent >= 3d
      const untouchedMql = d.stage === SALES_STAGES.mql && lastTouch === 0 && ageMs >= 24 * HOUR_MS;
      if (!untouchedMql && silentMs < 3 * DAY_MS) continue;
    }

    const company = d.companyId ? companyById.get(d.companyId) : undefined;
    const contact = d.primaryContactId ? contactById.get(d.primaryContactId) : undefined;
    const owner = resolveOwner(d.ownerId ?? contact?.ownerId);
    const untouched = lastTouch === 0;
    const stageBoost = stageRank(d.stage) * 4;
    const urgency = (isLate ? 62 : untouched ? 66 : 48) + stageBoost + Math.min(8, Math.round(silentMs / (3 * DAY_MS)));

    candidates.push({
      id: `cold:${d.id}`,
      entityKey: makeEntityKey(d.id, d.companyId, d.primaryContactId, `deal:${d.id}`),
      category: "cold_lead",
      urgency,
      firmOrName: company?.name ?? d.name ?? contact?.name ?? "Unknown firm",
      contactName: contact?.name ?? null,
      contactEmail: contact?.email ?? null,
      contactPhone: contact?.phones[0] ?? null,
      dealName: d.name,
      dealStage: d.stageLabel,
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: untouched ? `Untouched ${formatWaitDuration(silentMs)}` : `${formatWaitDuration(silentMs)} silent`,
      summary: untouched
        ? `${d.stageLabel ?? "Lead"} created ${formatWaitDuration(silentMs)} ago with no call/SMS logged`
        : `${d.stageLabel ?? "Active deal"} — no touch in ${formatWaitDuration(silentMs)} and no upcoming task`,
      recommendedAction: isLate
        ? "Re-engage with a concrete check-in (sample case or activation step)"
        : "Call + text now before this inbound lead goes cold",
      hubspotUrl: hubspotLink(d.id, d.companyId, d.primaryContactId),
      dashboardUrl: d.companyId ? `${dashboardBase}/firms/${d.companyId}` : null,
    });
  }

  // -------------------------------------------------------------------------
  // 4a. Overdue tasks NOT superseded by a later real touch (standing rule!)
  // -------------------------------------------------------------------------
  for (const t of input.openTasks) {
    if (t.dueAtMs >= nowMs || nowMs - t.dueAtMs > 30 * DAY_MS) continue;
    if (isScheduledToday(t.dealId, t.companyId, t.contactId)) continue;

    const deal = t.dealId ? dealById.get(t.dealId) : undefined;
    if (deal?.stage && CLOSED_OR_EXCLUDED_STAGES.has(deal.stage)) continue;
    if (deal?.demoDateMs && deal.demoDateMs > nowMs) continue;

    const lastTouch = latestTouchFor(t.dealId, t.companyId, t.contactId);
    if (lastTouch > t.dueAtMs) continue; // Superseded by a real touch after due date!

    const company = t.companyId ? companyById.get(t.companyId) : (deal?.companyId ? companyById.get(deal.companyId) : undefined);
    const contact = t.contactId ? contactById.get(t.contactId) : (deal?.primaryContactId ? contactById.get(deal.primaryContactId) : undefined);
    const owner = resolveOwner(t.ownerId ?? deal?.ownerId ?? contact?.ownerId);
    const overdueMs = nowMs - t.dueAtMs;

    candidates.push({
      id: `task:${t.id}`,
      entityKey: makeEntityKey(t.dealId ?? deal?.id ?? null, company?.id ?? t.companyId, contact?.id ?? t.contactId, `task:${t.id}`),
      category: "needs_attention",
      urgency: 58 + Math.min(10, Math.round(overdueMs / DAY_MS)),
      firmOrName: company?.name ?? deal?.name ?? contact?.name ?? "Follow-up task",
      contactName: contact?.name ?? null,
      contactEmail: contact?.email ?? null,
      contactPhone: contact?.phones[0] ?? null,
      dealName: deal?.name ?? null,
      dealStage: deal?.stageLabel ?? null,
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: `${formatWaitDuration(overdueMs)} overdue`,
      summary: `Overdue task: ${t.subject.slice(0, 120)}`,
      recommendedAction: "Complete promised follow-up or update task date",
      hubspotUrl: hubspotLink(t.dealId ?? deal?.id ?? null, company?.id ?? t.companyId, contact?.id ?? t.contactId),
      dashboardUrl: (company?.id ?? t.companyId) ? `${dashboardBase}/firms/${company?.id ?? t.companyId}` : null,
    });
  }

  // -------------------------------------------------------------------------
  // 4b. Recent Read.ai calls with unfollowed next step / price objection
  // -------------------------------------------------------------------------
  for (const r of input.readaiCalls) {
    if (!r.nextStep && !r.priceConcerns) continue;
    const ageMs = nowMs - r.ts;
    if (ageMs < 3 * DAY_MS || ageMs > 14 * DAY_MS) continue;

    const deal = r.dealId ? dealById.get(r.dealId) : (r.companyId ? bestDealByCompany.get(r.companyId) : undefined);
    if (deal?.stage && CLOSED_OR_EXCLUDED_STAGES.has(deal.stage)) continue;
    if (deal?.demoDateMs && deal.demoDateMs > nowMs) continue;
    const primaryCid = r.contactIds[0] ?? deal?.primaryContactId ?? null;
    if (isScheduledToday(deal?.id ?? r.dealId, r.companyId, primaryCid)) continue;

    const lastTouch = latestTouchFor(deal?.id ?? r.dealId, r.companyId, primaryCid);
    if (lastTouch > r.ts + 2 * HOUR_MS) continue; // Followed up after the call!

    const company = r.companyId ? companyById.get(r.companyId) : undefined;
    const contact = primaryCid ? contactById.get(primaryCid) : undefined;
    const owner = resolveOwner(deal?.ownerId ?? contact?.ownerId, r.ownerEmail);

    candidates.push({
      id: `readai:${r.sessionId}`,
      entityKey: makeEntityKey(deal?.id ?? r.dealId, r.companyId, primaryCid, `readai:${r.sessionId}`),
      category: "needs_attention",
      urgency: 68 + Math.min(8, Math.round(ageMs / DAY_MS)),
      firmOrName: company?.name ?? r.firmName ?? deal?.name ?? r.title ?? "Recent call",
      contactName: contact?.name ?? null,
      contactEmail: contact?.email ?? null,
      contactPhone: contact?.phones[0] ?? null,
      dealName: deal?.name ?? null,
      dealStage: deal?.stageLabel ?? null,
      ownerEmail: owner.email,
      ownerName: owner.name,
      waitingLabel: `${formatWaitDuration(ageMs)} since call`,
      summary: r.nextStep
        ? `Promised on call: ${r.nextStep.slice(0, 120)}`
        : `Voiced price concern: ${(r.priceConcerns ?? "").slice(0, 120)}`,
      recommendedAction: "Follow through on the agreed next step from the call",
      hubspotUrl: hubspotLink(deal?.id ?? r.dealId, r.companyId, primaryCid),
      dashboardUrl: r.companyId ? `${dashboardBase}/firms/${r.companyId}` : null,
    });
  }

  // Deduplicate by entityKey, keeping highest urgency item per firm/deal/contact
  const bestByEntity = new Map<string, MissedOpportunity>();
  for (const item of candidates) {
    const prev = bestByEntity.get(item.entityKey);
    if (!prev || item.urgency > prev.urgency) bestByEntity.set(item.entityKey, item);
  }

  const items = [...bestByEntity.values()].sort((a, b) => b.urgency - a.urgency);
  const counts: Record<MissedOpportunityCategory, number> = {
    unanswered_email: 0,
    no_show_unfollowed: 0,
    cold_lead: 0,
    needs_attention: 0,
  };
  for (const it of items) counts[it.category]++;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    total: items.length,
    counts,
    items,
  };
}

export function groupMissedByRep(report: MissedOpportunitiesReport): Map<string, MissedOpportunity[]> {
  const map = new Map<string, MissedOpportunity[]>();
  for (const item of report.items) {
    if (!item.ownerEmail) continue;
    const key = item.ownerEmail.toLowerCase();
    const list = map.get(key) ?? [];
    list.push(item);
    map.set(key, list);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Slack Block Kit rendering
// ---------------------------------------------------------------------------
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const CATEGORY_META: Record<MissedOpportunityCategory, { emoji: string; label: string }> = {
  unanswered_email: { emoji: ":envelope_with_arrow:", label: "Unanswered emails & texts" },
  no_show_unfollowed: { emoji: ":calendar:", label: "Demo no-shows to rebook" },
  cold_lead: { emoji: ":snowflake:", label: "Leads & deals gone cold" },
  needs_attention: { emoji: ":rotating_light:", label: "Needs attention (overdue / call next step)" },
};

const CATEGORY_ORDER: MissedOpportunityCategory[] = [
  "unanswered_email",
  "no_show_unfollowed",
  "needs_attention",
  "cold_lead",
];

export function formatMissedOpportunitiesBlocks(
  items: MissedOpportunity[],
  opts: { heading: string; showOwner: boolean; maxItems?: number },
): SlackBlock[] {
  if (!items.length) return [];
  const cap = opts.maxItems ?? 8;
  const shown = items.slice(0, cap);
  const blocks: SlackBlock[] = [
    { type: "divider" },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${esc(opts.heading)}* _(${items.length} flagged${items.length > shown.length ? `, showing top ${shown.length}` : ""})_`,
      },
    },
  ];

  for (const cat of CATEGORY_ORDER) {
    const group = shown.filter((i) => i.category === cat);
    if (!group.length) continue;
    const meta = CATEGORY_META[cat];
    const lines = group.map((it) => {
      const link = it.hubspotUrl ? `<${it.hubspotUrl}|${esc(it.firmOrName)}>` : `*${esc(it.firmOrName)}*`;
      const who = it.contactName && it.contactName.toLowerCase() !== it.firmOrName.toLowerCase()
        ? ` (${esc(it.contactName)})`
        : "";
      const ownerTag = opts.showOwner && it.ownerName ? ` · _${esc(it.ownerName)}_` : "";
      return `• *${link}*${who} — *${esc(it.waitingLabel)}*${ownerTag}\n   ${esc(it.summary)} _→ ${esc(it.recommendedAction)}_`;
    });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${meta.emoji} *${meta.label}*\n${lines.join("\n")}`.slice(0, 2900),
      },
    });
  }

  return blocks;
}

export function formatDailyMissedOpportunitiesDm(
  dayLabel: string,
  repName: string,
  items: MissedOpportunity[],
): SlackMessagePayload[] {
  const firstName = repName.split(/\s+/)[0] || repName;
  const counts: Record<MissedOpportunityCategory, number> = {
    unanswered_email: 0,
    no_show_unfollowed: 0,
    cold_lead: 0,
    needs_attention: 0,
  };
  for (const it of items) counts[it.category]++;
  const summaryBits = [
    counts.unanswered_email ? `*${counts.unanswered_email}* unanswered email/SMS` : null,
    counts.no_show_unfollowed ? `*${counts.no_show_unfollowed}* demo no-show${counts.no_show_unfollowed === 1 ? "" : "s"}` : null,
    counts.needs_attention ? `*${counts.needs_attention}* overdue / call next step${counts.needs_attention === 1 ? "" : "s"}` : null,
    counts.cold_lead ? `*${counts.cold_lead}* cold lead${counts.cold_lead === 1 ? "" : "s"}` : null,
  ].filter(Boolean);

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: `Missed Opportunities — ${dayLabel}`, emoji: true },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: items.length
          ? `Morning ${esc(firstName)} — here are your top follow-ups to save today (${summaryBits.join(" · ")}):`
          : `Morning ${esc(firstName)} — inbox & pipeline look clean this morning (0 missed opportunities flagged).`,
      },
    },
    ...formatMissedOpportunitiesBlocks(items, { heading: "Priority Follow-Ups", showOwner: false, maxItems: 12 }),
    {
      type: "context",
      elements: [{
        type: "mrkdwn",
        text: "Reply in this thread if you want full firm intel or a draft follow-up email/text for any of these.",
      }],
    },
  ];
  return [{
    text: `Missed Opportunities (${dayLabel}): ${items.length} flagged for ${firstName}`,
    blocks,
  }];
}

export function formatStandaloneMissedDm(
  dayLabel: string,
  repName: string,
  items: MissedOpportunity[],
): SlackMessagePayload[] {
  return formatDailyMissedOpportunitiesDm(dayLabel, repName, items);
}
