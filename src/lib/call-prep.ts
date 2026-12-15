/** Pure planning, prompt synthesis, and Slack Block Kit formatting for the
 * Daily Call Preparation bot.
 *
 * Kept pure (no network / DB calls) so every date-bound, DST rule, call
 * deduplication edge case, rep grouping, JSON parse fallback, and Slack block
 * layout is unit-tested in `tests/call-prep.test.ts`. */
import { z } from "zod";
import type { SlackBlock, SlackMessagePayload } from "@/lib/slack/client";
import {
  FirmIntelSchema,
  fallbackFirmIntel,
  formatFirmIntelSlackMrkdwn,
  type FirmContactHint,
  type FirmIntel,
} from "@/lib/firm-intel";
import {
  formatMissedOpportunitiesBlocks,
  type MissedOpportunitiesReport,
  type MissedOpportunity,
} from "@/lib/missed-opportunities";
export type { FirmIntel };

export const PREP_TIMEZONE = "America/Los_Angeles";
export const PREP_TARGET_HOUR_PT = 7;
export const REMINDER_MIN_MINUTES = 15;
export const REMINDER_MAX_MINUTES = 70;

// ---------------------------------------------------------------------------
// Timezone & DST helpers (America/Los_Angeles)
// ---------------------------------------------------------------------------
export interface PacificParts {
  day: string;      // YYYY-MM-DD
  year: number;
  month: number;
  date: number;
  hour: number;     // 0..23
  minute: number;   // 0..59
  weekday: string;  // Mon, Tue, ..., Sun
  isWeekday: boolean;
}

export function pacificDateParts(now: Date): PacificParts {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: PREP_TIMEZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const map = new Map<string, string>();
  for (const p of fmt.formatToParts(now)) map.set(p.type, p.value);
  const year = Number(map.get("year"));
  const month = Number(map.get("month"));
  const date = Number(map.get("day"));
  const rawHour = Number(map.get("hour"));
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get("minute"));
  const weekday = map.get("weekday") ?? "Mon";
  const day = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(date).padStart(2, "0")}`;
  return {
    day, year, month, date, hour, minute, weekday,
    isWeekday: weekday !== "Sat" && weekday !== "Sun",
  };
}

/** Exact UTC `[startIso, endIso)` interval covering local midnight..next midnight
 * in `America/Los_Angeles` for `YYYY-MM-DD` (handles PST -08:00 and PDT -07:00
 * including spring-forward / fall-back days). */
export function pacificDayBounds(day: string): { startIso: string; endIso: string; startMs: number; endMs: number } {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`Invalid date (expected YYYY-MM-DD): ${day}`);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);

  const midnightUtcFor = (yy: number, mm: number, dd: number): number => {
    // Try UTC+8 (PST) and UTC+7 (PDT) guesses; verify via Intl parts.
    for (const offsetHours of [8, 7]) {
      const candidate = Date.UTC(yy, mm - 1, dd, offsetHours, 0, 0, 0);
      const p = pacificDateParts(new Date(candidate));
      if (p.year === yy && p.month === mm && p.date === dd && p.hour === 0 && p.minute === 0) {
        return candidate;
      }
    }
    return Date.UTC(yy, mm - 1, dd, 8, 0, 0, 0);
  };

  const nextDate = new Date(Date.UTC(y, mo - 1, d + 1));
  const startMs = midnightUtcFor(y, mo, d);
  const endMs = midnightUtcFor(nextDate.getUTCFullYear(), nextDate.getUTCMonth() + 1, nextDate.getUTCDate());
  return {
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startMs,
    endMs,
  };
}

/** Decide whether the scheduled Vercel cron (`30 14,15 * * 1-5`) should fire
 * right now. Fires strictly during the 7:xx AM PT window on weekdays and at
 * most once per PT calendar day (handles PST & PDT automatically). */
export function shouldRunScheduledPrep(
  now: Date,
  lastSentDay: string | null | undefined,
): { run: boolean; day: string; reason: string } {
  const pt = pacificDateParts(now);
  if (!pt.isWeekday) return { run: false, day: pt.day, reason: `weekend (${pt.weekday})` };
  if (lastSentDay === pt.day) return { run: false, day: pt.day, reason: `already sent for ${pt.day}` };
  if (pt.hour !== PREP_TARGET_HOUR_PT) {
    return { run: false, day: pt.day, reason: `outside 7 AM PT window (currently ${String(pt.hour).padStart(2, "0")}:${String(pt.minute).padStart(2, "0")} PT)` };
  }
  return { run: true, day: pt.day, reason: "7 AM PT weekday window" };
}

export function formatTimePt(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return "TBD";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: PREP_TIMEZONE,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZoneName: "short",
  }).format(new Date(ms));
}

export function formatDayLabel(day: string): string {
  const { startMs } = pacificDayBounds(day);
  // Noon PT avoids any midnight edge when formatting the calendar day.
  return new Intl.DateTimeFormat("en-US", {
    timeZone: PREP_TIMEZONE,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(new Date(startMs + 12 * 3600_000));
}

// ---------------------------------------------------------------------------
// Scheduled call model & deduplication
// ---------------------------------------------------------------------------
export interface ScheduledCall {
  id: string;
  source: "calendly" | "hubspot";
  title: string;
  startTime: string;
  endTime: string | null;
  joinUrl: string | null;
  /** Silent Witness rep emails hosting/owning this call. */
  hostEmails: string[];
  hostNames: string[];
  /** External attendee(s) we are calling. */
  invitees: { name: string | null; email: string | null; phone: string | null }[];
  /** Q&A answers from Calendly booking form, or HubSpot meeting description. */
  bookingNotes: string[];
  /** Resolved CRM IDs (may be enriched during hydration). */
  contactIds: string[];
  companyId: string | null;
  dealId: string | null;
  hubspotOwnerId: string | null;
}

const normStr = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

/** Merge Calendly bookings and HubSpot meetings for the day without duplicating
 * a Calendly demo that HubSpot's integration also wrote as a meeting. Calendly
 * wins as the primary record (richer Q&A & join link); HubSpot enriches any
 * missing CRM IDs, hosts, or meeting notes. */
export function dedupeScheduledCalls(calls: ScheduledCall[]): ScheduledCall[] {
  const calendly = calls
    .filter((c) => c.source === "calendly")
    .map((c) => ({ ...c, hostEmails: [...c.hostEmails], hostNames: [...c.hostNames], invitees: [...c.invitees], bookingNotes: [...c.bookingNotes], contactIds: [...c.contactIds] }));
  const hubspot = calls.filter((c) => c.source === "hubspot");
  const kept: ScheduledCall[] = [...calendly];

  const FIFTEEN_MIN = 15 * 60_000;

  for (const hs of hubspot) {
    const hsMs = Date.parse(hs.startTime);
    const hsEmails = new Set(hs.invitees.map((i) => i.email?.toLowerCase()).filter(Boolean) as string[]);
    const hsContacts = new Set(hs.contactIds);
    const hsTitle = normStr(hs.title);

    const match = kept.find((existing) => {
      const exMs = Date.parse(existing.startTime);
      if (Number.isFinite(hsMs) && Number.isFinite(exMs) && Math.abs(hsMs - exMs) > FIFTEEN_MIN) {
        return false;
      }
      if (hs.dealId && existing.dealId && hs.dealId === existing.dealId) return true;
      if (hs.companyId && existing.companyId && hs.companyId === existing.companyId) return true;
      for (const cid of hsContacts) if (existing.contactIds.includes(cid)) return true;
      for (const em of hsEmails) {
        if (existing.invitees.some((i) => i.email?.toLowerCase() === em)) return true;
      }
      // Fallback: same time slot + invitee name appears in HubSpot meeting title
      if (hsTitle && existing.invitees.some((i) => {
        const n = normStr(i.name);
        return n.length >= 4 && hsTitle.includes(n);
      })) {
        return true;
      }
      return false;
    });

    if (match) {
      if (!match.companyId && hs.companyId) match.companyId = hs.companyId;
      if (!match.dealId && hs.dealId) match.dealId = hs.dealId;
      if (!match.joinUrl && hs.joinUrl) match.joinUrl = hs.joinUrl;
      for (const cid of hs.contactIds) if (!match.contactIds.includes(cid)) match.contactIds.push(cid);
      hs.hostEmails.forEach((em, idx) => {
        if (!match.hostEmails.includes(em)) {
          match.hostEmails.push(em);
          match.hostNames.push(hs.hostNames[idx] ?? em);
        }
      });
      for (const note of hs.bookingNotes) {
        if (note && !match.bookingNotes.includes(note)) match.bookingNotes.push(note);
      }
    } else {
      kept.push({ ...hs });
    }
  }

  return kept.sort((a, b) => Date.parse(a.startTime) - Date.parse(b.startTime));
}

// ---------------------------------------------------------------------------
// Hydrated dossier & Claude briefing types
// ---------------------------------------------------------------------------
export interface CallDossier {
  call: ScheduledCall;
  firmName: string | null;
  firmDomain: string | null;
  firmLocation?: string | null;
  firmEmployees?: number | null;
  firmSegment: string | null;
  firmContacts?: FirmContactHint[];
  cms: string | null;
  caseVolumeTier: string | null;
  estMonthlyCases: string | null;
  intakeSummary: string | null;
  dealName: string | null;
  dealStage: string | null;
  dealOwnerEmail: string | null;
  dealOwnerName: string | null;
  previousDemoOutcome: string | null;
  metaAd: string | null;
  metaAnswers: Record<string, string>;
  customerStatus: {
    isCustomer: boolean;
    planName: string | null;
    planStatus: string | null;
    renewsAt: string | null;
    casesLifetime: number;
    cases30d: number;
    recentCases: string[];
  };
  readaiCalls: {
    date: string;
    title: string | null;
    summary: string | null;
    priceConcerns: string | null;
    nextStep: string | null;
    actionItems: string[];
    keyQuestions: string[];
    reportUrl: string | null;
  }[];
  emails: {
    date: string;
    direction: string;
    subject: string | null;
    snippet: string;
  }[];
  otherTouches: {
    date: string;
    channel: string;
    snippet: string;
  }[];
  openTasks: {
    dueDate: string | null;
    overdue: boolean;
    subject: string;
    body: string | null;
  }[];
  links: {
    hubspotDealUrl: string | null;
    hubspotCompanyUrl: string | null;
    dashboardFirmUrl: string | null;
    lastReadAiUrl: string | null;
  };
}

export const CallBriefingSchema = z.object({
  headline: z.string().min(1),
  firmIntel: FirmIntelSchema.default({
    whoTheyAre: null,
    location: null,
    practiceType: null,
    sizeBand: "unknown",
    sizeDetail: null,
    caseManagers: [],
  }),
  previousConversations: z.array(z.string()).default([]),
  emailExchanges: z.array(z.string()).default([]),
  objections: z.array(z.string()).default([]),
  outstandingFollowUps: z.array(z.string()).default([]),
  talkingPoints: z.array(z.string()).min(1),
});
export type CallBriefing = z.infer<typeof CallBriefingSchema>;

export interface PreparedCall {
  dossier: CallDossier;
  briefing: CallBriefing;
  usedFallback: boolean;
}

export const PREP_SYSTEM_PROMPT = `You prepare crisp, high-signal daily call briefings for Silent Witness sales and customer-success reps (personal-injury MVA AI case analysis — Solo $300/mo [2 cases], Boutique $500–700/mo [5 cases], Growth $1,000/mo [10 cases], $250/case transactional, $1,500 expert sign-off).

Given the CRM, Read.ai transcript, email, Quo call/SMS, Meta ad, and product-usage dossier for ONE scheduled call today — PLUS live web search — answer with ONE JSON object and nothing else:
{
  "headline": string,                // <= 140 chars: call type + firm context (e.g. "Rebooked demo (no-show Dec 8) · Medium PI firm · ~35 MVA/mo · Filevine")
  "firmIntel": {
    "whoTheyAre": string | null,     // 1-2 crisp sentences: who the firm is, positioning/reputation, and whether they are actually a PI law firm or something else
    "location": string | null,       // HQ city & state + other offices if multi-office (e.g. "Pasadena, CA (also Los Angeles)")
    "practiceType": string | null,   // Specific practice focus (e.g. "Plaintiff Personal Injury — MVA, trucking, catastrophic", "Insurance Defense", "Financial Services — not a PI firm")
    "sizeBand": "small" | "medium" | "large" | "unknown", // Total headcount (attorneys + support staff): small = 1-10, medium = 11-50, large = 51+
    "sizeDetail": string | null,     // Estimated headcount & how inferred (e.g. "~18 staff: 6 attorneys + ~12 support per team page / LinkedIn")
    "caseManagers": string[]         // Named Case Managers (or Intake / Pre-Litigation Managers / Lead Paralegals who run case management) found in HubSpot contacts, prior calls, OR live web search (team/staff page, LinkedIn), formatted "Full Name (Title)". Empty array if none found — NEVER invent names.
  },
  "previousConversations": string[], // 1–4 short bullets with dates summarizing prior Read.ai calls, Quo calls/SMS, and CRM notes; empty array if truly first live touch
  "emailExchanges": string[],        // 1–3 short bullets with dates/direction/subject/takeaway; empty array if no emails on record
  "objections": string[],            // 0–3 specific objections, price concerns, risks, or unanswered questions raised so far; empty array if none voiced
  "outstandingFollowUps": string[],  // 0–3 open/overdue tasks or promised next steps from prior calls/emails; empty array if none
  "talkingPoints": string[]          // 2–4 concrete, tailored talking points/questions for THIS specific call (reference their CMS, volume, intake workflow, firm size/practice, past objection, or product usage — never generic sales fluff)
}

Rules:
- ALWAYS research the firm via web_search (their website, About/Team/Staff/Attorneys pages, LinkedIn, legal directories) whenever who they are, location, practice type, employee headcount/size, or case managers are missing or unconfirmed in the CRM dossier.
- Infer firm size from total employee count (attorneys + support staff): Small = 1–10, Medium = 11–50, Large = 51+. Always explain the headcount basis in sizeDetail.
- NEVER invent facts, dates, quotes, objections, or staff/case-manager names not present in the dossier or web search results.
- Keep every bullet scannable for Slack (<= 160 chars per bullet).
- Highlight if this prospect previously no-showed, if they are already a paying customer / active user, if they do NOT appear to be a PI law firm, or if a specific follow-up was promised and is overdue.`;

export function buildPrepPrompt(d: CallDossier): string {
  const c = d.call;
  const who = c.invitees.map((i) => `${i.name ?? "Unknown"}${i.email ? ` <${i.email}>` : ""}${i.phone ? ` (${i.phone})` : ""}`).join("; ") || "(no invitee listed)";
  const lines: string[] = [
    `Call: ${c.title} (${formatTimePt(c.startTime)}, source: ${c.source})`,
    `Host rep(s): ${c.hostNames.join(", ") || c.hostEmails.join(", ") || d.dealOwnerName || "unassigned"}`,
    `Attendee(s): ${who}`,
    `Firm: ${d.firmName ?? "Unknown"}${d.firmDomain ? ` (${d.firmDomain})` : ""}${d.firmLocation ? ` · location: ${d.firmLocation}` : ""}${d.firmEmployees ? ` · HubSpot employees: ${d.firmEmployees}` : ""}${d.firmSegment ? ` · segment: ${d.firmSegment}` : ""}`,
    `Deal: ${d.dealName ?? "None"}${d.dealStage ? ` · stage: ${d.dealStage}` : ""}${d.previousDemoOutcome ? ` · prior demo outcome: ${d.previousDemoOutcome}` : ""}`,
  ];
  const firmFacts = [
    d.cms ? `CMS: ${d.cms}` : null,
    d.caseVolumeTier ? `Volume tier: ${d.caseVolumeTier}` : null,
    d.estMonthlyCases ? `Est MVA/mo: ${d.estMonthlyCases}` : null,
    d.intakeSummary ? `Intake: ${d.intakeSummary}` : null,
    d.metaAd ? `Meta ad: ${d.metaAd}` : null,
  ].filter(Boolean);
  if (firmFacts.length) lines.push(`Firm profile: ${firmFacts.join(" | ")}`);
  if (d.firmContacts && d.firmContacts.length) {
    lines.push("Known firm contacts in CRM / past calls:");
    for (const fc of d.firmContacts.slice(0, 15)) {
      lines.push(`  - ${fc.name}${fc.title ? ` | title: ${fc.title}` : ""}${fc.role ? ` | role: ${fc.role}` : ""}${fc.email ? ` <${fc.email}>` : ""}`);
    }
  }

  if (Object.keys(d.metaAnswers).length) {
    lines.push("Meta form answers: " + Object.entries(d.metaAnswers).map(([k, v]) => `${k}=${v}`).join("; "));
  }
  if (c.bookingNotes.length) {
    lines.push("Booking Q&A / meeting notes:\n" + c.bookingNotes.map((n) => `  - ${n}`).join("\n"));
  }
  if (d.customerStatus.isCustomer) {
    lines.push(`Existing customer: plan=${d.customerStatus.planName ?? "transactional"} (${d.customerStatus.planStatus ?? "active"})${d.customerStatus.renewsAt ? ` renews ${d.customerStatus.renewsAt.slice(0, 10)}` : ""} | cases=${d.customerStatus.casesLifetime} lifetime (${d.customerStatus.cases30d} in 30d)${d.customerStatus.recentCases.length ? ` | recent: ${d.customerStatus.recentCases.join(", ")}` : ""}`);
  }
  if (d.readaiCalls.length) {
    lines.push("\nPrevious Read.ai calls (newest first):");
    for (const r of d.readaiCalls.slice(0, 4)) {
      lines.push(`  - [${r.date}] ${r.title ?? "Call"}: ${r.summary ?? "(no summary)"}`);
      if (r.priceConcerns) lines.push(`      Price/objections: ${r.priceConcerns}`);
      if (r.nextStep) lines.push(`      Agreed next step: ${r.nextStep}`);
      if (r.actionItems.length) lines.push(`      Action items: ${r.actionItems.slice(0, 4).join(" | ")}`);
      if (r.keyQuestions.length) lines.push(`      Questions asked: ${r.keyQuestions.slice(0, 3).join(" | ")}`);
    }
  }
  if (d.emails.length) {
    lines.push("\nEmail exchanges (newest first):");
    for (const e of d.emails.slice(0, 8)) {
      lines.push(`  - [${e.date}] (${e.direction}) ${e.subject ?? "(no subject)"}: ${e.snippet}`);
    }
  }
  if (d.otherTouches.length) {
    lines.push("\nRecent calls, texts & CRM notes (newest first):");
    for (const t of d.otherTouches.slice(0, 10)) {
      lines.push(`  - [${t.date}] ${t.channel}: ${t.snippet}`);
    }
  }
  if (d.openTasks.length) {
    lines.push("\nOutstanding HubSpot tasks:");
    for (const t of d.openTasks.slice(0, 6)) {
      lines.push(`  - [${t.overdue ? "OVERDUE" : "OPEN"}${t.dueDate ? ` due ${t.dueDate}` : ""}] ${t.subject}${t.body ? ` — ${t.body}` : ""}`);
    }
  }
  return lines.join("\n");
}

export function parseBriefingJson(text: string): CallBriefing {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model reply contained no JSON object");
  const parsed = JSON.parse(body.slice(start, end + 1));
  return CallBriefingSchema.parse(parsed);
}

/** Deterministic fallback when Claude is unavailable or returns invalid JSON,
 * so reps still get a clean, complete morning brief. */
export function fallbackBriefing(d: CallDossier): CallBriefing {
  const headlineParts = [
    d.dealStage ?? (d.customerStatus.isCustomer ? "Customer call" : "Scheduled call"),
    d.previousDemoOutcome === "no_show" ? "Rebooked after prior no-show" : null,
    d.cms ? `CMS: ${d.cms}` : null,
    d.caseVolumeTier ? `Vol: ${d.caseVolumeTier}` : d.estMonthlyCases ? `~${d.estMonthlyCases} MVA/mo` : null,
    d.metaAd ? `Ad: ${d.metaAd}` : null,
  ].filter(Boolean);

  const previousConversations = [
    ...d.readaiCalls.slice(0, 3).map((r) => `${r.date}: ${r.summary ?? r.title ?? "Recorded call"}`),
    ...d.otherTouches.slice(0, 3).map((t) => `${t.date} (${t.channel}): ${t.snippet.slice(0, 120)}`),
  ].slice(0, 4);

  const emailExchanges = d.emails.slice(0, 3).map(
    (e) => `${e.date} (${e.direction}): ${e.subject ?? "(no subject)"} — ${e.snippet.slice(0, 100)}`,
  );

  const objections = d.readaiCalls
    .map((r) => r.priceConcerns ? `${r.date}: ${r.priceConcerns}` : null)
    .filter(Boolean) as string[];

  const outstandingFollowUps = [
    ...d.openTasks.slice(0, 3).map((t) => `${t.overdue ? "Overdue" : "Due"}${t.dueDate ? ` ${t.dueDate}` : ""}: ${t.subject}`),
    ...d.readaiCalls.slice(0, 2).map((r) => r.nextStep ? `From ${r.date} call: ${r.nextStep}` : null).filter(Boolean) as string[],
  ].slice(0, 4);

  const talkingPoints: string[] = [];
  if (d.previousDemoOutcome === "no_show") {
    talkingPoints.push("Rebooked after an earlier no-show — confirm timing works and get straight to their live case example.");
  }
  if (d.customerStatus.isCustomer) {
    talkingPoints.push(`Active ${d.customerStatus.planName ?? "transactional"} account (${d.customerStatus.casesLifetime} lifetime cases, ${d.customerStatus.cases30d} in last 30d) — check case quality and upcoming renewal.`);
  } else {
    talkingPoints.push("Confirm monthly MVA intake volume, current case management system, and how crash photos/medical records arrive during intake.");
    talkingPoints.push("Walk through a live crash-photo analysis and align on their first test case + plan fit (Solo $300/mo vs Boutique).");
  }

  return {
    headline: headlineParts.join(" · ") || "Scheduled sales call",
    firmIntel: fallbackFirmIntel({
      firmName: d.firmName,
      firmDomain: d.firmDomain,
      firmLocation: d.firmLocation ?? null,
      firmEmployees: d.firmEmployees ?? null,
      firmSegment: d.firmSegment,
      contacts: d.firmContacts ?? [],
    }),
    previousConversations,
    emailExchanges,
    objections,
    outstandingFollowUps,
    talkingPoints,
  };
}

// ---------------------------------------------------------------------------
// Rep grouping
// ---------------------------------------------------------------------------
export interface RepCallGroup {
  email: string;
  name: string;
  calls: PreparedCall[];
}

/** Group prepared calls by each Silent Witness rep on the call. A call with
 * multiple internal attendees appears in each rep's DM list. */
export function groupCallsByRep(prepared: PreparedCall[]): RepCallGroup[] {
  const byRep = new Map<string, RepCallGroup>();
  for (const pc of prepared) {
    const hosts: { email: string; name: string }[] = [];
    const seen = new Set<string>();
    const add = (email: string | null | undefined, name: string | null | undefined) => {
      const em = (email ?? "").trim().toLowerCase();
      if (!em || seen.has(em)) return;
      seen.add(em);
      const fallbackName = em.split("@")[0].replace(/[._-]+/g, " ");
      const niceName = (name ?? "").trim() || fallbackName.charAt(0).toUpperCase() + fallbackName.slice(1);
      hosts.push({ email: em, name: niceName });
    };
    pc.dossier.call.hostEmails.forEach((em, idx) => add(em, pc.dossier.call.hostNames[idx]));
    if (!hosts.length && pc.dossier.dealOwnerEmail) {
      add(pc.dossier.dealOwnerEmail, pc.dossier.dealOwnerName);
    }
    for (const h of hosts) {
      const g = byRep.get(h.email) ?? { email: h.email, name: h.name, calls: [] };
      g.calls.push(pc);
      byRep.set(h.email, g);
    }
  }
  return [...byRep.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// Slack Block Kit formatting
// ---------------------------------------------------------------------------
function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function bulletList(items: string[], emptyText: string): string {
  if (!items.length) return `_${emptyText}_`;
  return items.map((x) => `• ${esc(x)}`).join("\n");
}

function callBlocks(pc: PreparedCall, showHosts: boolean): SlackBlock[] {
  const { dossier: d, briefing: b } = pc;
  const time = formatTimePt(d.call.startTime);
  const primaryInvitee = d.call.invitees[0];
  const firmOrName = d.firmName ?? primaryInvitee?.name ?? d.call.title;
  const attendeeLine = d.call.invitees
    .map((i) => `${i.name ?? ""}${i.email ? ` (${i.email})` : ""}${i.phone ? ` · ${i.phone}` : ""}`.trim())
    .filter(Boolean)
    .join(", ");
  const hostTag = showHosts
    ? ` · Rep: ${d.call.hostNames.join(", ") || d.dealOwnerName || d.call.hostEmails.join(", ") || "Unassigned"}`
    : "";

  const links: string[] = [];
  if (d.call.joinUrl) links.push(`<${d.call.joinUrl}|Join call>`);
  if (d.links.hubspotDealUrl) links.push(`<${d.links.hubspotDealUrl}|HubSpot deal>`);
  else if (d.links.hubspotCompanyUrl) links.push(`<${d.links.hubspotCompanyUrl}|HubSpot firm>`);
  if (d.links.dashboardFirmUrl) links.push(`<${d.links.dashboardFirmUrl}|Dashboard>`);
  if (d.links.lastReadAiUrl) links.push(`<${d.links.lastReadAiUrl}|Last Read.ai>`);

  const headerMrkdwn = [
    `*${esc(time)} — ${esc(firmOrName)}*${esc(hostTag)}`,
    attendeeLine ? `With: ${esc(attendeeLine)}` : null,
    `_${esc(b.headline)}_`,
  ].filter(Boolean).join("\n");

  const firmIntelMrkdwn = formatFirmIntelSlackMrkdwn(b.firmIntel);

  const section1 = [
    `*Previous conversations*\n${bulletList(b.previousConversations, "No prior calls or notes on record.")}`,
    `*Email exchanges*\n${bulletList(b.emailExchanges, "No email exchanges on record.")}`,
  ].join("\n\n");

  const section2 = [
    `*Objections & risks*\n${bulletList(b.objections, "None voiced yet.")}`,
    `*Outstanding follow-ups*\n${bulletList(b.outstandingFollowUps, "None open.")}`,
    `*Talking points*\n${bulletList(b.talkingPoints, "Confirm intake workflow and align on first test case.")}`,
  ].join("\n\n");

  const blocks: SlackBlock[] = [
    { type: "divider" },
    { type: "section", text: { type: "mrkdwn", text: headerMrkdwn.slice(0, 2900) } },
    { type: "section", text: { type: "mrkdwn", text: firmIntelMrkdwn.slice(0, 2900) } },
    { type: "section", text: { type: "mrkdwn", text: section1.slice(0, 2900) } },
    { type: "section", text: { type: "mrkdwn", text: section2.slice(0, 2900) } },
  ];
  if (links.length) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: links.join("  ·  ") }],
    });
  }
  return blocks;
}

/** Build the Slack DM message(s) for one rep's daily call prep + missed opportunities. */
export function formatRepPrepMessages(
  day: string,
  rep: RepCallGroup,
  missedItems: MissedOpportunity[] = [],
): SlackMessagePayload[] {
  const dayLabel = formatDayLabel(day);
  const count = rep.calls.length;
  const firstName = rep.name.split(/\s+/)[0] || rep.name;
  const scheduleSummary = rep.calls
    .map((pc) => `• *${esc(formatTimePt(pc.dossier.call.startTime))}* — ${esc(pc.dossier.firmName ?? pc.dossier.call.invitees[0]?.name ?? pc.dossier.call.title)}`)
    .join("\n");

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: `Daily Call Prep — ${dayLabel} (${count} ${count === 1 ? "call" : "calls"})`, emoji: true },
    },
    {
      type: "section",
      text: { type: "mrkdwn", text: `Morning ${esc(firstName)} — here's your prep for today's ${count === 1 ? "call" : `${count} calls`}:\n${scheduleSummary}` },
    },
  ];
  for (const pc of rep.calls) blocks.push(...callBlocks(pc, false));
  if (missedItems.length) {
    blocks.push(
      ...formatMissedOpportunitiesBlocks(missedItems, {
        heading: "Missed Opportunities & Follow-Up Radar",
        showOwner: false,
        maxItems: 8,
      }),
    );
  }
  const missedTag = missedItems.length ? ` + ${missedItems.length} missed opportunities` : "";
  return [{
    text: `Daily Call Prep (${dayLabel}): ${count} ${count === 1 ? "call" : "calls"}${missedTag} for ${firstName}`,
    blocks,
  }];
}

/** Build the combined team digest for the Slack channel. */
export function formatTeamDigestMessages(
  day: string,
  prepared: PreparedCall[],
  missedReport?: MissedOpportunitiesReport | null,
): SlackMessagePayload[] {
  const dayLabel = formatDayLabel(day);
  const count = prepared.length;
  const scheduleLines = prepared.map((pc) => {
    const repNames = pc.dossier.call.hostNames.join(", ") || pc.dossier.dealOwnerName || pc.dossier.call.hostEmails.join(", ") || "Unassigned";
    const firm = pc.dossier.firmName ?? pc.dossier.call.invitees[0]?.name ?? pc.dossier.call.title;
    return `• *${esc(formatTimePt(pc.dossier.call.startTime))}* — ${esc(firm)} _(${esc(repNames)})_`;
  }).join("\n");

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: count > 0
          ? `Daily Call Prep — ${dayLabel} (${count} scheduled ${count === 1 ? "call" : "calls"})`
          : `Daily Pipeline Radar — ${dayLabel}`,
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: count > 0
          ? `*Today's lineup:*\n${scheduleLines}`
          : "_No scheduled sales/CS calls on the calendar today._",
      },
    },
  ];
  for (const pc of prepared) blocks.push(...callBlocks(pc, true));
  if (missedReport && missedReport.items.length) {
    blocks.push(
      ...formatMissedOpportunitiesBlocks(missedReport.items, {
        heading: "Team Missed Opportunities & Follow-Up Radar",
        showOwner: true,
        maxItems: 10,
      }),
    );
  }
  const missedTag = missedReport?.total ? ` · ${missedReport.total} missed opportunities` : "";
  return [{
    text: `Daily Call Prep (${dayLabel}): ${count} scheduled ${count === 1 ? "call" : "calls"}${missedTag}`,
    blocks,
  }];
}

// ---------------------------------------------------------------------------
// 1-hour-before-call DM reminder helpers
// ---------------------------------------------------------------------------

/** Stable idempotency key for a scheduled call slot. Uses the 15-minute UTC
 * start bucket + sorted invitee emails (or title/host fallback) so Calendly and
 * HubSpot representations of the same call produce the exact same key, while a
 * rescheduled slot produces a new key and triggers a fresh reminder. */
export function callReminderBaseKey(call: ScheduledCall): string {
  const ms = Date.parse(call.startTime);
  const bucket = Number.isFinite(ms)
    ? new Date(Math.round(ms / (15 * 60_000)) * 15 * 60_000).toISOString().slice(0, 16)
    : call.startTime;
  const inviteeKey = call.invitees
    .map((i) => (i.email ?? "").trim().toLowerCase())
    .filter(Boolean)
    .sort()
    .join(",");
  if (inviteeKey) return `${bucket}|e:${inviteeKey}`;
  const titleKey = call.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().slice(0, 60);
  return `${bucket}|t:${titleKey || call.id}`;
}

export function repReminderKey(call: ScheduledCall, repEmail: string): string {
  return `${callReminderBaseKey(call)}::${repEmail.trim().toLowerCase()}`;
}

/** Keep only reminder entries recorded within the last `maxAgeDays` days. */
export function pruneRemindedMap(
  map: Record<string, string> | null | undefined,
  nowMs: number,
  maxAgeDays = 7,
): Record<string, string> {
  if (!map || typeof map !== "object") return {};
  const cutoff = nowMs - maxAgeDays * 86_400_000;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(map)) {
    if (typeof v !== "string") continue;
    const ts = Date.parse(v);
    if (Number.isFinite(ts) && ts >= cutoff) out[k] = v;
  }
  return out;
}

/** Filter calls starting between `windowMin` and `windowMax` minutes from `nowMs`. */
export function filterCallsDueForReminder(
  calls: ScheduledCall[],
  nowMs: number,
  windowMin = REMINDER_MIN_MINUTES,
  windowMax = REMINDER_MAX_MINUTES,
): ScheduledCall[] {
  const minMs = nowMs + windowMin * 60_000;
  const maxMs = nowMs + windowMax * 60_000;
  return calls.filter((c) => {
    const startMs = Date.parse(c.startTime);
    return Number.isFinite(startMs) && startMs >= minMs && startMs <= maxMs;
  });
}

/** Build the 1-hour-before Slack DM payload for a single call and rep. */
export function formatOneHourReminderMessages(
  pc: PreparedCall,
  repName: string,
  minutesUntil: number,
): SlackMessagePayload[] {
  const d = pc.dossier;
  const firstName = repName.split(/\s+/)[0] || repName;
  const time = formatTimePt(d.call.startTime);
  const firmOrName = d.firmName ?? d.call.invitees[0]?.name ?? d.call.title;
  const rounded = Math.max(1, Math.round(minutesUntil));
  const whenLabel = rounded >= 50 && rounded <= 70 ? "~1 hour" : `${rounded} min`;
  const headerText = `Call in ${whenLabel} — ${firmOrName}`.slice(0, 150);

  const blocks: SlackBlock[] = [
    {
      type: "header",
      text: { type: "plain_text", text: headerText, emoji: true },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Heads up ${esc(firstName)} — your *${esc(time)}* call with *${esc(firmOrName)}* starts in *${esc(whenLabel)}*. Reply in this thread if you want me to research anything else before you hop on.`,
      },
    },
    ...callBlocks(pc, false),
  ];

  return [{
    text: `Call in ${whenLabel}: ${firmOrName} at ${time}`,
    blocks,
  }];
}
