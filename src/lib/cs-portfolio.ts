/** Revamped Customer Success portfolio engine (2026-12-18).
 *
 * Powers the focused Customer Success operational workspace (`/cs`) from live
 * Supabase mirrors of HubSpot, Stripe, PostHog cases, and Read.ai:
 *   - 7 interactive portfolio buckets: Total, Healthy, Needs attention
 *     (including Insufficient data), At risk, Paused (Stripe subscription
 *     paused), Churned (canceled/removed subscription or transactional with
 *     90+ days since last case), Expansion (overlaps)
 *   - Composite 0-100 account health score with explicit "Insufficient" state
 *     when fewer than 2 scoring factors are available (missing factors are
 *     never scored as zero)
 *   - Real onboarding milestone progress (app signup, active billing/plan,
 *     1st case, 2nd case, activated 3+ cases / expert review)
 *   - Period-aware usage (This month / 30d / 90d / 6m) vs plan allowance
 *     (`includedCases` from Stripe plan, else HubSpot monthly target)
 *   - Multi-user adoption (unique active submitters / known firm contacts)
 *   - Share of wallet (verified period cases / estimated monthly MVA cases,
 *     showing "Unknown" when no volume estimate is on file)
 *   - Ranked "Today's priorities" queue with real tasks, renewal urgency,
 *     pending cancellations, inactivity, and activation stalls */
import { REAL_DESPITE_STAFF_EMAIL as REAL } from "@/lib/cases/provider";
import { SALES_STAGES } from "@/lib/hubspot/stages";
import { firmPlanAmount, firmPlanEnd } from "@/lib/queries";
import { includedCases } from "@/lib/subscribers";
import { selectAll, supabaseService } from "@/lib/supabase/server";
import { stateCentroidFallback } from "@/lib/us-geo";

export type CsPeriodId = "this_month" | "30d" | "90d" | "6m";

export type CsHealthBucket = "healthy" | "attention" | "risk" | "paused" | "churned" | "insufficient";

export interface CsPeriodMetrics {
  cases: number;
  prevCases: number;
  activeUsers: number;
  activeSubmitterEmails: string[];
  /** Number of months spanned by this period (used to scale monthly allowance & wallet). */
  months: number;
}

export interface CsHealthFactor {
  key: string;
  label: string;
  weight: number;
  score: number | null;
  missing: boolean;
  note: string;
}

export interface CsOnboardingMilestone {
  id: string;
  label: string;
  done: boolean;
}

export interface CsAccount {
  companyId: string;
  firm: string;
  domain: string | null;
  ownerId: string | null;
  ownerName: string;
  ownerFirst: string;
  segment: "small" | "mid_size" | "large" | "strategic";
  address: string | null;
  city: string | null;
  state: string | null;
  zip: string | null;
  phone: string | null;
  territory: string | null;
  lat: number | null;
  lng: number | null;
  geoPrecision: "street" | "zip" | "city" | "state" | null;
  cms: string | null;
  planName: string;
  planKey: string;
  mrr: number;
  paying: boolean;
  paused: boolean;
  pauseResumesAt: string | null;
  churned: boolean;
  churnReason: string | null;
  cancelPending: boolean;
  pastDue: boolean;
  renewalDate: string | null;
  renewalDays: number | null;
  cycleStart: string | null;
  cycleCases: number;
  cycleAllowance: number | null;
  monthlyAllowance: number | null;
  casesLifetime: number;
  casesThisMonth: number;
  cases30d: number;
  lastCaseAt: string | null;
  daysSinceLastCase: number | null;
  lastTouchAt: string | null;
  daysSinceLastTouch: number | null;
  signedUpAt: string | null;
  customerSince: string | null;
  /** Estimated eligible monthly MVA cases from HubSpot, deals, or Read.ai (null = Unknown). */
  estimatedMonthlyCases: number | null;
  estimatedVolumeSource: "hubspot" | "deal" | "readai" | "tier" | "caseload" | null;
  /** Total active caseload on file from HubSpot / Read.ai (when stated). */
  totalCaseload: number | null;
  caseloadNotes: string | null;
  /** Total staff headcount at the firm from HubSpot `numberofemployees` (LLM-enriched when missing). */
  staffCount: number | null;
  staffCountSource: "hubspot" | "contacts" | null;
  /** Known non-archived contacts at this firm (fallback & search). */
  contactCount: number;
  primaryContactName: string | null;
  searchContacts: string[];
  openIssues: number;
  expertReviewMissing: boolean;
  openTask: { id: string; title: string; dueAt: string | null; overdue: boolean } | null;
  nextAction: string;
  nextActionDue: string | null;
  /** Stage of the firm's Customer Success deal in HubSpot; null = no CS deal. */
  csStage: string | null;
  onboardingPct: number;
  onboardingMilestones: CsOnboardingMilestone[];
  healthScore: number | null;
  healthBucket: CsHealthBucket;
  healthFactors: CsHealthFactor[];
  expansion: boolean;
  expansionReason: string | null;
  priorityScore: number;
  prioritySignalCode: string;
  priorityWhy: string;
  periods: Record<CsPeriodId, CsPeriodMetrics>;
}

export interface CsOwnerOption {
  id: string;
  name: string;
}

export interface CsPortfolioData {
  generatedAt: string;
  accounts: CsAccount[];
  owners: CsOwnerOption[];
  territories: string[];
  cmsOptions: string[];
  planOptions: { key: string; label: string }[];
}

// ---------------------------------------------------------------------------
// Pure normalization helpers (exported & unit-tested)
// ---------------------------------------------------------------------------

const STATE_NAME_TO_CODE: Record<string, string> = {
  alabama: "AL", alaska: "AK", arizona: "AZ", arkansas: "AR", california: "CA",
  colorado: "CO", connecticut: "CT", delaware: "DE", florida: "FL", georgia: "GA",
  hawaii: "HI", idaho: "ID", illinois: "IL", indiana: "IN", iowa: "IA",
  kansas: "KS", kentucky: "KY", louisiana: "LA", maine: "ME", maryland: "MD",
  massachusetts: "MA", michigan: "MI", minnesota: "MN", mississippi: "MS",
  missouri: "MO", montana: "MT", nebraska: "NE", nevada: "NV", "new hampshire": "NH",
  "new jersey": "NJ", "new mexico": "NM", "new york": "NY", "north carolina": "NC",
  "north dakota": "ND", ohio: "OH", oklahoma: "OK", oregon: "OR", pennsylvania: "PA",
  "rhode island": "RI", "south carolina": "SC", "south dakota": "SD", tennessee: "TN",
  texas: "TX", utah: "UT", vermont: "VT", virginia: "VA", washington: "WA",
  "west virginia": "WV", wisconsin: "WI", wyoming: "WY", "district of columbia": "DC",
};

export function normalizeStateCode(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  if (/^[A-Za-z]{2}$/.test(s)) return s.toUpperCase();
  const mapped = STATE_NAME_TO_CODE[s.toLowerCase()];
  if (mapped) return mapped;
  return s;
}

const CMS_LABELS: Record<string, string> = {
  filevine: "Filevine",
  clio: "Clio",
  litify: "Litify",
  smartadvocate: "SmartAdvocate",
  mycase: "MyCase",
  casepeer: "CASEpeer",
  needles_neos: "Needles / Neos",
  needles: "Needles / Neos",
  neos: "Needles / Neos",
  practicepanther: "PracticePanther",
  smokeball: "Smokeball",
  trialworks: "TrialWorks",
  salesforce: "Salesforce",
  spreadsheets_or_email: "Spreadsheets / Email",
};

export function normalizeCmsLabel(raw: string | null | undefined): string | null {
  const s = (raw ?? "").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  if (low === "unknown" || low === "none" || low === "other" || low === "n/a") return null;
  return CMS_LABELS[low] ?? s;
}

const TIER_MIDPOINT: Record<string, number> = {
  "1_10": 6, "1-10": 6,
  "11_25": 18, "11-25": 18,
  "26_50": 38, "26-50": 38,
  "51_100": 75, "51-100": 75,
  "101_200": 150, "101-200": 150,
  "200_plus": 250, "200+": 250,
};

export function estimateMonthlyVolume(args: {
  hubspotEstimate?: unknown;
  dealEstimate?: unknown;
  volumeTier?: unknown;
  dealVolumeTier?: unknown;
  readAiMva?: unknown;
  totalCaseload?: unknown;
}): { volume: number | null; source: "hubspot" | "deal" | "readai" | "tier" | "caseload" | null } {
  const hsNum = Number(args.hubspotEstimate);
  if (Number.isFinite(hsNum) && hsNum > 0) return { volume: Math.round(hsNum), source: "hubspot" };
  const raNum = Number(args.readAiMva);
  if (Number.isFinite(raNum) && raNum > 0) return { volume: Math.round(raNum), source: "readai" };
  const dealNum = Number(args.dealEstimate);
  if (Number.isFinite(dealNum) && dealNum > 0) return { volume: Math.round(dealNum), source: "deal" };
  const tierKey = String(args.volumeTier ?? args.dealVolumeTier ?? "").trim().toLowerCase();
  if (tierKey && TIER_MIDPOINT[tierKey]) return { volume: TIER_MIDPOINT[tierKey], source: "tier" };
  const caseload = Number(args.totalCaseload);
  if (Number.isFinite(caseload) && caseload > 0) {
    // Average PI matter stays active ~12 months -> active caseload / 12 approximates monthly intake
    return { volume: Math.max(1, Math.round(caseload / 12)), source: "caseload" };
  }
  return { volume: null, source: null };
}

export function planCategory(planName: string | null | undefined, hasHubspotFlat: boolean): { key: string; label: string } {
  const raw = (planName ?? "").trim();
  const n = raw.toLowerCase();
  if (n.startsWith("solo")) return { key: "solo", label: "Solo" };
  if (n.startsWith("boutique")) return { key: "boutique", label: "Boutique" };
  if (n.startsWith("growth")) return { key: "growth", label: "Growth" };
  if (n.includes("powerhouse") || n.includes("custom") || n.includes("enterprise")) return { key: "custom", label: "Custom / Powerhouse" };
  if (raw) return { key: "other_plan", label: raw };
  if (hasHubspotFlat) return { key: "flat", label: "Flat plan" };
  return { key: "transactional", label: "Transactional" };
}

// ---------------------------------------------------------------------------
// Pure onboarding, health, expansion & priority scoring (exported & tested)
// ---------------------------------------------------------------------------

export function computeOnboarding(args: {
  signedUp: boolean;
  hasPlanOrPaid: boolean;
  casesLifetime: number;
  expertReviewCompleted: boolean;
}): { pct: number; milestones: CsOnboardingMilestone[] } {
  const milestones: CsOnboardingMilestone[] = [
    { id: "signup", label: "App signup completed", done: args.signedUp },
    { id: "billing", label: "Billing / plan active", done: args.hasPlanOrPaid },
    { id: "first_case", label: "First case submitted", done: args.casesLifetime >= 1 },
    { id: "second_case", label: "Second case submitted", done: args.casesLifetime >= 2 },
    { id: "activated", label: "Activated (3+ cases or expert review)", done: args.casesLifetime >= 3 || args.expertReviewCompleted },
  ];
  const done = milestones.filter((m) => m.done).length;
  return { pct: Math.round((done / milestones.length) * 100), milestones };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export const TRANSACTIONAL_CHURN_DAYS = 90;

export function classifyAccountLifecycle(args: {
  hasLiveSub: boolean;
  liveSubPaused: boolean;
  hsFlatActive: boolean;
  hasCanceledOrEndedSub: boolean;
  hadPreviousSubscription: boolean;
  hsFlatCanceled: boolean;
  explicitChurned: boolean;
  daysSinceLastCase: number | null;
  ageDays: number;
}): { paused: boolean; churned: boolean; churnReason: string | null } {
  const hasActiveSubscription = args.hasLiveSub || args.hsFlatActive;
  if (args.hasLiveSub && args.liveSubPaused) {
    return { paused: true, churned: false, churnReason: null };
  }
  if (!hasActiveSubscription) {
    if (args.hasCanceledOrEndedSub || args.hsFlatCanceled) {
      return { paused: false, churned: true, churnReason: "Subscription canceled in Stripe / HubSpot." };
    }
    if (args.hadPreviousSubscription) {
      return { paused: false, churned: true, churnReason: "Subscription removed or no longer active." };
    }
    if (args.explicitChurned) {
      return { paused: false, churned: true, churnReason: "Marked churned on account record." };
    }
    if (args.daysSinceLastCase != null && args.daysSinceLastCase >= TRANSACTIONAL_CHURN_DAYS) {
      return {
        paused: false,
        churned: true,
        churnReason: `Transactional firm with no case submitted in ${args.daysSinceLastCase} days (90d+ threshold).`,
      };
    }
    if (args.daysSinceLastCase == null && args.ageDays >= TRANSACTIONAL_CHURN_DAYS) {
      return {
        paused: false,
        churned: true,
        churnReason: `Transactional firm with no cases submitted ${args.ageDays} days after joining (90d+ threshold).`,
      };
    }
  }
  return { paused: false, churned: false, churnReason: null };
}

export function computeAccountHealth(args: {
  churned: boolean;
  churnReason?: string | null;
  paused?: boolean;
  pauseResumesAt?: string | null;
  cancelPending: boolean;
  pastDue: boolean;
  daysSinceLastCase: number | null;
  cases30d: number;
  casesPrev30d: number;
  cycleCases: number;
  allowance: number | null;
  cycleProgress: number; // 0.08..1
  activeUsers30d: number;
  staffCount?: number | null;
  contactCount: number;
  estimatedMonthlyCases: number | null;
  daysSinceLastTouch: number | null;
  ageDays: number;
  openIssues: number;
  paying: boolean;
}): { score: number | null; bucket: CsHealthBucket; factors: CsHealthFactor[] } {
  if (args.churned) {
    return {
      score: 0,
      bucket: "churned",
      factors: [{
        key: "status",
        label: "Account status",
        weight: 100,
        score: 0,
        missing: false,
        note: args.churnReason ?? "Account subscription is canceled / churned.",
      }],
    };
  }
  if (args.paused) {
    const resumeNote = args.pauseResumesAt
      ? ` Scheduled to resume ${args.pauseResumesAt.slice(0, 10)}.`
      : "";
    return {
      score: null,
      bucket: "paused",
      factors: [{
        key: "status",
        label: "Subscription status",
        weight: 100,
        score: null,
        missing: false,
        note: `Stripe subscription payment collection is paused.${resumeNote}`,
      }],
    };
  }

  // 1. Recency & submission frequency (weight 30)
  let recScore: number | null = null;
  let recNote = "No submission history yet — not scored as a failure.";
  if (args.daysSinceLastCase != null) {
    const d = args.daysSinceLastCase;
    recScore = d <= 7 ? 100 : d <= 14 ? 88 : d <= 21 ? 74 : d <= 30 ? 60 : d <= 45 ? 42 : d <= 60 ? 28 : 14;
    recNote = d === 0 ? "Verified submission today." : `${d} days since last verified submission.`;
  } else if (args.ageDays >= 30 && args.paying) {
    recScore = 22;
    recNote = `Paying customer for ${args.ageDays}d with zero cases submitted.`;
  }

  let trendScore: number | null = null;
  let trendNote = "";
  if (args.casesPrev30d > 0 || args.cases30d > 0) {
    if (args.casesPrev30d === 0 && args.cases30d > 0) {
      trendScore = 92;
      trendNote = "Usage started in the last 30 days.";
    } else {
      const ratio = args.cases30d / Math.max(args.casesPrev30d, 1);
      trendScore = ratio >= 1.2 ? 96 : ratio >= 0.85 ? 82 : ratio >= 0.6 ? 58 : ratio >= 0.3 ? 36 : 18;
      const pctDiff = Math.round((ratio - 1) * 100);
      trendNote = pctDiff >= 0
        ? `30d volume up ${pctDiff}% vs prior 30d.`
        : `30d volume down ${Math.abs(pctDiff)}% vs prior 30d.`;
    }
  }

  const freqScore = recScore == null && trendScore == null
    ? null
    : Math.round(recScore == null ? trendScore! : trendScore == null ? recScore : recScore * 0.6 + trendScore * 0.4);

  // 2. Plan utilization pace (weight 25)
  let utilScore: number | null = null;
  let utilNote = "No contractual case allowance on file.";
  if (args.allowance != null && args.allowance > 0) {
    if (args.ageDays < 14 && args.cycleCases === 0) {
      utilNote = "New account in first 2 weeks — pace not scored yet.";
    } else {
      const expected = args.allowance * Math.max(args.cycleProgress, 0.15);
      const pace = args.cycleCases / expected;
      utilScore = Math.round(clamp(
        pace >= 1 ? 100
          : pace >= 0.75 ? 85 + ((pace - 0.75) / 0.25) * 15
          : pace >= 0.45 ? 60 + ((pace - 0.45) / 0.3) * 25
          : pace >= 0.2 ? 35 + ((pace - 0.2) / 0.25) * 25
          : 18 + (pace / 0.2) * 17,
        0,
        100,
      ));
      utilNote = `${args.cycleCases} of ${args.allowance} cases used this cycle (${Math.round(pace * 100)}% of expected pace).`;
    }
  }

  // 3. Multi-user adoption (weight 20) — denominator is total staff at firm (fallback to HubSpot contacts)
  let adoptScore: number | null = null;
  let adoptNote = "Firm staff headcount not on file for adoption scoring.";
  const hasStaffCount = args.staffCount != null && args.staffCount > 0;
  const adoptDenom = hasStaffCount ? args.staffCount! : args.contactCount;
  const denomLabel = hasStaffCount ? "total staff" : "known firm contacts";
  if (adoptDenom > 0) {
    if (adoptDenom <= 2) {
      if (args.activeUsers30d >= 1) {
        adoptScore = 94;
        adoptNote = `Small practice (${adoptDenom} ${denomLabel}) with an active submitting user in the last 30d.`;
      } else if (args.ageDays >= 30) {
        adoptScore = 48;
        adoptNote = "No active submitting user in the last 30d.";
      } else {
        adoptNote = "New small practice — no submission yet.";
      }
    } else {
      const ratio = args.activeUsers30d / adoptDenom;
      adoptScore = ratio >= 0.5 ? 94 : ratio >= 0.25 ? 76 : ratio >= 0.1 ? 54 : 30;
      adoptNote = `${args.activeUsers30d} of ${adoptDenom} ${denomLabel} submitted cases in the last 30d.`;
    }
  }

  // 4. Share of wallet (weight 15, missing if estimated volume unknown — never scored as 0!)
  let walletScore: number | null = null;
  let walletNote = "Estimated monthly case volume not on file — excluded from score.";
  if (args.estimatedMonthlyCases != null && args.estimatedMonthlyCases > 0) {
    const rate = args.cases30d / args.estimatedMonthlyCases;
    const util = args.allowance ? args.cycleCases / args.allowance : null;
    if (util != null && util >= 0.8 && rate < 0.5) {
      walletScore = 78;
      walletNote = `${Math.round(rate * 100)}% of est. monthly volume; current allowance heavily used (expansion room).`;
    } else {
      walletScore = rate >= 0.5 ? 94 : rate >= 0.25 ? 80 : rate >= 0.12 ? 64 : 46;
      walletNote = `${args.cases30d} cases in 30d vs ~${args.estimatedMonthlyCases} est. monthly eligible cases (${Math.round(rate * 100)}%).`;
    }
  }

  // 5. CS Engagement recency (weight 10)
  let engScore: number | null = null;
  let engNote = "No logged call, email, or meeting on file.";
  if (args.daysSinceLastTouch != null) {
    const d = args.daysSinceLastTouch;
    engScore = d <= 14 ? 96 : d <= 30 ? 82 : d <= 60 ? 64 : d <= 90 ? 44 : 26;
    engNote = d === 0 ? "Meaningful interaction logged today." : `Last logged interaction ${d}d ago.`;
  } else if (args.ageDays >= 30) {
    engScore = 45;
  }

  const factors: CsHealthFactor[] = [
    { key: "frequency", label: "Case submission frequency", weight: 30, score: freqScore, missing: freqScore == null, note: [recNote, trendNote].filter(Boolean).join(" ") },
    { key: "utilization", label: "Plan utilization", weight: 25, score: utilScore, missing: utilScore == null, note: utilNote },
    { key: "adoption", label: "Multi-user adoption", weight: 20, score: adoptScore, missing: adoptScore == null, note: adoptNote },
    { key: "wallet", label: "Share of wallet", weight: 15, score: walletScore, missing: walletScore == null, note: walletNote },
    { key: "engagement", label: "CS engagement", weight: 10, score: engScore, missing: engScore == null, note: engNote },
  ];

  const scored = factors.filter((f) => !f.missing && f.score != null && f.weight > 0);
  if (scored.length < 2) {
    return { score: null, bucket: "insufficient", factors };
  }

  const weightSum = scored.reduce((s, f) => s + f.weight, 0);
  let total = scored.reduce((s, f) => s + f.score! * f.weight, 0) / weightSum;

  // Hard risk penalties for billing/cancel/issue flags
  if (args.cancelPending) {
    total = Math.min(total - 28, 38);
    factors.push({ key: "cancel", label: "Pending cancellation", weight: 0, score: 15, missing: false, note: "Subscription is set to cancel at period end." });
  }
  if (args.pastDue) {
    total = Math.min(total - 20, 42);
    factors.push({ key: "past_due", label: "Payment past due", weight: 0, score: 25, missing: false, note: "Stripe subscription status is past_due." });
  }
  if (args.openIssues > 0) {
    total -= Math.min(20, args.openIssues * 10);
    factors.push({ key: "issues", label: "Open case issues", weight: 0, score: 40, missing: false, note: `${args.openIssues} flagged case issue${args.openIssues === 1 ? "" : "s"}.` });
  }

  const score = clamp(Math.round(total), 0, 100);
  const bucket: CsHealthBucket = score >= 70 ? "healthy" : score >= 45 ? "attention" : "risk";
  return { score, bucket, factors };
}

export function detectExpansion(args: {
  churned: boolean;
  paused?: boolean;
  cancelPending: boolean;
  paying?: boolean;
  cycleCases: number;
  allowance: number | null;
  cases30d: number;
  casesPrev30d: number;
  estimatedMonthlyCases: number | null;
}): { expansion: boolean; reason: string | null } {
  if (args.churned || args.paused || args.cancelPending) return { expansion: false, reason: null };
  if (args.allowance != null && args.allowance > 0) {
    if (args.cycleCases > args.allowance) {
      return { expansion: true, reason: `Exceeded plan allowance (${args.cycleCases}/${args.allowance} cases this cycle)` };
    }
    if (args.cycleCases / args.allowance >= 0.8 && args.estimatedMonthlyCases != null && args.estimatedMonthlyCases > args.allowance * 1.5) {
      return { expansion: true, reason: `${Math.round((args.cycleCases / args.allowance) * 100)}% of allowance used with ~${args.estimatedMonthlyCases}/mo firm volume` };
    }
  }
  if (!args.paying && args.allowance == null && args.cases30d >= 3 && args.casesPrev30d >= 2) {
    return { expansion: true, reason: `Active transactional usage (${args.cases30d} cases in 30d) — subscription candidate` };
  }
  return { expansion: false, reason: null };
}

export function computePriority(args: {
  churned: boolean;
  paused?: boolean;
  pauseResumesAt?: string | null;
  healthBucket: CsHealthBucket;
  healthScore: number | null;
  cancelPending: boolean;
  pastDue: boolean;
  renewalDays: number | null;
  renewalDate: string | null;
  cycleCases: number;
  cycleAllowance: number | null;
  daysSinceLastCase: number | null;
  paying: boolean;
  ageDays: number;
  openIssues: number;
  expertReviewMissing: boolean;
  mrr: number;
  openTask: { id: string; title: string; dueAt: string | null; overdue: boolean } | null;
  nextCsAction: string | null;
  nextCsActionDue: string | null;
  primaryContactName: string | null;
  signedUpNoCase: boolean;
  expansionReason: string | null;
}): { score: number; code: string; why: string; action: string; due: string | null } {
  if (args.churned) {
    return { score: 0, code: "churned", why: "Churned account.", action: "Review churn reason.", due: null };
  }
  const contact = args.primaryContactName ?? "the firm";
  if (args.paused) {
    const resumeDate = args.pauseResumesAt?.slice(0, 10) ?? null;
    const action = args.openTask?.title || args.nextCsAction ||
      (resumeDate
        ? `Check in with ${contact} ahead of resume on ${resumeDate}.`
        : `Check in with ${contact} on resuming the paused subscription.`);
    const due = args.openTask?.dueAt || args.nextCsActionDue || args.pauseResumesAt || null;
    return {
      score: args.openTask?.overdue ? 32 : 18,
      code: "paused",
      why: resumeDate ? `Subscription paused (resumes ${resumeDate}).` : "Stripe subscription is paused.",
      action,
      due,
    };
  }

  let score = 0;
  let code: string = args.healthBucket;
  let why = "";

  if (args.cancelPending) {
    score += 90;
    code = "cancel_pending";
    why = args.renewalDays != null ? `Cancellation pending (ends in ${args.renewalDays}d).` : "Cancellation pending.";
  } else if (args.pastDue) {
    score += 82;
    code = "past_due";
    why = "Stripe subscription payment is past due.";
  }

  if (args.healthBucket === "risk") {
    score += 55;
    if (!why) why = `Health score is at risk (${args.healthScore ?? "low"}).`;
  } else if (args.healthBucket === "attention") {
    score += 28;
    if (!why) why = `Needs attention (score ${args.healthScore}).`;
  } else if (args.healthBucket === "insufficient") {
    score += 20;
    if (!why) why = "Not enough data to score yet.";
  }

  const unusedCases = args.cycleAllowance != null ? Math.max(0, args.cycleAllowance - args.cycleCases) : 0;
  if (args.renewalDays != null && args.renewalDays >= 0) {
    if (args.renewalDays <= 7) {
      score += unusedCases > 0 ? 46 : 36;
      if (!args.cancelPending && !args.pastDue) {
        code = "renewal_7d";
        why = unusedCases > 0
          ? `Renews in ${args.renewalDays}d with ${unusedCases} unused case${unusedCases === 1 ? "" : "s"}.`
          : `Renews in ${args.renewalDays}d.`;
      }
    } else if (args.renewalDays <= 14) {
      score += unusedCases > 0 ? 28 : 20;
      if (!why) {
        code = "renewal_14d";
        why = unusedCases > 0
          ? `Renews in ${args.renewalDays}d with ${unusedCases} unused case${unusedCases === 1 ? "" : "s"}.`
          : `Renews in ${args.renewalDays}d.`;
      }
    } else if (args.renewalDays <= 30) {
      score += 12;
    }
  }

  if (args.openIssues > 0) {
    score += 34;
    if (!why) { code = "open_issue"; why = `${args.openIssues} open case issue${args.openIssues === 1 ? "" : "s"}.`; }
  }
  if (args.openTask?.overdue) {
    score += 30;
    if (!why) { code = "overdue_task"; why = "Overdue follow-up task."; }
  }
  if (args.signedUpNoCase && args.ageDays >= 7) {
    score += args.paying ? 40 : 24;
    if (!why) { code = "no_first_case"; why = `Signed up ${args.ageDays}d ago — no first case yet.`; }
  } else if (args.daysSinceLastCase != null && args.daysSinceLastCase >= 45 && args.paying) {
    score += 24;
    if (!why) { code = "inactive_45d"; why = `No submissions in ${args.daysSinceLastCase} days.`; }
  } else if (args.daysSinceLastCase != null && args.daysSinceLastCase >= 21 && args.paying) {
    score += 12;
    if (!why) { code = "inactive_21d"; why = `No submissions in ${args.daysSinceLastCase} days.`; }
  }
  if (args.expertReviewMissing) {
    score += 14;
    if (!why) { code = "expert_review"; why = "Delivered case without expert review offered."; }
  }

  score += Math.min(20, Math.round(args.mrr / 100));

  // Action recommendation
  let action = args.openTask?.title || args.nextCsAction || "";
  let due = args.openTask?.dueAt || args.nextCsActionDue || (args.renewalDays != null && args.renewalDays <= 30 ? args.renewalDate : null);
  if (!action) {
    if (args.cancelPending) action = `Call ${contact} about the pending cancellation.`;
    else if (args.pastDue) action = `Follow up with ${contact} on the past-due invoice.`;
    else if (args.renewalDays != null && args.renewalDays >= 0 && args.renewalDays <= 14 && unusedCases > 0) {
      action = `Check in with ${contact} to use ${unusedCases} remaining case${unusedCases === 1 ? "" : "s"} before ${args.renewalDate?.slice(0, 10)}.`;
    } else if (args.renewalDays != null && args.renewalDays >= 0 && args.renewalDays <= 30) {
      action = `Renewal check-in with ${contact} before ${args.renewalDate?.slice(0, 10)}.`;
    } else if (args.signedUpNoCase) {
      action = `Help ${contact} submit their first case.`;
    } else if (args.daysSinceLastCase != null && args.daysSinceLastCase >= 30 && args.paying) {
      action = `Re-engagement call with ${contact} (${args.daysSinceLastCase}d since last case).`;
    } else if (args.expansionReason) {
      action = `Discuss plan upgrade with ${contact}.`;
    } else if (args.expertReviewMissing) {
      action = `Offer expert review to ${contact} on their latest delivered case.`;
    } else {
      action = `Check in with ${contact}.`;
    }
  }

  return { score, code, why: why || "Healthy active account.", action, due };
}

// ---------------------------------------------------------------------------
// Live Supabase data loader
// ---------------------------------------------------------------------------

interface CoRow {
  hubspot_id: string;
  name: string | null;
  domain: string | null;
  firm_segment: string | null;
  monthly_case_target: number | null;
  cases_lifetime: number | null;
  cases_this_month: number | null;
  cases_30d: number | null;
  cases_prev_30d: number | null;
  first_case_at: string | null;
  last_case_at: string | null;
  signed_up_at: string | null;
  subscribed_at: string | null;
  billing_type: string | null;
  subscription_monthly_amount: number | null;
  account_health: string | null;
  open_issue_count: number | null;
  next_cs_action: string | null;
  next_cs_action_due_date: string | null;
  properties: Record<string, unknown> | null;
}

interface CaseRow {
  case_id: string;
  company_hubspot_id: string | null;
  submitted_date: string | null;
  case_status: string | null;
  creator_email: string | null;
  expert_review_offered: boolean | null;
  expert_review_completed: boolean | null;
  issue_flag: boolean | null;
}

interface SubRow {
  subscription_id: string;
  customer_id: string | null;
  company_hubspot_id: string | null;
  plan_name: string | null;
  amount_cents: number | null;
  billed_cents: number | null;
  interval: string | null;
  status: string | null;
  is_paused?: boolean | null;
  pause_behavior?: string | null;
  pause_resumes_at?: string | null;
  is_internal: boolean;
  started_at: string | null;
  cancelled_at: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean | null;
}

interface ContactRow {
  hubspot_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  company_hubspot_id: string | null;
}

interface DealRow {
  hubspot_id: string;
  stage: string | null;
  activation_stage: string | null;
  company_hubspot_id: string | null;
  properties: Record<string, unknown> | null;
}

interface OwnerRow {
  owner_id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
}

interface ActivityRow {
  hubspot_id: string;
  kind: string;
  company_hubspot_id: string | null;
  occurred_at: string | null;
  subject: string | null;
  outcome: string | null;
}

interface ReadAiRow {
  session_id: string;
  hubspot_company_id: string | null;
  hubspot_deal_id: string | null;
  status: string | null;
  started_at: string | null;
  participants: { email?: string | null; name?: string | null }[] | null;
  extracted: Record<string, unknown> | null;
}

const CONSUMER_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "hotmail.com", "outlook.com",
  "icloud.com", "aol.com", "me.com", "live.com", "msn.com", "protonmail.com",
  "proton.me", "comcast.net", "sbcglobal.net", "verizon.net", "att.net",
  "silentwitness.ai", "das.es",
]);

const LIVE_SUB_STATUSES = new Set(["active", "trialing", "past_due", "paused"]);
const isSubPaused = (s: SubRow): boolean =>
  s.status === "paused" || (s.status !== "canceled" && Boolean(s.is_paused));
const TOUCH_KINDS = new Set(["call", "email", "meeting", "communication"]);

function daysBetweenMs(aMs: number, bMs: number): number {
  return Math.floor((aMs - bMs) / 86_400_000);
}

export async function csPortfolio(now = new Date()): Promise<CsPortfolioData> {
  const sb = supabaseService();
  const nowMs = now.getTime();
  const todayIso = now.toISOString().slice(0, 10);
  const monthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
  const prevMonthStartMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1);
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const monthProgress = clamp(now.getUTCDate() / daysInMonth, 0.08, 1);
  const since180dIso = new Date(nowMs - 365 * 86_400_000).toISOString();

  type GeoCacheEntry = { lat: number; lng: number; precision?: "street" | "zip" | "city" | "state" };
  const [companies, cases, subs, contacts, deals, csDeals, owners, readaiRows, tasksRes, touchesRes, geoRes] = await Promise.all([
    selectAll<CoRow>(
      "companies",
      "hubspot_id, name, domain, firm_segment, monthly_case_target, cases_lifetime, cases_this_month, cases_30d, cases_prev_30d, first_case_at, last_case_at, signed_up_at, subscribed_at, billing_type, subscription_monthly_amount, account_health, open_issue_count, next_cs_action, next_cs_action_due_date, properties",
      "hubspot_id",
    ),
    selectAll<CaseRow>(
      "cases",
      "case_id, company_hubspot_id, submitted_date, case_status, creator_email, expert_review_offered, expert_review_completed, issue_flag",
      "sw_id",
    ),
    selectAll<SubRow>("stripe_subscriptions", "*", "subscription_id"),
    selectAll<ContactRow>("contacts", "hubspot_id, email, first_name, last_name, company_hubspot_id", "hubspot_id"),
    selectAll<DealRow>("deals", "hubspot_id, stage, activation_stage, company_hubspot_id, properties", "hubspot_id"),
    selectAll<{ hubspot_id: string; stage: string | null; company_hubspot_id: string | null; hs_created_at: string | null }>(
      "cs_deals", "hubspot_id, stage, company_hubspot_id, hs_created_at", "hubspot_id"),
    selectAll<OwnerRow>("crm_owners", "owner_id, first_name, last_name, email", "owner_id"),
    selectAll<ReadAiRow>(
      "readai_meetings",
      "session_id, hubspot_company_id, hubspot_deal_id, status, started_at, participants, extracted",
      "session_id",
    ),
    sb.from("activities")
      .select("hubspot_id, kind, company_hubspot_id, occurred_at, subject, outcome")
      .eq("kind", "task")
      .not("company_hubspot_id", "is", null)
      .neq("outcome", "COMPLETED")
      .order("occurred_at", { ascending: true })
      .limit(1000)
      .then((r) => (r.data ?? []) as ActivityRow[]),
    sb.from("activities")
      .select("hubspot_id, kind, company_hubspot_id, occurred_at, subject, outcome")
      .in("kind", [...TOUCH_KINDS])
      .not("company_hubspot_id", "is", null)
      .gte("occurred_at", since180dIso)
      .order("occurred_at", { ascending: false })
      .limit(1000)
      .then((r) => (r.data ?? []) as ActivityRow[]),
    sb.from("settings")
      .select("value")
      .eq("key", "cs_company_geocodes")
      .maybeSingle()
      .then((r) => ((r.data?.value ?? {}) as Record<string, GeoCacheEntry>)),
  ]);

  // Owners lookup
  const ownerMap = new Map<string, { name: string; first: string }>();
  for (const o of owners) {
    const first = (o.first_name ?? "").trim() || (o.email ?? o.owner_id).split("@")[0];
    const full = [o.first_name, o.last_name].filter(Boolean).join(" ").trim() || first;
    ownerMap.set(o.owner_id, { name: full, first });
  }

  // Real (non-internal) Stripe subscriptions by company
  const subsByCo = new Map<string, SubRow[]>();
  for (const s of subs) {
    if (!s.company_hubspot_id) continue;
    if (s.is_internal && !REAL.stripeCustomers.has(s.customer_id ?? "")) continue;
    subsByCo.set(s.company_hubspot_id, [...(subsByCo.get(s.company_hubspot_id) ?? []), s]);
  }

  // Newest Customer Success deal per company
  const csStageByCo = new Map<string, string | null>();
  for (const d of [...csDeals].sort((a, b) => String(a.hs_created_at ?? "").localeCompare(String(b.hs_created_at ?? "")))) {
    if (d.company_hubspot_id) csStageByCo.set(d.company_hubspot_id, d.stage);
  }

  // Cases by company
  const casesByCo = new Map<string, CaseRow[]>();
  for (const c of cases) {
    if (!c.company_hubspot_id) continue;
    casesByCo.set(c.company_hubspot_id, [...(casesByCo.get(c.company_hubspot_id) ?? []), c]);
  }

  // Contacts by company
  const contactsByCo = new Map<string, ContactRow[]>();
  for (const c of contacts) {
    if (!c.company_hubspot_id) continue;
    contactsByCo.set(c.company_hubspot_id, [...(contactsByCo.get(c.company_hubspot_id) ?? []), c]);
  }

  // Deals lookup for deal-level volume estimates & Read.ai deal->company matching
  const dealToCo = new Map<string, string>();
  const dealEstimateByCo = new Map<string, number>();
  const dealTierByCo = new Map<string, string>();
  for (const d of deals) {
    if (!d.company_hubspot_id) continue;
    dealToCo.set(d.hubspot_id, d.company_hubspot_id);
    const dp = (d.properties ?? {}) as Record<string, unknown>;
    const est = Number(dp.sw_estimated_monthly_case_volume);
    if (Number.isFinite(est) && est > 0 && !dealEstimateByCo.has(d.company_hubspot_id)) {
      dealEstimateByCo.set(d.company_hubspot_id, Math.round(est));
    }
    const tier = typeof dp.sw_case_volume_tier === "string" ? dp.sw_case_volume_tier.trim() : "";
    if (tier && tier.toLowerCase() !== "unknown" && !dealTierByCo.has(d.company_hubspot_id)) {
      dealTierByCo.set(d.company_hubspot_id, tier);
    }
  }

  // Domain -> company lookup for linking Read.ai calls whose hubspot_company_id was left null
  const domainToCo = new Map<string, string>();
  for (const c of companies) {
    const dom = (c.domain ?? "").trim().toLowerCase().replace(/^www\./, "");
    if (dom && !CONSUMER_EMAIL_DOMAINS.has(dom) && !domainToCo.has(dom)) {
      domainToCo.set(dom, c.hubspot_id);
    }
  }

  // Read.ai CMS, MVA volume & total caseload by company (newest call with data wins)
  const cmsByCo = new Map<string, string>();
  const readAiMvaByCo = new Map<string, number>();
  const readAiTotalCaseloadByCo = new Map<string, number>();
  const readAiCaseloadNotesByCo = new Map<string, string>();
  const sortedReadAi = [...readaiRows]
    .filter((r) => r.extracted && (r.status === "synced" || r.extracted.is_sales_or_cs_call === true))
    .sort((a, b) => (b.started_at ?? "").localeCompare(a.started_at ?? ""));
  for (const r of sortedReadAi) {
    let cid = r.hubspot_company_id ?? (r.hubspot_deal_id ? dealToCo.get(r.hubspot_deal_id) ?? null : null);
    if (!cid && Array.isArray(r.participants)) {
      for (const pt of r.participants) {
        const em = (pt?.email ?? "").trim().toLowerCase();
        const at = em.indexOf("@");
        if (at > 0) {
          const dom = em.slice(at + 1);
          if (!CONSUMER_EMAIL_DOMAINS.has(dom)) {
            const match = domainToCo.get(dom);
            if (match) { cid = match; break; }
          }
        }
      }
    }
    if (!cid || !r.extracted) continue;
    if (!cmsByCo.has(cid)) {
      const cms = normalizeCmsLabel(String(r.extracted.case_management_system ?? ""));
      if (cms) cmsByCo.set(cid, cms);
    }
    if (!readAiMvaByCo.has(cid)) {
      const mva = Number(r.extracted.mva_cases_per_month);
      if (Number.isFinite(mva) && mva > 0) readAiMvaByCo.set(cid, Math.round(mva));
    }
    if (!readAiTotalCaseloadByCo.has(cid)) {
      const tot = Number(r.extracted.total_caseload);
      if (Number.isFinite(tot) && tot > 0) readAiTotalCaseloadByCo.set(cid, Math.round(tot));
    }
    if (!readAiCaseloadNotesByCo.has(cid)) {
      const note = typeof r.extracted.caseload_notes === "string" ? r.extracted.caseload_notes.trim() : "";
      if (note) readAiCaseloadNotesByCo.set(cid, note);
    }
  }

  // Earliest open task by company
  const openTaskByCo = new Map<string, { id: string; title: string; dueAt: string | null; overdue: boolean }>();
  for (const t of tasksRes) {
    const cid = t.company_hubspot_id;
    if (!cid || openTaskByCo.has(cid)) continue;
    const title = (t.subject ?? "").trim();
    if (!title) continue;
    const dueAt = t.occurred_at ?? null;
    openTaskByCo.set(cid, {
      id: t.hubspot_id,
      title,
      dueAt,
      overdue: Boolean(dueAt && dueAt.slice(0, 10) < todayIso),
    });
  }

  // Latest meaningful touch by company
  const lastTouchByCo = new Map<string, string>();
  for (const a of touchesRes) {
    const cid = a.company_hubspot_id;
    if (!cid || !a.occurred_at || lastTouchByCo.has(cid)) continue;
    lastTouchByCo.set(cid, a.occurred_at);
  }

  // Customer universe: has cases, app signup, Closed Won / activation deal, OR Stripe sub
  const customerIds = new Set<string>();
  for (const cid of casesByCo.keys()) customerIds.add(cid);
  for (const c of companies) if (c.signed_up_at) customerIds.add(c.hubspot_id);
  // Onboarding booked is enough to be in the CS book (owner, 2026-12-26).
  for (const cid of csStageByCo.keys()) customerIds.add(cid);
  for (const d of deals) {
    if ((d.stage === SALES_STAGES.closedWon || d.activation_stage) && d.company_hubspot_id) {
      customerIds.add(d.company_hubspot_id);
    }
  }
  for (const [cid, list] of subsByCo) {
    if (list.some((s) => LIVE_SUB_STATUSES.has(s.status ?? "") || s.status === "canceled")) {
      customerIds.add(cid);
    }
  }

  const periodMetricFor = (coCases: CaseRow[], startMs: number, endMs: number, prevStartMs: number, months: number): CsPeriodMetrics => {
    const inPeriod = coCases.filter((c) => {
      if (!c.submitted_date) return false;
      const t = Date.parse(c.submitted_date);
      return t >= startMs && t < endMs;
    });
    const prev = coCases.filter((c) => {
      if (!c.submitted_date) return false;
      const t = Date.parse(c.submitted_date);
      return t >= prevStartMs && t < startMs;
    });
    const emails = [...new Set(
      inPeriod.map((c) => (c.creator_email ?? "").trim().toLowerCase()).filter(Boolean),
    )];
    return { cases: inPeriod.length, prevCases: prev.length, activeUsers: emails.length, activeSubmitterEmails: emails, months };
  };

  const accounts: CsAccount[] = [];
  const ownerSet = new Map<string, string>();
  const territorySet = new Set<string>();
  const cmsSet = new Set<string>();
  const planSet = new Map<string, string>();

  for (const c of companies) {
    if (!customerIds.has(c.hubspot_id)) continue;
    const props = (c.properties ?? {}) as Record<string, unknown>;
    const coCases = casesByCo.get(c.hubspot_id) ?? [];
    const coContacts = contactsByCo.get(c.hubspot_id) ?? [];
    const coSubs = subsByCo.get(c.hubspot_id) ?? [];

    // Choose active unpaused Stripe sub renewing soonest, else paused live sub, else latest canceled/ended sub
    const liveSub = coSubs
      .filter((s) => LIVE_SUB_STATUSES.has(s.status ?? ""))
      .sort((a, b) =>
        Number(isSubPaused(a)) - Number(isSubPaused(b)) ||
        (a.current_period_end ?? "9999").localeCompare(b.current_period_end ?? "9999"),
      )[0] ?? null;
    const canceledSub = !liveSub
      ? coSubs
          .filter((s) => s.status === "canceled" || !LIVE_SUB_STATUSES.has(s.status ?? ""))
          .sort((a, b) => (b.cancelled_at ?? "").localeCompare(a.cancelled_at ?? ""))[0] ?? null
      : null;

    // HubSpot flat-plan fallback (e.g., Chudacoff)
    const hsFlatAmt = firmPlanAmount(c as never);
    const hsFlatEnd = firmPlanEnd(c as never);
    const hsFlatActive = !liveSub && hsFlatAmt != null && hsFlatAmt > 0 && (!hsFlatEnd || hsFlatEnd > now);
    const hsFlatCanceled = !liveSub && hsFlatAmt != null && hsFlatAmt > 0 && Boolean(hsFlatEnd && hsFlatEnd <= now);

    const monthlyPrice = (s: SubRow) => {
      const list = s.amount_cents ?? 0;
      const billed = s.billed_cents ?? list;
      const cents = billed >= list * 0.5 ? billed : list;
      return (s.interval === "year" ? Math.round(cents / 12) : cents) / 100;
    };

    const mrr = liveSub ? monthlyPrice(liveSub) : hsFlatActive ? hsFlatAmt! : 0;
    const paying = Boolean(liveSub || hsFlatActive || coCases.length > 0);
    const cancelPending = Boolean(liveSub?.cancel_at_period_end);
    const pastDue = liveSub?.status === "past_due";

    const plan = planCategory(liveSub?.plan_name ?? canceledSub?.plan_name, hsFlatActive || hsFlatCanceled);
    planSet.set(plan.key, plan.label);

    const included = liveSub ? includedCases(liveSub.plan_name) : null;
    const monthlyAllowance = included ?? (c.monthly_case_target && c.monthly_case_target > 0 ? c.monthly_case_target : null);

    // Current billing cycle cases & progress
    let cycleStart = liveSub?.current_period_start ?? null;
    let renewalDate = liveSub?.current_period_end ?? null;
    let cycleProgress = monthProgress;
    if (cycleStart && renewalDate) {
      const sMs = Date.parse(cycleStart);
      const eMs = Date.parse(renewalDate);
      if (eMs > sMs) cycleProgress = clamp((nowMs - sMs) / (eMs - sMs), 0.08, 1);
    } else {
      cycleStart = new Date(monthStartMs).toISOString();
    }
    const cycleFromDay = cycleStart.slice(0, 10);
    const cycleToDay = renewalDate ? renewalDate.slice(0, 10) : "9999";
    const cycleCases = coCases.filter((k) => {
      const d = k.submitted_date?.slice(0, 10);
      return Boolean(d && d >= cycleFromDay && d < cycleToDay);
    }).length;

    const renewalDays = renewalDate ? Math.ceil((Date.parse(renewalDate) - nowMs) / 86_400_000) : null;

    // Period metrics for all 4 selectable date ranges
    const d30 = 30 * 86_400_000;
    const d90 = 90 * 86_400_000;
    const d180 = 180 * 86_400_000;
    const periods: Record<CsPeriodId, CsPeriodMetrics> = {
      this_month: periodMetricFor(coCases, monthStartMs, nowMs + 1, prevMonthStartMs, 1),
      "30d": periodMetricFor(coCases, nowMs - d30, nowMs + 1, nowMs - 2 * d30, 1),
      "90d": periodMetricFor(coCases, nowMs - d90, nowMs + 1, nowMs - 2 * d90, 3),
      "6m": periodMetricFor(coCases, nowMs - d180, nowMs + 1, nowMs - 2 * d180, 6),
    };

    const sortedCaseDates = coCases
      .map((k) => k.submitted_date)
      .filter((d): d is string => Boolean(d))
      .sort();
    const lastCaseAt = sortedCaseDates.at(-1) ?? c.last_case_at ?? null;
    const daysSinceLastCase = lastCaseAt ? Math.max(0, daysBetweenMs(nowMs, Date.parse(lastCaseAt))) : null;

    const lastTouchAt = lastTouchByCo.get(c.hubspot_id) ?? null;
    const daysSinceLastTouch = lastTouchAt ? Math.max(0, daysBetweenMs(nowMs, Date.parse(lastTouchAt))) : null;

    const earliestDates = [c.signed_up_at, sortedCaseDates[0], liveSub?.started_at, c.subscribed_at]
      .filter((d): d is string => Boolean(d))
      .sort();
    const customerSince = earliestDates[0] ?? null;
    const ageDays = customerSince ? Math.max(0, daysBetweenMs(nowMs, Date.parse(customerSince))) : 0;

    const ownerId = typeof props.hubspot_owner_id === "string" && props.hubspot_owner_id ? props.hubspot_owner_id : null;
    const ownerInfo = ownerId ? ownerMap.get(ownerId) : null;
    const ownerName = ownerInfo?.name ?? "Unassigned";
    const ownerFirst = ownerInfo?.first ?? "—";
    if (ownerId && ownerInfo) ownerSet.set(ownerId, ownerInfo.name);

    const city = typeof props.city === "string" && props.city.trim() ? props.city.trim() : null;
    const state = normalizeStateCode(typeof props.state === "string" ? props.state : null);
    const territory = state ?? city ?? null;
    if (territory) territorySet.add(territory);

    const cms = normalizeCmsLabel(typeof props.sw_case_management_system === "string" ? props.sw_case_management_system : null)
      ?? cmsByCo.get(c.hubspot_id)
      ?? null;
    if (cms) cmsSet.add(cms);

    const rawEmp = Number(props.numberofemployees ?? props.number_of_employees);
    const staffCount = Number.isFinite(rawEmp) && rawEmp > 0 ? Math.round(rawEmp) : null;
    const staffCountSource: CsAccount["staffCountSource"] =
      staffCount != null ? "hubspot" : coContacts.length > 0 ? "contacts" : null;

    const rawTotalCaseload = Number(props.sw_total_caseload);
    const totalCaseload =
      Number.isFinite(rawTotalCaseload) && rawTotalCaseload > 0
        ? Math.round(rawTotalCaseload)
        : (readAiTotalCaseloadByCo.get(c.hubspot_id) ?? null);
    const caseloadNotes =
      (typeof props.sw_caseload_notes === "string" && props.sw_caseload_notes.trim())
        ? props.sw_caseload_notes.trim()
        : (readAiCaseloadNotesByCo.get(c.hubspot_id) ?? null);

    const vol = estimateMonthlyVolume({
      hubspotEstimate: props.sw_estimated_monthly_case_volume,
      dealEstimate: dealEstimateByCo.get(c.hubspot_id),
      volumeTier: props.sw_case_volume_tier,
      dealVolumeTier: dealTierByCo.get(c.hubspot_id),
      readAiMva: readAiMvaByCo.get(c.hubspot_id),
      totalCaseload,
    });

    const expertCompleted = coCases.some((k) => Boolean(k.expert_review_completed));
    const expertMissing = coCases.some((k) => k.case_status === "delivered" && !k.expert_review_offered);
    const openIssues = Math.max(c.open_issue_count ?? 0, coCases.filter((k) => Boolean(k.issue_flag)).length);

    const onboarding = computeOnboarding({
      signedUp: Boolean(c.signed_up_at),
      hasPlanOrPaid: Boolean(liveSub || hsFlatActive || coCases.length > 0),
      casesLifetime: Math.max(c.cases_lifetime ?? 0, coCases.length),
      expertReviewCompleted: expertCompleted,
    });

    const lifecycle = classifyAccountLifecycle({
      hasLiveSub: Boolean(liveSub),
      liveSubPaused: Boolean(liveSub && isSubPaused(liveSub)),
      hsFlatActive,
      hasCanceledOrEndedSub: Boolean(canceledSub),
      hadPreviousSubscription: Boolean(c.subscribed_at || c.billing_type === "subscription"),
      hsFlatCanceled,
      explicitChurned:
        c.account_health === "churned" ||
        String(props.sw_customer_status ?? "").toLowerCase() === "churned",
      daysSinceLastCase,
      ageDays,
    });
    const { paused, churned, churnReason } = lifecycle;
    const pauseResumesAt = paused ? (liveSub?.pause_resumes_at ?? null) : null;

    const health = computeAccountHealth({
      churned,
      churnReason,
      paused,
      pauseResumesAt,
      cancelPending,
      pastDue,
      daysSinceLastCase,
      cases30d: periods["30d"].cases,
      casesPrev30d: periods["30d"].prevCases,
      cycleCases,
      allowance: monthlyAllowance,
      cycleProgress,
      activeUsers30d: periods["30d"].activeUsers,
      staffCount,
      contactCount: coContacts.length,
      estimatedMonthlyCases: vol.volume,
      daysSinceLastTouch,
      ageDays,
      openIssues,
      paying,
    });

    const exp = detectExpansion({
      churned,
      paused,
      cancelPending,
      paying,
      cycleCases,
      allowance: included,
      cases30d: periods["30d"].cases,
      casesPrev30d: periods["30d"].prevCases,
      estimatedMonthlyCases: vol.volume,
    });

    const primaryContact = coContacts.find((ct) => ct.first_name || ct.last_name) ?? coContacts[0] ?? null;
    const primaryContactName = primaryContact
      ? [primaryContact.first_name, primaryContact.last_name].filter(Boolean).join(" ").trim() || primaryContact.email
      : null;

    const openTask = openTaskByCo.get(c.hubspot_id) ?? null;

    const pri = computePriority({
      churned,
      paused,
      pauseResumesAt,
      healthBucket: health.bucket,
      healthScore: health.score,
      cancelPending,
      pastDue,
      renewalDays,
      renewalDate,
      cycleCases,
      cycleAllowance: included,
      daysSinceLastCase,
      paying,
      ageDays,
      openIssues,
      expertReviewMissing: expertMissing,
      mrr,
      openTask,
      nextCsAction: c.next_cs_action,
      nextCsActionDue: c.next_cs_action_due_date,
      primaryContactName,
      signedUpNoCase: Boolean(c.signed_up_at) && coCases.length === 0,
      expansionReason: exp.reason,
    });

    const segRaw = (c.firm_segment ?? "small").toLowerCase();
    const segment: CsAccount["segment"] =
      segRaw === "mid_size" || segRaw === "large" || segRaw === "strategic" ? segRaw : "small";

    const streetAddress = typeof props.address === "string" ? props.address.trim() || null : null;
    const zip = typeof props.zip === "string" ? props.zip.trim() || null : null;
    const phone = typeof props.phone === "string" ? props.phone.trim() || null : null;
    const cachedGeo = geoRes[c.hubspot_id];
    const fallbackGeo = !cachedGeo ? stateCentroidFallback(territory, c.hubspot_id) : null;
    const lat = cachedGeo?.lat ?? fallbackGeo?.lat ?? null;
    const lng = cachedGeo?.lng ?? fallbackGeo?.lng ?? null;
    const geoPrecision: CsAccount["geoPrecision"] = cachedGeo
      ? (cachedGeo.precision ?? "street")
      : fallbackGeo
        ? "state"
        : null;

    accounts.push({
      companyId: c.hubspot_id,
      firm: c.name ?? c.domain ?? c.hubspot_id,
      domain: c.domain,
      ownerId,
      ownerName,
      ownerFirst,
      segment,
      address: streetAddress,
      city,
      state,
      zip,
      phone,
      territory,
      lat,
      lng,
      geoPrecision,
      cms,
      planName: liveSub?.plan_name
        ? (paused ? `${liveSub.plan_name} (paused)` : liveSub.plan_name)
        : (hsFlatActive ? "Flat plan" : canceledSub?.plan_name ? `${canceledSub.plan_name} (canceled)` : "Transactional"),
      planKey: plan.key,
      mrr,
      paying,
      paused,
      pauseResumesAt,
      churned,
      churnReason,
      cancelPending,
      pastDue,
      renewalDate,
      renewalDays,
      cycleStart,
      cycleCases,
      cycleAllowance: included,
      monthlyAllowance,
      casesLifetime: Math.max(c.cases_lifetime ?? 0, coCases.length),
      casesThisMonth: periods.this_month.cases,
      cases30d: periods["30d"].cases,
      lastCaseAt,
      daysSinceLastCase,
      lastTouchAt,
      daysSinceLastTouch,
      signedUpAt: c.signed_up_at,
      customerSince,
      estimatedMonthlyCases: vol.volume,
      estimatedVolumeSource: vol.source,
      totalCaseload,
      caseloadNotes,
      staffCount,
      staffCountSource,
      contactCount: coContacts.length,
      primaryContactName,
      searchContacts: coContacts.flatMap((ct) => [
        [ct.first_name, ct.last_name].filter(Boolean).join(" ").trim(),
        ct.email ?? "",
      ].filter(Boolean)),
      openIssues,
      expertReviewMissing: expertMissing,
      openTask,
      nextAction: pri.action,
      nextActionDue: pri.due,
      csStage: csStageByCo.get(c.hubspot_id) ?? null,
      onboardingPct: onboarding.pct,
      onboardingMilestones: onboarding.milestones,
      healthScore: health.score,
      healthBucket: health.bucket,
      healthFactors: health.factors,
      expansion: exp.expansion,
      expansionReason: exp.reason,
      priorityScore: pri.score,
      prioritySignalCode: pri.code,
      priorityWhy: pri.why,
      periods,
    });
  }

  // Default sort: highest priority / at-risk first (matching reference screenshot)
  accounts.sort((a, b) =>
    b.priorityScore - a.priorityScore ||
    (a.healthScore ?? 999) - (b.healthScore ?? 999) ||
    a.firm.localeCompare(b.firm),
  );

  return {
    generatedAt: now.toISOString(),
    accounts,
    owners: [...ownerSet.entries()]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    territories: [...territorySet].sort(),
    cmsOptions: [...cmsSet].sort(),
    planOptions: [...planSet.entries()]
      .map(([key, label]) => ({ key, label }))
      .sort((a, b) => a.label.localeCompare(b.label)),
  };
}
