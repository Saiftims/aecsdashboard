/** Did a booked demo actually happen?
 *
 * Until 2026-11-30 the Calendly sync stamped `sw_demo_completed` the minute a
 * slot's start time passed unless the invitee was marked no-show in Calendly -
 * and nobody had ever pressed that button (0 of 256 bookings since August),
 * so every booking read as a demo that ran. Fahad Sharif's deal was stamped at
 * 17:01 for a 17:00 slot that Read.ai never saw anyone join (owner,
 * 2026-11-30: "if its a no show it should be flagged as no show right?").
 *
 * On 2026-12-17 the owner tightened this further ("capture that info through
 * read.ai or other ways and make sure that we move it back to demo booked
 * section on hubspot and its not in demo complete"):
 *   - Demo Completed stage no longer blindly overrides Read.ai / Calendly /
 *     HubSpot no-show signals on a recorded-host slot (from READAI_LIVE_FROM
 *     onward). Deals in First Case * or Closed Won always stay attended.
 *   - A Read.ai `skipped` empty-room / internal-only / no-transcript session
 *     at the slot flags a no-show after EMPTY_ROOM_NO_SHOW_HOURS (2h) rather
 *     than waiting 24h.
 *   - A post-demo recap email ("recap", "sample report", etc.) within 72h of
 *     the slot counts as attendance when Read.ai wasn't on the call.
 *   - Any deal sitting in Demo Completed that is judged a no-show — or that
 *     only has an upcoming future meeting and no past attendance evidence —
 *     is moved back to Demo Scheduled ("Demo Booked") in HubSpot and its
 *     unbacked `sw_demo_completed` stamp is cleared.
 *
 * Pure: the Calendly sync gathers the facts, this decides, tests pin it.
 */
import { SALES_STAGES } from "@/lib/hubspot/stages";

export const NO_SHOW_AFTER_HOURS = 24;
/** Grace period after a slot ends when Read.ai already recorded an empty room
 * or internal-only session (in case the rep switched to a backup link). */
export const EMPTY_ROOM_NO_SHOW_HOURS = 2;
/** Date Read.ai capture went live; slots before this are not demoted out of
 * Demo Completed solely for lacking a Read.ai recording. */
export const READAI_LIVE_FROM = new Date("2026-11-12T00:00:00Z");

export type DemoOutcome = "attended" | "no_show";

export interface PastSlot {
  start: Date;
  end: Date;
  /** Calendly's "Mark as no-show" on the invitee. */
  markedNoShow: boolean;
  /** Read.ai holds a synced sales/CS call with the firm around this slot. */
  recorded: boolean;
  /** Read.ai recorded an empty room / no-transcript / internal-only session
   * at this slot (classic no-show signature). */
  emptyRoomRecorded?: boolean;
  /** Rep sent an outbound post-demo recap email within 72h of the slot. */
  recapSent?: boolean;
  /** Outcome a rep set on the HubSpot meeting for this slot. */
  meetingOutcome: "completed" | "no_show" | null;
  /** A host of the slot has Read.ai connected, so no recording means something. */
  recordingExpected: boolean;
}

export interface Verdict {
  /** null = not decided: still inside the waiting period, or nothing to go on. */
  outcome: DemoOutcome | null;
  why: string;
}

const EMPTY_ROOM_RE =
  /\b(no transcript|internal attendees only|only captures|only alex|only chris|internal silent witness|internal debrief|did not answer|no prospect|attendee did not|nobody joined|no one joined)\b/i;
const NOT_DEMO_SKIP_RE = /\b(job interview|interviewing|vendor call|stand-?up|onboarding session)\b/i;

/** Does a `readai_meetings.status = 'skipped'` error describe an empty room /
 * internal-only wait where the prospect never joined? */
export function isEmptyRoomReadAiError(error: string | null | undefined): boolean {
  const s = (error ?? "").trim();
  if (!s) return false;
  if (NOT_DEMO_SKIP_RE.test(s)) return false;
  return EMPTY_ROOM_RE.test(s);
}

const RECAP_SUBJECT_RE =
  /\b(recap|sample report|great (meeting|speaking|talking|chatting)|thanks? (you )?for (joining|meeting|your time|hopping on))\b/i;

/** Does an outbound email subject after a demo slot indicate the demo ran? */
export function isPostDemoRecapSubject(subject: string | null | undefined): boolean {
  return RECAP_SUBJECT_RE.test(subject ?? "");
}

export function judgeDemo(i: {
  now: Date;
  /** Every booked slot whose start has passed (cancelled ones excluded). */
  slots: PastSlot[];
  /** Deal sits past Demo Completed (First Case Identified/Committed, Closed Won). */
  stageBeyondDemo?: boolean;
  /** Deal sits in Demo Completed itself. */
  stageDemoCompleted?: boolean;
  /** Legacy alias for `stageBeyondDemo` (kept for existing tests/callers). */
  stageRan?: boolean;
  /** The person holds an upcoming booking that has not started yet. */
  hasUpcoming?: boolean;
  /** `sw_demo_outcome` already reads attended (explicit rep mark). */
  markedAttended: boolean;
}): Verdict {
  const beyond = i.stageBeyondDemo ?? i.stageRan ?? false;
  const demoComp = i.stageDemoCompleted ?? false;

  if (beyond) return { outcome: "attended", why: "deal is past Demo Completed (First Case / Closed Won)" };
  if (i.slots.some((s) => s.recorded)) return { outcome: "attended", why: "Read.ai recorded the call with the firm" };
  if (i.slots.some((s) => s.meetingOutcome === "completed")) return { outcome: "attended", why: "meeting marked Completed in HubSpot" };
  if (i.slots.some((s) => s.recapSent)) return { outcome: "attended", why: "post-demo recap email sent after the slot" };
  if (i.markedAttended) return { outcome: "attended", why: "Demo outcome set to Attended on the deal" };

  if (!i.slots.length) {
    if (demoComp && !i.hasUpcoming) return { outcome: "attended", why: "deal hand-moved to Demo Completed (off-Calendly)" };
    return { outcome: null, why: "no past slot" };
  }

  const latest = i.slots.reduce((a, b) => (b.start > a.start ? b : a));
  if (latest.markedNoShow) return { outcome: "no_show", why: "marked no-show in Calendly" };
  if (latest.meetingOutcome === "no_show") return { outcome: "no_show", why: "meeting marked No show in HubSpot" };

  const hours = (i.now.getTime() - latest.end.getTime()) / 3_600_000;
  if (latest.emptyRoomRecorded && hours >= EMPTY_ROOM_NO_SHOW_HOURS) {
    return { outcome: "no_show", why: "Read.ai recorded an empty room / no prospect joined" };
  }

  if (!latest.recordingExpected) {
    if (demoComp) return { outcome: "attended", why: "deal at Demo Completed for a host not on Read.ai" };
    return { outcome: null, why: "no host of this slot is on Read.ai - needs a rep to mark it" };
  }

  // Slots before Read.ai went live (2026-11-12) are not demoted out of Demo
  // Completed solely for lacking a recording.
  if (demoComp && latest.start < READAI_LIVE_FROM) {
    return { outcome: "attended", why: "pre-Read.ai deal at Demo Completed" };
  }

  if (hours >= NO_SHOW_AFTER_HOURS) {
    return { outcome: "no_show", why: `no recording with the firm and no mark ${NO_SHOW_AFTER_HOURS}h after the slot` };
  }
  return { outcome: null, why: "waiting for the recording or a mark" };
}

/** What to write to the deal for a verdict.
 *
 * - `attended`: stamps `sw_demo_outcome = "attended"` and `sw_demo_completed = "true"`
 *   (unless a later upcoming booking is on the calendar).
 * - `no_show`: flags `sw_demo_outcome = "no_show"`. If the deal is currently in
 *   `Demo Completed`, ALSO moves `dealstage` back to `Demo Scheduled` ("Demo Booked")
 *   and clears any unbacked `sw_demo_completed` stamp so no-shows never sit in
 *   Demo Completed or inflate "Demos run".
 * - `hasUpcoming` without past attendance: clears any prior `no_show` flag, and
 *   if the deal was prematurely moved to `Demo Completed` before the demo ran,
 *   moves `dealstage` back to `Demo Scheduled` and clears completion stamps. */
export function planOutcomeWrite(i: {
  verdict: DemoOutcome | null;
  /** The person holds a booking that has not started yet. */
  hasUpcoming: boolean;
  curCompleted: boolean;
  curOutcome: string;
  /** Current HubSpot deal stage id (optional for backwards compatibility). */
  curStage?: string | null;
  /** The `auto_stage_moves` setting. See `planAutoStage`. */
  autoMoves?: boolean;
}): { sw_demo_completed?: "true" | ""; sw_demo_outcome?: DemoOutcome | ""; dealstage?: string } {
  const out: { sw_demo_completed?: "true" | ""; sw_demo_outcome?: DemoOutcome | ""; dealstage?: string } = {};
  const inDemoCompleted = i.curStage === SALES_STAGES.demoCompleted;
  if (i.autoMoves) return planAutoStage(i);

  if (i.verdict === "attended") {
    if (i.curOutcome !== "attended") out.sw_demo_outcome = "attended";
    // With a later booking on the calendar sw_demo_date points at that one;
    // the stamp waits for it so the demo is never dated in the future.
    if (!i.hasUpcoming && !i.curCompleted) out.sw_demo_completed = "true";
    return out;
  }

  if (i.hasUpcoming) {
    if (inDemoCompleted) {
      out.dealstage = SALES_STAGES.demoScheduled;
      if (i.curCompleted) out.sw_demo_completed = "";
      if (i.curOutcome) out.sw_demo_outcome = "";
      return out;
    }
    if (i.curOutcome === "no_show") out.sw_demo_outcome = "";
    return out;
  }

  if (i.verdict === "no_show") {
    if (inDemoCompleted) {
      out.dealstage = SALES_STAGES.demoScheduled;
      if (i.curCompleted) out.sw_demo_completed = "";
      if (i.curOutcome !== "no_show") out.sw_demo_outcome = "no_show";
      return out;
    }
    if (!i.curCompleted && i.curOutcome !== "no_show") out.sw_demo_outcome = "no_show";
  }
  return out;
}

/** Stages a demo result may move a deal out of. Anything later, lost or parked
 * was put there by a person and stays. */
const BEFORE_DEMO_RESULT = new Set<string>([
  SALES_STAGES.qualifiedCold, SALES_STAGES.unqualified, SALES_STAGES.expleeMql, SALES_STAGES.mql,
  SALES_STAGES.attemptingContact, SALES_STAGES.connected, SALES_STAGES.demoScheduled,
  SALES_STAGES.demoNoShow, SALES_STAGES.webinarRegistrations,
]);

/** Outcome writes with automatic stage moves on (owner, 2026-12-26).
 *
 * A move happens only in the run that RECORDS the fact, i.e. when
 * `sw_demo_outcome` changes. The field is the memory: once it says no_show or
 * attended, a rep who moves the deal by hand is never overruled. */
function planAutoStage(i: {
  verdict: DemoOutcome | null; hasUpcoming: boolean; curCompleted: boolean;
  curOutcome: string; curStage?: string | null;
}): { sw_demo_completed?: "true" | ""; sw_demo_outcome?: DemoOutcome | ""; dealstage?: string } {
  const out: { sw_demo_completed?: "true" | ""; sw_demo_outcome?: DemoOutcome | ""; dealstage?: string } = {};
  const stage = i.curStage ?? "";
  if (i.verdict === "attended") {
    if (i.curOutcome !== "attended") {
      out.sw_demo_outcome = "attended";
      if (BEFORE_DEMO_RESULT.has(stage)) out.dealstage = SALES_STAGES.demoCompleted;
    }
    if (!i.hasUpcoming && !i.curCompleted) out.sw_demo_completed = "true";
    return out;
  }
  if (i.hasUpcoming) {
    // Re-booked after missing one.
    if (i.curOutcome === "no_show") {
      out.sw_demo_outcome = "";
      if (stage === SALES_STAGES.demoNoShow) out.dealstage = SALES_STAGES.demoScheduled;
    }
    return out;
  }
  if (i.verdict === "no_show" && i.curOutcome !== "no_show") {
    if (stage === SALES_STAGES.demoCompleted) {
      out.dealstage = SALES_STAGES.demoNoShow;
      out.sw_demo_outcome = "no_show";
      if (i.curCompleted) out.sw_demo_completed = "";
    } else if (!i.curCompleted) {
      out.sw_demo_outcome = "no_show";
      if (BEFORE_DEMO_RESULT.has(stage)) out.dealstage = SALES_STAGES.demoNoShow;
    }
  }
  return out;
}

/** HubSpot's `hs_meeting_outcome` -> ours. Only the two a rep sets to say what
 * happened; SCHEDULED / RESCHEDULED / CANCELED say nothing about attendance. */
export function meetingOutcomeOf(raw: string | null | undefined): "completed" | "no_show" | null {
  const v = (raw ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  if (v === "COMPLETED") return "completed";
  if (v === "NO_SHOW") return "no_show";
  return null;
}
