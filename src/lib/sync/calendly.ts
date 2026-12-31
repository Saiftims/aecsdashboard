/** Slim Calendly sync: stamps the real demo date (source of truth) onto deals,
 * judges whether the demo ran, and keeps no-shows / premature deals out of
 * Demo Completed in HubSpot.
 *
 * Looks at active events from the last 60 days + all upcoming, aggregates per
 * invitee email (earliest upcoming booking wins; else the most recent slot),
 * maps email -> cached contact -> deal, and updates sw_demo_date in HubSpot
 * when it changed.
 *
 * A PASSED SLOT IS NOT A DEMO. `sw_demo_completed` and `sw_demo_outcome`
 * (attended / no_show) are written on evidence only - a Read.ai recording with
 * the firm on it, a rep's Completed meeting mark, a post-demo recap email, or
 * a deal past Demo Completed - and a slot with none of that (or a Read.ai
 * empty-room recording) is flagged a no-show. Any no-show or premature
 * future-only deal sitting in Demo Completed is moved back to Demo Scheduled
 * ("Demo Booked") in HubSpot so no-shows never sit in Demo Completed (owner,
 * 2026-12-17). The rule and its history are in `lib/demo-outcome.ts`; this
 * file gathers the facts for it. This is the ONLY writer of those two
 * properties: the Python agent stopped stamping completion on 2026-11-30
 * because it cannot see Read.ai.
 *
 * It also REMOVES hiring interviews. Saif's Calendly is the interview
 * calendar for job candidates, and HubSpot's own Calendly integration turns
 * every booking on it into a contact, a meeting and a Demo Scheduled deal -
 * 13 "self-serve demos" in the week of 2026-10-26 were candidates (owner,
 * 2026-10-28: "those are interviews for candidates, exclude them and remove
 * they are not leads"; 2026-11-03: "exclude all mqls that came in via my
 * calendar ... permanently remove"). The key is the HOST, not an event type:
 * any event Saif hosts, on any event type, active OR cancelled (a candidate
 * who cancels still got a HubSpot contact), starting on/after
 * INTERVIEW_FROM. The date matters: before August 2026 Saif ran real demos
 * on the same calendar - Choate, Morrin, Peerali, Pedram and other Closed
 * Won firms booked it in May-July - and those must stay. Interview events
 * never stamp a demo date, and their invitees' contact, deals, meetings and
 * notes are deleted from HubSpot and from this cache on every run
 * (incremental sync never purges a deleted record on its own). A candidate
 * who is ALSO a worked lead - a company on the contact, or a deal past Demo
 * Scheduled - is left alone and reported for a human to look at.
 */
import {
  isEmptyRoomReadAiError,
  isPostDemoRecapSubject,
  judgeDemo,
  meetingOutcomeOf,
  planOutcomeWrite,
  type PastSlot,
  type Verdict,
} from "@/lib/demo-outcome";
import { bookingKey, bookingsToAnnounce, demoBookedMessage, pruneAnnounced, type NewBooking } from "@/lib/demo-booked";
import { CS_SESSIONS_KEY, csSessionType, isFirstSession, loadCsSessions, mergeSessions, sameSessions, type CsSession, type CsSessionType } from "@/lib/cs-sessions";
import { env } from "@/lib/env";
import { hsClearProperties, hsDelete, hsUpdateProperties } from "@/lib/hubspot/client";
import { guardStageMove } from "@/lib/hubspot/stage-history";
import { OPEN_SALES_STAGES, SALES_STAGE_LABELS, SALES_STAGES } from "@/lib/hubspot/stages";
import { loadSettings, saveSetting } from "@/lib/settings";
import { DEMO_DM_EMAIL, postToSales, sendDm } from "@/lib/slack/channels";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";

const BASE = "https://api.calendly.com";

/** Calendly HOSTS whose bookings are interviews, not demos, by user URI and
 * seat email (Calendly reports both on `event_memberships`). The Python agent
 * carries the same values in `config.INTERVIEW_HOSTS`; change both. If Saif
 * ever runs a real demo it has to be on someone else's calendar. */
export const INTERVIEW_HOSTS = new Set<string>([
  "https://api.calendly.com/users/730d7bc1-d175-4a94-adff-f41f902a7f00", // Saif Altimimi
  "saif@silentwitness.ai",
]);
/** Saif's bookings before this date were real demos (owner-confirmed by the
 * Closed Won firms on them); from here on his calendar is hiring only. */
export const INTERVIEW_FROM = "2026-08-01";
/** Event types that are interviews regardless of host (kept for the agent's
 * older key; Saif's "30 Minute Meeting"). */
export const INTERVIEW_EVENT_TYPES = new Set<string>([
  "https://api.calendly.com/event_types/7beedd22-a712-4834-b0d5-b2dbf8edc742",
]);

export function isInterviewEvent(ev: CalendlyEvent): boolean {
  if (ev.start_time < INTERVIEW_FROM) return false;
  // Saif helps run onboarding and training; those guests are customers and must
  // never be purged as candidates.
  if (csSessionType(ev)) return false;
  if (INTERVIEW_EVENT_TYPES.has(ev.event_type ?? "")) return true;
  return (ev.event_memberships ?? []).some((m) =>
    INTERVIEW_HOSTS.has(m.user ?? "") || INTERVIEW_HOSTS.has((m.user_email ?? "").toLowerCase()));
}

/** Deals a candidate may hold and still be purged: nothing a human has
 * progressed. Demo Completed or later means someone ran a demo - review. */
const PURGEABLE_STAGES = new Set<string>([
  SALES_STAGES.unqualified, SALES_STAGES.mql, SALES_STAGES.attemptingContact,
  SALES_STAGES.connected, SALES_STAGES.qualifiedCold, SALES_STAGES.demoScheduled,
  SALES_STAGES.demoNoShow,
]);

/** Stages that say the demo happened. The onboarding stages do not: someone can
 * miss a demo and still book an onboarding, and that is not attendance. */
const BEYOND_DEMO_STAGES = new Set<string>([SALES_STAGES.postDemo, SALES_STAGES.closedWon]);

/** Consumer email domains excluded from firm-domain Read.ai participant matching. */
const CONSUMER_DOMAINS = new Set<string>([
  "gmail.com", "yahoo.com", "hotmail.com", "outlook.com", "live.com", "msn.com",
  "icloud.com", "me.com", "mac.com", "aol.com", "protonmail.com", "proton.me",
  "comcast.net", "att.net", "sbcglobal.net", "verizon.net", "cox.net", "ymail.com",
]);

/** A recorded call counts for a slot if it started between this long before
 * the slot and this long after it ended - demos start early, run over, and
 * get moved to another link or to later the same day. */
const RECORDING_BEFORE_MS = 2 * 3600 * 1000;
const RECORDING_AFTER_MS = 24 * 3600 * 1000;
/** A recording matched only by the invitee's NAME in its title, or by firm
 * domain, has to start close to the slot so a colleague's unrelated call days
 * later cannot count. */
const NAME_MATCH_MS = 3600 * 1000;
const DOMAIN_MATCH_MS = 2 * 3600 * 1000;
/** A HubSpot meeting belongs to a slot when it starts within this of it. */
const MEETING_WINDOW_MS = 3 * 3600 * 1000;
/** An outbound recap email counts for a slot if sent within 72h after start. */
const RECAP_AFTER_MS = 72 * 3600 * 1000;

/** One booked slot whose start has passed, as Calendly reports it. */
export interface BookedSlot {
  start: Date;
  end: Date;
  markedNoShow: boolean;
  /** Seat emails of the hosts, lowercase. */
  hosts: string[];
}

/** `bookedAt`: when the upcoming slot was booked. */
interface Booked { name: string; nextUpcoming: Date | null; bookedAt: Date | null; lastPast: Date | null; slots: BookedSlot[] }

interface CalendlyEvent {
  uri: string;
  start_time: string;
  end_time?: string;
  created_at?: string;
  status: string;
  event_type?: string;
  name?: string;
  event_memberships?: { user?: string; user_email?: string; user_name?: string }[];
}

async function calGet<T>(path: string, params: Record<string, string>): Promise<T> {
  const token = (process.env.CALENDLY_TOKEN ?? "").trim();
  if (!token) throw new Error("CALENDLY_TOKEN not configured");
  const url = new URL(path.startsWith("http") ? path : `${BASE}${path}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (res.status === 429) {
      await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
      continue;
    }
    if (!res.ok) throw new Error(`Calendly ${url.pathname} -> ${res.status}`);
    return (await res.json()) as T;
  }
  throw new Error(`Calendly ${url.pathname} -> repeated 429`);
}

export interface ReadAiRecordingFact {
  at: number;
  title: string | null;
  dealId: string | null;
  contactIds: string[];
  emails: string[];
}

/** Everything outside Calendly that says whether a booked demo happened. */
export interface DemoEvidence {
  /** Read.ai calls the reader judged a real sales/CS call and wrote to HubSpot. */
  recordings: ReadAiRecordingFact[];
  /** Read.ai sessions skipped as empty room / internal-only / no transcript. */
  emptyRooms?: ReadAiRecordingFact[];
  /** HubSpot meetings a rep marked Completed or No show. */
  meetings: { at: number; contactId: string | null; dealId: string | null; outcome: "completed" | "no_show" }[];
  /** Active future HubSpot meetings (occurred_at > now, not canceled/no-show). */
  futureMeetings?: { at: number; contactId: string | null; dealId: string | null }[];
  /** Outbound post-demo recap emails sent to a deal/contact. */
  recapEmails?: { at: number; contactId: string | null; dealId: string | null }[];
  /** Emails with Read.ai connected: their slots are expected to be recorded. */
  recorders: Set<string>;
}

async function pagedRows<T>(label: string, page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string; details?: string | null } | null }>): Promise<T[]> {
  const PAGE = 1000;
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data } = await must(label, page(from, from + PAGE - 1));
    const rows = (data ?? []) as T[];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

export async function loadDemoEvidence(sinceIso: string, now: Date = new Date()): Promise<DemoEvidence> {
  const sb = supabaseService();
  // A recording counts for a slot up to RECORDING_BEFORE_MS ahead of it.
  const recSince = new Date(Date.parse(sinceIso) - RECORDING_BEFORE_MS).toISOString();
  const nowIso = now.toISOString();
  const [recs, skippedRecs, meets, futMeets, emails, accounts] = await Promise.all([
    // `synced` only: a `skipped` row is an empty room, an internal debrief or
    // a call with nothing said, which is exactly what a no-show leaves behind.
    pagedRows<{ title: string | null; started_at: string; hubspot_deal_id: string | null; hubspot_contact_ids: string[] | null; participants: { email?: string | null }[] | null }>(
      "readai recordings read",
      (from, to) => sb.from("readai_meetings")
        .select("title, started_at, hubspot_deal_id, hubspot_contact_ids, participants")
        .eq("status", "synced").gte("started_at", recSince)
        .order("session_id", { ascending: true }).range(from, to)),
    pagedRows<{ title: string | null; started_at: string; hubspot_deal_id: string | null; hubspot_contact_ids: string[] | null; participants: { email?: string | null }[] | null; error: string | null }>(
      "readai empty-room read",
      (from, to) => sb.from("readai_meetings")
        .select("title, started_at, hubspot_deal_id, hubspot_contact_ids, participants, error")
        .eq("status", "skipped").gte("started_at", recSince)
        .order("session_id", { ascending: true }).range(from, to)),
    pagedRows<{ occurred_at: string; contact_hubspot_id: string | null; deal_hubspot_id: string | null; outcome: string | null }>(
      "meeting outcomes read",
      (from, to) => sb.from("activities")
        .select("occurred_at, contact_hubspot_id, deal_hubspot_id, outcome")
        .eq("kind", "meeting").in("outcome", ["COMPLETED", "NO_SHOW"]).gte("occurred_at", recSince)
        .order("hubspot_id", { ascending: true }).range(from, to)),
    pagedRows<{ occurred_at: string; contact_hubspot_id: string | null; deal_hubspot_id: string | null; outcome: string | null }>(
      "future meetings read",
      (from, to) => sb.from("activities")
        .select("occurred_at, contact_hubspot_id, deal_hubspot_id, outcome")
        .eq("kind", "meeting").gt("occurred_at", nowIso)
        .order("hubspot_id", { ascending: true }).range(from, to)),
    pagedRows<{ occurred_at: string; contact_hubspot_id: string | null; deal_hubspot_id: string | null; subject: string | null; outcome: string | null }>(
      "recap emails read",
      (from, to) => sb.from("activities")
        .select("occurred_at, contact_hubspot_id, deal_hubspot_id, subject, outcome")
        .eq("kind", "email").gte("occurred_at", recSince)
        .order("hubspot_id", { ascending: true }).range(from, to)),
    must("readai accounts read", sb.from("readai_accounts").select("email")),
  ]);

  const toRec = (r: { title: string | null; started_at: string; hubspot_deal_id: string | null; hubspot_contact_ids: string[] | null; participants: { email?: string | null }[] | null }): ReadAiRecordingFact => ({
    at: Date.parse(r.started_at),
    title: r.title,
    dealId: r.hubspot_deal_id,
    contactIds: r.hubspot_contact_ids ?? [],
    emails: (r.participants ?? []).map((p) => (p.email ?? "").trim().toLowerCase()).filter(Boolean),
  });

  const cancelledOutcome = (raw: string | null) => {
    const v = (raw ?? "").trim().toUpperCase();
    return v === "CANCELED" || v === "CANCELLED" || v === "NO_SHOW" || v === "COMPLETED";
  };

  return {
    recordings: recs.map(toRec),
    emptyRooms: skippedRecs.filter((r) => isEmptyRoomReadAiError(r.error)).map(toRec),
    meetings: meets.flatMap((m) => {
      const outcome = meetingOutcomeOf(m.outcome);
      return outcome && (m.contact_hubspot_id || m.deal_hubspot_id)
        ? [{ at: Date.parse(m.occurred_at), contactId: m.contact_hubspot_id, dealId: m.deal_hubspot_id, outcome }]
        : [];
    }),
    futureMeetings: futMeets
      .filter((m) => !cancelledOutcome(m.outcome) && (m.contact_hubspot_id || m.deal_hubspot_id))
      .map((m) => ({ at: Date.parse(m.occurred_at), contactId: m.contact_hubspot_id, dealId: m.deal_hubspot_id })),
    recapEmails: emails
      .filter((e) => (e.outcome ?? "").toUpperCase() !== "INCOMING_EMAIL" && isPostDemoRecapSubject(e.subject) && (e.contact_hubspot_id || e.deal_hubspot_id))
      .map((e) => ({ at: Date.parse(e.occurred_at), contactId: e.contact_hubspot_id, dealId: e.deal_hubspot_id })),
    recorders: new Set(((accounts.data ?? []) as { email: string }[]).map((a) => a.email.trim().toLowerCase())),
  };
}

function firmDomainOf(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  const dom = email.slice(at + 1).trim().toLowerCase();
  if (!dom || CONSUMER_DOMAINS.has(dom) || dom === "silentwitness.ai") return null;
  return dom;
}

/** A booked slot plus what the evidence says about it, for one invitee. */
export function slotFacts(
  ev: DemoEvidence, slot: BookedSlot,
  who: { email: string; name: string; contactId: string; dealIds: string[] },
): PastSlot {
  const from = slot.start.getTime() - RECORDING_BEFORE_MS;
  const to = slot.end.getTime() + RECORDING_AFTER_MS;
  // Someone who books on one address and is known to HubSpot on another has
  // two contacts and two deals, and the reader files the call on the other
  // pair (Chuck McMillan, 11 Nov 2026: booked as a bare "Chuck McMillan" deal,
  // recorded under Quantum Alliance). The calendar title - "<invitee> and
  // <host>" - still names him, so a call carrying the invitee's name that
  // started within the hour either side of the slot is this demo.
  const name = normName(who.name);
  const firmDom = firmDomainOf(who.email);
  const titled = (r: ReadAiRecordingFact) => name.length >= 4 &&
    Math.abs(r.at - slot.start.getTime()) <= NAME_MATCH_MS && ` ${normName(r.title)} `.includes(` ${name} `);
  const sameFirmAroundSlot = (r: ReadAiRecordingFact) => !!firmDom &&
    Math.abs(r.at - slot.start.getTime()) <= DOMAIN_MATCH_MS &&
    r.emails.some((em) => em.endsWith(`@${firmDom}`));

  const recorded = ev.recordings.some((r) => r.at >= from && r.at <= to &&
    ((r.dealId !== null && who.dealIds.includes(r.dealId)) || r.contactIds.includes(who.contactId) ||
      r.emails.includes(who.email) || sameFirmAroundSlot(r) || titled(r)));

  const emptyRoomRecorded = (ev.emptyRooms ?? []).some((r) =>
    Math.abs(r.at - slot.start.getTime()) <= NAME_MATCH_MS &&
    ((r.dealId !== null && who.dealIds.includes(r.dealId)) || r.contactIds.includes(who.contactId) ||
      r.emails.includes(who.email) || titled(r)));

  const recapSent = (ev.recapEmails ?? []).some((e) =>
    e.at >= slot.start.getTime() && e.at <= slot.end.getTime() + RECAP_AFTER_MS &&
    (e.contactId === who.contactId || (e.dealId !== null && who.dealIds.includes(e.dealId))));

  const marks = ev.meetings.filter((m) => Math.abs(m.at - slot.start.getTime()) <= MEETING_WINDOW_MS &&
    (m.contactId === who.contactId || (m.dealId !== null && who.dealIds.includes(m.dealId))));
  // A rep who marked one meeting Completed and left the Calendly twin blank,
  // or marked both differently, meant the demo ran.
  const meetingOutcome = marks.some((m) => m.outcome === "completed") ? "completed"
    : marks.some((m) => m.outcome === "no_show") ? "no_show" : null;
  return {
    start: slot.start, end: slot.end, markedNoShow: slot.markedNoShow,
    recorded, emptyRoomRecorded, recapSent, meetingOutcome,
    recordingExpected: slot.hosts.some((h) => ev.recorders.has(h)),
  };
}

/** One invitee's booking as the sync judged it (returned in full by a dry run). */
export interface DemoJudgement {
  email: string;
  /** The invitee's name as booked - what the calendar title carries. */
  name: string;
  dealId: string;
  dealName: string | null;
  stage: string | null;
  slots: BookedSlot[];
  nextUpcoming: Date | null;
  verdict: Verdict;
  curCompleted: boolean;
  curOutcome: string;
  moveBackToBooked?: boolean;
  moveTo?: string | null;
}

/** `dryRun` judges every booking and returns the list without writing to
 * HubSpot or the cache and without purging interviews - for a review script. */
export async function syncCalendly(opts: { dryRun?: boolean; autoMoves?: boolean } = {}) {
  const org = (process.env.CALENDLY_ORG ?? "").trim();
  if (!org) throw new Error("CALENDLY_ORG not configured");
  const sb = supabaseService();
  const now = new Date();
  const minStart = new Date(now.getTime() - 60 * 24 * 3600 * 1000).toISOString();

  // 1. events (active only, recent + upcoming). Calendly rejects page_token
  // when the original filter params are re-sent with it (started ~2026-09),
  // so follow the ready-made next_page URL instead of rebuilding the query.
  const events: CalendlyEvent[] = [];
  let next: string | null = "/scheduled_events";
  let firstParams: Record<string, string> | null = {
    organization: org, count: "100", status: "active",
    min_start_time: minStart,
  };
  while (next) {
    const data: {
      collection: CalendlyEvent[];
      pagination?: { next_page?: string | null };
    } = await calGet(next, firstParams ?? {});
    firstParams = null;
    events.push(...data.collection);
    next = data.pagination?.next_page ?? null;
  }

  // 1b. every interview-host event since INTERVIEW_FROM, cancelled included -
  // HubSpot's integration makes the contact at booking time, so a candidate
  // who cancels still has to be removed, and the 60-day window above would
  // age out an August booking that is still in the CRM.
  const seen = new Set(events.map((e) => e.uri));
  for (const host of INTERVIEW_HOSTS) {
    if (!host.startsWith("http")) continue;
    for (const status of ["active", "canceled"]) {
      let page: string | null = "/scheduled_events";
      let p: Record<string, string> | null = {
        organization: org, user: host, count: "100", status, min_start_time: `${INTERVIEW_FROM}T00:00:00Z`,
      };
      while (page) {
        const data: { collection: CalendlyEvent[]; pagination?: { next_page?: string | null } } =
          await calGet(page, p ?? {});
        p = null;
        for (const ev of data.collection) if (!seen.has(ev.uri)) { seen.add(ev.uri); events.push(ev); }
        page = data.pagination?.next_page ?? null;
      }
    }
  }

  // 2. invitees per event -> per-email aggregation
  const people = new Map<string, Booked>();
  // Customer sessions (`lib/cs-sessions.ts`) are not demos: they must not
  // re-date the demo or count as one. The first sessions also feed the sales
  // deal's onboarding fields (3b).
  const onboarding = new Map<string, Booked>();
  const booked: { uri: string; type: CsSessionType; email: string; name: string; bookedAt: string | null; slot: BookedSlot }[] = [];
  const newBookings: NewBooking[] = [];
  // Interview invitees: email -> name as booked (HubSpot's integration names
  // a contact-less deal after the invitee, so the name is the only key then).
  const interviewees = new Map<string, string>();
  for (const ev of events) {
    const start = new Date(ev.start_time);
    const hosts = (ev.event_memberships ?? []).map((m) => (m.user_email ?? "").trim().toLowerCase()).filter(Boolean);
    const isInterview = isInterviewEvent(ev);
    // A cancelled event only matters for the interview purge.
    if (!isInterview && ev.status !== "active") continue;
    const invitees = await calGet<{
      collection: { email?: string; name?: string; no_show?: unknown; old_invitee?: string | null }[];
    }>(`${ev.uri}/invitees`, { count: "100" });
    for (const inv of invitees.collection ?? []) {
      const email = (inv.email ?? "").trim().toLowerCase();
      if (!email) continue;
      if (isInterview) {
        interviewees.set(email, (inv.name ?? "").trim());
        continue;
      }
      const type = csSessionType(ev);
      if (type) {
        if (email.endsWith("@silentwitness.ai")) continue;
        booked.push({
          uri: ev.uri, type, email, name: (inv.name ?? "").trim(), bookedAt: ev.created_at ?? null,
          slot: {
            start, end: ev.end_time ? new Date(ev.end_time) : new Date(start.getTime() + 30 * 60 * 1000),
            markedNoShow: !(inv.no_show === null || inv.no_show === undefined), hosts,
          },
        });
        if (!isFirstSession(type)) continue;
      }
      const bucket = type ? onboarding : people;
      if (bucket === people && ev.created_at) {
        newBookings.push({
          uri: ev.uri, email, name: (inv.name ?? "").trim(), start, bookedAt: new Date(ev.created_at),
          hosts: (ev.event_memberships ?? []).map((m) => (m.user_name ?? m.user_email ?? "").trim()).filter(Boolean),
          rescheduled: Boolean(inv.old_invitee),
        });
      }
      const p = bucket.get(email) ?? { name: (inv.name ?? "").trim(), nextUpcoming: null, bookedAt: null, lastPast: null, slots: [] };
      if (start > now) {
        if (!p.nextUpcoming || start < p.nextUpcoming) {
          p.nextUpcoming = start;
          p.bookedAt = ev.created_at ? new Date(ev.created_at) : null;
        }
      } else {
        // The slot has passed. That dates the demo; it does not prove one ran.
        if (!p.lastPast || start > p.lastPast) p.lastPast = start;
        p.slots.push({
          start, end: ev.end_time ? new Date(ev.end_time) : new Date(start.getTime() + 30 * 60 * 1000),
          markedNoShow: !(inv.no_show === null || inv.no_show === undefined), hosts,
        });
      }
      bucket.set(email, p);
    }
  }

  // 3. map email -> contact -> deal (from cache), stamp date & enforce stage
  // selectAll: `contacts` is ~2,000 rows and a plain select stops at 1,000,
  // so half the invitees silently matched no contact.
  const [contacts, deals, companies] = await Promise.all([
    selectAll<{ hubspot_id: string; email: string | null; company_hubspot_id: string | null }>(
      "contacts", "hubspot_id, email, company_hubspot_id"),
    selectAll<{ hubspot_id: string; name: string | null; primary_contact_id: string | null; company_hubspot_id: string | null; properties: Record<string, unknown> | null; stage: string | null }>(
      "deals", "hubspot_id, name, primary_contact_id, company_hubspot_id, properties, stage"),
    selectAll<{ hubspot_id: string; domain: string | null }>("companies", "hubspot_id, domain"),
  ]);
  const contactByEmail = new Map(
    contacts.filter((c) => c.email).map((c) => [c.email!.toLowerCase(), c.hubspot_id]),
  );
  const emailByContact = new Map(
    contacts.filter((c) => c.email).map((c) => [c.hubspot_id, c.email!.toLowerCase()]),
  );
  const dealsByContact = new Map<string, typeof deals>();
  for (const d of deals ?? []) {
    if (!d.primary_contact_id) continue;
    dealsByContact.set(d.primary_contact_id,
      [...(dealsByContact.get(d.primary_contact_id) ?? []), d]);
  }

  const evidence = await loadDemoEvidence(minStart, now);

  // Customer sessions: which firm, and did it run. A case manager is often new
  // to HubSpot, so the firm's email domain stands in for a contact link.
  const companyByContact = new Map(contacts.map((c) => [c.hubspot_id, c.company_hubspot_id]));
  const companiesByDomain = new Map<string, string[]>();
  for (const c of companies) {
    const dom = (c.domain ?? "").trim().toLowerCase().replace(/^www\./, "");
    if (dom) companiesByDomain.set(dom, [...(companiesByDomain.get(dom) ?? []), c.hubspot_id]);
  }
  const sessions: CsSession[] = booked.map((b) => {
    const contactId = contactByEmail.get(b.email) ?? "";
    const mine = dealsByContact.get(contactId) ?? [];
    const sameDomain = companiesByDomain.get(firmDomainOf(b.email) ?? "") ?? [];
    const outcome = b.slot.start > now ? null : judgeDemo({
      now, markedAttended: false,
      slots: [slotFacts(evidence, b.slot, { email: b.email, name: b.name, contactId, dealIds: mine.map((d) => d.hubspot_id) })],
    }).outcome;
    return {
      uri: b.uri, type: b.type, email: b.email, name: b.name, bookedAt: b.bookedAt,
      companyId: companyByContact.get(contactId) ?? mine.find((d) => d.company_hubspot_id)?.company_hubspot_id
        ?? (sameDomain.length === 1 ? sameDomain[0] : null),
      start: b.slot.start.toISOString(), end: b.slot.end.toISOString(),
      status: b.slot.start > now ? "upcoming" : outcome === "attended" ? "held" : outcome === "no_show" ? "missed" : "unconfirmed",
    };
  });
  // The override is for previewing the moves (dry run) before they are on.
  const autoMoves = opts.dryRun && opts.autoMoves !== undefined ? opts.autoMoves : (await loadSettings()).autoStageMoves;
  const judgements: DemoJudgement[] = [];
  const judgedDealIds = new Set<string>();
  let updated = 0, attended = 0, noShows = 0, rebooked = 0, movedBackToBooked = 0, leftByHand = 0;

  for (const [email, p] of people) {
    const demoDt = p.nextUpcoming ?? p.lastPast;
    if (!demoDt) continue;
    const contactId = contactByEmail.get(email);
    if (!contactId) continue;
    const candidates = dealsByContact.get(contactId) ?? [];
    if (!candidates.length) continue;
    const deal = candidates[0];
    judgedDealIds.add(deal.hubspot_id);
    const desired = demoDt.toISOString().slice(0, 10);
    const curDate = ((deal.properties?.sw_demo_date as string) ?? "").slice(0, 10);
    const curCompleted = String(deal.properties?.sw_demo_completed ?? "") === "true";
    const curOutcome = String(deal.properties?.sw_demo_outcome ?? "");
    const who = { email, name: p.name, contactId, dealIds: candidates.map((d) => d.hubspot_id) };
    const slots = p.slots.map((s) => slotFacts(evidence, s, who));
    const hasHsFutureMeeting = (evidence.futureMeetings ?? []).some((m) =>
      m.contactId === contactId || (m.dealId !== null && who.dealIds.includes(m.dealId)));
    const hasUpcoming = !!p.nextUpcoming || hasHsFutureMeeting;

    const verdict = judgeDemo({
      now, slots,
      // Any of the person's deals past Demo Completed: First Case * / Closed Won.
      stageBeyondDemo: candidates.some((d) => BEYOND_DEMO_STAGES.has(d.stage ?? "")),
      stageDemoCompleted: deal.stage === SALES_STAGES.demoCompleted,
      hasUpcoming,
      markedAttended: curOutcome === "attended",
    });
    let plan = planOutcomeWrite({
      verdict: verdict.outcome,
      hasUpcoming,
      curCompleted,
      curOutcome,
      curStage: deal.stage,
      autoMoves,
    });
    judgements.push({
      email, name: p.name, dealId: deal.hubspot_id, dealName: deal.name, stage: deal.stage,
      slots: p.slots, nextUpcoming: p.nextUpcoming, verdict, curCompleted, curOutcome,
      moveBackToBooked: plan.dealstage === SALES_STAGES.demoScheduled,
      moveTo: plan.dealstage ?? null,
    });
    if (opts.dryRun) continue;

    if (plan.dealstage) {
      // A person's stage is never overruled by a demo older than it, and a
      // deal a person put in Demo Completed is never pulled back at all.
      const leavingCompleted = deal.stage === SALES_STAGES.demoCompleted;
      const guard = await guardStageMove(deal.hubspot_id, {
        expected: deal.stage,
        factAt: leavingCompleted ? null : plan.sw_demo_outcome === "" ? p.bookedAt : p.lastPast,
      });
      if (guard === "hand") leftByHand += 1;
      // Left by hand: the result is still recorded, only the move is dropped.
      // Anything else is retried whole on the next run.
      if (guard !== "ok") plan = guard === "hand" && !leavingCompleted ? { ...plan, dealstage: undefined } : {};
    }

    const upd: Record<string, string> = {};
    if (curDate !== desired) upd.sw_demo_date = desired;
    if (plan.sw_demo_completed === "true") upd.sw_demo_completed = "true";
    if (plan.sw_demo_outcome) upd.sw_demo_outcome = plan.sw_demo_outcome;
    if (plan.dealstage) upd.dealstage = plan.dealstage;
    const clear: string[] = [];
    if (plan.sw_demo_completed === "") clear.push("sw_demo_completed");
    if (plan.sw_demo_outcome === "") clear.push("sw_demo_outcome");
    if (!Object.keys(upd).length && !clear.length) continue;

    const res = Object.keys(upd).length ? await hsUpdateProperties("deals", deal.hubspot_id, upd) : { ok: true };
    const cleared = res.ok && clear.length ? await hsClearProperties("deals", deal.hubspot_id, clear) : res;
    if (res.ok && cleared.ok) {
      updated += 1;
      if (plan.sw_demo_outcome === "attended") attended += 1;
      if (plan.sw_demo_outcome === "no_show") noShows += 1;
      if (plan.sw_demo_outcome === "" && curOutcome === "no_show") rebooked += 1;
      if (plan.dealstage === SALES_STAGES.demoScheduled) movedBackToBooked += 1;
      const patch: Record<string, unknown> = {
        properties: { ...(deal.properties ?? {}), ...upd, ...Object.fromEntries(clear.map((k) => [k, ""])) },
      };
      if (plan.dealstage) {
        patch.stage = plan.dealstage;
        patch.stage_label = SALES_STAGE_LABELS[plan.dealstage] ?? plan.dealstage;
      }
      await must(`deals demo-date update ${deal.hubspot_id}`, sb.from("deals").update(patch).eq("hubspot_id", deal.hubspot_id));
    }
  }
  if (opts.dryRun) return { events: events.length, invitees: people.size, judgements, sessions };

  // 3b. Onboarding calls: record date, appointment and outcome on the deal.
  // `sync/stage-moves.ts` moves the deal from these fields.
  let onboardingUpdated = 0;
  if (autoMoves) {
    for (const [email, p] of onboarding) {
      const at = p.nextUpcoming ?? p.lastPast;
      const contactId = contactByEmail.get(email);
      if (!at || !contactId) continue;
      const mine = dealsByContact.get(contactId) ?? [];
      const deal = mine.find((d) => OPEN_SALES_STAGES.has(d.stage ?? "")) ?? mine.find((d) => d.stage === SALES_STAGES.closedWon);
      if (!deal) continue;
      const cur = (k: string) => String(deal.properties?.[k] ?? "");
      const date = at.toISOString().slice(0, 10);
      const sameDate = cur("sw_onboarding_date").slice(0, 10) === date;
      const upd: Record<string, string> = {};
      if (!sameDate) upd.sw_onboarding_date = date;
      if (p.nextUpcoming && !sameDate) upd.sw_onboarding_appointment = "confirmed";
      // A result typed for this appointment is the rep's and stays.
      let clear = false;
      if (p.nextUpcoming) {
        clear = !sameDate && cur("sw_onboarding_outcome") !== "";
      } else if (!sameDate || !cur("sw_onboarding_outcome")) {
        const who = { email, name: p.name, contactId, dealIds: mine.map((d) => d.hubspot_id) };
        const v = judgeDemo({ now, slots: p.slots.map((s) => slotFacts(evidence, s, who)), markedAttended: false }).outcome;
        if (v) upd.sw_onboarding_outcome = v;
      }
      if (!Object.keys(upd).length && !clear) continue;
      const res = await hsUpdateProperties("deals", deal.hubspot_id, upd);
      const ok = res.ok && (!clear || (await hsClearProperties("deals", deal.hubspot_id, ["sw_onboarding_outcome"])).ok);
      if (!ok) continue;
      onboardingUpdated += 1;
      await must(`deals onboarding ${deal.hubspot_id}`, sb.from("deals").update({
        properties: { ...(deal.properties ?? {}), ...upd, ...(clear ? { sw_onboarding_outcome: "" } : {}) },
      }).eq("hubspot_id", deal.hubspot_id));
    }
  }

  // 4. Non-Calendly deals sitting in Demo Completed:
  //    - If Read.ai captured an empty room / internal-only session, OR a HubSpot
  //      meeting was marked NO_SHOW (and there is NO positive attendance
  //      evidence), move the deal back to Demo Scheduled and flag no_show.
  //    - If the deal only has a FUTURE HubSpot meeting and zero attendance
  //      evidence, move it back to Demo Scheduled until the demo runs.
  //    - Otherwise (genuine off-Calendly ad-hoc demo moved by the CSM), stamp
  //      sw_demo_completed = true dated by stage entry (owner-confirmed 2026-08-28).
  let handMoved = 0;
  for (const d of deals ?? []) {
    if (d.stage !== SALES_STAGES.demoCompleted) continue;
    if (judgedDealIds.has(d.hubspot_id)) continue;
    const props = (d.properties ?? {}) as Record<string, unknown>;
    const curCompleted = String(props.sw_demo_completed ?? "") === "true";
    const curOutcome = String(props.sw_demo_outcome ?? "");
    const cid = d.primary_contact_id;
    const email = cid ? (emailByContact.get(cid) ?? "") : "";
    const firmDom = email ? firmDomainOf(email) : null;

    const hasSyncedRec = evidence.recordings.some((r) =>
      r.dealId === d.hubspot_id || (cid !== null && r.contactIds.includes(cid)) ||
      (!!email && r.emails.includes(email)) ||
      (!!firmDom && r.emails.some((em) => em.endsWith(`@${firmDom}`))));
    const hasCompletedMeet = evidence.meetings.some((m) =>
      m.outcome === "completed" && (m.dealId === d.hubspot_id || (cid !== null && m.contactId === cid)));
    const hasRecap = (evidence.recapEmails ?? []).some((e) =>
      e.dealId === d.hubspot_id || (cid !== null && e.contactId === cid));
    const hasPositive = hasSyncedRec || hasCompletedMeet || hasRecap || curOutcome === "attended";

    if (!hasPositive) {
      const hasNoShowMeet = evidence.meetings.some((m) =>
        m.outcome === "no_show" && (m.dealId === d.hubspot_id || (cid !== null && m.contactId === cid)));
      const GENERIC_TITLE_WORDS = new Set([
        "contact", "silent", "witness", "group", "office", "offices", "injury",
        "accident", "lawyer", "lawyers", "attorney", "attorneys", "legal", "trial",
        "partner", "partners", "associates", "personal", "counsel", "claims",
      ]);
      const hasEmptyRoom = (evidence.emptyRooms ?? []).some((r) =>
        r.dealId === d.hubspot_id || (cid !== null && r.contactIds.includes(cid)) ||
        (!!email && r.emails.includes(email)) ||
        (!!d.name && normName(d.name).split(" ").some((w) =>
          w.length >= 5 && !GENERIC_TITLE_WORDS.has(w) && ` ${normName(r.title)} `.includes(` ${w} `) &&
          Math.abs(r.at - Date.parse(String(props.sw_demo_date ?? "") || "0")) <= 4 * 86_400_000)));
      const hasFutureMeet = (evidence.futureMeetings ?? []).some((m) =>
        m.dealId === d.hubspot_id || (cid !== null && m.contactId === cid));

      // Already recorded as a no-show and back in Demo Completed: a person put
      // it there, and with automatic moves on that is final.
      if (autoMoves && curOutcome === "no_show") continue;
      const missedStage = autoMoves ? SALES_STAGES.demoNoShow : SALES_STAGES.demoScheduled;
      if (hasNoShowMeet || hasEmptyRoom || (hasFutureMeet && !autoMoves)) {
        // Only a deal the automation itself put here is pulled back.
        const guard = await guardStageMove(d.hubspot_id, { expected: d.stage, factAt: null });
        if (guard === "hand") leftByHand += 1;
        if (guard !== "ok") continue;
      }
      if (hasNoShowMeet || hasEmptyRoom) {
        const upd: Record<string, string> = { dealstage: missedStage, sw_demo_outcome: "no_show" };
        const clear = curCompleted ? ["sw_demo_completed"] : [];
        const res = await hsUpdateProperties("deals", d.hubspot_id, upd);
        const cleared = res.ok && clear.length ? await hsClearProperties("deals", d.hubspot_id, clear) : res;
        if (res.ok && cleared.ok) {
          movedBackToBooked += 1;
          noShows += 1;
          await must(`deals demote no-show ${d.hubspot_id}`, sb.from("deals").update({
            stage: missedStage,
            stage_label: SALES_STAGE_LABELS[missedStage],
            properties: { ...props, ...upd, ...Object.fromEntries(clear.map((k) => [k, ""])) },
          }).eq("hubspot_id", d.hubspot_id));
        }
        continue;
      }

      if (hasFutureMeet && !autoMoves) {
        const upd: Record<string, string> = { dealstage: SALES_STAGES.demoScheduled };
        const clear = [
          ...(curCompleted ? ["sw_demo_completed"] : []),
          ...(curOutcome ? ["sw_demo_outcome"] : []),
        ];
        const res = await hsUpdateProperties("deals", d.hubspot_id, upd);
        const cleared = res.ok && clear.length ? await hsClearProperties("deals", d.hubspot_id, clear) : res;
        if (res.ok && cleared.ok) {
          movedBackToBooked += 1;
          await must(`deals demote premature ${d.hubspot_id}`, sb.from("deals").update({
            stage: SALES_STAGES.demoScheduled,
            stage_label: SALES_STAGE_LABELS[SALES_STAGES.demoScheduled],
            properties: { ...props, ...upd, ...Object.fromEntries(clear.map((k) => [k, ""])) },
          }).eq("hubspot_id", d.hubspot_id));
        }
        continue;
      }
    }

    if (curCompleted) continue;
    const entered = props.hs_v2_date_entered_current_stage;
    if (typeof entered !== "string" || !entered) continue;
    const upd: Record<string, string> = { sw_demo_completed: "true", sw_demo_outcome: "attended" };
    if (!props.sw_demo_date) upd.sw_demo_date = entered.slice(0, 10);
    const res = await hsUpdateProperties("deals", d.hubspot_id, upd);
    if (res.ok) {
      handMoved += 1;
      await must(`deals hand-moved demo update ${d.hubspot_id}`, sb.from("deals").update({
        properties: { ...props, ...upd },
      }).eq("hubspot_id", d.hubspot_id));
    }
  }

  // Tell #sales about new bookings. Runs last so it can link the deal.
  const demosAnnounced = await announceNewBookings(newBookings, contactByEmail, dealsByContact, now);

  // 5. interviews out of the CRM (see header).
  const interviews = await purgeInterviews(interviewees, new Map<string, unknown>([...people, ...booked.map((b) => [b.email, b] as const)]), contacts, deals);

  const before = await loadCsSessions();
  const merged = mergeSessions(before, sessions, minStart, now);
  if (!sameSessions(merged, before)) await saveSetting(CS_SESSIONS_KEY, merged);

  return {
    events: events.length, invitees: people.size, csSessions: sessions.length, onboardingUpdated, demoDatesUpdated: updated,
    markedAttended: attended, flaggedNoShow: noShows, noShowRebooked: rebooked,
    movedBackToBooked, leftWhereAPersonPutIt: leftByHand, handMovedStamped: handMoved, demosAnnounced, ...interviews,
  };
}

const ANNOUNCED_KEY = "demo_booked_announced";

/** Post each new booking to #sales once. A Slack or settings failure is logged
 * and retried on the next run; it never fails the Calendly sync. */
async function announceNewBookings(
  bookings: NewBooking[],
  contactByEmail: Map<string, string>,
  dealsByContact: Map<string, { hubspot_id: string; name: string | null; properties: Record<string, unknown> | null }[]>,
  now: Date,
): Promise<number> {
  const dealOf = (email: string) => (dealsByContact.get(contactByEmail.get(email) ?? "") ?? [])[0];
  if (!bookings.some((b) => now.getTime() - b.bookedAt.getTime() < 86_400_000)) return 0;
  const sb = supabaseService();
  let posted = 0;
  try {
    const { data: row } = await must("settings demo_booked_announced read",
      sb.from("settings").select("value, updated_at").eq("key", ANNOUNCED_KEY).maybeSingle());
    const announced = pruneAnnounced((row?.value ?? {}) as Record<string, string>, now);
    // Saves only if nobody else has since the read, so of two overlapping runs
    // one claims the booking and the other stops here.
    let version = (row?.updated_at ?? null) as string | null;
    const save = async () => {
      const next = { key: ANNOUNCED_KEY, value: announced, updated_at: new Date().toISOString() };
      const { data } = await must("settings demo_booked_announced", version
        ? sb.from("settings").update(next).eq("key", ANNOUNCED_KEY).eq("updated_at", version).select("updated_at")
        : sb.from("settings").insert(next).select("updated_at"));
      if (!data?.length) throw new Error("another run is announcing these bookings");
      version = data[0].updated_at as string;
    };
    for (const b of bookingsToAnnounce(bookings, announced, (email) => Boolean(dealOf(email)), now)) {
      const deal = dealOf(b.email);
      const contactId = contactByEmail.get(b.email);
      const contact = contactId
        ? (await sb.from("contacts").select("properties").eq("hubspot_id", contactId).maybeSingle()).data as { properties?: Record<string, unknown> | null } | null
        : null;
      const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
      const payload = demoBookedMessage(b, deal ? {
        id: deal.hubspot_id, name: deal.name, company: text(contact?.properties?.company), phone: text(contact?.properties?.phone),
        source: text(deal.properties?.sw_lead_source), ad: text(deal.properties?.sw_meta_ad),
      } : null, env.hubspotPortalId());
      // Claim before posting, so an overlapping run does not post it twice.
      announced[bookingKey(b)] = now.toISOString();
      await save();
      const r = await postToSales(payload);
      if (r.ok) { posted += 1; await sendDm(DEMO_DM_EMAIL, payload); }
      else { delete announced[bookingKey(b)]; await save(); console.error(`[calendly] demo post failed: ${r.error}`); }
    }
  } catch (e) { console.error("[calendly] demo announcements failed", e); }
  return posted;
}

const normName = (s: string | null | undefined) =>
  (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

async function purgeInterviews(
  interviewees: Map<string, string>,
  demoPeople: Map<string, unknown>,
  contacts: { hubspot_id: string; email: string | null; company_hubspot_id: string | null }[],
  deals: { hubspot_id: string; name: string | null; primary_contact_id: string | null; company_hubspot_id: string | null; stage: string | null }[],
): Promise<{ interviewsPurged: number; interviewsNeedReview: string[] }> {
  const out = { interviewsPurged: 0, interviewsNeedReview: [] as string[] };
  if (!interviewees.size) return out;
  const sb = supabaseService();
  const contactByEmail = new Map(contacts.filter((c) => c.email).map((c) => [c.email!.toLowerCase(), c]));
  const dealsByContact = new Map<string, typeof deals>();
  const bareDemoDealsByName = new Map<string, typeof deals>();
  const companyDeals = new Map<string, number>();
  const companyContacts = new Map<string, number>();
  for (const d of deals) {
    if (d.company_hubspot_id) companyDeals.set(d.company_hubspot_id, (companyDeals.get(d.company_hubspot_id) ?? 0) + 1);
    if (d.primary_contact_id) {
      dealsByContact.set(d.primary_contact_id, [...(dealsByContact.get(d.primary_contact_id) ?? []), d]);
    } else if (d.stage === SALES_STAGES.demoScheduled && d.name) {
      const k = normName(d.name);
      bareDemoDealsByName.set(k, [...(bareDemoDealsByName.get(k) ?? []), d]);
    }
  }
  for (const c of contacts) {
    if (c.company_hubspot_id) companyContacts.set(c.company_hubspot_id, (companyContacts.get(c.company_hubspot_id) ?? 0) + 1);
  }

  for (const [email, name] of interviewees) {
    const contact = contactByEmail.get(email);
    const linked = contact ? dealsByContact.get(contact.hubspot_id) ?? [] : [];
    // HubSpot's integration also makes contact-less deals named after the invitee.
    const bare = name ? bareDemoDealsByName.get(normName(name)) ?? [] : [];
    if (!contact && !bare.length) continue; // nothing cached for them (yet)
    // A company HubSpot auto-created from the candidate's email domain (only
    // this contact, no deal) is not a worked account; one with a deal or other
    // people behind it is, and that candidate is left for a human.
    const companyId = contact?.company_hubspot_id ?? null;
    const bareCompany = !!companyId && !(companyDeals.get(companyId) ?? 0) && (companyContacts.get(companyId) ?? 0) <= 1;
    if (demoPeople.has(email) || (companyId && !bareCompany) ||
        linked.some((d) => !PURGEABLE_STAGES.has(d.stage ?? ""))) {
      out.interviewsNeedReview.push(`${name || email} <${email}>`);
      continue;
    }
    const dealIds = [...linked, ...bare].map((d) => d.hubspot_id);
    const actFilter = [
      contact ? `contact_hubspot_id.eq.${contact.hubspot_id}` : null,
      dealIds.length ? `deal_hubspot_id.in.(${dealIds.join(",")})` : null,
    ].filter(Boolean).join(",");
    const acts = (await sb.from("activities").select("hubspot_id, kind").or(actFilter)).data ?? [];

    let ok = true;
    for (const a of acts as { hubspot_id: string; kind: string }[]) {
      // Only the integration's own records; a call Alex logged stays as history.
      if (a.kind !== "meeting" && a.kind !== "note") continue;
      ok = (await hsDelete(`${a.kind}s`, a.hubspot_id)).ok && ok;
    }
    for (const id of dealIds) ok = (await hsDelete("deals", id)).ok && ok;
    if (contact) ok = (await hsDelete("contacts", contact.hubspot_id)).ok && ok;
    if (ok && bareCompany) ok = (await hsDelete("companies", companyId!)).ok;
    if (!ok) {
      out.interviewsNeedReview.push(`${name || email} <${email}> (HubSpot delete failed)`);
      continue;
    }
    if (acts.length) {
      await must(`activities purge ${email}`, sb.from("activities").delete()
        .in("hubspot_id", acts.map((a: { hubspot_id: string }) => a.hubspot_id)));
    }
    if (dealIds.length) await must(`deals purge ${email}`, sb.from("deals").delete().in("hubspot_id", dealIds));
    if (contact) await must(`contacts purge ${email}`, sb.from("contacts").delete().eq("hubspot_id", contact.hubspot_id));
    if (bareCompany) await must(`companies purge ${email}`, sb.from("companies").delete().eq("hubspot_id", companyId!));
    out.interviewsPurged += 1;
  }
  return out;
}
