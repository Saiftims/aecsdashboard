import { describe, expect, it } from "vitest";
import {
  classifyAccountLifecycle,
  computeAccountHealth,
  computeOnboarding,
  computePriority,
  detectExpansion,
  estimateMonthlyVolume,
  normalizeCmsLabel,
  normalizeStateCode,
  planCategory,
} from "@/lib/cs-portfolio";

describe("cs-portfolio normalization", () => {
  it("normalizes US state names and 2-letter codes", () => {
    expect(normalizeStateCode("California")).toBe("CA");
    expect(normalizeStateCode("ca")).toBe("CA");
    expect(normalizeStateCode("Florida")).toBe("FL");
    expect(normalizeStateCode("Ontario")).toBe("Ontario");
    expect(normalizeStateCode("")).toBeNull();
  });

  it("normalizes CMS labels and ignores unknown/none", () => {
    expect(normalizeCmsLabel("filevine")).toBe("Filevine");
    expect(normalizeCmsLabel("needles_neos")).toBe("Needles / Neos");
    expect(normalizeCmsLabel("smartadvocate")).toBe("SmartAdvocate");
    expect(normalizeCmsLabel("unknown")).toBeNull();
    expect(normalizeCmsLabel("none")).toBeNull();
  });

  it("estimates monthly volume in priority order: HubSpot exact -> Read.ai MVA -> Deal -> tier -> total caseload", () => {
    expect(estimateMonthlyVolume({ hubspotEstimate: 30, readAiMva: 12, volumeTier: "1_10" })).toEqual({ volume: 30, source: "hubspot" });
    expect(estimateMonthlyVolume({ hubspotEstimate: "", readAiMva: 15, volumeTier: "1_10" })).toEqual({ volume: 15, source: "readai" });
    expect(estimateMonthlyVolume({ dealEstimate: 22, volumeTier: "1_10" })).toEqual({ volume: 22, source: "deal" });
    expect(estimateMonthlyVolume({ volumeTier: "26_50" })).toEqual({ volume: 38, source: "tier" });
    expect(estimateMonthlyVolume({ dealVolumeTier: "11_25" })).toEqual({ volume: 18, source: "tier" });
    expect(estimateMonthlyVolume({ totalCaseload: 120 })).toEqual({ volume: 10, source: "caseload" });
    expect(estimateMonthlyVolume({ totalCaseload: 250 })).toEqual({ volume: 21, source: "caseload" });
    expect(estimateMonthlyVolume({})).toEqual({ volume: null, source: null });
  });

  it("classifies Stripe and HubSpot plans consistently", () => {
    expect(planCategory("Solo Plan", false)).toEqual({ key: "solo", label: "Solo" });
    expect(planCategory("Boutique V2", false)).toEqual({ key: "boutique", label: "Boutique" });
    expect(planCategory("Growth", false)).toEqual({ key: "growth", label: "Growth" });
    expect(planCategory("Powerhouse", false)).toEqual({ key: "custom", label: "Custom / Powerhouse" });
    expect(planCategory(null, true)).toEqual({ key: "flat", label: "Flat plan" });
    expect(planCategory(null, false)).toEqual({ key: "transactional", label: "Transactional" });
  });
});

describe("computeOnboarding", () => {
  it("calculates percentage across the 5 real activation milestones", () => {
    expect(computeOnboarding({ signedUp: true, hasPlanOrPaid: true, casesLifetime: 3, expertReviewCompleted: false }).pct).toBe(100);
    expect(computeOnboarding({ signedUp: true, hasPlanOrPaid: true, casesLifetime: 1, expertReviewCompleted: false }).pct).toBe(60);
    expect(computeOnboarding({ signedUp: true, hasPlanOrPaid: false, casesLifetime: 0, expertReviewCompleted: false }).pct).toBe(20);
  });
});

describe("computeAccountHealth", () => {
  const base = {
    churned: false,
    cancelPending: false,
    pastDue: false,
    daysSinceLastCase: 4,
    cases30d: 4,
    casesPrev30d: 3,
    cycleCases: 4,
    allowance: 5,
    cycleProgress: 0.7,
    activeUsers30d: 2,
    contactCount: 3,
    estimatedMonthlyCases: 10,
    daysSinceLastTouch: 5,
    ageDays: 90,
    openIssues: 0,
    paying: true,
  };

  it("scores active, well-adopted accounts as healthy", () => {
    const res = computeAccountHealth(base);
    expect(res.bucket).toBe("healthy");
    expect(res.score).toBeGreaterThanOrEqual(75);
  });

  it("marks canceled accounts as churned with score 0", () => {
    const res = computeAccountHealth({ ...base, churned: true });
    expect(res.bucket).toBe("churned");
    expect(res.score).toBe(0);
  });

  it("marks paused Stripe subscriptions as paused (between at risk and churned)", () => {
    const res = computeAccountHealth({ ...base, paused: true, pauseResumesAt: "2027-02-01T00:00:00Z" });
    expect(res.bucket).toBe("paused");
    expect(res.score).toBeNull();
    expect(res.factors[0].note).toContain("paused");
    expect(res.factors[0].note).toContain("2027-02-01");
  });

  it("returns insufficient (null score) instead of scoring missing factors as zero", () => {
    const res = computeAccountHealth({
      ...base,
      daysSinceLastCase: null,
      cases30d: 0,
      casesPrev30d: 0,
      cycleCases: 0,
      allowance: null,
      activeUsers30d: 0,
      contactCount: 0,
      estimatedMonthlyCases: null,
      daysSinceLastTouch: null,
      ageDays: 5,
      paying: false,
    });
    expect(res.bucket).toBe("insufficient");
    expect(res.score).toBeNull();
  });

  it("forces pending cancellations and past-due accounts into at risk", () => {
    expect(computeAccountHealth({ ...base, cancelPending: true }).bucket).toBe("risk");
    expect(computeAccountHealth({ ...base, pastDue: true }).bucket).toBe("risk");
  });

  it("uses total firm staffCount over HubSpot contactCount for adoption scoring", () => {
    const res = computeAccountHealth({ ...base, activeUsers30d: 2, staffCount: 25, contactCount: 2 });
    const adopt = res.factors.find((f) => f.key === "adoption")!;
    expect(adopt.note).toContain("2 of 25 total staff");
    expect(adopt.score).toBe(30); // 2/25 = 8% (<10%), not 2/2 small-practice 94
  });
});

describe("detectExpansion & computePriority", () => {
  it("flags expansion when cycle usage exceeds allowance or approaches it with firm volume headroom", () => {
    expect(detectExpansion({
      churned: false, cancelPending: false, cycleCases: 6, allowance: 5,
      cases30d: 6, casesPrev30d: 4, estimatedMonthlyCases: null,
    }).expansion).toBe(true);

    expect(detectExpansion({
      churned: false, cancelPending: false, cycleCases: 4, allowance: 5,
      cases30d: 4, casesPrev30d: 3, estimatedMonthlyCases: 20,
    }).expansion).toBe(true);

    expect(detectExpansion({
      churned: false, cancelPending: true, cycleCases: 6, allowance: 5,
      cases30d: 6, casesPrev30d: 4, estimatedMonthlyCases: 20,
    }).expansion).toBe(false);

    expect(detectExpansion({
      churned: false, paused: true, cancelPending: false, cycleCases: 6, allowance: 5,
      cases30d: 6, casesPrev30d: 4, estimatedMonthlyCases: 20,
    }).expansion).toBe(false);
  });

  it("ranks pending cancellations and imminent unused-allowance renewals at the top", () => {
    const cancel = computePriority({
      churned: false, healthBucket: "risk", healthScore: 30, cancelPending: true, pastDue: false,
      renewalDays: 10, renewalDate: "2026-12-28", cycleCases: 0, cycleAllowance: 5,
      daysSinceLastCase: 20, paying: true, ageDays: 60, openIssues: 0, expertReviewMissing: false,
      mrr: 500, openTask: null, nextCsAction: null, nextCsActionDue: null,
      primaryContactName: "Jane Doe", signedUpNoCase: false, expansionReason: null,
    });
    const healthy = computePriority({
      churned: false, healthBucket: "healthy", healthScore: 90, cancelPending: false, pastDue: false,
      renewalDays: 25, renewalDate: "2027-01-12", cycleCases: 4, cycleAllowance: 5,
      daysSinceLastCase: 3, paying: true, ageDays: 90, openIssues: 0, expertReviewMissing: false,
      mrr: 300, openTask: null, nextCsAction: null, nextCsActionDue: null,
      primaryContactName: "John Smith", signedUpNoCase: false, expansionReason: null,
    });
    expect(cancel.score).toBeGreaterThan(healthy.score);
    expect(cancel.action).toContain("Jane Doe");
  });

  it("classifies paused Stripe subscriptions and churned accounts (canceled/removed sub or 90d+ transactional inactivity)", () => {
    const baseLife = {
      hasLiveSub: false,
      liveSubPaused: false,
      hsFlatActive: false,
      hasCanceledOrEndedSub: false,
      hadPreviousSubscription: false,
      hsFlatCanceled: false,
      explicitChurned: false,
      daysSinceLastCase: 10,
      ageDays: 120,
    };

    // Stripe subscription paused -> paused (not churned)
    expect(classifyAccountLifecycle({ ...baseLife, hasLiveSub: true, liveSubPaused: true, daysSinceLastCase: 150 }))
      .toEqual({ paused: true, churned: false, churnReason: null });

    // Canceled subscription -> churned
    expect(classifyAccountLifecycle({ ...baseLife, hasCanceledOrEndedSub: true }).churned).toBe(true);

    // Removed subscription (subscribed_at on file, no live sub now) -> churned
    expect(classifyAccountLifecycle({ ...baseLife, hadPreviousSubscription: true }).churned).toBe(true);

    // Transactional with 89d since last case -> NOT churned
    expect(classifyAccountLifecycle({ ...baseLife, daysSinceLastCase: 89 })).toEqual({ paused: false, churned: false, churnReason: null });

    // Transactional with 90d since last case -> churned
    const tx90 = classifyAccountLifecycle({ ...baseLife, daysSinceLastCase: 90 });
    expect(tx90.churned).toBe(true);
    expect(tx90.churnReason).toContain("90 days");

    // Transactional signed up 90+ days ago with 0 cases -> churned
    expect(classifyAccountLifecycle({ ...baseLife, daysSinceLastCase: null, ageDays: 95 }).churned).toBe(true);

    // Newly signed-up transactional firm (<90d, 0 cases) -> NOT churned
    expect(classifyAccountLifecycle({ ...baseLife, daysSinceLastCase: null, ageDays: 30 }).churned).toBe(false);

    // Active unpaused subscriber inactive 120d -> NOT churned (at risk instead)
    expect(classifyAccountLifecycle({ ...baseLife, hasLiveSub: true, daysSinceLastCase: 120 })).toEqual({ paused: false, churned: false, churnReason: null });
  });
});
