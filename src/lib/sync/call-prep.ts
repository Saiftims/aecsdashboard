/** Live runner for the Daily Call Preparation Slack bot.
 *
 * Collects everyone we plan to call on a given Pacific day (Calendly active
 * bookings + HubSpot scheduled meetings, deduplicated, interviews excluded),
 * hydrates every call's full history (Read.ai calls/objections/next steps,
 * live HubSpot email exchanges, HubSpot notes/calls/open tasks, Quo calls &
 * SMS threads, Meta ad/form answers, Stripe plan & case usage), synthesizes
 * crisp per-call briefings with Claude, and delivers:
 *   1. Individual Slack DMs to each rep for only the calls they are on
 *      (requires `SLACK_BOT_TOKEN`), and
 *   2. A combined daily report to the configured Slack channel
 *      (`SLACK_CALL_PREP_CHANNEL_ID` via bot, or `SLACK_CALL_PREP_WEBHOOK_URL`
 *      / `SLACK_WEBHOOK_URL`). */
import {
  buildPrepPrompt,
  dedupeScheduledCalls,
  fallbackBriefing,
  filterCallsDueForReminder,
  formatDayLabel,
  formatOneHourReminderMessages,
  formatRepPrepMessages,
  formatTeamDigestMessages,
  groupCallsByRep,
  pacificDateParts,
  pacificDayBounds,
  parseBriefingJson,
  PREP_SYSTEM_PROMPT,
  pruneRemindedMap,
  REMINDER_MAX_MINUTES,
  REMINDER_MIN_MINUTES,
  repReminderKey,
  shouldRunScheduledPrep,
  type CallBriefing,
  type CallDossier,
  type PreparedCall,
  type ScheduledCall,
} from "@/lib/call-prep";
import {
  extractCaseManagersFromContacts,
  inferFirmSizeBand,
  type FirmContactHint,
} from "@/lib/firm-intel";
import { env } from "@/lib/env";
import { hsAssociationsBatch, hsRequest, type HsObject } from "@/lib/hubspot/client";
import { normEmail, normPhone } from "@/lib/reconcile-contacts";
import {
  lookupSlackUserByEmail,
  openDmChannel,
  postBotMessages,
  postWebhookMessages,
  type SlackMessagePayload,
} from "@/lib/slack/client";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";
import {
  formatStandaloneMissedDm,
  groupMissedByRep,
  type MissedOpportunitiesReport,
  type MissedOpportunityCategory,
} from "@/lib/missed-opportunities";
import { collectMissedOpportunities } from "@/lib/sync/missed-opportunities";
import { INTERVIEW_HOSTS, isInterviewEvent } from "@/lib/sync/calendly";

const CALENDLY_BASE = "https://api.calendly.com";
const DASHBOARD_BASE = "https://gtm-dashboard-fawn.vercel.app";
const SETTING_KEY = "call_prep_last_sent_day";
const REMINDED_SETTING_KEY = "call_prep_reminded_calls";

export interface CallPrepOptions {
  /** Target Pacific date `YYYY-MM-DD`; defaults to today in `America/Los_Angeles`. */
  date?: string;
  /** Skip Slack delivery and do not advance `call_prep_last_sent_day`. */
  dryRun?: boolean;
  /** Bypass the 7 AM PT weekday schedule window and already-sent guard. */
  force?: boolean;
  /** Delivery overrides for testing. */
  dmOnly?: boolean;
  channelOnly?: boolean;
}

export interface CallPrepResult {
  skipped?: string;
  day: string;
  dryRun: boolean;
  scheduled: { calendly: number; hubspot: number; unique: number };
  briefed: number;
  fallbacks: number;
  missedOpportunities?: {
    total: number;
    counts: Record<MissedOpportunityCategory, number>;
    topItems: {
      category: MissedOpportunityCategory;
      firmOrName: string;
      contactName: string | null;
      ownerName: string | null;
      ownerEmail: string | null;
      waitingLabel: string;
      summary: string;
      recommendedAction: string;
      hubspotUrl: string | null;
    }[];
  };
  delivery: {
    botConfigured: boolean;
    dms: { rep: string; email: string; calls: number; missed?: number; sent: boolean; note?: string }[];
    channel: { sent: boolean; target: string | null; messages: number; note?: string };
  };
  preview?: {
    calls: {
      startTime: string;
      title: string;
      firm: string | null;
      hosts: string[];
      invitees: string[];
      usedFallback: boolean;
      briefing: CallBriefing;
    }[];
    teamDigest: SlackMessagePayload[];
    repDms: { email: string; name: string; messages: SlackMessagePayload[] }[];
  };
}

// ---------------------------------------------------------------------------
// Calendly reader for a single PT day
// ---------------------------------------------------------------------------
interface CalEvent {
  uri: string;
  name?: string;
  start_time: string;
  end_time?: string;
  status: string;
  event_type?: string;
  location?: { join_url?: string; location?: string; type?: string };
  event_memberships?: { user?: string; user_email?: string; user_name?: string }[];
  event_guests?: { email?: string }[];
}

interface CalInvitee {
  email?: string;
  name?: string;
  text_reminder_number?: string;
  questions_and_answers?: { question?: string; answer?: string }[];
}

async function calGet<T>(path: string, params: Record<string, string> = {}): Promise<T> {
  const token = (process.env.CALENDLY_TOKEN ?? "").trim();
  if (!token) throw new Error("CALENDLY_TOKEN not configured");
  const url = new URL(path.startsWith("http") ? path : `${CALENDLY_BASE}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`Calendly ${url.pathname} -> ${res.status}`);
    return (await res.json()) as T;
  }
  throw new Error(`Calendly ${url.pathname} -> repeated 429`);
}

async function fetchCalendlyCallsForDay(startIso: string, endIso: string): Promise<ScheduledCall[]> {
  if (!(process.env.CALENDLY_TOKEN ?? "").trim()) return [];
  const me = await calGet<{ resource: { current_organization: string } }>("/users/me");
  const org = me.resource.current_organization;
  const events: CalEvent[] = [];
  let next: string | null = "/scheduled_events";
  let firstParams: Record<string, string> | null = {
    organization: org,
    count: "100",
    status: "active",
    min_start_time: startIso,
    max_start_time: endIso,
  };
  while (next) {
    const page: { collection: CalEvent[]; pagination?: { next_page?: string | null } } =
      await calGet(next, firstParams ?? {});
    firstParams = null;
    events.push(...page.collection);
    next = page.pagination?.next_page ?? null;
  }

  const out: ScheduledCall[] = [];
  for (const ev of events) {
    if (ev.status !== "active" || isInterviewEvent(ev)) continue;
    const invPage = await calGet<{ collection: CalInvitee[] }>(`${ev.uri}/invitees`, { count: "100" });
    const invitees: ScheduledCall["invitees"] = [];
    const bookingNotes: string[] = [];
    const hostEmails: string[] = [];
    const hostNames: string[] = [];
    const seenHosts = new Set<string>();
    const addHost = (email: string | null | undefined, name?: string | null) => {
      const em = normEmail(email);
      if (!em || seenHosts.has(em)) return;
      seenHosts.add(em);
      hostEmails.push(em);
      const fallback = em.split("@")[0].replace(/[._-]+/g, " ");
      hostNames.push((name ?? "").trim() || fallback.charAt(0).toUpperCase() + fallback.slice(1));
    };

    for (const m of ev.event_memberships ?? []) {
      if (m.user_email) addHost(m.user_email, m.user_name);
    }
    for (const g of ev.event_guests ?? []) {
      const em = normEmail(g.email);
      if (em && em.endsWith("@silentwitness.ai")) addHost(em);
    }
    for (const inv of invPage.collection ?? []) {
      const email = normEmail(inv.email) || null;
      const name = (inv.name ?? "").trim() || null;
      const phone = (inv.text_reminder_number ?? "").trim() || null;
      if (email && email.endsWith("@silentwitness.ai")) {
        addHost(email, name);
      } else if (email || name) {
        invitees.push({ name, email, phone });
      }
      for (const qa of inv.questions_and_answers ?? []) {
        const q = (qa.question ?? "").trim();
        const a = (qa.answer ?? "").trim();
        if (q && a) bookingNotes.push(`${q}: ${a}`);
      }
    }
    out.push({
      id: `cal:${ev.uri.split("/").pop() ?? ev.uri}`,
      source: "calendly",
      title: (ev.name ?? "Scheduled Demo").trim(),
      startTime: ev.start_time,
      endTime: ev.end_time ?? null,
      joinUrl: ev.location?.join_url ?? null,
      hostEmails,
      hostNames,
      invitees,
      bookingNotes,
      contactIds: [],
      companyId: null,
      dealId: null,
      hubspotOwnerId: null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// HubSpot scheduled meetings reader for a single PT day
// ---------------------------------------------------------------------------
interface OwnerRow {
  owner_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
}

function ownerDisplayName(o: OwnerRow | undefined): string | null {
  if (!o) return null;
  const full = [o.first_name, o.last_name].filter(Boolean).join(" ").trim();
  return full || o.email || null;
}

function stripHtml(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchHubSpotMeetingsForDay(
  startMs: number,
  endMs: number,
  ownersById: Map<string, OwnerRow>,
): Promise<ScheduledCall[]> {
  const meetings: HsObject[] = [];
  let after: string | undefined;
  do {
    const page = await hsRequest<{ results?: HsObject[]; paging?: { next?: { after?: string } } }>(
      "POST",
      "/crm/v3/objects/meetings/search",
      {
        filterGroups: [{
          filters: [
            { propertyName: "hs_meeting_start_time", operator: "GTE", value: String(startMs) },
            { propertyName: "hs_meeting_start_time", operator: "LT", value: String(endMs) },
          ],
        }],
        properties: [
          "hs_meeting_title",
          "hs_meeting_body",
          "hs_meeting_start_time",
          "hs_meeting_end_time",
          "hs_meeting_outcome",
          "hs_meeting_location",
          "hubspot_owner_id",
          "hs_attendee_owner_ids",
        ],
        sorts: [{ propertyName: "hs_meeting_start_time", direction: "ASCENDING" }],
        limit: 100,
        ...(after ? { after } : {}),
      },
    );
    meetings.push(...(page.results ?? []));
    after = page.paging?.next?.after;
  } while (after);

  const active = meetings.filter((m) => {
    const outcome = (m.properties?.hs_meeting_outcome ?? "").toUpperCase();
    return outcome !== "CANCELED" && outcome !== "CANCELLED" && outcome !== "RESCHEDULED";
  });
  if (!active.length) return [];

  const ids = active.map((m) => m.id);
  const [cAssoc, coAssoc, dAssoc] = await Promise.all([
    hsAssociationsBatch("meetings", "contacts", ids),
    hsAssociationsBatch("meetings", "companies", ids),
    hsAssociationsBatch("meetings", "deals", ids),
  ]);

  const out: ScheduledCall[] = [];
  for (const m of active) {
    const p = m.properties ?? {};
    const startRaw = p.hs_meeting_start_time;
    if (!startRaw) continue;
    const startIso = /^\d+$/.test(startRaw) ? new Date(Number(startRaw)).toISOString() : new Date(startRaw).toISOString();
    const endRaw = p.hs_meeting_end_time;
    const endIso = endRaw ? (/^\d+$/.test(endRaw) ? new Date(Number(endRaw)).toISOString() : new Date(endRaw).toISOString()) : null;

    const hostEmails: string[] = [];
    const hostNames: string[] = [];
    const seenHosts = new Set<string>();
    const addOwnerId = (oid: string | null | undefined) => {
      const id = (oid ?? "").trim();
      if (!id) return;
      const o = ownersById.get(id);
      const em = o?.email ? normEmail(o.email) : "";
      if (!em || seenHosts.has(em)) return;
      seenHosts.add(em);
      hostEmails.push(em);
      hostNames.push(ownerDisplayName(o) ?? em);
    };
    addOwnerId(p.hubspot_owner_id);
    for (const rawId of (p.hs_attendee_owner_ids ?? "").split(/[;,\s]+/)) {
      addOwnerId(rawId);
    }
    const contactIds = cAssoc.map.get(m.id) ?? [];
    const companyId = (coAssoc.map.get(m.id) ?? [])[0] ?? null;
    const dealId = (dAssoc.map.get(m.id) ?? [])[0] ?? null;

    // Skip Saif's hiring interviews that might sit as bare meetings in HubSpot.
    if (hostEmails.length === 1 && INTERVIEW_HOSTS.has(hostEmails[0]) && !companyId && !dealId) continue;

    const loc = (p.hs_meeting_location ?? "").trim();
    const joinUrl = /^https?:\/\//i.test(loc) ? loc : null;
    const bodyText = stripHtml(p.hs_meeting_body).slice(0, 500);

    out.push({
      id: `hs:${m.id}`,
      source: "hubspot",
      title: (p.hs_meeting_title ?? "HubSpot Meeting").trim(),
      startTime: startIso,
      endTime: endIso,
      joinUrl,
      hostEmails,
      hostNames,
      invitees: [],
      bookingNotes: bodyText ? [bodyText] : [],
      contactIds,
      companyId,
      dealId,
      hubspotOwnerId: p.hubspot_owner_id ?? null,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live HubSpot email fetcher for the day's calls
// ---------------------------------------------------------------------------
interface HsEmailRecord {
  id: string;
  date: string;
  ts: number;
  direction: string;
  subject: string | null;
  snippet: string;
}

async function fetchLiveHubSpotEmails(
  contactIds: string[],
  dealIds: string[],
  companyIds: string[],
): Promise<{
  byContact: Map<string, HsEmailRecord[]>;
  byDeal: Map<string, HsEmailRecord[]>;
  byCompany: Map<string, HsEmailRecord[]>;
}> {
  const [cRes, dRes, coRes] = await Promise.all([
    contactIds.length ? hsAssociationsBatch("contacts", "emails", [...new Set(contactIds)]) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
    dealIds.length ? hsAssociationsBatch("deals", "emails", [...new Set(dealIds)]) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
    companyIds.length ? hsAssociationsBatch("companies", "emails", [...new Set(companyIds)]) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
  ]);

  // Keep up to 12 email IDs per entity to keep batch reads fast.
  const allEmailIds = new Set<string>();
  for (const m of [cRes.map, dRes.map, coRes.map]) {
    for (const ids of m.values()) {
      for (const id of ids.slice(-12)) allEmailIds.add(id);
    }
  }

  const byId = new Map<string, HsEmailRecord>();
  const idList = [...allEmailIds];
  for (let i = 0; i < idList.length; i += 100) {
    const chunk = idList.slice(i, i + 100);
    try {
      const res = await hsRequest<{ results?: HsObject[] }>("POST", "/crm/v3/objects/emails/batch/read", {
        properties: ["hs_timestamp", "hs_email_subject", "hs_email_direction", "hs_email_text", "hs_email_html"],
        inputs: chunk.map((id) => ({ id })),
      });
      for (const obj of res.results ?? []) {
        const p = obj.properties ?? {};
        const rawTs = p.hs_timestamp;
        const ts = rawTs ? (/^\d+$/.test(rawTs) ? Number(rawTs) : Date.parse(rawTs)) : 0;
        const text = (p.hs_email_text ?? "").trim() || stripHtml(p.hs_email_html);
        const dirRaw = (p.hs_email_direction ?? "").toUpperCase();
        const direction = dirRaw.includes("INCOMING") ? "inbound" : dirRaw ? "outbound" : "email";
        byId.set(obj.id, {
          id: obj.id,
          ts: Number.isFinite(ts) ? ts : 0,
          date: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "unknown",
          direction,
          subject: (p.hs_email_subject ?? "").trim() || null,
          snippet: text.replace(/\s+/g, " ").trim().slice(0, 280) || "(empty body)",
        });
      }
    } catch (e) {
      console.error("call-prep live HubSpot email read:", e instanceof Error ? e.message : e);
    }
  }

  const resolve = (assocMap: Map<string, string[]>) => {
    const out = new Map<string, HsEmailRecord[]>();
    for (const [entityId, eIds] of assocMap) {
      const recs = eIds.map((id) => byId.get(id)).filter(Boolean) as HsEmailRecord[];
      recs.sort((a, b) => b.ts - a.ts);
      out.set(entityId, recs);
    }
    return out;
  };

  return {
    byContact: resolve(cRes.map),
    byDeal: resolve(dRes.map),
    byCompany: resolve(coRes.map),
  };
}

// ---------------------------------------------------------------------------
// Claude synthesizer (with autonomous web search for firm research!)
// ---------------------------------------------------------------------------
async function synthesizeWithClaude(dossier: CallDossier): Promise<{ briefing: CallBriefing; usedFallback: boolean }> {
  const key = env.anthropicApiKey();
  if (!key) return { briefing: fallbackBriefing(dossier), usedFallback: true };

  // Enable live web search so the prep agent actively researches every firm:
  // who they are, where they're based, type of practice, inferred size
  // (Small 1-10 / Medium 11-50 / Large 51+ via employee/attorney headcount),
  // and named Case Managers (from team/staff pages & LinkedIn).
  const userMsg = `${buildPrepPrompt(dossier)}\n\nResearch this firm using web_search (check their website, About / Team / Staff / Attorneys pages, and LinkedIn) so your firmIntel block accurately reports: (1) who they are, (2) where they are based, (3) what type of practice they are, (4) their general size — Small (1-10 staff), Medium (11-50), or Large (51+) — inferred from employee/attorney headcount with the basis in sizeDetail, and (5) who their Case Managers are (plus Intake / Pre-Litigation Managers if listed). Never invent names.`;

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({
          model: env.anthropicModel(),
          max_tokens: 10000,
          output_config: { effort: "low" },
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
          system: PREP_SYSTEM_PROMPT,
          messages: [{ role: "user", content: userMsg }],
        }),
        signal: AbortSignal.timeout(90_000),
      });
      if ((res.status === 429 || res.status === 529) && attempt === 0) {
        await new Promise((r) => setTimeout(r, 4000));
        continue;
      }
      if (!res.ok) {
        console.error(`call-prep claude -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return { briefing: fallbackBriefing(dossier), usedFallback: true };
      }
      const data = (await res.json()) as { content?: { type: string; text?: string }[] };
      const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
      const parsed = parseBriefingJson(text);
      // Preserve CRM-known location/size/case managers if Claude omitted them.
      const crmCms = extractCaseManagersFromContacts(dossier.firmContacts ?? []);
      const mergedCms = [...parsed.firmIntel.caseManagers];
      const seenCm = new Set(mergedCms.map((s) => s.toLowerCase()));
      for (const cm of crmCms) {
        if (!seenCm.has(cm.toLowerCase())) {
          seenCm.add(cm.toLowerCase());
          mergedCms.push(cm);
        }
      }
      const fallbackBand = inferFirmSizeBand(dossier.firmEmployees ?? null, dossier.firmSegment);
      parsed.firmIntel = {
        ...parsed.firmIntel,
        location: parsed.firmIntel.location ?? dossier.firmLocation ?? null,
        sizeBand: parsed.firmIntel.sizeBand !== "unknown" ? parsed.firmIntel.sizeBand : fallbackBand,
        sizeDetail:
          parsed.firmIntel.sizeDetail ??
          (dossier.firmEmployees ? `~${dossier.firmEmployees} employees (HubSpot)` : null),
        caseManagers: mergedCms.slice(0, 8),
      };
      return { briefing: parsed, usedFallback: false };
    } catch (e) {
      console.error("call-prep claude error:", e instanceof Error ? e.message : e);
    }
  }
  return { briefing: fallbackBriefing(dossier), usedFallback: true };
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let idx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (idx < items.length) {
      const cur = idx++;
      results[cur] = await fn(items[cur]);
    }
  });
  await Promise.all(workers);
  return results;
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------
interface ContactRow {
  hubspot_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  company_hubspot_id: string | null;
  owner_id: string | null;
  properties: Record<string, string | null> | null;
}

interface CompanyRow {
  hubspot_id: string;
  name: string | null;
  domain: string | null;
  firm_segment: string | null;
  signed_up_at: string | null;
  cases_lifetime: number | null;
  cases_30d: number | null;
  properties: Record<string, string | null> | null;
}

interface DealRow {
  hubspot_id: string;
  name: string | null;
  stage: string | null;
  stage_label: string | null;
  owner_id: string | null;
  company_hubspot_id: string | null;
  primary_contact_id: string | null;
  hs_updated_at: string | null;
  properties: Record<string, string | null> | null;
}

interface ActivityRow {
  hubspot_id: string;
  kind: string;
  owner_id: string | null;
  subject: string | null;
  body: string | null;
  outcome: string | null;
  activity_type: string | null;
  contact_hubspot_id: string | null;
  deal_hubspot_id: string | null;
  company_hubspot_id: string | null;
  occurred_at: string | null;
  due_at: string | null;
  completed: boolean | null;
}

interface ReadAiRow {
  session_id: string;
  title: string | null;
  started_at: string | null;
  report_url: string | null;
  status: string;
  participants: { name?: string | null; email?: string | null }[] | null;
  extracted: Record<string, unknown> | null;
  raw: { action_items?: { text?: string }[]; key_questions?: { text?: string }[] } | null;
  hubspot_company_id: string | null;
  hubspot_contact_ids: string[] | null;
  hubspot_deal_id: string | null;
}

interface CrmLookup {
  ownersById: Map<string, OwnerRow>;
  contactById: Map<string, ContactRow>;
  contactByEmail: Map<string, ContactRow>;
  contactsByCompany: Map<string, ContactRow[]>;
  companyById: Map<string, CompanyRow>;
  companyByDomain: Map<string, CompanyRow>;
  dealById: Map<string, DealRow>;
  dealsByContact: Map<string, DealRow[]>;
  dealsByCompany: Map<string, DealRow[]>;
}

const FREE_DOMAINS = new Set([
  "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "aol.com", "icloud.com",
  "me.com", "live.com", "msn.com", "comcast.net", "att.net", "proton.me", "protonmail.com",
]);

async function loadCrmLookup(ownersById: Map<string, OwnerRow>): Promise<CrmLookup> {
  const [contacts, companies, deals] = await Promise.all([
    selectAll<ContactRow>("contacts", "hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, properties", "hubspot_id"),
    selectAll<CompanyRow>("companies", "hubspot_id, name, domain, firm_segment, signed_up_at, cases_lifetime, cases_30d, properties", "hubspot_id"),
    selectAll<DealRow>("deals", "hubspot_id, name, stage, stage_label, owner_id, company_hubspot_id, primary_contact_id, hs_updated_at, properties", "hubspot_id"),
  ]);

  const contactById = new Map(contacts.map((c) => [c.hubspot_id, c]));
  const contactByEmail = new Map<string, ContactRow>();
  const contactsByCompany = new Map<string, ContactRow[]>();
  for (const c of contacts) {
    const em = normEmail(c.email);
    if (em) contactByEmail.set(em, c);
    for (const extra of (c.properties?.hs_additional_emails ?? "").split(";")) {
      const ex = normEmail(extra);
      if (ex && !contactByEmail.has(ex)) contactByEmail.set(ex, c);
    }
    if (c.company_hubspot_id) {
      const list = contactsByCompany.get(c.company_hubspot_id) ?? [];
      list.push(c);
      contactsByCompany.set(c.company_hubspot_id, list);
    }
  }
  const companyById = new Map(companies.map((c) => [c.hubspot_id, c]));
  const companyByDomain = new Map<string, CompanyRow>();
  for (const co of companies) {
    const d = (co.domain ?? "").toLowerCase().replace(/^www\./, "").trim();
    if (d) companyByDomain.set(d, co);
  }
  const dealById = new Map(deals.map((d) => [d.hubspot_id, d]));
  const dealsByContact = new Map<string, DealRow[]>();
  const dealsByCompany = new Map<string, DealRow[]>();
  for (const d of deals) {
    if (d.primary_contact_id) {
      const arr = dealsByContact.get(d.primary_contact_id) ?? [];
      arr.push(d);
      dealsByContact.set(d.primary_contact_id, arr);
    }
    if (d.company_hubspot_id) {
      const arr = dealsByCompany.get(d.company_hubspot_id) ?? [];
      arr.push(d);
      dealsByCompany.set(d.company_hubspot_id, arr);
    }
  }
  return {
    ownersById, contactById, contactByEmail, contactsByCompany, companyById, companyByDomain,
    dealById, dealsByContact, dealsByCompany,
  };
}

function enrichAndDedupeCalls(
  calCalls: ScheduledCall[],
  hsCalls: ScheduledCall[],
  crm: CrmLookup,
): ScheduledCall[] {
  for (const hc of hsCalls) {
    for (const cid of hc.contactIds) {
      const ct = crm.contactById.get(cid);
      if (!ct) continue;
      const name = [ct.first_name, ct.last_name].filter(Boolean).join(" ").trim() || null;
      const email = normEmail(ct.email) || null;
      const phone = (ct.properties?.phone ?? ct.properties?.mobilephone ?? "").trim() || null;
      if (email && email.endsWith("@silentwitness.ai")) {
        if (!hc.hostEmails.includes(email)) {
          hc.hostEmails.push(email);
          hc.hostNames.push(name ?? email);
        }
      } else if (email || name) {
        hc.invitees.push({ name, email, phone });
      }
    }
  }

  for (const cc of calCalls) {
    for (const inv of cc.invitees) {
      const ct = inv.email ? crm.contactByEmail.get(inv.email) : undefined;
      if (ct) {
        if (!cc.contactIds.includes(ct.hubspot_id)) cc.contactIds.push(ct.hubspot_id);
        if (!cc.companyId && ct.company_hubspot_id) cc.companyId = ct.company_hubspot_id;
      }
      if (!cc.companyId && inv.email) {
        const dom = inv.email.split("@")[1];
        if (dom && !FREE_DOMAINS.has(dom)) {
          const co = crm.companyByDomain.get(dom);
          if (co) cc.companyId = co.hubspot_id;
        }
      }
    }
  }

  const uniqueCalls = dedupeScheduledCalls([...calCalls, ...hsCalls]);
  const pickBestDeal = (list: DealRow[]) =>
    [...list].sort((a, b) => (b.hs_updated_at ?? "").localeCompare(a.hs_updated_at ?? ""))[0] ?? null;

  for (const call of uniqueCalls) {
    if (!call.dealId) {
      const cands = [
        ...call.contactIds.flatMap((cid) => crm.dealsByContact.get(cid) ?? []),
        ...(call.companyId ? (crm.dealsByCompany.get(call.companyId) ?? []) : []),
      ];
      const best = pickBestDeal(cands);
      if (best) {
        call.dealId = best.hubspot_id;
        if (!call.companyId && best.company_hubspot_id) call.companyId = best.company_hubspot_id;
      }
    }
  }
  return uniqueCalls;
}

async function hydrateAndSynthesizeCalls(
  uniqueCalls: ScheduledCall[],
  now: Date,
  ignoreMeetingAfterMs: number,
  crm: CrmLookup,
): Promise<PreparedCall[]> {
  const sb = supabaseService();
  const { contactById, contactsByCompany, companyById, dealById, ownersById } = crm;

  const allContactIds = [...new Set(uniqueCalls.flatMap((c) => c.contactIds))];
  const allDealIds = [...new Set(uniqueCalls.map((c) => c.dealId).filter(Boolean) as string[])];
  const allCompanyIds = [...new Set(uniqueCalls.map((c) => c.companyId).filter(Boolean) as string[])];
  const allInviteeEmails = [...new Set(uniqueCalls.flatMap((c) => c.invitees.map((i) => i.email).filter(Boolean) as string[]))];
  const allPhones = new Set<string>();
  for (const call of uniqueCalls) {
    for (const inv of call.invitees) {
      const p = normPhone(inv.phone);
      if (p) allPhones.add(p);
    }
    for (const cid of call.contactIds) {
      const ct = contactById.get(cid);
      for (const raw of [ct?.properties?.phone, ct?.properties?.mobilephone]) {
        const p = normPhone(raw);
        if (p) allPhones.add(p);
      }
    }
  }
  const phoneList = [...allPhones];
  const e164Phones = phoneList.map((p) => (p.startsWith("+") ? p : `+${p}`));

  const orFilters = [
    allContactIds.length ? `contact_hubspot_id.in.(${allContactIds.join(",")})` : null,
    allDealIds.length ? `deal_hubspot_id.in.(${allDealIds.join(",")})` : null,
    allCompanyIds.length ? `company_hubspot_id.in.(${allCompanyIds.join(",")})` : null,
  ].filter(Boolean);

  const [
    activitiesRes,
    readaiRows,
    liveEmails,
    quoCallsRes,
    quoMsgsRes,
    metaLeadsRes,
    subsRes,
    casesRes,
  ] = await Promise.all([
    orFilters.length
      ? sb.from("activities")
        .select("hubspot_id, kind, owner_id, subject, body, outcome, activity_type, contact_hubspot_id, deal_hubspot_id, company_hubspot_id, occurred_at, due_at, completed")
        .or(orFilters.join(","))
        .order("occurred_at", { ascending: false })
        .limit(1000)
      : Promise.resolve({ data: [] as ActivityRow[] }),
    selectAll<ReadAiRow>(
      "readai_meetings",
      "session_id, title, started_at, report_url, status, participants, extracted, raw, hubspot_company_id, hubspot_contact_ids, hubspot_deal_id",
      "session_id",
    ),
    fetchLiveHubSpotEmails(allContactIds, allDealIds, allCompanyIds),
    e164Phones.length
      ? sb.from("quo_calls")
        .select("call_id, direction, status, duration_sec, participant, created_at")
        .in("participant", e164Phones)
        .order("created_at", { ascending: false })
        .limit(300)
      : Promise.resolve({ data: [] }),
    e164Phones.length
      ? sb.from("quo_messages")
        .select("message_id, direction, body, participant, created_at")
        .in("participant", e164Phones)
        .order("created_at", { ascending: false })
        .limit(300)
      : Promise.resolve({ data: [] }),
    allInviteeEmails.length
      ? sb.from("meta_leads")
        .select("email, ad_name, campaign_name, answers, created_time")
        .in("email", allInviteeEmails)
        .order("created_time", { ascending: false })
      : Promise.resolve({ data: [] }),
    allCompanyIds.length
      ? sb.from("stripe_subscriptions")
        .select("company_hubspot_id, plan_name, status, current_period_end")
        .in("company_hubspot_id", allCompanyIds)
      : Promise.resolve({ data: [] }),
    allCompanyIds.length
      ? sb.from("cases")
        .select("company_hubspot_id, case_name, submitted_date")
        .in("company_hubspot_id", allCompanyIds)
        .order("submitted_date", { ascending: false })
        .limit(200)
      : Promise.resolve({ data: [] }),
  ]);

  const activities = (activitiesRes.data ?? []) as ActivityRow[];
  const quoCalls = (quoCallsRes.data ?? []) as { direction: string; status: string; duration_sec: number | null; participant: string; created_at: string }[];
  const quoMsgs = (quoMsgsRes.data ?? []) as { direction: string; body: string | null; participant: string; created_at: string }[];
  const metaLeads = (metaLeadsRes.data ?? []) as { email: string | null; ad_name: string | null; campaign_name: string | null; answers: Record<string, string> | null }[];
  const subs = (subsRes.data ?? []) as { company_hubspot_id: string; plan_name: string | null; status: string | null; current_period_end: string | null }[];
  const cases = (casesRes.data ?? []) as { company_hubspot_id: string; case_name: string | null; submitted_date: string | null }[];

  const portalId = env.hubspotPortalId();

  const dossiers: CallDossier[] = uniqueCalls.map((call) => {
    const company = call.companyId ? companyById.get(call.companyId) : undefined;
    const deal = call.dealId ? dealById.get(call.dealId) : undefined;
    const dealOwner = deal?.owner_id ? ownersById.get(deal.owner_id) : undefined;
    const callEmailSet = new Set(call.invitees.map((i) => i.email?.toLowerCase()).filter(Boolean) as string[]);
    const callContactSet = new Set(call.contactIds);
    const callPhoneSet = new Set<string>();
    for (const inv of call.invitees) {
      const p = normPhone(inv.phone);
      if (p) callPhoneSet.add(p);
    }
    for (const cid of call.contactIds) {
      const ct = contactById.get(cid);
      for (const raw of [ct?.properties?.phone, ct?.properties?.mobilephone]) {
        const p = normPhone(raw);
        if (p) callPhoneSet.add(p);
      }
    }

    const matchedReadAi = readaiRows
      .filter((r) => {
        if (r.status === "skipped") return false;
        if (call.companyId && r.hubspot_company_id === call.companyId) return true;
        if (call.dealId && r.hubspot_deal_id === call.dealId) return true;
        if ((r.hubspot_contact_ids ?? []).some((id) => callContactSet.has(id))) return true;
        if ((r.participants ?? []).some((p) => callEmailSet.has(normEmail(p.email)))) return true;
        return false;
      })
      .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""))
      .map((r) => {
        const ex = (r.extracted ?? {}) as Record<string, unknown>;
        return {
          date: (r.started_at ?? "").slice(0, 10) || "unknown",
          title: r.title,
          summary: typeof ex.summary === "string" ? ex.summary : null,
          priceConcerns: typeof ex.price_concerns === "string" ? ex.price_concerns : null,
          nextStep: typeof ex.next_step === "string" ? ex.next_step : null,
          actionItems: (r.raw?.action_items ?? []).map((a) => (a.text ?? "").trim()).filter(Boolean),
          keyQuestions: (r.raw?.key_questions ?? []).map((q) => (q.text ?? "").trim()).filter(Boolean),
          reportUrl: r.report_url,
        };
      });

    const emailMap = new Map<string, HsEmailRecord>();
    for (const cid of call.contactIds) {
      for (const e of liveEmails.byContact.get(cid) ?? []) emailMap.set(e.id, e);
    }
    if (call.dealId) {
      for (const e of liveEmails.byDeal.get(call.dealId) ?? []) emailMap.set(e.id, e);
    }
    if (call.companyId) {
      for (const e of liveEmails.byCompany.get(call.companyId) ?? []) emailMap.set(e.id, e);
    }
    const emailList = [...emailMap.values()]
      .sort((a, b) => b.ts - a.ts)
      .slice(0, 8)
      .map((e) => ({ date: e.date, direction: e.direction, subject: e.subject, snippet: e.snippet }));

    const myActs = activities.filter((a) =>
      (a.contact_hubspot_id && callContactSet.has(a.contact_hubspot_id)) ||
      (call.dealId && a.deal_hubspot_id === call.dealId) ||
      (call.companyId && a.company_hubspot_id === call.companyId),
    );

    const openTasks = myActs
      .filter((a) => a.kind === "task" && !a.completed)
      .sort((a, b) => (a.due_at ?? "9999").localeCompare(b.due_at ?? "9999"))
      .map((t) => {
        const dueMs = t.due_at ? Date.parse(t.due_at) : NaN;
        return {
          dueDate: t.due_at ? t.due_at.slice(0, 10) : null,
          overdue: Number.isFinite(dueMs) && dueMs < now.getTime(),
          subject: (t.subject ?? "Follow-up task").trim(),
          body: stripHtml(t.body).slice(0, 180) || null,
        };
      });

    const otherTouches: CallDossier["otherTouches"] = [];
    for (const a of myActs) {
      if (a.kind === "task") continue;
      if (a.kind === "meeting" && a.occurred_at && Date.parse(a.occurred_at) >= ignoreMeetingAfterMs) continue;
      const body = stripHtml(a.body);
      const label = [a.subject, body].filter(Boolean).join(" — ").slice(0, 220);
      if (!label) continue;
      otherTouches.push({
        date: (a.occurred_at ?? "").slice(0, 10) || "unknown",
        channel: a.activity_type || a.kind,
        snippet: label,
      });
    }
    for (const m of quoMsgs) {
      if (!callPhoneSet.has(normPhone(m.participant))) continue;
      const body = (m.body ?? "").replace(/\s+/g, " ").trim();
      if (!body) continue;
      otherTouches.push({
        date: (m.created_at ?? "").slice(0, 10) || "unknown",
        channel: `SMS (${m.direction})`,
        snippet: body.slice(0, 200),
      });
    }
    for (const q of quoCalls) {
      if (!callPhoneSet.has(normPhone(q.participant))) continue;
      const dur = q.duration_sec ? `${Math.round(q.duration_sec)}s` : "unanswered";
      otherTouches.push({
        date: (q.created_at ?? "").slice(0, 10) || "unknown",
        channel: `Quo call (${q.direction})`,
        snippet: `${q.status ?? "call"} · ${dur}`,
      });
    }
    otherTouches.sort((a, b) => b.date.localeCompare(a.date));

    const ml = metaLeads.find((m) => m.email && callEmailSet.has(normEmail(m.email)));
    const cp = company?.properties ?? {};
    const dp = deal?.properties ?? {};
    const intakeBits = [
      cp.sw_intake_handled_by ? `handled: ${cp.sw_intake_handled_by}` : null,
      cp.sw_intake_tools ? `tools: ${cp.sw_intake_tools}` : null,
      cp.sw_intake_notes ? cp.sw_intake_notes : null,
    ].filter(Boolean);

    const firmSubs = call.companyId ? subs.filter((s) => s.company_hubspot_id === call.companyId) : [];
    const activeSub = firmSubs.find((s) => s.status === "active" || s.status === "trialing" || s.status === "past_due") ?? firmSubs[0];
    const firmCases = call.companyId ? cases.filter((c) => c.company_hubspot_id === call.companyId) : [];
    const isCustomer = Boolean(activeSub || (company?.cases_lifetime ?? 0) > 0 || company?.signed_up_at);

    const locParts = [cp.city, cp.state].map((s) => (s ?? "").trim()).filter(Boolean);
    const firmLocation = locParts.length ? locParts.join(", ") : ((cp.address ?? "").trim() || null);
    const empRaw = Number(cp.numberofemployees);
    const firmEmployees = Number.isFinite(empRaw) && empRaw > 0 ? Math.round(empRaw) : null;

    // Collect every known contact on this firm (HubSpot company contacts + Read.ai extracted attendees)
    // so Claude immediately sees any Case Managers / Paralegals / Intake Leads already in our CRM.
    const firmContacts: FirmContactHint[] = [];
    const seenFirmContacts = new Set<string>();
    const addFirmContact = (c: FirmContactHint) => {
      const name = c.name.trim();
      if (!name) return;
      const key = `${name.toLowerCase()}|${(c.email ?? "").toLowerCase()}`;
      if (seenFirmContacts.has(key)) return;
      seenFirmContacts.add(key);
      firmContacts.push({ ...c, name });
    };
    if (call.companyId) {
      for (const ct of contactsByCompany.get(call.companyId) ?? []) {
        const nm = [ct.first_name, ct.last_name].filter(Boolean).join(" ").trim();
        if (!nm) continue;
        addFirmContact({
          name: nm,
          title: (ct.properties?.jobtitle ?? "").trim() || null,
          role: (ct.properties?.sw_contact_role ?? "").trim() || null,
          email: normEmail(ct.email) || null,
        });
      }
    }
    for (const r of readaiRows) {
      if (r.status === "skipped") continue;
      if (
        !(call.companyId && r.hubspot_company_id === call.companyId) &&
        !(call.dealId && r.hubspot_deal_id === call.dealId)
      ) continue;
      const ex = (r.extracted ?? {}) as {
        primary_contact?: { name?: string | null; role?: string | null; email?: string | null } | null;
        other_firm_attendees?: { name?: string | null; role?: string | null; email?: string | null }[];
      };
      for (const att of [ex.primary_contact, ...(ex.other_firm_attendees ?? [])]) {
        if (!att?.name) continue;
        addFirmContact({
          name: att.name,
          title: att.role ?? null,
          role: att.role ?? null,
          email: normEmail(att.email) || null,
        });
      }
    }

    return {
      call,
      firmName: company?.name ?? null,
      firmDomain: company?.domain ?? null,
      firmLocation,
      firmEmployees,
      firmSegment: company?.firm_segment ?? cp.sw_firm_segment ?? null,
      firmContacts,
      cms: cp.sw_case_management_system ?? null,
      caseVolumeTier: cp.sw_case_volume_tier ?? dp.sw_case_volume_tier ?? null,
      estMonthlyCases: cp.sw_estimated_monthly_case_volume ?? dp.sw_estimated_monthly_case_volume ?? null,
      intakeSummary: intakeBits.join(" · ") || null,
      dealName: deal?.name ?? null,
      dealStage: deal?.stage_label ?? null,
      dealOwnerEmail: dealOwner?.email ? normEmail(dealOwner.email) : null,
      dealOwnerName: ownerDisplayName(dealOwner),
      previousDemoOutcome: dp.sw_demo_outcome ?? null,
      metaAd: dp.sw_meta_ad ?? ml?.ad_name ?? null,
      metaAnswers: (ml?.answers ?? {}) as Record<string, string>,
      customerStatus: {
        isCustomer,
        planName: activeSub?.plan_name ?? null,
        planStatus: activeSub?.status ?? null,
        renewsAt: activeSub?.current_period_end ?? null,
        casesLifetime: company?.cases_lifetime ?? firmCases.length,
        cases30d: company?.cases_30d ?? 0,
        recentCases: firmCases.slice(0, 3).map((c) => c.case_name ?? "Case"),
      },
      readaiCalls: matchedReadAi,
      emails: emailList,
      otherTouches: otherTouches.slice(0, 10),
      openTasks,
      links: {
        hubspotDealUrl: call.dealId ? `https://app.hubspot.com/contacts/${portalId}/record/0-3/${call.dealId}` : null,
        hubspotCompanyUrl: call.companyId ? `https://app.hubspot.com/contacts/${portalId}/record/0-2/${call.companyId}` : null,
        dashboardFirmUrl: call.companyId ? `${DASHBOARD_BASE}/firms/${call.companyId}` : null,
        lastReadAiUrl: matchedReadAi[0]?.reportUrl ?? null,
      },
    };
  });

  return mapWithConcurrency(dossiers, 4, async (dossier) => {
    const { briefing, usedFallback } = await synthesizeWithClaude(dossier);
    return { dossier, briefing, usedFallback };
  });
}

export async function runCallPrep(opts: CallPrepOptions = {}): Promise<CallPrepResult> {
  const sb = supabaseService();
  const now = new Date();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);

  // Schedule & idempotency guard (skipped on dryRun, force, or explicit ?date=).
  const { data: settingRow } = await sb.from("settings").select("value").eq("key", SETTING_KEY).maybeSingle();
  const lastSentDay = typeof settingRow?.value === "string" ? settingRow.value : null;

  let day = opts.date?.trim() || pacificDateParts(now).day;
  if (!dryRun && !force && !opts.date) {
    const decision = shouldRunScheduledPrep(now, lastSentDay);
    day = decision.day;
    if (!decision.run) {
      return {
        skipped: decision.reason,
        day,
        dryRun,
        scheduled: { calendly: 0, hubspot: 0, unique: 0 },
        briefed: 0,
        fallbacks: 0,
        delivery: {
          botConfigured: Boolean(env.slackBotToken()),
          dms: [],
          channel: { sent: false, target: null, messages: 0 },
        },
      };
    }
  }

  const { startIso, endIso, startMs, endMs } = pacificDayBounds(day);

  const owners = await selectAll<OwnerRow>("crm_owners", "owner_id, email, first_name, last_name", "owner_id");
  const ownersById = new Map(owners.map((o) => [o.owner_id, o]));

  const [calCalls, hsCalls, crm] = await Promise.all([
    fetchCalendlyCallsForDay(startIso, endIso),
    fetchHubSpotMeetingsForDay(startMs, endMs, ownersById),
    loadCrmLookup(ownersById),
  ]);

  const uniqueCalls = enrichAndDedupeCalls(calCalls, hsCalls, crm);

  const scheduledEntityKeys = new Set<string>();
  for (const call of uniqueCalls) {
    if (call.dealId) scheduledEntityKeys.add(`deal:${call.dealId}`);
    if (call.companyId) scheduledEntityKeys.add(`co:${call.companyId}`);
    for (const cid of call.contactIds) scheduledEntityKeys.add(`ct:${cid}`);
  }

  const [prepared, missedReport] = await Promise.all([
    uniqueCalls.length ? hydrateAndSynthesizeCalls(uniqueCalls, now, startMs, crm) : Promise.resolve([] as PreparedCall[]),
    collectMissedOpportunities({ now, scheduledEntityKeys }).catch((e): MissedOpportunitiesReport => {
      console.error("call-prep missed opportunities error:", e instanceof Error ? e.message : e);
      return {
        generatedAt: now.toISOString(),
        total: 0,
        counts: { unanswered_email: 0, no_show_unfollowed: 0, cold_lead: 0, needs_attention: 0 },
        items: [],
      };
    }),
  ]);

  if (!uniqueCalls.length && missedReport.total === 0) {
    if (!dryRun) {
      await must("settings call_prep_last_sent_day", sb.from("settings").upsert(
        { key: SETTING_KEY, value: day, updated_at: now.toISOString() },
        { onConflict: "key" },
      ));
    }
    return {
      day,
      dryRun,
      scheduled: { calendly: calCalls.length, hubspot: hsCalls.length, unique: 0 },
      briefed: 0,
      fallbacks: 0,
      missedOpportunities: { total: 0, counts: missedReport.counts, topItems: [] },
      delivery: {
        botConfigured: Boolean(env.slackBotToken()),
        dms: [],
        channel: { sent: false, target: null, messages: 0, note: "No scheduled calls or missed opportunities today" },
      },
      ...(dryRun ? { preview: { calls: [], teamDigest: [], repDms: [] } } : {}),
    };
  }

  const repGroups = groupCallsByRep(prepared);
  const missedByRep = groupMissedByRep(missedReport);
  const teamDigest = formatTeamDigestMessages(day, prepared, missedReport);

  // Build DM payloads for every rep who has calls today OR has missed opportunities to work.
  const ownerNameByEmail = new Map<string, string>();
  for (const o of owners) {
    const em = normEmail(o.email);
    if (em) ownerNameByEmail.set(em, ownerDisplayName(o) ?? em);
  }
  const repDmTargets: { email: string; name: string; calls: number; missed: number; messages: SlackMessagePayload[] }[] = [];
  const coveredRepEmails = new Set<string>();
  for (const rep of repGroups) {
    const repMissed = missedByRep.get(rep.email) ?? [];
    coveredRepEmails.add(rep.email);
    repDmTargets.push({
      email: rep.email,
      name: rep.name,
      calls: rep.calls.length,
      missed: repMissed.length,
      messages: formatRepPrepMessages(day, rep, repMissed),
    });
  }
  for (const [email, repMissed] of missedByRep) {
    if (coveredRepEmails.has(email) || !repMissed.length || !email.endsWith("@silentwitness.ai")) continue;
    const name = ownerNameByEmail.get(email) ?? repMissed[0]?.ownerName ?? email;
    repDmTargets.push({
      email,
      name,
      calls: 0,
      missed: repMissed.length,
      messages: formatStandaloneMissedDm(formatDayLabel(day), name, repMissed),
    });
  }
  const repDms = repDmTargets.map((r) => ({ email: r.email, name: r.name, messages: r.messages }));

  const botConfigured = Boolean(env.slackBotToken());
  const delivery: CallPrepResult["delivery"] = {
    botConfigured,
    dms: [],
    channel: { sent: false, target: null, messages: 0 },
  };

  if (!dryRun) {
    // 1. DM each rep individually (requires SLACK_BOT_TOKEN).
    if (!opts.channelOnly) {
      if (!botConfigured) {
        for (const r of repDmTargets) {
          delivery.dms.push({
            rep: r.name,
            email: r.email,
            calls: r.calls,
            missed: r.missed,
            sent: false,
            note: "SLACK_BOT_TOKEN not set",
          });
        }
      } else {
        for (const r of repDmTargets) {
          try {
            const slackUser = await lookupSlackUserByEmail(r.email);
            if (!slackUser) {
              delivery.dms.push({ rep: r.name, email: r.email, calls: r.calls, missed: r.missed, sent: false, note: "Slack user not found for email" });
              continue;
            }
            const dmChannel = await openDmChannel(slackUser.id);
            await postBotMessages(dmChannel, r.messages);
            delivery.dms.push({ rep: r.name, email: r.email, calls: r.calls, missed: r.missed, sent: true });
          } catch (e) {
            delivery.dms.push({
              rep: r.name,
              email: r.email,
              calls: r.calls,
              missed: r.missed,
              sent: false,
              note: e instanceof Error ? e.message : String(e),
            });
          }
        }
      }
    }

    // 2. Post combined team report to Slack channel.
    if (!opts.dmOnly) {
      const channelId = env.slackCallPrepChannelId();
      const webhookUrl = env.slackCallPrepWebhookUrl();
      if (botConfigured && channelId) {
        const res = await postBotMessages(channelId, teamDigest);
        delivery.channel = { sent: true, target: `bot:${channelId}`, messages: res.sent };
      } else if (webhookUrl) {
        const res = await postWebhookMessages(webhookUrl, teamDigest);
        delivery.channel = { sent: true, target: "webhook", messages: res.sent };
      } else {
        delivery.channel = { sent: false, target: null, messages: 0, note: "No SLACK_CALL_PREP_CHANNEL_ID or webhook configured" };
      }
    }

    // Record idempotency day once at least one message went out.
    const anySent = delivery.channel.sent || delivery.dms.some((d) => d.sent);
    if (anySent && !opts.date) {
      await must("settings call_prep_last_sent_day", sb.from("settings").upsert(
        { key: SETTING_KEY, value: day, updated_at: now.toISOString() },
        { onConflict: "key" },
      ));
    }
  }

  return {
    day,
    dryRun,
    scheduled: { calendly: calCalls.length, hubspot: hsCalls.length, unique: uniqueCalls.length },
    briefed: prepared.length,
    fallbacks: prepared.filter((p) => p.usedFallback).length,
    missedOpportunities: {
      total: missedReport.total,
      counts: missedReport.counts,
      topItems: missedReport.items.slice(0, 15).map((i) => ({
        category: i.category,
        firmOrName: i.firmOrName,
        contactName: i.contactName,
        ownerName: i.ownerName,
        ownerEmail: i.ownerEmail,
        waitingLabel: i.waitingLabel,
        summary: i.summary,
        recommendedAction: i.recommendedAction,
        hubspotUrl: i.hubspotUrl,
      })),
    },
    delivery,
    ...(dryRun
      ? {
        preview: {
          calls: prepared.map((p) => ({
            startTime: p.dossier.call.startTime,
            title: p.dossier.call.title,
            firm: p.dossier.firmName,
            hosts: p.dossier.call.hostEmails,
            invitees: p.dossier.call.invitees.map((i) => i.name ?? i.email ?? "Unknown"),
            usedFallback: p.usedFallback,
            briefing: p.briefing,
          })),
          teamDigest,
          repDms,
        },
      }
      : {}),
  };
}

// ---------------------------------------------------------------------------
// 1-hour-before-call per-rep Slack DM reminders
// ---------------------------------------------------------------------------
export interface OneHourReminderOptions {
  dryRun?: boolean;
  force?: boolean;
  windowMin?: number;
  windowMax?: number;
  now?: Date;
}

export interface OneHourReminderResult {
  checkedAt: string;
  dryRun: boolean;
  windowMinutes: { min: number; max: number };
  checkedCalls: number;
  dueCalls: number;
  briefed: number;
  fallbacks: number;
  sent: number;
  dms: {
    callTitle: string;
    startTime: string;
    firm: string | null;
    rep: string;
    email: string;
    minutesUntil: number;
    sent: boolean;
    note?: string;
  }[];
}

/** Runs every 5 minutes via `/api/cron/call-prep-reminders`.
 *
 * Checks Calendly active bookings + HubSpot scheduled meetings starting in
 * `[windowMin, windowMax]` minutes (default 15..70 min -> fires right around
 * 1 hour before each call, and still catches late same-day bookings). Fast-exits
 * in <300ms when no un-reminded calls are in the window. Idempotent per
 * `(callSlot, repEmail)` in `settings.call_prep_reminded_calls`. */
export async function runOneHourCallReminders(
  opts: OneHourReminderOptions = {},
): Promise<OneHourReminderResult> {
  const sb = supabaseService();
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);
  const windowMin = opts.windowMin ?? REMINDER_MIN_MINUTES;
  const windowMax = opts.windowMax ?? REMINDER_MAX_MINUTES;

  const startMs = nowMs + windowMin * 60_000;
  const endMs = nowMs + windowMax * 60_000;
  const startIso = new Date(startMs).toISOString();
  const endIso = new Date(endMs).toISOString();

  // Fast pre-check: read owners + upcoming events in this narrow window only.
  const owners = await selectAll<OwnerRow>("crm_owners", "owner_id, email, first_name, last_name", "owner_id");
  const ownersById = new Map(owners.map((o) => [o.owner_id, o]));

  const [calCalls, hsCalls] = await Promise.all([
    fetchCalendlyCallsForDay(startIso, endIso),
    fetchHubSpotMeetingsForDay(startMs, endMs, ownersById),
  ]);

  if (!calCalls.length && !hsCalls.length) {
    return {
      checkedAt: now.toISOString(),
      dryRun,
      windowMinutes: { min: windowMin, max: windowMax },
      checkedCalls: 0,
      dueCalls: 0,
      briefed: 0,
      fallbacks: 0,
      sent: 0,
      dms: [],
    };
  }

  // Load CRM lookup + previously sent reminder keys.
  const [crm, settingRes] = await Promise.all([
    loadCrmLookup(ownersById),
    sb.from("settings").select("value").eq("key", REMINDED_SETTING_KEY).maybeSingle(),
  ]);

  const rawReminded = (settingRes.data?.value && typeof settingRes.data.value === "object")
    ? (settingRes.data.value as Record<string, string>)
    : {};
  const reminded = pruneRemindedMap(rawReminded, nowMs, 7);

  const uniqueCalls = filterCallsDueForReminder(
    enrichAndDedupeCalls(calCalls, hsCalls, crm),
    nowMs,
    windowMin,
    windowMax,
  );

  // Determine which reps belong to each call BEFORE spending Claude tokens,
  // so already-reminded calls are skipped cleanly.
  const targetRepsForCall = (call: ScheduledCall): { email: string; name: string }[] => {
    const out: { email: string; name: string }[] = [];
    const seen = new Set<string>();
    const add = (email: string | null | undefined, name: string | null | undefined) => {
      const em = (email ?? "").trim().toLowerCase();
      if (!em || seen.has(em)) return;
      seen.add(em);
      const fallback = em.split("@")[0].replace(/[._-]+/g, " ");
      const nice = (name ?? "").trim() || fallback.charAt(0).toUpperCase() + fallback.slice(1);
      out.push({ email: em, name: nice });
    };
    call.hostEmails.forEach((em, idx) => add(em, call.hostNames[idx]));
    if (!out.length && call.dealId) {
      const deal = crm.dealById.get(call.dealId);
      const owner = deal?.owner_id ? crm.ownersById.get(deal.owner_id) : undefined;
      if (owner?.email) add(owner.email, ownerDisplayName(owner));
    }
    return out;
  };

  const dueCalls = uniqueCalls.filter((call) => {
    const reps = targetRepsForCall(call);
    if (!reps.length) return false;
    if (force) return true;
    return reps.some((r) => !reminded[repReminderKey(call, r.email)]);
  });

  if (!dueCalls.length) {
    return {
      checkedAt: now.toISOString(),
      dryRun,
      windowMinutes: { min: windowMin, max: windowMax },
      checkedCalls: uniqueCalls.length,
      dueCalls: 0,
      briefed: 0,
      fallbacks: 0,
      sent: 0,
      dms: [],
    };
  }

  const prepared = await hydrateAndSynthesizeCalls(dueCalls, now, nowMs, crm);
  const botConfigured = Boolean(env.slackBotToken());
  const dms: OneHourReminderResult["dms"] = [];
  let updatedReminded = false;

  for (const pc of prepared) {
    const call = pc.dossier.call;
    const minutesUntil = Math.max(1, Math.round((Date.parse(call.startTime) - nowMs) / 60_000));
    const reps = targetRepsForCall(call);

    for (const rep of reps) {
      const key = repReminderKey(call, rep.email);
      if (!force && reminded[key]) continue;

      if (dryRun) {
        dms.push({
          callTitle: call.title,
          startTime: call.startTime,
          firm: pc.dossier.firmName,
          rep: rep.name,
          email: rep.email,
          minutesUntil,
          sent: false,
          note: "dryRun",
        });
        continue;
      }

      if (!botConfigured) {
        dms.push({
          callTitle: call.title,
          startTime: call.startTime,
          firm: pc.dossier.firmName,
          rep: rep.name,
          email: rep.email,
          minutesUntil,
          sent: false,
          note: "SLACK_BOT_TOKEN not set",
        });
        continue;
      }

      try {
        const slackUser = await lookupSlackUserByEmail(rep.email);
        if (!slackUser) {
          dms.push({
            callTitle: call.title,
            startTime: call.startTime,
            firm: pc.dossier.firmName,
            rep: rep.name,
            email: rep.email,
            minutesUntil,
            sent: false,
            note: "Slack user not found for email",
          });
          continue;
        }
        const dmChannel = await openDmChannel(slackUser.id);
        const payloads = formatOneHourReminderMessages(pc, rep.name, minutesUntil);
        await postBotMessages(dmChannel, payloads);
        reminded[key] = now.toISOString();
        updatedReminded = true;
        dms.push({
          callTitle: call.title,
          startTime: call.startTime,
          firm: pc.dossier.firmName,
          rep: rep.name,
          email: rep.email,
          minutesUntil,
          sent: true,
        });
      } catch (e) {
        dms.push({
          callTitle: call.title,
          startTime: call.startTime,
          firm: pc.dossier.firmName,
          rep: rep.name,
          email: rep.email,
          minutesUntil,
          sent: false,
          note: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  if (!dryRun && updatedReminded) {
    await must("settings call_prep_reminded_calls", sb.from("settings").upsert(
      { key: REMINDED_SETTING_KEY, value: reminded, updated_at: now.toISOString() },
      { onConflict: "key" },
    ));
  }

  return {
    checkedAt: now.toISOString(),
    dryRun,
    windowMinutes: { min: windowMin, max: windowMax },
    checkedCalls: uniqueCalls.length,
    dueCalls: dueCalls.length,
    briefed: prepared.length,
    fallbacks: prepared.filter((p) => p.usedFallback).length,
    sent: dms.filter((d) => d.sent).length,
    dms,
  };
}
