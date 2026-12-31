import { describe, expect, it } from "vitest";
import { CS_STAGES as CS, SALES_STAGES as S } from "@/lib/hubspot/stages";
import type { CsSession } from "@/lib/cs-sessions";
import { csStartStage, planFirm, type MoveFirm, type MoveSalesDeal } from "@/lib/stage-moves";

const now = new Date("2026-12-26T12:00:00Z");
const deal = (o: Partial<MoveSalesDeal> = {}): MoveSalesDeal => ({ id: "d1", name: "Deal", stage: S.demoCompleted, companyId: "1", contactId: null, createdAt: "2026-12-01T00:00:00Z", onboardingDate: null, onboardingOutcome: null, ...o });
const firm = (o: Partial<MoveFirm> = {}): MoveFirm => ({ id: "1", name: "Firm", paid: null, pausedSubId: null, cancelledAt: null, firstCaseAt: null, lastCaseAt: null, sales: [], cs: null, sessions: [], ...o });
const paid = { since: "2026-12-20T00:00:00Z", why: "Stripe payment", livePlan: true };
const go = (o: Partial<MoveFirm>) => planFirm(firm(o), now).map((m) => [m.pipeline, m.dealId, m.to]);

describe("sales moves", () => {
  it("closes the deal when the firm pays, not on a first case alone", () => {
    expect(go({ paid, sales: [deal()] })).toEqual([["sales", "d1", S.closedWon], ["cs", null, CS.firstCasePending]]);
    expect(go({ firstCaseAt: "2026-12-20", sales: [deal()] }).filter((m) => m[0] === "sales")).toEqual([]);
  });
  it("closes one deal per firm, never one opened after the payment", () => {
    expect(go({ paid, sales: [deal(), deal({ id: "d2", stage: S.closedWon })] }).filter((m) => m[0] === "sales")).toEqual([]);
    expect(go({ paid, sales: [deal({ createdAt: "2026-12-25T00:00:00Z" })] }).filter((m) => m[0] === "sales")).toEqual([]);
    expect(go({ paid, sales: [deal({ stage: S.closedLost })] }).filter((m) => m[0] === "sales")).toEqual([]);
  });
  it("follows the onboarding appointment", () => {
    const d = (o: Partial<MoveSalesDeal>) => go({ sales: [deal(o)] }).filter((m) => m[0] === "sales").map((m) => m[2]);
    expect(d({ onboardingDate: "2026-12-29" })).toEqual([S.onboardingScheduled]);
    expect(d({ onboardingDate: "2026-12-20" })).toEqual([]);
    expect(d({ onboardingDate: "2026-12-20", onboardingOutcome: "no_show", stage: S.onboardingScheduled })).toEqual([S.onboardingNoShow]);
    expect(d({ onboardingDate: "2026-12-29", stage: S.onboardingNoShow })).toEqual([S.onboardingScheduled]);
    expect(d({ onboardingDate: "2026-12-20", onboardingOutcome: "attended", stage: S.onboardingScheduled })).toEqual([S.onboardingCompleted]);
    expect(d({ onboardingDate: "2026-12-29", stage: S.nurture })).toEqual([]);
  });
  it("gives a re-booked appointment its own key, so it can move again", () => {
    const key = (date: string) => planFirm(firm({ sales: [deal({ onboardingDate: date })] }), now)[0].key;
    expect(key("2026-12-29")).not.toBe(key("2026-12-30"));
  });
});

describe("customer success moves", () => {
  it("opens a CS deal when onboarding is booked, before any payment", () => {
    expect(go({ sales: [deal({ stage: S.onboardingScheduled })] })).toEqual([["cs", null, CS.attorneyOnboardingScheduled]]);
    expect(go({ sales: [deal()] })).toEqual([]);
  });
  it("starts an existing customer where it stands", () => {
    const at = (o: Partial<MoveFirm>) => csStartStage(firm(o), now)?.stage;
    expect(at({ paid, firstCaseAt: "2026-08-01", lastCaseAt: "2026-12-10" })).toBe(CS.activeAccount);
    expect(at({ paid, firstCaseAt: "2026-12-10", lastCaseAt: "2026-12-10" })).toBe(CS.firstCaseSubmitted);
    expect(at({ paid, firstCaseAt: "2026-08-01", lastCaseAt: "2026-09-10" })).toBe(CS.reengagement);
    expect(at({ paid, pausedSubId: "s" })).toBe(CS.cancelledOrPaused);
    expect(at({ paid: { ...paid, livePlan: false }, cancelledAt: "2026-11-01" })).toBe(CS.cancelledOrPaused);
    expect(at({ paid: { ...paid }, cancelledAt: "2026-11-01" })).toBe(CS.firstCasePending);
  });
  it("moves on the first case, and leaves later stages alone", () => {
    const at = (stage: string, o: Partial<MoveFirm> = {}) => go({ cs: { id: "c1", stage }, firstCaseAt: "2026-12-20", ...o });
    expect(at(CS.firstCasePending)).toEqual([["cs", "c1", CS.firstCaseSubmitted]]);
    expect(at(CS.teamOnboarding)).toEqual([]);
    expect(at(CS.activeAccount, { cancelledAt: "2026-12-24" })).toEqual([["cs", "c1", CS.cancelledOrPaused]]);
    expect(at(CS.cancelledOrPaused, { cancelledAt: "2026-12-24" })).toEqual([]);
  });
  it("marks a missed onboarding in both pipelines", () => {
    expect(go({ cs: { id: "c1", stage: CS.attorneyOnboardingScheduled }, sales: [deal({ stage: S.onboardingScheduled, onboardingDate: "2026-12-24", onboardingOutcome: "no_show" })] }))
      .toEqual([["sales", "d1", S.onboardingNoShow], ["cs", "c1", CS.onboardingNoShow]]);
  });
});

describe("moves from booked sessions", () => {
  const session = (type: CsSession["type"], status: CsSession["status"], start = status === "upcoming" ? "2026-12-29T18:00:00Z" : "2026-12-22T18:00:00Z"): CsSession =>
    ({ uri: `${type}${start}`, type, email: "a@firm.com", name: "A", companyId: "1", start, end: start, bookedAt: "2026-12-21T00:00:00Z", status });
  const at = (stage: string, sessions: CsSession[], o: Partial<MoveFirm> = {}) =>
    go({ cs: { id: "c1", stage }, sessions, ...o }).filter((m) => m[0] === "cs").map((m) => m[2]);
  const withCase = { firstCaseAt: "2026-12-20" };

  it("opens the CS deal at the session that was booked", () => {
    const open = (s: CsSession[], o: Partial<MoveFirm> = {}) => go({ sales: [deal()], sessions: s, ...o }).map((m) => m[2]);
    expect(open([session("discovery", "upcoming")])).toEqual([CS.discoveryCallScheduled]);
    expect(open([session("attorney", "upcoming")])).toEqual([CS.attorneyOnboardingScheduled]);
    expect(open([session("case_manager", "upcoming")])).toEqual([CS.teamOnboarding]);
    expect(open([session("review", "upcoming")])).toEqual([]);
    expect(open([session("discovery", "held")], { sales: [deal({ stage: S.closedLost })] })).toEqual([]);
  });
  it("follows a first session from booked to held or missed", () => {
    expect(at(CS.discoveryCallScheduled, [session("discovery", "held")])).toEqual([CS.firstCasePending]);
    expect(at(CS.attorneyOnboardingScheduled, [session("attorney", "missed")])).toEqual([CS.onboardingNoShow]);
    expect(at(CS.onboardingNoShow, [session("attorney", "missed"), session("discovery", "upcoming")])).toEqual([CS.discoveryCallScheduled]);
    expect(at(CS.firstCasePending, [session("attorney", "upcoming")])).toEqual([CS.attorneyOnboardingScheduled]);
    expect(at(CS.firstCasePending, [session("attorney", "held"), session("discovery", "upcoming")])).toEqual([]);
    expect(at(CS.attorneyOnboardingScheduled, [session("attorney", "unconfirmed")])).toEqual([]);
  });
  it("uses the rep's own result when nothing shows whether the session ran", () => {
    expect(at(CS.attorneyOnboardingScheduled, [session("attorney", "unconfirmed")],
      { sales: [deal({ stage: S.closedWon, onboardingDate: "2026-12-22", onboardingOutcome: "attended" })] })).toEqual([CS.firstCasePending]);
  });
  it("moves trainings through team onboarding to activated", () => {
    expect(at(CS.firstCaseSubmitted, [session("intake", "upcoming")], withCase)).toEqual([CS.teamOnboarding]);
    expect(at(CS.teamOnboarding, [session("intake", "held")])).toEqual([]);
    expect(at(CS.teamOnboarding, [session("intake", "held")], withCase)).toEqual([CS.activated]);
    expect(at(CS.teamOnboarding, [session("intake", "held"), session("case_manager", "upcoming")], withCase)).toEqual([]);
    expect(at(CS.attorneyOnboardingScheduled, [session("attorney", "upcoming"), session("intake", "upcoming")])).toEqual([]);
    expect(at(CS.firstCaseSubmitted, [session("intake", "missed")], withCase)).toEqual([]);
  });
  it("confirms an active account on a held review, and never moves one back", () => {
    expect(at(CS.activated, [session("review", "held")], withCase)).toEqual([CS.activeAccount]);
    expect(at(CS.activated, [session("review", "upcoming")], withCase)).toEqual([]);
    for (const s of [CS.activeAccount, CS.reengagement, CS.cancelledOrPaused]) {
      expect(at(s, [session("intake", "upcoming"), session("attorney", "upcoming"), session("review", "held")], withCase)).toEqual([]);
    }
  });
});
