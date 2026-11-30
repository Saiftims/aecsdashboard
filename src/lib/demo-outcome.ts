/** Did a booked demo actually happen?
 *
 * Until 2026-11-30 the Calendly sync stamped `sw_demo_completed` the minute a
 * slot's start time passed unless the invitee was marked no-show in Calendly -
 * and nobody had ever pressed that button (0 of 256 bookings since August),
 * so every booking read as a demo that ran. Fahad Sharif's deal was stamped at
 * 17:01 for a 17:00 slot that Read.ai never saw anyone join (owner,
 * 2026-11-30: "if its a no show it should be flagged as no show right?").
 *
 * A demo is ATTENDED only on evidence:
 *   - Read.ai recorded a call with the firm in it around the slot,
 *   - a rep marked the HubSpot meeting "Completed",
 *   - a rep set Demo outcome = Attended on the deal, or
 *   - the CSM moved the deal to Demo Completed or beyond.
 * It is a NO-SHOW when a rep says so (Calendly's "Mark as no-show", or the
 * HubSpot meeting outcome "No show"), or - the owner's choice - automatically
 * once NO_SHOW_AFTER_HOURS have passed since the slot ended with none of the
 * evidence above. The automatic rule only applies where a recording was to be
 * expected (a host of the slot has Read.ai connected); a slot nobody records
 * is left for a human rather than guessed at.
 *
 * Pure: the Calendly sync gathers the facts, this decides, tests pin it.
 */

export const NO_SHOW_AFTER_HOURS = 24;

export type DemoOutcome = "attended" | "no_show";

export interface PastSlot {
  start: Date;
  end: Date;
  /** Calendly's "Mark as no-show" on the invitee. */
  markedNoShow: boolean;
  /** Read.ai holds a call with the firm on it around this slot. */
  recorded: boolean;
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

export function judgeDemo(i: {
  now: Date;
  /** Every booked slot whose start has passed (cancelled ones excluded). */
  slots: PastSlot[];
  /** The deal sits at Demo Completed or beyond. */
  stageRan: boolean;
  /** `sw_demo_outcome` already reads attended (a rep set it, or we did). */
  markedAttended: boolean;
}): Verdict {
  if (i.stageRan) return { outcome: "attended", why: "deal is at Demo Completed or beyond" };
  if (i.slots.some((s) => s.recorded)) return { outcome: "attended", why: "Read.ai recorded the call with the firm" };
  if (i.slots.some((s) => s.meetingOutcome === "completed")) return { outcome: "attended", why: "meeting marked Completed in HubSpot" };
  if (i.markedAttended) return { outcome: "attended", why: "Demo outcome set to Attended on the deal" };
  if (!i.slots.length) return { outcome: null, why: "no past slot" };

  const latest = i.slots.reduce((a, b) => (b.start > a.start ? b : a));
  if (latest.markedNoShow) return { outcome: "no_show", why: "marked no-show in Calendly" };
  if (latest.meetingOutcome === "no_show") return { outcome: "no_show", why: "meeting marked No show in HubSpot" };
  if (!latest.recordingExpected) return { outcome: null, why: "no host of this slot is on Read.ai - needs a rep to mark it" };
  const hours = (i.now.getTime() - latest.end.getTime()) / 3_600_000;
  if (hours >= NO_SHOW_AFTER_HOURS) {
    return { outcome: "no_show", why: `no recording with the firm and no mark ${NO_SHOW_AFTER_HOURS}h after the slot` };
  }
  return { outcome: null, why: "waiting for the recording or a mark" };
}

/** What to write to the deal for a verdict. `sw_demo_completed` stays
 * write-once: it is only ever set, never cleared, and a deal that already
 * carries it is never flagged a no-show (a firm that sat through a demo and
 * then missed a follow-up call still had its demo). A no-show who re-books
 * loses the flag - the list of no-shows is the list to chase. */
export function planOutcomeWrite(i: {
  verdict: DemoOutcome | null;
  /** The person holds a booking that has not started yet. */
  hasUpcoming: boolean;
  curCompleted: boolean;
  curOutcome: string;
}): { sw_demo_completed?: "true"; sw_demo_outcome?: DemoOutcome | "" } {
  const out: { sw_demo_completed?: "true"; sw_demo_outcome?: DemoOutcome | "" } = {};
  if (i.verdict === "attended") {
    if (i.curOutcome !== "attended") out.sw_demo_outcome = "attended";
    // With a later booking on the calendar sw_demo_date points at that one;
    // the stamp waits for it so the demo is never dated in the future.
    if (!i.hasUpcoming && !i.curCompleted) out.sw_demo_completed = "true";
    return out;
  }
  if (i.hasUpcoming) {
    if (i.curOutcome === "no_show") out.sw_demo_outcome = "";
    return out;
  }
  if (i.verdict === "no_show" && !i.curCompleted && i.curOutcome !== "no_show") out.sw_demo_outcome = "no_show";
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
