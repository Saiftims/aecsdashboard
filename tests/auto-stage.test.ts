import { describe, expect, it } from "vitest";
import { planOutcomeWrite } from "@/lib/demo-outcome";
import { SALES_STAGES as S } from "@/lib/hubspot/stages";
import { isOnboardingEvent } from "@/lib/sync/calendly";

const plan = (verdict: "attended" | "no_show" | null, over: Partial<Parameters<typeof planOutcomeWrite>[0]> = {}) =>
  planOutcomeWrite({ verdict, hasUpcoming: false, curCompleted: false, curOutcome: "", curStage: S.demoScheduled, autoMoves: true, ...over });

describe("automatic demo moves", () => {
  it("moves a missed demo to Demo No-Show once", () => {
    expect(plan("no_show")).toEqual({ sw_demo_outcome: "no_show", dealstage: S.demoNoShow });
    expect(plan("no_show", { curOutcome: "no_show" })).toEqual({});
  });
  it("does not overrule a rep who moved a recorded no-show by hand", () => {
    expect(plan("no_show", { curOutcome: "no_show", curStage: S.demoCompleted })).toEqual({});
    expect(plan("no_show", { curOutcome: "no_show", curStage: S.attemptingContact })).toEqual({});
  });
  it("puts a re-booked no-show back in Demo Scheduled", () => {
    expect(plan(null, { hasUpcoming: true, curOutcome: "no_show", curStage: S.demoNoShow }))
      .toEqual({ sw_demo_outcome: "", dealstage: S.demoScheduled });
  });
  it("moves an attended demo to Demo Completed, even with a follow-up booked", () => {
    expect(plan("attended")).toMatchObject({ dealstage: S.demoCompleted, sw_demo_completed: "true" });
    expect(plan("attended", { hasUpcoming: true })).toEqual({ sw_demo_outcome: "attended", dealstage: S.demoCompleted });
  });
  it("leaves later, won, lost and parked deals where they are", () => {
    for (const s of [S.postDemo, S.onboardingScheduled, S.closedWon, S.closedLost, S.nurture, S.notAFit]) {
      expect(plan("attended", { curStage: s }).dealstage).toBeUndefined();
      expect(plan("no_show", { curStage: s }).dealstage).toBeUndefined();
    }
  });
  it("keeps the old behaviour while the switch is off", () => {
    expect(plan("no_show", { autoMoves: false })).toEqual({ sw_demo_outcome: "no_show" });
  });
});

describe("isOnboardingEvent", () => {
  it("knows an onboarding call from a demo", () => {
    expect(isOnboardingEvent({ name: "Silent Witness onboarding" })).toBe(true);
    expect(isOnboardingEvent({ name: "Case Submission Call" })).toBe(true);
    expect(isOnboardingEvent({ name: "30 Minute Meeting" })).toBe(false);
    expect(isOnboardingEvent({ name: "Silent Witness Discovery & Next Steps" })).toBe(false);
  });
});
