import { describe, expect, it } from "vitest";
import { csSessionType, isCustomerStaffDeal, mergeSessions, sameSessions, type CsSession } from "@/lib/cs-sessions";
import { CS_STAGES as CS, SALES_STAGES as S } from "@/lib/hubspot/stages";
import { buildOnboardingReport, type StageDeal } from "@/lib/onboarding-report";
import { isInterviewEvent } from "@/lib/sync/calendly";

const now = new Date("2027-01-20T18:00:00Z");
const session = (o: Partial<CsSession> = {}): CsSession => ({
  uri: "u1", type: "attorney", email: "a@firm.com", name: "A", companyId: "1",
  start: "2027-01-18T18:00:00Z", end: "2027-01-18T18:30:00Z", bookedAt: "2027-01-15T00:00:00Z", status: "held", ...o,
});

describe("csSessionType", () => {
  it("knows the five customer links by the names Calendly shows", () => {
    const t = (name: string) => csSessionType({ name });
    expect(t("Silent Witness | Attorney Onboarding & Case Submission")).toBe("attorney");
    expect(t("Silent Witness Discovery & Next Steps")).toBe("discovery");
    expect(t("Silent Witness | Case Manager Training & Onboarding")).toBe("case_manager");
    expect(t("Silent Witness | Intake Team Training & Onboarding")).toBe("intake");
    expect(t("Silent Witness | Monthly Account Review")).toBe("review");
  });
  it("keeps the older onboarding links, and leaves demos alone", () => {
    expect(csSessionType({ name: "Silent Witness onboarding" })).toBe("attorney");
    expect(csSessionType({ name: "Case Submission Call" })).toBe("attorney");
    for (const name of ["30 Minute Meeting", "30 Minute Demo", "Silent Witness Demo: Reconstruction & Biomechanics", "Expert Consultation"]) {
      expect(csSessionType({ name })).toBeNull();
    }
  });
  it("never treats a session Saif hosts as a job interview", () => {
    const ev = { uri: "u", status: "active", start_time: "2027-01-18T18:00:00Z", event_memberships: [{ user_email: "saif@silentwitness.ai" }] };
    expect(isInterviewEvent({ ...ev, name: "30 Minute Meeting" })).toBe(true);
    expect(isInterviewEvent({ ...ev, name: "Silent Witness | Intake Team Training & Onboarding" })).toBe(false);
  });
});

describe("session list", () => {
  it("replaces what Calendly still reports, and keeps older history", () => {
    const old = session({ uri: "old", start: "2026-10-01T00:00:00Z" });
    const cancelled = session({ uri: "gone" });
    expect(mergeSessions([old, cancelled], [session()], "2026-11-20T00:00:00Z", now).map((s) => s.uri)).toEqual(["old", "u1"]);
  });
  it("ignores key order when checking for a change", () => {
    const a = session();
    expect(sameSessions([a], [Object.fromEntries(Object.entries(a).reverse()) as unknown as CsSession])).toBe(true);
    expect(sameSessions([a], [session({ status: "missed" })])).toBe(false);
  });
  it("does not count a customer's staff as a new lead", () => {
    const training = [session({ type: "case_manager", bookedAt: "2027-01-15T10:00:00Z" })];
    expect(isCustomerStaffDeal(training, ["a@firm.com"], "2027-01-15T10:02:00Z")).toBe(true);
    expect(isCustomerStaffDeal(training, ["a@firm.com"], "2027-01-02T10:00:00Z")).toBe(false);
    expect(isCustomerStaffDeal([session()], ["a@firm.com"], "2027-01-16T00:00:00Z")).toBe(false);
  });
});

describe("weekly onboarding report", () => {
  const d = (id: string, stage: string, entered: string): StageDeal =>
    ({ hubspot_id: id, name: `Firm ${id} - Customer Success`, stage, company_hubspot_id: id, properties: { hs_v2_date_entered_current_stage: entered } });
  const build = (o: Partial<Parameters<typeof buildOnboardingReport>[0]>) =>
    buildOnboardingReport({ sales: [], cs: [], sessions: [], firmName: new Map(), now, ...o });

  it("counts each stage, and leaves the migration out of the moves", () => {
    const r = build({ cs: [d("1", CS.firstCasePending, "2027-01-19T00:00:00Z"), d("2", CS.firstCasePending, "2026-12-26T18:00:00Z"), d("3", CS.activeAccount, "2026-12-26T18:00:00Z")] });
    expect(r.cs.find((x) => x.id === CS.firstCasePending)).toMatchObject({ count: 2, movedIn: 1, stuck: 1 });
    expect(r.cs.find((x) => x.id === CS.activeAccount)).toMatchObject({ count: 1, stuck: null });
    expect(r.moved.map((m) => m.firm)).toEqual(["Firm 1"]);
    const early = buildOnboardingReport({ sales: [d("9", S.onboardingNoShow, "2026-12-26T18:00:00Z")], cs: [], sessions: [], firmName: new Map(), now: new Date("2026-12-30T00:00:00Z") });
    expect(early.moved).toEqual([]);
  });
  it("lists stuck firms once, and not when something is booked", () => {
    const cs = [d("1", CS.onboardingNoShow, "2026-12-28T00:00:00Z"), d("2", CS.firstCasePending, "2026-12-28T00:00:00Z")];
    const sessions = [session({ status: "missed" }), session({ uri: "u2", companyId: "2", status: "upcoming", start: "2027-01-22T00:00:00Z" })];
    const r = build({ cs, sessions });
    expect(r.attention).toHaveLength(1);
    expect(r.attention[0]).toMatchObject({ companyId: "1", detail: "Missed attorney onboarding & first case on Jan 18, not re-booked" });
  });
  it("raises an onboarding no-show in the sales pipeline straight away", () => {
    const r = build({ sales: [d("5", S.onboardingNoShow, "2027-01-19T00:00:00Z"), d("6", S.postDemo, "2026-12-28T00:00:00Z")] });
    expect(r.attention.map((a) => [a.companyId, a.detail])).toEqual([["5", "Missed onboarding, nothing re-booked"]]);
  });
  it("counts sessions by result", () => {
    const r = build({ sessions: [session(), session({ uri: "u2", status: "unconfirmed" }), session({ uri: "u3", status: "upcoming", start: "2027-01-22T00:00:00Z" })] });
    expect(r.sessions[0]).toMatchObject({ booked: 3, held: 1, missed: 0, unconfirmed: 1, upcoming: 1 });
  });
});
