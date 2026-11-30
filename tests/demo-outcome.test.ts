import { describe, expect, it } from "vitest";
import { NO_SHOW_AFTER_HOURS, judgeDemo, meetingOutcomeOf, planOutcomeWrite, type PastSlot } from "@/lib/demo-outcome";
import { slotFacts, type BookedSlot, type DemoEvidence } from "@/lib/sync/calendly";

const now = new Date("2026-12-02T18:00:00Z");
const hoursAgo = (h: number) => new Date(now.getTime() - h * 3_600_000);

/** A 30-minute slot that ended `endedHoursAgo` ago, hosted by someone on Read.ai. */
function slot(endedHoursAgo: number, over: Partial<PastSlot> = {}): PastSlot {
  return {
    start: hoursAgo(endedHoursAgo + 0.5), end: hoursAgo(endedHoursAgo),
    markedNoShow: false, recorded: false, meetingOutcome: null, recordingExpected: true,
    ...over,
  };
}
const judge = (slots: PastSlot[], over: { stageRan?: boolean; markedAttended?: boolean } = {}) =>
  judgeDemo({ now, slots, stageRan: false, markedAttended: false, ...over }).outcome;

describe("judgeDemo", () => {
  it("does not call a demo attended because its slot has passed", () => {
    // The bug this replaces: Fahad Sharif's deal was stamped completed one
    // minute after a 17:00 slot nobody was recorded joining.
    expect(judge([slot(0.5)])).toBeNull();
    expect(judge([slot(NO_SHOW_AFTER_HOURS - 1)])).toBeNull();
  });

  it("flags a no-show a day after a slot with no recording and no mark", () => {
    expect(judge([slot(NO_SHOW_AFTER_HOURS)])).toBe("no_show");
    expect(judge([slot(72)])).toBe("no_show");
  });

  it("takes a rep's no-show mark at once, from Calendly or the HubSpot meeting", () => {
    expect(judge([slot(0.5, { markedNoShow: true })])).toBe("no_show");
    expect(judge([slot(0.5, { meetingOutcome: "no_show" })])).toBe("no_show");
  });

  it("is attended on a recording, a Completed meeting, a deal mark or the stage", () => {
    expect(judge([slot(1, { recorded: true })])).toBe("attended");
    expect(judge([slot(1, { meetingOutcome: "completed" })])).toBe("attended");
    expect(judge([slot(48)], { markedAttended: true })).toBe("attended");
    expect(judge([slot(48)], { stageRan: true })).toBe("attended");
    // A deal hand-moved to Demo Completed with no Calendly booking at all.
    expect(judge([], { stageRan: true })).toBe("attended");
  });

  it("lets evidence beat a no-show mark - a recorded call happened", () => {
    expect(judge([slot(30, { recorded: true, markedNoShow: true })])).toBe("attended");
    expect(judge([slot(30, { meetingOutcome: "no_show" })], { stageRan: true })).toBe("attended");
  });

  it("keeps a firm attended when it sat through a demo and missed a later call", () => {
    expect(judge([slot(200, { recorded: true }), slot(30)])).toBe("attended");
  });

  it("judges the LATEST slot when none was attended", () => {
    // Missed last week, re-booked, and that slot is only an hour old: wait.
    expect(judge([slot(170), slot(1)])).toBeNull();
    // Marked no-show last week, re-booked, new slot unmarked and fresh: wait.
    expect(judge([slot(170, { markedNoShow: true }), slot(1)])).toBeNull();
  });

  it("never guesses a no-show on a slot nobody was recording", () => {
    // Rami's calendar: no Read.ai account, so silence means nothing.
    expect(judge([slot(72, { recordingExpected: false })])).toBeNull();
    expect(judge([slot(72, { recordingExpected: false, markedNoShow: true })])).toBe("no_show");
  });

  it("has nothing to say with no past slot", () => {
    expect(judge([])).toBeNull();
  });
});

describe("planOutcomeWrite", () => {
  const plan = (verdict: "attended" | "no_show" | null, over: Partial<{ hasUpcoming: boolean; curCompleted: boolean; curOutcome: string }> = {}) =>
    planOutcomeWrite({ verdict, hasUpcoming: false, curCompleted: false, curOutcome: "", ...over });

  it("stamps an attended demo completed and attended, once", () => {
    expect(plan("attended")).toEqual({ sw_demo_completed: "true", sw_demo_outcome: "attended" });
    expect(plan("attended", { curCompleted: true, curOutcome: "attended" })).toEqual({});
    // Already stamped by the old clock rule, now backed by evidence.
    expect(plan("attended", { curCompleted: true })).toEqual({ sw_demo_outcome: "attended" });
  });

  it("holds the completed stamp while a later booking is on the calendar", () => {
    expect(plan("attended", { hasUpcoming: true })).toEqual({ sw_demo_outcome: "attended" });
  });

  it("flags a no-show without touching completion", () => {
    expect(plan("no_show")).toEqual({ sw_demo_outcome: "no_show" });
    expect(plan("no_show", { curOutcome: "no_show" })).toEqual({});
  });

  it("never flags a deal that already carries a completed demo", () => {
    // November's clock-stamped deals stay as they are until the owner has
    // reviewed them; and a real demo is not undone by a missed follow-up.
    expect(plan("no_show", { curCompleted: true })).toEqual({});
  });

  it("clears the no-show flag when the firm re-books", () => {
    expect(plan("no_show", { hasUpcoming: true, curOutcome: "no_show" })).toEqual({ sw_demo_outcome: "" });
    expect(plan(null, { hasUpcoming: true, curOutcome: "no_show" })).toEqual({ sw_demo_outcome: "" });
    expect(plan(null, { hasUpcoming: true })).toEqual({});
  });

  it("upgrades a no-show to attended when the evidence turns up late", () => {
    expect(plan("attended", { curOutcome: "no_show" })).toEqual({ sw_demo_completed: "true", sw_demo_outcome: "attended" });
  });

  it("writes nothing while undecided", () => {
    expect(plan(null)).toEqual({});
    expect(plan(null, { curOutcome: "no_show" })).toEqual({});
  });
});

describe("slotFacts", () => {
  const start = new Date("2026-11-11T19:30:00Z");
  const booked: BookedSlot = { start, end: new Date("2026-11-11T20:00:00Z"), markedNoShow: false, hosts: ["chris@silentwitness.ai"] };
  const who = { email: "chuck@gmail.com", name: "Chuck McMillan", contactId: "c1", dealIds: ["d1"] };
  const at = (iso: string) => Date.parse(iso);
  const ev = (over: Partial<DemoEvidence> = {}): DemoEvidence => ({ recordings: [], meetings: [], recorders: new Set(["chris@silentwitness.ai"]), ...over });
  const rec = (over: Partial<DemoEvidence["recordings"][number]>) => ({ at: at("2026-11-11T19:19:00Z"), title: "Somebody and Chris Sanz", dealId: null, contactIds: [], emails: [], ...over });

  it("expects a recording only when a host is on Read.ai", () => {
    expect(slotFacts(ev(), booked, who).recordingExpected).toBe(true);
    expect(slotFacts(ev(), { ...booked, hosts: ["rami@silentwitness.ai"] }, who).recordingExpected).toBe(false);
  });

  it("matches a recording by deal, contact or email around the slot", () => {
    expect(slotFacts(ev({ recordings: [rec({ dealId: "d1" })] }), booked, who).recorded).toBe(true);
    expect(slotFacts(ev({ recordings: [rec({ contactIds: ["c1"] })] }), booked, who).recorded).toBe(true);
    expect(slotFacts(ev({ recordings: [rec({ emails: ["chuck@gmail.com"] })] }), booked, who).recorded).toBe(true);
    expect(slotFacts(ev({ recordings: [rec({ dealId: "other" })] }), booked, who).recorded).toBe(false);
    // The same firm's call three days later is not this demo.
    expect(slotFacts(ev({ recordings: [rec({ dealId: "d1", at: at("2026-11-14T19:30:00Z") })] }), booked, who).recorded).toBe(false);
    // Moved to later the same day: still this demo.
    expect(slotFacts(ev({ recordings: [rec({ dealId: "d1", at: at("2026-11-12T01:00:00Z") })] }), booked, who).recorded).toBe(true);
  });

  it("matches a call filed on the person's OTHER deal by the name in its title", () => {
    // Chuck McMillan: booked under one identity, recorded under Quantum Alliance.
    expect(slotFacts(ev({ recordings: [rec({ title: "Chuck McMillan and Chris Sanz", dealId: "quantum" })] }), booked, who).recorded).toBe(true);
    // Name alone is only trusted close to the slot, and as whole words.
    expect(slotFacts(ev({ recordings: [rec({ title: "Chuck McMillan and Chris Sanz", at: at("2026-11-11T23:00:00Z") })] }), booked, who).recorded).toBe(false);
    expect(slotFacts(ev({ recordings: [rec({ title: "Chuck McMillano and Chris Sanz" })] }), booked, who).recorded).toBe(false);
    expect(slotFacts(ev({ recordings: [rec({ title: "Al and Chris Sanz" })] }), booked, { ...who, name: "Al" }).recorded).toBe(false);
  });

  it("reads the rep's mark off the HubSpot meeting at that time", () => {
    const m = (outcome: "completed" | "no_show", over: Partial<DemoEvidence["meetings"][number]> = {}) => ({ at: start.getTime(), contactId: "c1", dealId: null, outcome, ...over });
    expect(slotFacts(ev({ meetings: [m("no_show")] }), booked, who).meetingOutcome).toBe("no_show");
    expect(slotFacts(ev({ meetings: [m("no_show"), m("completed", { contactId: null, dealId: "d1" })] }), booked, who).meetingOutcome).toBe("completed");
    expect(slotFacts(ev({ meetings: [m("completed", { contactId: "someone-else" })] }), booked, who).meetingOutcome).toBeNull();
    expect(slotFacts(ev({ meetings: [m("completed", { at: at("2026-11-13T19:30:00Z") })] }), booked, who).meetingOutcome).toBeNull();
  });
});

describe("meetingOutcomeOf", () => {
  it("reads HubSpot's values and ignores the ones that say nothing", () => {
    expect(meetingOutcomeOf("COMPLETED")).toBe("completed");
    expect(meetingOutcomeOf("NO_SHOW")).toBe("no_show");
    expect(meetingOutcomeOf("No show")).toBe("no_show");
    for (const v of ["SCHEDULED", "RESCHEDULED", "CANCELED", "", null, undefined]) expect(meetingOutcomeOf(v)).toBeNull();
  });
});
