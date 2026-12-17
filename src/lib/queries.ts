/** Server-side page data assembly. Reads only the Supabase cache (fast);
 * HubSpot remains the system of record via the sync. */
import { differenceInDays, startOfMonth, subDays } from "date-fns";
import { median } from "@/lib/metrics";
import {
  OTHER_CHANNELS, bucketOf, isSms, placedByHubSpot, type OtherChannel,
} from "@/lib/activity-channels";
import {
  SALES_STAGES, hubspotDealUrl, type ActivationStage,
} from "@/lib/hubspot/stages";
import {
  activityTodayFor, buildRoleActivity, callsTodayFor, fetchRepSources,
  quoBackedOwners, quoCoversCall, roleOf, textsComeFromQuo,
} from "@/lib/rep-activity";
import {
  loadRevenueFacts, monthIndexOf, stripeRevenueBetween, type RevenueFacts,
} from "@/lib/revenue";
import { loadSettings } from "@/lib/settings";
import { LEAD_SOURCES, TEST_LEAD, monthlyLeads, type Lead, type LeadSource } from "@/lib/leads";
import { selectAll, supabaseService } from "@/lib/supabase/server";

export interface DealRow {
  hubspot_id: string;
  name: string | null;
  pipeline: string | null;
  stage: string | null;
  stage_label: string | null;
  activation_stage: ActivationStage | null;
  is_activation: boolean;
  owner_id: string | null;
  amount: number | null;
  company_hubspot_id: string | null;
  primary_contact_id: string | null;
  properties: Record<string, string | null>;
  hs_created_at: string | null;
  closed_at: string | null;
}

export interface CompanyRow {
  hubspot_id: string;
  name: string | null;
  domain: string | null;
  properties: Record<string, string | null>;
  sw_account_id: string | null;
  cases_lifetime: number;
  cases_7d: number;
  cases_30d: number;
  cases_60d: number;
  cases_90d: number;
  cases_prev_30d: number;
  first_case_at: string | null;
  last_case_at: string | null;
  avg_cases_per_month: number | null;
  est_revenue: number;
  actual_revenue: number | null;
  health_score: number | null;
  health_category: string | null;
  health_factors: unknown;
  risk_flags: string[];
  usage_trend: string | null;
  // CS model (0002)
  firm_segment: string | null;
  monthly_case_target: number | null;
  account_health: string | null;
  first_case_commitment_date: string | null;
  first_case_completed_date: string | null;
  second_case_submitted_date: string | null;
  cases_this_month: number;
  cases_last_45d: number;
  target_attainment_percent: number | null;
  open_issue_count: number;
  next_cs_action: string | null;
  next_cs_action_due_date: string | null;
  signed_up_at: string | null;
  subscribed_at: string | null;
  signup_account_id: string | null;
  // Subscription billing (0005)
  billing_type: string | null;              // transactional | subscription
  subscription_monthly_amount: number | null;
  /** Set when a subscription is cancelled (0006). Absent until that migration
   * runs, so always read it defensively. */
  subscription_ended_at?: string | null;
}

type PlanFields = {
  billing_type?: string | null;
  subscription_monthly_amount?: number | null;
  subscription_ended_at?: string | null;
  properties?: Record<string, unknown> | null;
};

/** The plan a firm was put on, whether or not it is still running. Use this for
 * HISTORY - a cancelled subscriber still billed a flat fee while it ran, and
 * pricing their old months per case would invent revenue they never paid.
 *
 * HubSpot wins over the cached column, so pricing can be corrected in the CRM
 * without a deploy. */
export function firmPlanAmount(c: PlanFields): number {
  const fromHubspot = Number(c.properties?.sw_subscription_monthly_amount);
  if (fromHubspot > 0) return fromHubspot;
  return c.billing_type === "subscription" ? Number(c.subscription_monthly_amount) || 0 : 0;
}

/** When a plan stopped billing, or null while it is still live. Lives on the
 * HubSpot company as `sw_subscription_end_date` so CS can cancel a plan without
 * a deploy; a Supabase column of the same name overrides it if one is ever added. */
export function firmPlanEnd(c: PlanFields): Date | null {
  const raw = c.subscription_ended_at ?? c.properties?.sw_subscription_end_date;
  if (!raw || typeof raw !== "string") return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** A firm's active monthly recurring revenue: 0 if transactional, and 0 once the
 * plan has been cancelled. Use this for anything describing revenue NOW. */
export function firmMrr(c: PlanFields): number {
  const amount = firmPlanAmount(c);
  if (!amount) return 0;
  const ended = firmPlanEnd(c);
  return ended && ended.getTime() <= Date.now() ? 0 : amount;
}

/** Transactional logo-retention: churned after this many days with no case.
 * Subscribers are not measured this way - they stay retained until they cancel. */
export const TX_RETENTION_DAYS = 90;

export type LogoBilling = "subscription" | "transactional";

/** End of a UTC calendar month, or `now` when that month is still running. */
export function utcMonthAsOf(monthIdx: number, now: Date): Date {
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  if (monthIdx >= nowIdx) return now;
  const y = Math.floor(monthIdx / 12);
  const m = monthIdx % 12;
  return new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999));
}

/** Latest timestamp on or before asOf, or null. */
export function lastOnOrBefore(timestamps: number[], asOfMs: number): number | null {
  let last: number | null = null;
  for (const t of timestamps) {
    if (t <= asOfMs && (last === null || t > last)) last = t;
  }
  return last;
}

/** Logo retention at one month of a firm's own cohort.
 *
 * Month 0 is always retained (they started). After that:
 * - subscription: still on the plan at `asOf`. A cancellation on or before
 *   `asOf` is churn. Usage does not matter.
 * - transactional: last case on or before `asOf` is within 90 days. Skipping a
 *   calendar month is not churn; 90 quiet days is. */
export function logoRetainedAt(args: {
  billing: LogoBilling;
  monthOffset: number;
  asOf: Date;
  planEnd: Date | null;
  lastCaseAt: Date | null;
}): boolean {
  if (args.monthOffset === 0) return true;
  if (args.billing === "subscription") {
    return !args.planEnd || args.planEnd.getTime() > args.asOf.getTime();
  }
  if (!args.lastCaseAt) return false;
  return args.asOf.getTime() - args.lastCaseAt.getTime() <= TX_RETENTION_DAYS * 86400000;
}

/** What a single case billed. A null amount means "never priced", so it falls
 * back to the standard price; an explicit amount is authoritative INCLUDING
 * zero, which is how a non-billable case is recorded (already invoiced outside
 * the platform, goodwill re-run, a matter typed in after the fact). */
export function caseRevenue(c: { revenue_amount: number | null }, price: number): number {
  return c.revenue_amount == null ? price : Number(c.revenue_amount) || 0;
}

/** Monthly revenue split.
 *
 * Where Stripe knows the firm, its figure IS the firm's revenue: the cash
 * charged this month, gross of refunds. Firms Stripe has never billed keep the
 * old model - flat MRR if they are on a plan, otherwise $250 a case - because
 * something still has to price their cases. See src/lib/revenue.ts.
 *
 * `facts` is optional so the pure model stays testable and so a page that has
 * not loaded Stripe still renders; pass it for a figure that matches the bank.
 */
export function monthlyRevenue(
  companies: { hubspot_id: string; billing_type?: string | null; subscription_monthly_amount?: number | null }[],
  monthCases: { company_hubspot_id: string | null; revenue_amount: number | null }[],
  price: number,
  facts?: RevenueFacts,
  month: number = new Date().getUTCFullYear() * 12 + new Date().getUTCMonth(),
): { mrr: number; transactional: number; total: number; subscriptionFirms: number; collected: number; modelled: number } {
  const stripeKnows = (id: string | null | undefined) =>
    !!(facts?.ready && id && facts.inStripe.has(id));

  // ---- firms Stripe can speak for -----------------------------------------
  // Taken from the month total rather than summed over `companies`: cash is cash
  // whether or not the caller's company list happens to include the payer, and
  // summing per firm would silently drop any payment whose company match failed.
  // This is also what the monthly revenue chart plots, so the two always agree.
  const collected = facts?.ready ? facts.byMonth.get(month) ?? 0 : 0;
  const counted = new Set<string>();
  if (facts?.ready) {
    for (const c of companies) {
      if (stripeKnows(c.hubspot_id)) counted.add(c.hubspot_id);
    }
  }

  // ---- everyone else, on the old model ------------------------------------
  const subIds = new Set<string>();
  let mrr = 0;
  for (const c of companies) {
    if (stripeKnows(c.hubspot_id)) continue;
    const amt = firmMrr(c);
    if (amt > 0) { subIds.add(c.hubspot_id); mrr += amt; }
  }
  let transactional = 0;
  for (const mc of monthCases) {
    if (stripeKnows(mc.company_hubspot_id)) continue;
    if (mc.company_hubspot_id && subIds.has(mc.company_hubspot_id)) continue;
    transactional += caseRevenue(mc, price);
  }

  const modelled = mrr + transactional;
  // Live subscription value is Stripe's where it has the firm, so that a plan
  // repriced in Stripe needs no edit in HubSpot to show up here.
  const stripeMrr = facts?.ready
    ? [...counted].reduce((s, id) => s + (facts.mrrByCompany.get(id) ?? 0), 0)
    : 0;
  return {
    mrr: mrr + stripeMrr,
    transactional,
    total: collected + modelled,
    subscriptionFirms: subIds.size + (facts?.ready
      ? [...counted].filter((id) => (facts.mrrByCompany.get(id) ?? 0) > 0).length : 0),
    collected,
    modelled,
  };
}

export interface ActivityRow {
  hubspot_id: string;
  kind: string;
  owner_id: string | null;
  subject: string | null;
  outcome: string | null;
  activity_type: string | null;
  contact_hubspot_id: string | null;
  deal_hubspot_id: string | null;
  company_hubspot_id: string | null;
  occurred_at: string | null;
  due_at: string | null;
  completed: boolean | null;
  /** For tasks: real completion timestamp when HubSpot provides it. */
  completed_at: string | null;
  /** For tasks: hs_lastmodifieddate, completion-time fallback. */
  modified_at: string | null;
  /** For calls: where the record came from - see placedByHubSpot. Absent on a
   * row cached before the sync started pulling them. */
  hs_object_source?: string | null;
  hs_call_source?: string | null;
  hs_call_to_number?: string | null;
  hs_call_from_number?: string | null;
}

/** Best available completion time for a completed task. */
export function taskCompletedAt(a: ActivityRow): string | null {
  if (!a.completed) return null;
  return a.completed_at ?? a.modified_at;
}

/** Same calendar day in the dashboard timezone (default LA). */
export function sameLocalDay(a: string | Date, b: string | Date, tz: string): boolean {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit",
  });
  return fmt.format(new Date(a)) === fmt.format(new Date(b));
}

export interface ContactRow {
  hubspot_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  company_hubspot_id: string | null;
  owner_id: string | null;
  lifecycle_stage: string | null;
  properties: Record<string, string | null>;
}

export async function fetchCore() {
  // Every read here is paged: `activities` passed PostgREST's 1000-row ceiling
  // in August 2026 and an unbounded select had been quietly dropping half of
  // it. The rest are smaller but grow the same way.
  const [settings, deals, companies, contacts, activities] = await Promise.all([
    loadSettings(),
    selectAll<DealRow>("deals"),
    selectAll<CompanyRow>("companies"),
    selectAll<ContactRow>("contacts",
      "hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, " +
      "lifecycle_stage, properties"),
    // Note: body/properties intentionally excluded - large payloads (215+ note
    // bodies) that no dashboard aggregate needs.
    selectAll<ActivityRow>("activities",
      "hubspot_id, kind, owner_id, subject, outcome, activity_type, " +
      "contact_hubspot_id, deal_hubspot_id, company_hubspot_id, " +
      "occurred_at, due_at, completed, " +
      "completed_at:properties->>hs_task_completion_date, " +
      "modified_at:properties->>hs_lastmodifieddate, " +
      "hs_object_source:properties->>hs_object_source, " +
      "hs_call_source:properties->>hs_call_source, " +
      "hs_call_to_number:properties->>hs_call_to_number, " +
      "hs_call_from_number:properties->>hs_call_from_number"),
  ]);
  return { settings, deals, companies, contacts, activities };
}

const OPEN_SALES_STAGES = new Set<string>([
  SALES_STAGES.mql, SALES_STAGES.attemptingContact, SALES_STAGES.connected,
  SALES_STAGES.qualified, SALES_STAGES.demoScheduled, SALES_STAGES.demoCompleted,
  SALES_STAGES.firstCaseIdentified, SALES_STAGES.firstCaseCommitted,
]);

export function isOpenSalesDeal(d: DealRow): boolean {
  return OPEN_SALES_STAGES.has(d.stage ?? "");
}

const STAGE_REACHED_ORDER: string[] = [
  SALES_STAGES.mql, SALES_STAGES.attemptingContact, SALES_STAGES.connected,
  SALES_STAGES.qualified, SALES_STAGES.demoScheduled, SALES_STAGES.demoCompleted,
  SALES_STAGES.firstCaseIdentified, SALES_STAGES.firstCaseCommitted,
  SALES_STAGES.closedWon,
];

/** Deals at-or-past a funnel stage (closed-won counts as passing everything). */
function reachedAtLeast(d: DealRow, stageId: string): boolean {
  if (d.stage === SALES_STAGES.closedWon) return true;
  if (d.stage === SALES_STAGES.closedLost || d.stage === SALES_STAGES.nurture) {
    return false; // terminal without full history; conservative
  }
  const cur = STAGE_REACHED_ORDER.indexOf(d.stage ?? "");
  const want = STAGE_REACHED_ORDER.indexOf(stageId);
  return cur >= 0 && want >= 0 && cur >= want;
}

/** A "meaningful touch" = real outreach: calls, meetings, emails, or notes
 * explicitly logged through the quick logger ([type:...] marker). Excludes
 * tasks and the agent's auto-generated context notes, which are not contact. */
export function isMeaningfulTouch(a: ActivityRow): boolean {
  if (a.kind === "task") return false;
  if (a.kind === "note") return Boolean(a.activity_type);
  return true; // call, meeting, email
}

export interface TouchMaps {
  byDeal: Map<string, number>;
  byContact: Map<string, number>;
  byCompany: Map<string, number>;
}

/** Last meaningful-touch time per deal/contact/company (epoch ms). */
export function buildTouchMaps(activities: ActivityRow[], now: Date): TouchMaps {
  const byDeal = new Map<string, number>();
  const byContact = new Map<string, number>();
  const byCompany = new Map<string, number>();
  const nowMs = now.getTime();
  for (const a of activities) {
    if (!isMeaningfulTouch(a) || !a.occurred_at) continue;
    const t = new Date(a.occurred_at).getTime();
    if (t > nowMs) continue;
    if (a.deal_hubspot_id) {
      byDeal.set(a.deal_hubspot_id, Math.max(byDeal.get(a.deal_hubspot_id) ?? 0, t));
    }
    if (a.contact_hubspot_id) {
      byContact.set(a.contact_hubspot_id,
        Math.max(byContact.get(a.contact_hubspot_id) ?? 0, t));
    }
    if (a.company_hubspot_id) {
      byCompany.set(a.company_hubspot_id,
        Math.max(byCompany.get(a.company_hubspot_id) ?? 0, t));
    }
  }
  return { byDeal, byContact, byCompany };
}

/** Last meaningful-touch lookup for deals: checks activity on the deal itself
 * AND on the deal's primary contact (Gmail-logged emails often associate with
 * the contact only). Returns epoch ms or null if never touched. */
export function buildLastTouchLookup(
  activities: ActivityRow[],
  now: Date,
  maps?: TouchMaps,
): (d: DealRow) => number | null {
  const { byDeal, byContact } = maps ?? buildTouchMaps(activities, now);
  return (d: DealRow) => {
    const dealT = byDeal.get(d.hubspot_id);
    const contactT = d.primary_contact_id ? byContact.get(d.primary_contact_id) : undefined;
    const best = Math.max(dealT ?? 0, contactT ?? 0);
    return best > 0 ? best : null;
  };
}

/** A task is "superseded" when its lead received a real touch (call/email/
 * meeting/logged activity) AFTER the task came due - the follow-up happened,
 * it just wasn't checked off. Superseded tasks are not flagged as overdue. */
export function isTaskSuperseded(a: ActivityRow, maps: TouchMaps): boolean {
  if (!a.due_at) return false;
  const due = new Date(a.due_at).getTime();
  const touched = Math.max(
    a.deal_hubspot_id ? (maps.byDeal.get(a.deal_hubspot_id) ?? 0) : 0,
    a.contact_hubspot_id ? (maps.byContact.get(a.contact_hubspot_id) ?? 0) : 0,
    a.company_hubspot_id ? (maps.byCompany.get(a.company_hubspot_id) ?? 0) : 0,
  );
  return touched > due;
}

/** Grace window: a deal touched within the last N days is being worked and is
 * not flagged as "no future task" even if none is scheduled yet. */
export const FOLLOWUP_GRACE_DAYS = 3;

/** A deal with a demo booked today or later is fully covered - the demo IS the
 * follow-up plan, no interim touch or task needed. */
export function hasFutureDemo(d: DealRow, now: Date): boolean {
  const demo = d.properties?.sw_demo_date;
  if (!demo) return false;
  return demo.slice(0, 10) >= now.toISOString().slice(0, 10);
}

/** A booked demo the firm did not turn up for, whose slot fell in the last
 * `days`. `sw_demo_outcome` is written by the Calendly sync (rule in
 * `lib/demo-outcome.ts`); the flag clears when the firm re-books, so this is
 * the list still to chase. It used to be counted from HubSpot meetings marked
 * "No show", compared against a lowercase value HubSpot never sends, so the
 * tile had read 0 since it was built. */
export function isRecentNoShow(d: DealRow, now: Date, days = 7): boolean {
  if (String(d.properties?.sw_demo_outcome ?? "") !== "no_show") return false;
  const demo = (d.properties?.sw_demo_date ?? "").slice(0, 10);
  return !!demo && demo >= subDays(now, days).toISOString().slice(0, 10) && demo <= now.toISOString().slice(0, 10);
}

function firstResponseHours(d: DealRow, activities: ActivityRow[]): number | null {
  const explicit = d.properties?.sw_first_response_hours;
  if (explicit) return Number(explicit);
  if (!d.hs_created_at) return null;
  const created = new Date(d.hs_created_at).getTime();
  const touches = activities
    .filter((a) => a.deal_hubspot_id === d.hubspot_id && a.kind !== "task")
    .map((a) => (a.occurred_at ? new Date(a.occurred_at).getTime() : Infinity))
    .filter((t) => t >= created);
  if (!touches.length) return null;
  return (Math.min(...touches) - created) / 3600000;
}

// ---------------------------------------------------------------------------
export async function execOverview() {
  const { settings, deals, companies, activities } = await fetchCore();
  const now = new Date();
  const monthStart = startOfMonth(now);
  const sales = deals.filter((d) => !d.is_activation || isOpenSalesDeal(d));
  const last30 = subDays(now, 30);
  const last7 = subDays(now, 7);

  const newMqls30d = deals.filter(
    (d) => d.hs_created_at && new Date(d.hs_created_at) >= last30,
  ).length;
  const newLeads7d = deals.filter(
    (d) => d.hs_created_at && new Date(d.hs_created_at) >= last7,
  ).length;

  const speedSamples = deals
    .map((d) => firstResponseHours(d, activities))
    .filter((h): h is number => h !== null && h < 24 * 14);

  const funnel = [
    { label: "MQL", count: deals.length },
    { label: "Contacted", count: deals.filter((d) => reachedAtLeast(d, SALES_STAGES.attemptingContact)).length },
    { label: "Connected", count: deals.filter((d) => reachedAtLeast(d, SALES_STAGES.connected)).length },
    { label: "Qualified", count: deals.filter((d) => reachedAtLeast(d, SALES_STAGES.qualified)).length },
    { label: "Demo", count: deals.filter((d) => reachedAtLeast(d, SALES_STAGES.demoScheduled)).length },
    { label: "First Case Committed", count: deals.filter((d) => reachedAtLeast(d, SALES_STAGES.firstCaseCommitted)).length },
    { label: "Closed Won", count: deals.filter((d) => d.stage === SALES_STAGES.closedWon).length },
  ];

  const activation = deals.filter((d) => d.activation_stage);
  const byActivation = (s: ActivationStage) => activation.filter((d) => d.activation_stage === s).length;
  // Customer universe = firms with a case OR a signup OR a closed-won/activation
  // deal (aligned with the CS dashboard).
  const customers = companies.filter(
    (c) => c.cases_lifetime > 0 || c.signed_up_at
      || activation.some((d) => d.company_hubspot_id === c.hubspot_id),
  );
  const activated = customers.filter((c) => c.first_case_completed_date).length;
  // Real account-health distribution (same source as the CS board).
  const health = (h: string) => customers.filter((c) => c.account_health === h).length;
  const totalLifetimeCases = customers.reduce((s, c) => s + (c.cases_lifetime || 0), 0);
  const firmsWithCases = customers.filter((c) => (c.cases_lifetime || 0) > 0).length;

  const postSaleFunnel = [
    { label: "Closed Won", count: deals.filter((d) => d.stage === SALES_STAGES.closedWon).length },
    { label: "Onboarded", count: activation.filter((d) => !["handoff_pending", "onboarding_scheduled"].includes(d.activation_stage ?? "")).length },
    { label: "First Case", count: companies.filter((c) => c.first_case_at).length },
    { label: "Activated", count: activated },
    { label: "Second Case", count: companies.filter((c) => c.cases_lifetime >= 2).length },
    { label: "Healthy", count: byActivation("healthy_account") },
  ];

  const { data: monthCases } = await supabaseService()
    .from("cases").select("sw_id, submitted_at, company_hubspot_id, revenue_amount")
    .gte("submitted_at", monthStart.toISOString());
  const casesThisMonth = monthCases?.length ?? 0;
  const revenueFacts = await loadRevenueFacts();
  const monthRevenue = monthlyRevenue(
    companies,
    (monthCases ?? []) as { company_hubspot_id: string | null; revenue_amount: number | null }[],
    settings.defaultCasePrice,
    revenueFacts,
    monthIndexOf(monthStart.toISOString()) ?? undefined,
  );

  const pipelineValue = sales
    .filter(isOpenSalesDeal)
    .reduce((s, d) => s + (d.amount ?? (Number(d.properties?.sw_estimated_monthly_case_volume) || 0) * settings.defaultCasePrice), 0);

  const wonThisMonth = deals.filter(
    (d) => d.stage === SALES_STAGES.closedWon && d.closed_at && new Date(d.closed_at) >= monthStart,
  );

  const activeFirms = companies.filter((c) => c.cases_30d > 0);
  const newCustomersThisMonth = companies.filter(
    (c) => c.first_case_at && new Date(c.first_case_at) >= monthStart,
  ).length;

  return {
    settings,
    kpis: {
      newMqls30d,
      newLeads7d,
      medianSpeedToLeadHours: median(speedSamples),
      contactRate: pct(funnel[1].count, funnel[0].count),
      demoBookingRate: pct(funnel[4].count, funnel[0].count),
      demoCompletionRate: pct(
        deals.filter((d) => reachedAtLeast(d, SALES_STAGES.demoCompleted)).length,
        funnel[4].count,
      ),
      qualifiedOpen: deals.filter((d) => d.stage === SALES_STAGES.qualified).length,
      firstCaseCommitted: deals.filter((d) => d.stage === SALES_STAGES.firstCaseCommitted).length,
      newFirmsThisMonth: wonThisMonth.length,
      newCustomersThisMonth,
      pipelineValue,
      revenueClosedThisMonth: wonThisMonth.reduce((s, d) => s + (d.amount ?? 0), 0),
      totalCustomerFirms: customers.length,
      activatedFirms: activated,
      repeatUsers: companies.filter((c) => c.cases_lifetime >= 2).length,
      // Real account-health distribution (matches the CS board).
      healthyAccounts: health("healthy"),
      activeBelowTarget: health("active_below_target"),
      atRiskAccounts: health("at_risk"),
      churnedAccounts: health("churned"),
      awaitingFirstCase: health("awaiting_first_case"),
      totalCases: totalLifetimeCases,
      casesPerFirm: firmsWithCases
        ? Math.round((totalLifetimeCases / firmsWithCases) * 10) / 10 : 0,
      casesThisMonth,
      estRevenueThisMonth: monthRevenue.total,
      mrr: monthRevenue.mrr,
      transactionalRevenueThisMonth: monthRevenue.transactional,
      subscriptionFirms: monthRevenue.subscriptionFirms,
      // Cash Stripe actually took this month. The rest of the total is still
      // modelled, for the firms Stripe has never billed.
      actualRevenueThisMonth: revenueFacts.ready ? monthRevenue.collected : null,
      modelledRevenueThisMonth: revenueFacts.ready ? monthRevenue.modelled : null,
      avgCasesPerActiveFirm: activeFirms.length
        ? Math.round((activeFirms.reduce((s, c) => s + c.cases_30d, 0) / activeFirms.length) * 10) / 10
        : 0,
    },
    funnel,
    postSaleFunnel,
  };
}

function pct(n: number, d: number): number | null {
  return d ? Math.round((n / d) * 100) : null;
}

// ---------------------------------------------------------------------------
export interface QueueItem {
  priority: number;
  bucket: string;
  dealId?: string;
  companyId?: string;
  title: string;
  detail: string;
  href: string;
}

export async function aeDashboard(ownerId?: string | null) {
  const { settings, deals, companies, activities } = await fetchCore();
  const now = new Date();
  const weekStart = subDays(now, 7);
  const mine = (x: { owner_id: string | null }) => !ownerId || x.owner_id === ownerId;

  const salesDeals = deals.filter((d) => mine(d));
  const openDeals = salesDeals.filter(isOpenSalesDeal);
  const weekActs = activities.filter(
    (a) => mine(a) && a.occurred_at && new Date(a.occurred_at) >= weekStart && a.kind !== "task",
  );
  const typeCount = (t: string) =>
    weekActs.filter((a) => (a.activity_type ?? a.kind) === t).length;

  const openTasks = activities.filter((a) => a.kind === "task" && !a.completed && mine(a));
  const touchMaps = buildTouchMaps(activities, now);
  const lastTouch = buildLastTouchLookup(activities, now, touchMaps);
  // Deals (and their companies) with a demo booked today or later.
  const futureDemoDealIds = new Set(
    deals.filter((d) => hasFutureDemo(d, now)).map((d) => d.hubspot_id),
  );
  const futureDemoCompanyIds = new Set(
    deals.filter((d) => hasFutureDemo(d, now) && d.company_hubspot_id)
      .map((d) => d.company_hubspot_id as string),
  );
  // Overdue = past due AND the lead was NOT touched after the due date
  // (a later call/email supersedes the un-checked task) AND there's no
  // upcoming demo (a booked demo makes interim follow-up unnecessary).
  const overdueTasks = openTasks.filter(
    (a) => a.due_at && new Date(a.due_at) < now &&
           !isTaskSuperseded(a, touchMaps) &&
           !(a.deal_hubspot_id && futureDemoDealIds.has(a.deal_hubspot_id)) &&
           !(a.company_hubspot_id && futureDemoCompanyIds.has(a.company_hubspot_id)),
  );
  const futureTaskDealIds = new Set(
    openTasks.filter((a) => a.due_at && new Date(a.due_at) >= now).map((a) => a.deal_hubspot_id),
  );
  // "Covered" = scheduled future task OR touched within the grace window OR a
  // demo booked today/later (the demo IS the plan).
  const recentlyTouched = (d: DealRow) => {
    const t = lastTouch(d);
    return t !== null && differenceInDays(now, new Date(t)) <= FOLLOWUP_GRACE_DAYS;
  };
  const covered = (d: DealRow) =>
    futureTaskDealIds.has(d.hubspot_id) || recentlyTouched(d) || hasFutureDemo(d, now);
  const stalled = openDeals.filter((d) => {
    const last = lastTouch(d) ??
      (d.hs_created_at ? new Date(d.hs_created_at).getTime() : 0);
    return differenceInDays(now, new Date(last)) > settings.stalledDealDays;
  });
  const noFutureTask = openDeals.filter((d) => !covered(d));
  const speedSamples = salesDeals.map((d) => firstResponseHours(d, activities))
    .filter((h): h is number => h !== null && h < 24 * 14);

  // ---- today's activity vs daily targets ------------------------------------
  const tz = settings.dashboardTimezone;
  const isToday = (ts: string | null) => Boolean(ts && sameLocalDay(ts, now, tz));
  const todayActs = activities.filter((a) => mine(a) && isToday(a.occurred_at));
  const actType = (a: ActivityRow) => a.activity_type ?? a.kind;

  const completedTasksToday = activities.filter(
    (a) => mine(a) && a.kind === "task" && a.completed && isToday(taskCompletedAt(a)),
  );
  // Follow-ups completed = completed today AND was due today or earlier
  // (cleared from the follow-up list, not a future task closed early).
  const followupsToday = completedTasksToday.filter(
    (a) => a.due_at && new Date(a.due_at).getTime() <= now.getTime(),
  );

  // New leads today + SLA: first meaningful touch within N hours of creation.
  const newLeadsToday = salesDeals.filter(
    (d) => d.hs_created_at && isToday(d.hs_created_at),
  );
  const slaMs = settings.slaFirstContactHours * 3600 * 1000;
  const contactedWithinSla = newLeadsToday.filter((d) => {
    const created = new Date(d.hs_created_at!).getTime();
    const touches = activities
      .filter((a) => isMeaningfulTouch(a) && a.occurred_at &&
        (a.deal_hubspot_id === d.hubspot_id ||
         (d.primary_contact_id && a.contact_hubspot_id === d.primary_contact_id)))
      .map((a) => new Date(a.occurred_at!).getTime())
      .filter((t) => t >= created);
    return touches.length > 0 && Math.min(...touches) - created <= slaMs;
  });

  // Calls come from Quo for any rep it can account for; HubSpot only logs a
  // dial that already had a contact behind it. Targets follow the viewer's role
  // - an AE prospecting and a CSM working a book are not the same day's work.
  const { quoCalls, quoMessages } = await fetchRepSources(subDays(now, 2).toISOString());
  const role = roleOf(ownerId ?? null, settings);
  const isAe = role !== "cs";
  const todayTouches = todayActs.map((a) => ({
    owner_id: a.owner_id, occurred_at: a.occurred_at, type: actType(a), kind: a.kind,
    hubspotDialed: placedByHubSpot(a),
  }));

  // The rep is measured on total activity, not on each channel: hitting the
  // number by texting is still a day's work. The split is shown as detail.
  const activity = activityTodayFor({
    ownerId: ownerId ?? null, touches: todayTouches, quoCalls, quoMessages,
    settings, now,
  });

  const today = {
    activity: {
      value: activity.total,
      target: isAe ? settings.aeDailyActivityTarget : settings.csDailyActivityTarget,
      breakdown: activity,
    },
    calls: {
      value: callsTodayFor({
        ownerId: ownerId ?? null, touches: todayTouches, quoCalls, settings, now,
      }),
      target: isAe ? settings.aeDailyCallsTarget : settings.dailyCallsTarget,
    },
    emails: {
      value: todayActs.filter((a) => actType(a) === "email").length,
      target: isAe ? settings.aeDailyEmailsTarget : settings.dailyEmailsTarget,
    },
    followups: { value: followupsToday.length, target: settings.dailyFollowupsTarget },
    newLeadsSla: { value: contactedWithinSla.length, target: newLeadsToday.length || settings.dailyNewLeadsTarget, isSla: newLeadsToday.length > 0 },
    tasksCompleted: { value: completedTasksToday.length, target: settings.dailyTasksTarget },
  };

  // ---- prioritized daily action queue --------------------------------------
  const companyName = new Map(companies.map((c) => [c.hubspot_id, c.name ?? c.domain ?? ""]));
  const queue: QueueItem[] = [];
  const touched = (d: DealRow) => lastTouch(d) !== null;
  const push = (priority: number, bucket: string, d: DealRow, detail: string) =>
    queue.push({
      priority, bucket, dealId: d.hubspot_id,
      companyId: d.company_hubspot_id ?? undefined,
      title: d.name ?? companyName.get(d.company_hubspot_id ?? "") ?? d.hubspot_id,
      detail,
      // No associated company -> open the deal in HubSpot directly.
      href: d.company_hubspot_id
        ? `/firms/${d.company_hubspot_id}`
        : hubspotDealUrl(settings.hubspotPortalId, d.hubspot_id),
    });

  for (const d of openDeals) {
    const ageDays = d.hs_created_at ? differenceInDays(now, new Date(d.hs_created_at)) : 99;
    const uncontactedStage =
      d.stage === SALES_STAGES.mql || d.stage === SALES_STAGES.attemptingContact;
    if (d.stage === SALES_STAGES.mql && ageDays <= 2 && !touched(d)) {
      push(1, "New inbound leads", d, `MQL created ${ageDays}d ago - contact now`);
    } else if (uncontactedStage && !touched(d)) {
      push(2, "Awaiting first contact", d, `No outreach logged yet (${ageDays}d old)`);
    }
  }
  for (const t of overdueTasks) {
    queue.push({
      priority: 3, bucket: "Overdue follow-ups",
      dealId: t.deal_hubspot_id ?? undefined,
      companyId: t.company_hubspot_id ?? undefined,
      title: t.subject ?? "Task",
      detail: `Due ${t.due_at ? differenceInDays(now, new Date(t.due_at)) : "?"}d ago`,
      href: t.company_hubspot_id
        ? `/firms/${t.company_hubspot_id}`
        : t.deal_hubspot_id
          ? hubspotDealUrl(settings.hubspotPortalId, t.deal_hubspot_id)
          : "#",
    });
  }
  for (const d of openDeals) {
    if (d.stage === SALES_STAGES.demoScheduled && d.properties?.sw_demo_date === now.toISOString().slice(0, 10)) {
      push(4, "Demos today", d, "Demo scheduled today");
    }
    if (d.stage === SALES_STAGES.demoCompleted && !covered(d)) {
      push(5, "Post-demo follow-ups", d, "Demo done - send follow-up + next step");
    }
    if (d.stage === SALES_STAGES.qualified && !covered(d)) {
      push(6, "Qualified without future task", d, "Qualified deal has no future task");
    }
  }
  for (const d of stalled) {
    push(7, "Stalled opportunities", d,
      `No touch in ${settings.stalledDealDays}+ days`);
  }
  for (const a of activities) {
    if (a.kind === "task" && !a.completed && a.activity_type === "walk_in") {
      queue.push({
        priority: 8, bucket: "Walk-ins scheduled",
        title: a.subject ?? "Walk-in", detail: "Planned LA walk-in",
        companyId: a.company_hubspot_id ?? undefined,
        href: a.company_hubspot_id
          ? `/firms/${a.company_hubspot_id}`
          : a.deal_hubspot_id
            ? hubspotDealUrl(settings.hubspotPortalId, a.deal_hubspot_id)
            : "#",
      });
    }
  }
  queue.sort((a, b) => a.priority - b.priority);

  return {
    settings,
    today,
    metrics: {
      leadsAssigned: salesDeals.length,
      // Never contacted = MQL or Attempting Contact stage with no real touch
      // (stage moves alone don't count as contact).
      newAwaitingContact: openDeals.filter(
        (d) => (d.stage === SALES_STAGES.mql || d.stage === SALES_STAGES.attemptingContact) &&
               !touched(d),
      ).length,
      medianSpeedToLeadHours: median(speedSamples),
      calls: typeCount("call"), emails: typeCount("email"),
      voicemails: typeCount("voicemail"), linkedin: typeCount("linkedin"),
      sms: typeCount("sms"),
      otherChannels: weekActs.filter(
        (a) => isMeaningfulTouch(a) && bucketOf(actType(a)) === "other",
      ).length,
      inPersonVisits: typeCount("in_person_visit"),
      connected: weekActs.filter((a) => a.outcome === "connected").length,
      qualified: salesDeals.filter((d) => d.stage === SALES_STAGES.qualified).length,
      demosBooked: salesDeals.filter((d) => d.stage === SALES_STAGES.demoScheduled).length,
      demosCompleted: salesDeals.filter((d) => reachedAtLeast(d, SALES_STAGES.demoCompleted)).length,
      demoNoShows: salesDeals.filter((d) => isRecentNoShow(d, now)).length,
      firstCasesIdentified: salesDeals.filter((d) => d.stage === SALES_STAGES.firstCaseIdentified).length,
      firstCaseCommitments: salesDeals.filter((d) => d.stage === SALES_STAGES.firstCaseCommitted).length,
      newFirmsClosed: salesDeals.filter((d) => d.stage === SALES_STAGES.closedWon).length,
      revenueClosed: salesDeals
        .filter((d) => d.stage === SALES_STAGES.closedWon)
        .reduce((s, d) => s + (d.amount ?? 0), 0),
      overdueTasks: overdueTasks.length,
      dealsNoFutureTask: noFutureTask.length,
      stalledDeals: stalled.length,
    },
    stageCounts: countByStage(openDeals),
    queue,
  };
}

// ---------------------------------------------------------------------------
// 7-day activity + funnel report (drill target from the Today cards).
// ---------------------------------------------------------------------------
const STAGE_RANK: Record<string, number> = {
  [SALES_STAGES.mql]: 1,
  [SALES_STAGES.attemptingContact]: 2,
  [SALES_STAGES.connected]: 3,
  [SALES_STAGES.qualified]: 4,
  [SALES_STAGES.demoScheduled]: 5,
  [SALES_STAGES.demoCompleted]: 6,
  [SALES_STAGES.firstCaseIdentified]: 7,
  [SALES_STAGES.firstCaseCommitted]: 8,
  [SALES_STAGES.closedWon]: 9,
  [SALES_STAGES.closedLost]: 1, // was a lead; no reliable progress history
  [SALES_STAGES.nurture]: 1,
};

export interface FunnelStep {
  label: string;
  count: number;
  convFromPrev: number | null; // % of previous step
  convFromTop: number | null; // % of leads
}

export async function activityReport(ownerId?: string | null) {
  const { settings, deals, companies, activities } = await fetchCore();
  const now = new Date();
  const weekAgo = subDays(now, 7);
  const weekAgoMs = weekAgo.getTime();
  const nowMs = now.getTime();
  const mine = <T extends { owner_id: string | null }>(x: T) =>
    !ownerId || x.owner_id === ownerId;

  const acts7 = activities.filter(
    (a) => mine(a) && a.kind !== "task" && a.occurred_at &&
           new Date(a.occurred_at) >= weekAgo && new Date(a.occurred_at).getTime() <= nowMs,
  );
  const t = (a: ActivityRow) => a.activity_type ?? a.kind;

  const { quoCalls: allQuo, quoMessages: allQuoMsgs, owners } =
    await fetchRepSources(weekAgo.toISOString());
  const forOwner = <T extends { hubspot_owner_id: string | null }>(rows: T[]) =>
    ownerId ? rows.filter((c) => c.hubspot_owner_id === ownerId) : rows;
  const quoCalls = forOwner(allQuo);
  const quoMessages = forOwner(allQuoMsgs);
  // Quo is the source of truth for dials and texts by any rep it can account
  // for, so that rep's HubSpot rows for the same channel are dropped rather
  // than added to them - all but a call dialled through HubSpot itself, which
  // Quo never saw.
  const quoOwners = quoBackedOwners(allQuo);
  const quoTexts = textsComeFromQuo(allQuoMsgs);
  const quoCovers = (a: ActivityRow) =>
    quoCoversCall({ owner_id: a.owner_id, hubspotDialed: placedByHubSpot(a) }, quoOwners);
  const hsCalls = (type: string) => acts7.filter(
    (a) => t(a) === type && !quoCovers(a),
  ).length;
  const superseded = (a: ActivityRow) =>
    ((t(a) === "call" || t(a) === "voicemail") && quoCovers(a)) ||
    (isSms(t(a)) && quoTexts);

  const byChannel = Object.fromEntries(
    OTHER_CHANNELS.map((c) => [c, acts7.filter((a) => t(a) === c).length]),
  ) as Record<OtherChannel, number>;

  const activityTotals = {
    // Only real outreach, so this agrees with the stack height on the daily
    // charts: an unmarked note is the agent's own context or a jotting.
    touches: acts7.filter((a) => isMeaningfulTouch(a) && !superseded(a)).length +
      quoCalls.length + quoMessages.length,
    calls: hsCalls("call") + quoCalls.length,
    emails: acts7.filter((a) => t(a) === "email").length,
    sms: (quoTexts ? 0 : acts7.filter((a) => isSms(t(a))).length) +
      quoMessages.length,
    voicemails: hsCalls("voicemail"),
    linkedin: byChannel.linkedin,
    meetings: acts7.filter((a) => a.kind === "meeting").length,
    inPersonVisits: acts7.filter((a) => t(a) === "in_person_visit").length,
    connected: acts7.filter((a) => a.outcome === "connected").length,
    // Everything that is not a dial, an email or a text: the DMs plus meetings,
    // demos and visits. Matches the "Other channels" band on the daily charts.
    // `byChannel` is the per-network split of the DM part.
    otherChannels: acts7.filter(
      (a) => isMeaningfulTouch(a) && bucketOf(t(a)) === "other",
    ).length,
    byChannel,
  };

  // Daily breakdown (last 7 local days), split by role so an AE's prospecting
  // targets and a CSM's account-management targets are each judged on their own.
  const roleDaily = buildRoleActivity({
    touches: acts7.map((a) => ({
      owner_id: a.owner_id, occurred_at: a.occurred_at, type: t(a), kind: a.kind,
      hubspotDialed: placedByHubSpot(a),
    })),
    quoCalls,
    quoMessages,
    owners,
    settings,
    now,
  });
  // Combined series, kept for anything that wants the team as one line.
  const daily = roleDaily[0].data.map((b, i) => {
    const o = roleDaily[1].data[i];
    return {
      day: b.day,
      calls: b.calls + o.calls,
      emails: b.emails + o.emails,
      sms: b.sms + o.sms,
      other: b.other + o.other,
      total: b.total + o.total,
    };
  });

  // Funnel cohort = deals created in the last 7 days (this week's new business).
  const cohort = deals.filter(
    (d) => mine(d) && d.hs_created_at && new Date(d.hs_created_at) >= weekAgo,
  );
  const rank = (d: DealRow) => STAGE_RANK[d.stage ?? ""] ?? 0;
  const reached = (r: number) => cohort.filter((d) => rank(d) >= r).length;

  // Funnel is stage-progression based end-to-end (each step = deals that
  // REACHED at least that stage), so it is monotonically non-increasing.
  // Mixing a touch-based "Contacted" with stage-based steps previously made the
  // funnel non-monotonic (e.g. Contacted < Connected -> >100% conversion).
  const steps: { label: string; count: number }[] = [
    { label: "Leads", count: cohort.length },
    { label: "Contacted", count: reached(2) },
    { label: "Connected", count: reached(3) },
    { label: "Qualified", count: reached(4) },
    { label: "Demo Scheduled", count: reached(5) },
    { label: "Demo Completed", count: reached(6) },
    { label: "First Case Identified", count: reached(7) },
    { label: "First Case Committed", count: reached(8) },
    { label: "Closed Won", count: cohort.filter((d) => d.stage === SALES_STAGES.closedWon).length },
  ];
  const top = steps[0].count || 1;
  const funnel: FunnelStep[] = steps.map((s, i) => ({
    label: s.label,
    count: s.count,
    convFromPrev: i === 0 ? null
      : steps[i - 1].count ? Math.round((s.count / steps[i - 1].count) * 100) : null,
    convFromTop: i === 0 ? null : Math.round((s.count / top) * 100),
  }));

  // ---- real results this week (firm/case-level, team-wide) ------------------
  // Revenue is the money Stripe actually took this week, plus modelled pricing
  // for firms Stripe has never billed. New customers = firms whose FIRST case
  // landed this week (they started generating revenue). These are firm-level, so
  // they are team-wide regardless of the AE activity scope above.
  const inWeek = (iso: string | null) => {
    if (!iso) return false;
    const t = new Date(iso).getTime();
    return t >= weekAgoMs && t <= nowMs;
  };
  const [{ data: caseRows }, revenueFacts] = await Promise.all([
    supabaseService()
      .from("cases").select("company_hubspot_id, submitted_date, revenue_amount"),
    loadRevenueFacts(),
  ]);
  const casesThisWeek = (caseRows ?? []).filter((c) => inWeek(c.submitted_date));
  // A subscriber's case bills nothing extra - their flat fee already covers it,
  // so pricing it per case invents money (same rule as monthlyRevenue).
  const planFirms = new Set(
    companies.filter((c) => firmPlanAmount(c) > 0).map((c) => c.hubspot_id));
  // Cash first, then the model for whoever Stripe cannot speak for. A payment
  // lands in the week it was TAKEN, which is not always the week the case was
  // submitted - that timing difference is real and is the point of using cash.
  const revenueCollected = stripeRevenueBetween(revenueFacts, weekAgoMs, nowMs);
  const revenueModelled = casesThisWeek.reduce((s, c) => {
    const id = c.company_hubspot_id;
    if (revenueFacts.ready && id && revenueFacts.inStripe.has(id)) return s;
    if (id && planFirms.has(id)) return s;
    return s + caseRevenue(c, settings.defaultCasePrice);
  }, 0);
  const revenue = revenueCollected + revenueModelled;
  // New customers = firms that BECAME a customer this week by ANY onset signal
  // (first case, app signup, subscription, or closed-won) - not just first case.
  // A firm signing up / subscribing without a case yet still counts.
  const earliestWonByCompany = new Map<string, number>();
  for (const d of deals) {
    if (d.stage !== SALES_STAGES.closedWon || !d.closed_at || !d.company_hubspot_id) continue;
    const t = new Date(d.closed_at).getTime();
    const prev = earliestWonByCompany.get(d.company_hubspot_id);
    if (prev == null || t < prev) earliestWonByCompany.set(d.company_hubspot_id, t);
  }
  const customerOnsetMs = (c: CompanyRow): number | null => {
    const ts: number[] = [];
    for (const iso of [c.first_case_at, c.signed_up_at, c.subscribed_at]) {
      if (iso) { const t = new Date(iso).getTime(); if (!Number.isNaN(t)) ts.push(t); }
    }
    const won = earliestWonByCompany.get(c.hubspot_id);
    if (won != null) ts.push(won);
    return ts.length ? Math.min(...ts) : null;
  };
  const newCustomerFirms = companies.filter((c) => {
    const onset = customerOnsetMs(c);
    return onset != null && onset >= weekAgoMs && onset <= nowMs;
  });
  const newCustomers = newCustomerFirms.length;
  // Deals actually signed (closed-won) this week, by close date.
  const dealsWon = deals.filter(
    (d) => d.stage === SALES_STAGES.closedWon && inWeek(d.closed_at)).length;

  return {
    settings, activityTotals, daily, roleDaily, funnel, cohortSize: cohort.length,
    revenue, revenueCollected, revenueModelled,
    revenueFromStripe: revenueFacts.ready,
    casesThisWeek: casesThisWeek.length, newCustomers, dealsWon,
  };
}

// ---------------------------------------------------------------------------
// Demo booking credit: who actually booked each demo, and what came of it.
//
// Credit cannot be read off the deal owner - the owner sweep hands every deal
// from Demo Scheduled onward to Chris within hours - so it comes from
// `sw_demo_booked_by`, stamped once by the agent from HubSpot's owner history.
// A BLANK stamp means self-serve (nobody was working the lead when it booked),
// not unknown, so it is reported as its own row rather than dropped.
// ---------------------------------------------------------------------------
export interface DemoCreditRow {
  ownerId: string | null;       // null = self-serve
  name: string;
  demos: number;
  firstCases: number;           // of those demos, firms whose FIRST case landed
                                // in the same month
  cases: number;                // total cases from those firms this month
}

export interface DemoCreditReport {
  month: string;                // "2026-08"
  monthLabel: string;           // "August 2026"
  creditFrom: string;           // stamping go-live; earlier demos are unstamped
  rows: DemoCreditRow[];
  total: number;
  totalFirstCases: number;
}

/** Demos booked this month, split by the rep who booked them. */
export async function demoCreditReport(now = new Date()): Promise<DemoCreditReport> {
  const month = now.toISOString().slice(0, 7);
  const [deals, companies, owners, caseRes] = await Promise.all([
    selectAll<DealRow>("deals"),
    selectAll<CompanyRow>("companies", "hubspot_id, name, first_case_at"),
    supabaseService().from("crm_owners")
      .select("owner_id, email, first_name, last_name")
      .then((r) => r.data ?? [], () => []),
    supabaseService().from("cases").select("company_hubspot_id, submitted_date"),
  ]);

  const ownerName = new Map<string, string>();
  for (const o of owners as OwnerNameRow[]) {
    const full = `${o.first_name ?? ""} ${o.last_name ?? ""}`.trim();
    // Alex signs in as alex@ but the HubSpot seat still reads Ahmad.
    const isAlex = (o.email ?? "").toLowerCase().startsWith("alex@");
    ownerName.set(String(o.owner_id),
      isAlex ? "Alex" : (full || o.email || `Owner ${o.owner_id}`));
  }

  const casesByCompanyThisMonth = new Map<string, number>();
  for (const c of caseRes.data ?? []) {
    if (!c.company_hubspot_id || !c.submitted_date) continue;
    if (c.submitted_date.slice(0, 7) !== month) continue;
    const k = String(c.company_hubspot_id);
    casesByCompanyThisMonth.set(k, (casesByCompanyThisMonth.get(k) ?? 0) + 1);
  }
  const firstCaseMonth = new Map<string, string>();
  for (const c of companies) {
    if (c.first_case_at) firstCaseMonth.set(c.hubspot_id, c.first_case_at.slice(0, 7));
  }

  // `sw_demo_booked_at` is the FIRST time the deal entered Demo Scheduled, which
  // is the only trustworthy booking date: HubSpot's own hs_v2_date_entered_*
  // reports the LATEST entry, so a deal revived out of Nurture - or one of the
  // stage reverts the Calendly integration performs on deals with a past
  // booking - would read as a brand-new booking and inflate the month.
  // A blank `by` alongside a set `at` means self-serve, not missing data.
  const booked: { deal: DealRow; ownerId: string | null }[] = [];
  for (const d of deals) {
    const at = d.properties?.sw_demo_booked_at;
    if (!at || at.slice(0, 7) !== month) continue;
    const by = d.properties?.sw_demo_booked_by;
    booked.push({ deal: d, ownerId: by ? String(by) : null });
  }

  const agg = new Map<string, DemoCreditRow>();
  for (const { deal, ownerId } of booked) {
    const key = ownerId ?? "self";
    let row = agg.get(key);
    if (!row) {
      row = {
        ownerId,
        name: ownerId ? (ownerName.get(ownerId) ?? `Owner ${ownerId}`) : "Self-serve",
        demos: 0, firstCases: 0, cases: 0,
      };
      agg.set(key, row);
    }
    row.demos += 1;
    const cid = deal.company_hubspot_id;
    if (cid) {
      row.cases += casesByCompanyThisMonth.get(cid) ?? 0;
      if (firstCaseMonth.get(cid) === month) row.firstCases += 1;
    }
  }

  // Reps first (biggest booker down), self-serve last - it is context, not a
  // competitor for the top of the list.
  const rows = [...agg.values()].sort((a, b) => {
    if (!a.ownerId !== !b.ownerId) return a.ownerId ? -1 : 1;
    return b.demos - a.demos;
  });

  return {
    month,
    monthLabel: now.toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }),
    creditFrom: DEMO_CREDIT_START,
    rows,
    total: rows.reduce((s, r) => s + r.demos, 0),
    totalFirstCases: rows.reduce((s, r) => s + r.firstCases, 0),
  };
}

interface OwnerNameRow {
  owner_id: string | number;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
}

/** Credit stamping went live on this date; demos booked before it were
 * deliberately not back-filled, so they read as self-serve. */
const DEMO_CREDIT_START = "2026-08-10";

// ---------------------------------------------------------------------------
// Retention: activation->2nd->3rd->30/60/90-day funnel, first-case cohorts,
// and usage-frequency metrics. All firm/case-level and team-wide.
// ---------------------------------------------------------------------------
export interface CohortMember {
  id: string;
  name: string;
  billing: LogoBilling;
  /** True for each elapsed month 0..N; unused slots are omitted. */
  retained: boolean[];
  planEnd: string | null;
  lastCaseAt: string | null;
}

export interface CohortRow {
  key: string;            // "2026-04"
  label: string;          // "April 2026"
  firms: number;
  subscribers: number;
  transactional: number;
  retention: (number | null)[]; // Month 0..N (% retained), null if not elapsed
  /** The same curve over only the cohort's subscribers / only its transactional
   * firms, so the chart can show one billing model at a time (owner,
   * 2026-10-21: subscriptions by default, transactional behind a toggle). */
  retentionBy: Record<LogoBilling, (number | null)[]>;
  members: CohortMember[];
}

/** One month of revenue, split by how much we actually know. `collected` is cash
 * Stripe took; `modelled` is the remaining firms priced by the old rules. Kept
 * separate so a reader can see how much of a bar is measured. */
export interface MonthlyRevenueRow {
  month: string;
  /** "YYYY-MM", the drill-down key. */
  key: string;
  collected: number;
  modelled: number;
  total: number;
  /** The same total cut by billing model instead (owner, 2026-10-22: "segment
   * it by subscription and transactional"): plan payments and flat fees vs
   * per-case charges, reports and other one-off usage. */
  subscription: number;
  transactional: number;
}

export interface RetentionReport {
  funnel: FunnelStep[];
  cohorts: CohortRow[];
  monthCols: number;
  monthlyCases: MonthCount[];
  /** `firstCase` firms have submitted a case; `noCase` have signed up or
   * started a plan but not sent one yet. */
  monthlyNewFirms: (MonthCount & { firstCase: number; noCase: number })[];
  monthlyDemos: MonthCount[];
  /** Demos booked per month by `sw_demo_booked_at` - the number the monthly
   * demo TARGET is set in (owner, 2026-11-02). Months before the stamp exists
   * (Aug 2026) show the demos that ran instead, as the investor feed does. */
  monthlyDemosBooked: MonthCount[];
  /** Combined booked vs ran per month for the Activity chart (owner, 2026-12-17:
   * show booked and ran side by side; the delta is the no-shows / upcoming). */
  monthlyDemosSummary: MonthDemoRow[];
  /** Bookings still on the calendar: `sw_demo_date` today or later. */
  upcomingDemos: { dealId: string; demoDate: string }[];
  /** Leads per month, split by source - the same definition and the same
   * code path as the 7-day "New leads" tile (`collectLeads`). */
  monthlyMqls: (MonthCount & Record<LeadSource, number>)[];
  /** False when HubSpot could not be read live; the series then falls back to
   * cached deals and the source split is meaningless. */
  mqlSourcesKnown: boolean;
  monthlyRevenue: MonthlyRevenueRow[];
  /** The records behind each monthly bar, keyed by "YYYY-MM", so a drill-down
   * lists exactly what the chart counted. */
  monthMembers: MonthMembers;
  frequency: {
    activatedFirms: number;
    totalCases: number;
    casesPerActivatedFirm: number;
    activeFirms30d: number;
    casesPerActiveFirm: number;
    medianCasesPerActiveFirm: number;
    top3ConcentrationPct: number | null;
    zeroCasesThisMonth: number;
    oneCaseOnly: number;
    twoPlusCases: number;
    threePlusCases: number;
    activeTwoPlusConsecutiveMonths: number;
  };
}

export interface MonthCount {
  month: string;
  /** "YYYY-MM", the drill-down key. */
  key: string;
  count: number;
}

export interface MonthDemoRow {
  month: string;
  key: string;
  booked: number;
  ran: number;
  /** Booked minus ran (clamped >= 0): no-shows + uncompleted; current month also includes upcoming. */
  delta: number;
  /** Confirmed no-shows (sw_demo_outcome = 'no_show' and not completed) dated to this month. */
  noShows: number;
  /** Active bookings still on the calendar in this month. */
  upcoming: number;
}

export type DemoBookedStatus = "attended" | "no_show" | "upcoming" | "pending";

export interface MonthMembers {
  mqls: Record<string, Lead[]>;
  demos: Record<string, { dealId: string; at: string }[]>;
  /** Demos BOOKED in the month (first entry into Demo Scheduled,
   * `sw_demo_booked_at`), whenever the demo itself is due to run. */
  demosBooked: Record<string, { dealId: string; at: string; demoDate: string | null; selfServe: boolean; status: DemoBookedStatus }[]>;
  newFirms: Record<string, {
    companyId: string; at: string; signedUpAt: string | null; firstCaseAt: string | null;
    /** Start of the firm's first paid Stripe plan, if it has had one. */
    planStartedAt: string | null;
  }[]>;
  /** companyId null = an analyst-worked case no firm could be named for. */
  cases: Record<string, { caseId: string | null; companyId: string | null; at: string }[]>;
}

/** One firm's share of a month's revenue. companyId null = cash from a payer no
 * company matched, plus modelled cases with no firm. */
export interface MonthRevenueFirm {
  companyId: string | null;
  collected: number;
  modelled: number;
  subscription: number;
  transactional: number;
}

type RevenuePart = "collected" | "modelled" | "subscription" | "transactional";

/** Stripe's `kind` on a charge -> billing model. `per_case` and `other` (a
 * report, an add-on, a charge with no invoice) are both usage. */
const stripeKindPart = (kind: string | null): "subscription" | "transactional" =>
  kind === "subscription" ? "subscription" : "transactional";

const DAY_MS = 86400000;

const utcMonthKey = (d: Date) =>
  `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
const monthKeyOfIndex = (m: number) =>
  `${Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}`;
const shortMonthLabel = (key: string) =>
  new Date(`${key}-01T00:00:00Z`).toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });

/** Revenue per calendar month, on the same rule as everything else: cash for
 * firms Stripe has billed, modelled pricing for the rest.
 *
 * The modelled half has to walk each plan firm's months rather than just pricing
 * its cases, because a flat fee is charged whether or not a case was submitted -
 * Chudacoff bills $500 in a quiet month too.
 */
export async function monthlyRevenueSeries(): Promise<MonthlyRevenueRow[]> {
  return (await monthlyRevenueBreakdown()).rows;
}

/** The monthly revenue series plus, for each month index, which firms made it
 * up. Unmatched cash is the month's Stripe total minus what matched a firm, so
 * the per-firm list always sums to the bar. */
export async function monthlyRevenueBreakdown(): Promise<{
  rows: MonthlyRevenueRow[];
  firms: Map<string, MonthRevenueFirm[]>;
}> {
  const sb = supabaseService();
  const settings = await loadSettings();
  const [{ data: companies }, { data: caseRows }, facts] = await Promise.all([
    // paged: companies passed 1,000 rows on 2026-10-22; a plain select
    // silently drops the newest firms (and their domain siblings).
    selectAll<CompanyRow>("companies").then((data) => ({ data })),
    sb.from("cases").select("company_hubspot_id, submitted_date, revenue_amount"),
    loadRevenueFacts(),
  ]);
  const now = new Date();
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  // HubSpot can hold two company records for one firm (RAM Law, 2026-10-20:
  // Stripe plan on one, the case on the other). Stripe speaks for the FIRM, so
  // a company whose domain-sibling is in Stripe is in Stripe too - otherwise
  // the sibling's cases get priced per case on top of the plan it already
  // pays for (RAM Law read $300 subscription + $250 transactional).
  const siblings = new Map<string, string[]>();
  for (const co of (companies ?? []) as CompanyRow[]) {
    const d = (co.domain ?? "").trim().toLowerCase();
    if (!d) continue;
    siblings.set(d, [...(siblings.get(d) ?? []), co.hubspot_id]);
  }
  const domainOf = new Map(((companies ?? []) as CompanyRow[]).map((co) => [co.hubspot_id, (co.domain ?? "").trim().toLowerCase()]));
  const knows = (id: string | null | undefined) => {
    if (!facts.ready || !id) return false;
    if (facts.inStripe.has(id)) return true;
    const d = domainOf.get(id);
    return !!d && (siblings.get(d) ?? []).some((s) => facts.inStripe.has(s));
  };

  const collected = new Map<number, number>(facts.byMonth);
  const modelled = new Map<number, number>();
  const byModel = { subscription: new Map<number, number>(), transactional: new Map<number, number>() };
  const perFirm = new Map<number, Map<string, MonthRevenueFirm>>();
  const credit = (m: number, id: string | null, part: RevenuePart, v: number) => {
    const month = perFirm.get(m) ?? new Map<string, MonthRevenueFirm>();
    perFirm.set(m, month);
    const f = month.get(id ?? "") ?? { companyId: id, collected: 0, modelled: 0, subscription: 0, transactional: 0 };
    f[part] += v;
    month.set(id ?? "", f);
  };
  const model = (m: number, id: string | null, part: "subscription" | "transactional", v: number) => {
    byModel[part].set(m, (byModel[part].get(m) ?? 0) + v);
    credit(m, id, part, v);
  };
  const add = (m: number, v: number, id: string | null, part: "subscription" | "transactional") => {
    modelled.set(m, (modelled.get(m) ?? 0) + v);
    credit(m, id, "modelled", v);
    model(m, id, part, v);
  };
  for (const [id, months] of facts.byCompanyMonth) {
    for (const [m, v] of months) credit(m, id, "collected", v);
  }
  for (const [m, total] of collected) {
    const matched = [...(perFirm.get(m)?.values() ?? [])].reduce((s, f) => s + f.collected, 0);
    if (total - matched >= 0.5) credit(m, null, "collected", total - matched);
  }
  // The billing-model cut of the same cash, charge by charge (unmatched payers
  // included, as "no firm"), so the two cuts of a month always sum alike.
  for (const p of facts.payments) {
    const m = monthIndexOf(p.at);
    if (!p.gross || m === null) continue;
    model(m, p.companyId, stripeKindPart(p.kind), p.gross);
  }

  const planFirms = new Set<string>();
  const firstCaseMonth = new Map<string, number>();
  for (const c of caseRows ?? []) {
    const m = monthIndexOf(c.submitted_date);
    if (m === null || !c.company_hubspot_id) continue;
    const prev = firstCaseMonth.get(c.company_hubspot_id);
    if (prev == null || m < prev) firstCaseMonth.set(c.company_hubspot_id, m);
  }

  for (const co of (companies ?? []) as CompanyRow[]) {
    if (knows(co.hubspot_id)) continue;
    const amount = firmPlanAmount(co);
    if (amount <= 0) continue;
    planFirms.add(co.hubspot_id);
    const start = monthIndexOf(co.subscribed_at)
      ?? firstCaseMonth.get(co.hubspot_id);
    if (start == null) continue;
    const end = firmPlanEnd(co);
    const last = Math.min(
      end ? end.getUTCFullYear() * 12 + end.getUTCMonth() : nowIdx, nowIdx);
    for (let m = start; m <= last; m += 1) add(m, amount, co.hubspot_id, "subscription");
  }

  for (const c of caseRows ?? []) {
    const m = monthIndexOf(c.submitted_date);
    if (m === null) continue;
    const id = c.company_hubspot_id;
    // A plan firm's cases bill nothing extra, and a Stripe firm's cases are
    // already counted as the cash they produced.
    if (knows(id) || (id && planFirms.has(id))) continue;
    add(m, caseRevenue(c, settings.defaultCasePrice), id ?? null, "transactional");
  }

  const months = [...new Set([...collected.keys(), ...modelled.keys()])]
    .filter((m) => m <= nowIdx)
    .sort((a, b) => a - b);
  const rows = months.map((m) => {
    const c = Math.round(collected.get(m) ?? 0);
    const e = Math.round(modelled.get(m) ?? 0);
    const key = monthKeyOfIndex(m);
    const subscription = Math.round(byModel.subscription.get(m) ?? 0);
    // Derived so the two stacks are the same height to the dollar.
    const transactional = c + e - subscription;
    return { month: shortMonthLabel(key), key, collected: c, modelled: e, total: c + e, subscription, transactional };
  });
  const firms = new Map<string, MonthRevenueFirm[]>();
  for (const [m, month] of perFirm) {
    firms.set(monthKeyOfIndex(m), [...month.values()]
      .filter((f) => Math.abs(f.collected) >= 0.5 || Math.abs(f.modelled) >= 0.5)
      .sort((a, b) => (b.collected + b.modelled) - (a.collected + a.modelled)));
  }
  return { rows, firms };
}

export async function retentionReport(): Promise<RetentionReport> {
  const sb = supabaseService();
  const now = new Date();
  const nowMs = now.getTime();
  const monthIdx = (t: number) => {
    const d = new Date(t);
    return d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();

  type RetentionCaseRow = { case_id: string; company_hubspot_id: string | null; submitted_date: string | null };
  type RetentionDealRow = {
    hubspot_id: string; name: string | null; stage: string | null; is_activation: boolean | null;
    hs_created_at: string | null; primary_contact_id: string | null; properties: Record<string, unknown> | null;
  };
  const [caseRows, demoRows, companyRows, { data: stripeSubs }] = await Promise.all([
    // Include unattributed rows (company_hubspot_id null). Those are
    // analyst-worked matters the firm cannot be named from telemetry; they
    // still count in monthly volume and revenue. Cohorts / new-firms below
    // skip them because they have no firm to retain. Paged because tables
    // grow past PostgREST's silent 1,000-row cap (deals hit 1,424 in Dec
    // 2026 and dropped newest December demos until paged).
    selectAll<RetentionCaseRow>("cases", "case_id, company_hubspot_id, submitted_date", "case_id"),
    selectAll<RetentionDealRow>(
      "deals",
      "hubspot_id, name, stage, is_activation, hs_created_at, primary_contact_id, properties",
      "hubspot_id",
    ),
    // select(*) so subscription_ended_at is present after migration 0006;
    // paged because companies is past PostgREST's 1,000-row cap.
    selectAll<CompanyRow>("companies"),
    sb.from("stripe_subscriptions")
      .select("company_hubspot_id, status, monthly_cents, billed_cents, started_at, cancelled_at, is_internal"),
  ]);
  const statusRows = (companyRows ?? []) as (CompanyRow & { signed_up_at?: string | null })[];
  // Trial firms (sw_customer_status='trial' on the HubSpot company, e.g.
  // Wheatley and Amy P. Lee Law, owner-confirmed 2026-08-31) try the product
  // for free. Their cases are real work and stay in case counts, revenue and
  // new-firm numbers - but they never had a paying relationship to retain, so
  // they are left out of the retention cohorts, which they would only drag down.
  const trialFirms = new Set(
    statusRows.filter((r) => (r.properties as Record<string, unknown> | null)?.sw_customer_status === "trial")
      .map((r) => r.hubspot_id),
  );
  type StripeWin = { start: number; end: Date | null; live: boolean };
  const stripeByCompany = new Map<string, StripeWin>();
  const STRIPE_NOT_A_PLAN = new Set(["incomplete", "incomplete_expired"]);
  const STRIPE_LIVE = new Set(["active", "past_due", "trialing", "unpaid", "paused"]);
  for (const s of stripeSubs ?? []) {
    if (s.is_internal || !s.company_hubspot_id) continue;
    if (STRIPE_NOT_A_PLAN.has(String(s.status ?? ""))) continue;
    const startMs = s.started_at ? new Date(s.started_at).getTime() : NaN;
    const end = s.cancelled_at ? new Date(s.cancelled_at) : null;
    const live = STRIPE_LIVE.has(String(s.status ?? "")) && (s.monthly_cents ?? 0) > 0;
    const prev = stripeByCompany.get(s.company_hubspot_id);
    if (!prev) {
      stripeByCompany.set(s.company_hubspot_id, {
        start: Number.isNaN(startMs) ? Infinity : startMs, end: live ? null : end, live,
      });
      continue;
    }
    if (!Number.isNaN(startMs)) prev.start = Math.min(prev.start, startMs);
    prev.live = prev.live || live;
    if (prev.live) prev.end = null;
    else if (end && (!prev.end || end.getTime() > prev.end.getTime())) prev.end = end;
  }

  // firm -> ascending submitted timestamps
  const byFirm = new Map<string, number[]>();
  for (const c of caseRows ?? []) {
    if (!c.submitted_date || !c.company_hubspot_id) continue;
    const t = new Date(c.submitted_date).getTime();
    if (Number.isNaN(t)) continue;
    byFirm.set(c.company_hubspot_id, [...(byFirm.get(c.company_hubspot_id) ?? []), t]);
  }
  const firms = [...byFirm.values()].map((a) => a.sort((x, y) => x - y));
  const activated = firms.length;

  // monthly case volume (ALL dated cases, including unattributed analyst-worked
  // rows with no firm). Those still count in the month total; they are excluded
  // from byFirm above so they cannot create a phantom cohort.
  const monthMembers: MonthMembers = { mqls: {}, demos: {}, demosBooked: {}, newFirms: {}, cases: {} };
  const push = <T,>(into: Record<string, T[]>, key: string, item: T) => {
    (into[key] ??= []).push(item);
  };
  const countSeries = <T,>(into: Record<string, T[]>): MonthCount[] =>
    Object.keys(into).sort().map((key) => ({ month: shortMonthLabel(key), key, count: into[key].length }));

  for (const c of caseRows ?? []) {
    if (!c.submitted_date) continue;
    const d = new Date(c.submitted_date);
    if (Number.isNaN(d.getTime())) continue;
    push(monthMembers.cases, utcMonthKey(d),
      { caseId: c.case_id ?? null, companyId: c.company_hubspot_id ?? null, at: c.submitted_date });
  }
  const monthlyCases = countSeries(monthMembers.cases);

  // ---- new firms per calendar month ----
  // A firm is new in the month of its first app signup, first case OR first
  // paid plan, whichever came first, and appears once. The paid plan was added
  // on 2026-11-22 (owner: "count a paid plan start as a new firm everywhere")
  // after November read 14 here and 16 in the unit-economics table: Sheldon J.
  // Vann and Tandy Law had each paid for a Solo plan with no signup or case on
  // record. It extends the signup-or-case rule of 2026-10-08. The bar is split
  // by whether the firm has submitted a case yet, so a firm with none moves
  // into the case segment of its own month once it sends one. Closed-won
  // paperwork alone still does not make a new firm. The logo-retention table
  // groups subscribers by subscribe month and transactional firms by first
  // case.
  const signedUp = new Map<string, number>();
  const domainOfFirm = new Map<string, string>();
  for (const r of statusRows ?? []) {
    const t = r.signed_up_at ? new Date(r.signed_up_at).getTime() : NaN;
    if (!Number.isNaN(t)) signedUp.set(r.hubspot_id, t);
    const dom = (r.domain ?? "").toLowerCase().replace(/^www\./, "");
    if (dom) domainOfFirm.set(r.hubspot_id, dom);
  }
  // First paid plan per firm, on the unit-economics rule: a plan that bills
  // something, and not one whose first payment never cleared.
  const planStart = new Map<string, number>();
  for (const s of stripeSubs ?? []) {
    if (s.is_internal || !s.company_hubspot_id || !s.started_at) continue;
    if (STRIPE_NOT_A_PLAN.has(String(s.status ?? ""))) continue;
    if ((s.billed_cents ?? s.monthly_cents ?? 0) <= 0) continue;
    const t = new Date(s.started_at).getTime();
    if (Number.isNaN(t)) continue;
    planStart.set(s.company_hubspot_id, Math.min(planStart.get(s.company_hubspot_id) ?? Infinity, t));
  }
  type NewFirm = { companyId: string; onset: number; signup: number | null; firstCase: number | null; plan: number | null };
  const earliest = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.min(a, b));
  const newFirmList: NewFirm[] = [];
  for (const companyId of new Set([...byFirm.keys(), ...signedUp.keys(), ...planStart.keys()])) {
    const firstCase = byFirm.get(companyId)?.[0] ?? null;
    const signup = signedUp.get(companyId) ?? null;
    const plan = planStart.get(companyId) ?? null;
    newFirmList.push({ companyId, onset: Math.min(firstCase ?? Infinity, signup ?? Infinity, plan ?? Infinity), signup, firstCase, plan });
  }
  // One firm, one bar. HubSpot sometimes holds two company records for the
  // same domain (Loomis Law Office, November 2026: the plan on one record, the
  // first case on another), so records sharing a domain fold into the earliest.
  const firmByDomain = new Map<string, NewFirm>();
  const foldedFirms: NewFirm[] = [];
  for (const f of newFirmList.sort((a, b) => a.onset - b.onset)) {
    const dom = domainOfFirm.get(f.companyId);
    const prior = dom ? firmByDomain.get(dom) : undefined;
    if (prior) {
      prior.signup = earliest(prior.signup, f.signup);
      prior.firstCase = earliest(prior.firstCase, f.firstCase);
      prior.plan = earliest(prior.plan, f.plan);
      continue;
    }
    if (dom) firmByDomain.set(dom, f);
    foldedFirms.push(f);
  }
  const isoOrNull = (t: number | null) => (t === null ? null : new Date(t).toISOString());
  for (const f of foldedFirms) {
    push(monthMembers.newFirms, utcMonthKey(new Date(f.onset)), {
      companyId: f.companyId,
      at: new Date(f.onset).toISOString(),
      signedUpAt: isoOrNull(f.signup),
      firstCaseAt: isoOrNull(f.firstCase),
      planStartedAt: isoOrNull(f.plan),
    });
  }
  const monthlyNewFirms = countSeries(monthMembers.newFirms).map((row) => {
    const firstCase = monthMembers.newFirms[row.key].filter((f) => f.firstCaseAt).length;
    return { ...row, firstCase, noCase: row.count - firstCase };
  });

  // ---- MQLs per calendar month ----
  // An MQL IS a lead (owner, 2026-10-13: "we need them both to match and mean
  // the same thing"). The series comes from the same `collectLeads` the 7-day
  // tile uses - every person who arrived, from any source, once per month -
  // so a Meta form fill HubSpot's integration left as a bare contact counts
  // the day it lands, not only once a rep gets round to making a deal.
  // Counting deals alone hid 14 paid-for leads in the week of 2026-10-13.
  const firstDeal = (demoRows ?? [])
    .map((d) => d.hs_created_at).filter((t): t is string => !!t).sort()[0];
  const leadsSince = new Date(firstDeal ? `${firstDeal.slice(0, 7)}-01T00:00:00Z` : "2026-01-01T00:00:00Z");
  const ml = await monthlyLeads(leadsSince, now);
  let monthlyMqls: (MonthCount & Record<LeadSource, number>)[] = ml.months;
  if (ml.ok) {
    monthMembers.mqls = ml.members;
  } else {
    // HubSpot unreachable: fall back to new sales deals from the cache so the
    // chart is not blank. Everything lands in "other" since the sheet-based
    // split cannot be trusted on its own.
    for (const d of demoRows ?? []) {
      if (d.is_activation || !d.hs_created_at) continue;
      if (/intake/i.test(d.name ?? "") || /silent\s?witness/i.test(d.name ?? "") || TEST_LEAD.test(d.name ?? "")) continue;
      const when = new Date(d.hs_created_at);
      if (Number.isNaN(when.getTime())) continue;
      push(monthMembers.mqls, utcMonthKey(when), {
        at: d.hs_created_at, name: d.name ?? d.hubspot_id, source: "other", detail: "from cache", dealId: d.hubspot_id, contactId: null,
      });
    }
    monthlyMqls = countSeries(monthMembers.mqls).map((row) => {
      const b = Object.fromEntries(LEAD_SOURCES.map((s) => [s.key, 0])) as Record<LeadSource, number>;
      for (const m of monthMembers.mqls[row.key]) b[m.source]++;
      return { ...row, ...b };
    });
  }
  const mqlSourcesKnown = ml.ok;

  // ---- demos run per calendar month ----
  // sw_demo_completed is the single evidence a demo ran: the Calendly sync
  // stamps it on attendance, and also stamps deals the CSM hand-moves into
  // Demo Completed for demos that happened off Calendly (owner-confirmed
  // 2026-08-28). A no-show gets no stamp and never counts here. Future-dated
  // demos are bookings, not demos run, and are dropped.
  for (const d of demoRows ?? []) {
    const props = (d.properties ?? {}) as Record<string, unknown>;
    if (String(props.sw_demo_completed ?? "").toLowerCase() !== "true") continue;
    const raw = props.sw_demo_date;
    if (typeof raw !== "string" || !raw) continue;
    const when = new Date(raw);
    if (Number.isNaN(when.getTime()) || when.getTime() > nowMs) continue;
    push(monthMembers.demos, utcMonthKey(when), { dealId: d.hubspot_id, at: raw });
  }
  const monthlyDemos = countSeries(monthMembers.demos);

  // ---- demos BOOKED per calendar month, and what is still on the calendar ----
  // The monthly demo target is a bookings number (owner, 2026-11-02: "theres
  // a bunch of demos booked in november that i dont see on the dashboard" -
  // the run chart above cannot show a demo until it has happened).
  // `sw_demo_booked_at` is the FIRST entry into Demo Scheduled, write-once,
  // stamped by the agent from Aug 2026 (DEMO_CREDIT_START); blank `by` =
  // self-serve. Months before the stamp exists take the demos that ran, so
  // the bar is never below the run chart there.
  const DEMO_BOOKED_FROM = "2026-08";
  const todayKey = new Date(nowMs).toISOString().slice(0, 10);
  const upcomingDemos: { dealId: string; demoDate: string }[] = [];
  const noShowByKey = new Map<string, number>();
  for (const d of demoRows ?? []) {
    if (d.is_activation) continue;
    const props = (d.properties ?? {}) as Record<string, unknown>;
    const demoDate = typeof props.sw_demo_date === "string" && props.sw_demo_date
      ? props.sw_demo_date.slice(0, 10) : null;
    // Webinar registrations briefly touched Demo Scheduled on Dec 5-6 2026
    // before being moved to Webinar registrations; with no demo date they are
    // not booked demos.
    if (d.stage === SALES_STAGES.webinarRegistrations && !demoDate) continue;
    if (demoDate && demoDate >= todayKey) upcomingDemos.push({ dealId: d.hubspot_id, demoDate });
    const completed = String(props.sw_demo_completed ?? "").toLowerCase() === "true";
    const outcome = String(props.sw_demo_outcome ?? "").toLowerCase();
    const at = props.sw_demo_booked_at;
    if (!completed && outcome === "no_show") {
      const nsMonth = demoDate ? demoDate.slice(0, 7)
        : (typeof at === "string" && at ? utcMonthKey(new Date(at)) : null);
      if (nsMonth) noShowByKey.set(nsMonth, (noShowByKey.get(nsMonth) ?? 0) + 1);
    }
    if (typeof at !== "string" || !at) continue;
    const when = new Date(at);
    if (Number.isNaN(when.getTime())) continue;
    const status: DemoBookedStatus = completed ? "attended"
      : outcome === "no_show" ? "no_show"
      : demoDate && demoDate >= todayKey ? "upcoming"
      : "pending";
    push(monthMembers.demosBooked, utcMonthKey(when), {
      dealId: d.hubspot_id, at, demoDate, selfServe: !props.sw_demo_booked_by, status,
    });
  }
  upcomingDemos.sort((a, b) => a.demoDate.localeCompare(b.demoDate));
  const bookedByKey = new Map(countSeries(monthMembers.demosBooked).map((r) => [r.key, r.count]));
  const ranByKey = new Map(monthlyDemos.map((r) => [r.key, r.count]));
  const upcomingByKey = new Map<string, number>();
  for (const u of upcomingDemos) {
    const mk = u.demoDate.slice(0, 7);
    upcomingByKey.set(mk, (upcomingByKey.get(mk) ?? 0) + 1);
  }
  const demoMonthKeys = [...new Set([...monthlyDemos.map((r) => r.key), ...bookedByKey.keys()])].sort();
  const monthlyDemosBooked: MonthCount[] = demoMonthKeys.map((key) => {
    const ran = ranByKey.get(key) ?? 0;
    const booked = bookedByKey.get(key) ?? 0;
    return { month: shortMonthLabel(key), key, count: key < DEMO_BOOKED_FROM ? Math.max(ran, booked) : booked };
  });
  const monthlyDemosSummary: MonthDemoRow[] = demoMonthKeys.map((key) => {
    const ran = ranByKey.get(key) ?? 0;
    const rawBooked = bookedByKey.get(key) ?? 0;
    const booked = key < DEMO_BOOKED_FROM ? Math.max(ran, rawBooked) : rawBooked;
    return {
      month: shortMonthLabel(key),
      key,
      booked,
      ran,
      delta: Math.max(0, booked - ran),
      noShows: noShowByKey.get(key) ?? 0,
      upcoming: upcomingByKey.get(key) ?? 0,
    };
  });

  const monthlyRevenue = await monthlyRevenueSeries();

  const has2 = firms.filter((f) => f.length >= 2).length;
  const has3 = firms.filter((f) => f.length >= 3).length;
  // windowed retention: an ADDITIONAL case in days [lo,hi) after the first case
  const win = (lo: number, hi: number) =>
    firms.filter((f) => f.some((t, i) => i > 0 && t - f[0] >= lo * DAY_MS && t - f[0] < hi * DAY_MS)).length;
  const ret30 = win(0, 30), ret60 = win(30, 60), ret90 = win(60, 90);

  const step = (label: string, count: number, prev: number | null): FunnelStep => ({
    label, count,
    convFromPrev: prev === null ? null : prev ? Math.round((count / prev) * 100) : null,
    convFromTop: activated ? Math.round((count / activated) * 100) : null,
  });
  const funnel: FunnelStep[] = [
    step("Submitted 1st case", activated, null),
    step("Submitted 2nd case", has2, activated),
    step("Submitted 3rd case", has3, has2),
    step("Active in 30-day window", ret30, activated),
    step("Active in 60-day window", ret60, ret30),
    step("Active in 90-day window", ret90, ret60),
  ];

  // ---- logo cohorts: subscription = still on the plan; transactional = a
  // case in the last 90 days. Grouped by subscribe month (or first-case month
  // if they never had a plan). Usage in a given calendar month no longer
  // decides this chart (owner, 2026-10-08).
  type LogoFirm = {
    id: string;
    name: string;
    billing: LogoBilling;
    first: number;
    planEnd: Date | null;
    cases: number[];
  };
  const logoFirms: LogoFirm[] = [];
  const companyById = new Map(statusRows.map((c) => [c.hubspot_id, c]));
  const seen = new Set<string>();
  const consider = (id: string) => {
    if (seen.has(id) || trialFirms.has(id)) return;
    seen.add(id);
    const co = companyById.get(id);
    const stripe = stripeByCompany.get(id);
    const onPlan = firmPlanAmount(co ?? {}) > 0 || !!stripe;
    const cases = [...(byFirm.get(id) ?? [])].sort((a, b) => a - b);
    if (onPlan) {
      const live = (stripe?.live ?? false) || firmMrr(co ?? {}) > 0;
      const planEnd = live ? null : (firmPlanEnd(co ?? {}) ?? stripe?.end ?? null);
      const startMs = [
        co?.subscribed_at ? new Date(co.subscribed_at).getTime() : NaN,
        stripe && stripe.start !== Infinity ? stripe.start : NaN,
        cases[0] ?? NaN,
      ].filter((t) => !Number.isNaN(t));
      if (!startMs.length) return;
      logoFirms.push({
        id, name: co?.name ?? co?.domain ?? id, billing: "subscription",
        first: monthIdx(Math.min(...startMs)), planEnd, cases,
      });
      return;
    }
    if (!cases.length) return;
    logoFirms.push({
      id, name: co?.name ?? co?.domain ?? id, billing: "transactional",
      first: monthIdx(cases[0]), planEnd: null, cases,
    });
  };
  for (const id of companyById.keys()) consider(id);
  for (const id of byFirm.keys()) consider(id);

  const monthCols = 4; // Month 0..3
  const cohortMap = new Map<string, LogoFirm[]>();
  for (const f of logoFirms) {
    const key = `${Math.floor(f.first / 12)}-${String((f.first % 12) + 1).padStart(2, "0")}`;
    cohortMap.set(key, [...(cohortMap.get(key) ?? []), f]);
  }
  const cohorts: CohortRow[] = [...cohortMap.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, list]) => {
    const members: CohortMember[] = list.map((f) => {
      const retained: boolean[] = [];
      for (let m = 0; m < monthCols; m++) {
        if (f.first + m > nowIdx) break;
        const asOf = utcMonthAsOf(f.first + m, now);
        const lastMs = lastOnOrBefore(f.cases, asOf.getTime());
        retained.push(logoRetainedAt({
          billing: f.billing, monthOffset: m, asOf, planEnd: f.planEnd,
          lastCaseAt: lastMs === null ? null : new Date(lastMs),
        }));
      }
      return {
        id: f.id, name: f.name, billing: f.billing, retained,
        planEnd: f.planEnd ? f.planEnd.toISOString() : null,
        lastCaseAt: f.cases.length ? new Date(f.cases[f.cases.length - 1]).toISOString() : null,
      };
    });
    const curve = (subset: CohortMember[]): (number | null)[] => {
      const out: (number | null)[] = [];
      for (let m = 0; m < monthCols; m++) {
        const elapsed = subset.filter((x) => x.retained.length > m);
        if (!elapsed.length) { out.push(null); continue; }
        out.push(Math.round((elapsed.filter((x) => x.retained[m]).length / elapsed.length) * 100));
      }
      return out;
    };
    const label = new Date(`${key}-01T00:00:00Z`).toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
    return {
      key, label, firms: list.length,
      subscribers: list.filter((f) => f.billing === "subscription").length,
      transactional: list.filter((f) => f.billing === "transactional").length,
      retention: curve(members),
      retentionBy: {
        subscription: curve(members.filter((x) => x.billing === "subscription")),
        transactional: curve(members.filter((x) => x.billing === "transactional")),
      },
      members: members.sort((a, b) => a.name.localeCompare(b.name)),
    };
  });

  // ---- usage-frequency metrics ----
  const totalCases = firms.reduce((s, f) => s + f.length, 0);
  const active30 = firms.filter((f) => f.some((t) => nowMs - t <= 30 * DAY_MS));
  const perActive = active30.map((f) => f.filter((t) => nowMs - t <= 30 * DAY_MS).length);
  const casesLast30 = perActive.reduce((s, n) => s + n, 0);
  const lifetimeDesc = firms.map((f) => f.length).sort((a, b) => b - a);
  const top3 = lifetimeDesc.slice(0, 3).reduce((a, b) => a + b, 0);
  const consecutive = firms.filter((f) => {
    const idxs = [...new Set(f.map(monthIdx))].sort((a, b) => a - b);
    return idxs.some((v, i) => i > 0 && v - idxs[i - 1] === 1);
  }).length;
  const round1 = (n: number) => Math.round(n * 10) / 10;

  return {
    funnel, cohorts, monthCols, monthlyCases, monthlyNewFirms, monthlyDemos,
    monthlyDemosBooked, monthlyDemosSummary, upcomingDemos,
    monthlyMqls, mqlSourcesKnown, monthlyRevenue, monthMembers,
    frequency: {
      activatedFirms: activated,
      totalCases,
      casesPerActivatedFirm: activated ? round1(totalCases / activated) : 0,
      activeFirms30d: active30.length,
      casesPerActiveFirm: active30.length ? round1(casesLast30 / active30.length) : 0,
      medianCasesPerActiveFirm: median(perActive) ?? 0,
      top3ConcentrationPct: totalCases ? Math.round((top3 / totalCases) * 100) : null,
      zeroCasesThisMonth: firms.filter((f) => !f.some((t) => monthIdx(t) === nowIdx)).length,
      oneCaseOnly: firms.filter((f) => f.length === 1).length,
      twoPlusCases: has2,
      threePlusCases: has3,
      activeTwoPlusConsecutiveMonths: consecutive,
    },
  };
}

// ---------------------------------------------------------------------------
// Billing retention: the same cohort idea as logo retention, but measuring what
// each cohort is worth rather than how many firms survive. Two lenses over the
// same firms - dollars kept, and cases submitted - each shown by cohort month
// and by billing model indexed to 100% so models of very different size compare
// on shape alone. Dollars alone flatter subscribers, who keep paying after they
// stop using; usage alone hides that a busy transactional firm is worth more.
// ---------------------------------------------------------------------------
export interface RetentionMember {
  id: string;
  name: string;
  billing: "subscription" | "transactional";
  cohortKey: string;              // "2026-05"
  cohortLabel: string;            // "May 2026"
  base: number;                   // their month 0
  latest: number;                 // the latest elapsed month
  lapsed: boolean;                // counted in month 0, nothing since
  months: (number | null)[];      // per month since their own month 0
}

export interface RetentionCohortRow {
  key: string;                    // "2026-05"
  label: string;                  // "May 2026"
  firms: number;
  base: number;                   // month 0 total
  values: (number | null)[];      // total per month since month 0
  retention: (number | null)[];   // % of month 0, null if month not elapsed
  /** Who is in the cohort - without this a fallen curve looks like a bug rather
   * than a named firm that stopped. */
  members: RetentionMember[];
}

export interface RetentionCurvePoint {
  month: number;
  firms: number;                  // firms old enough to have reached this month
  base: number | null;            // their month-0 total (volume, for context)
  value: number | null;           // their total this month (volume, for context)
  /** Mean of each firm's own (month N / month 0) — cohort-size normalised so
   * a $750 firm and a $250 firm each count as one. Not value/base. */
  pct: number | null;
}

export interface RetentionCurve {
  key: "subscription" | "transactional";
  label: string;
  firms: number;
  points: RetentionCurvePoint[];
}

/** One retention lens (dollars, or cases) over the same firms. */
export interface RetentionView {
  cohorts: RetentionCohortRow[];
  curves: RetentionCurve[];
  /** Every firm in this lens, for the drill-downs behind the charts. */
  members: RetentionMember[];
}

export interface BillingRetentionReport {
  monthCols: number;
  /** Dollars kept - what we are paid. */
  revenue: RetentionView;
  /** Cases submitted - whether the product is actually being used. The two
   * diverge for subscribers, who go on paying after they stop using. */
  usage: RetentionView;
  subscriptionFirms: number;
  transactionalFirms: number;
  usageFirms: number;
  mrr: number;
  /** True while the current calendar month is still running - it is incomplete
   * and every curve ending there reads low. */
  partialMonth: boolean;
  partialMonthLabel: string;
}

type SeriesFirm = {
  id: string;
  name: string;
  billing: "subscription" | "transactional";
  series: Map<number, number>;    // month index -> dollars, or cases
  first: number;                  // first month index with anything in it
};

/** Cohorts + billing-model curves for one lens. Identical maths for dollars and
 * cases, so the two can never drift apart. */
function buildRetentionView(
  firms: SeriesFirm[],
  monthCols: number,
  nowIdx: number,
  monthKey: (i: number) => string,
  monthLabel: (i: number) => string,
): RetentionView {
  const sumAt = (list: SeriesFirm[], at: (f: SeriesFirm) => number) =>
    list.reduce((s, f) => s + (f.series.get(at(f)) ?? 0), 0);

  const memberOf = (f: SeriesFirm): RetentionMember => {
    const latestMonth = Math.min(nowIdx, f.first + monthCols - 1);
    const months: (number | null)[] = [];
    for (let m = 0; m < monthCols; m++) {
      months.push(f.first + m > nowIdx ? null : round2(f.series.get(f.first + m) ?? 0));
    }
    const latest = round2(f.series.get(latestMonth) ?? 0);
    return {
      id: f.id, name: f.name, billing: f.billing,
      cohortKey: monthKey(f.first), cohortLabel: monthLabel(f.first),
      base: round2(f.series.get(f.first) ?? 0), latest,
      lapsed: latestMonth > f.first && latest === 0,
      months,
    };
  };
  const members = firms.map(memberOf).sort((a, b) => b.base - a.base);
  const memberById = new Map(members.map((m) => [m.id, m]));

  const byStart = new Map<number, SeriesFirm[]>();
  for (const f of firms) byStart.set(f.first, [...(byStart.get(f.first) ?? []), f]);

  const cohorts: RetentionCohortRow[] = [...byStart.entries()]
    .sort(([a], [b]) => a - b)
    .map(([start, list]) => {
      const base = sumAt(list, () => start);
      const values: (number | null)[] = [];
      const retention: (number | null)[] = [];
      for (let m = 0; m < monthCols; m++) {
        if (start + m > nowIdx) { values.push(null); retention.push(null); continue; }
        const v = sumAt(list, () => start + m);
        values.push(round2(v));
        retention.push(base ? Math.round((v / base) * 100) : null);
      }
      return {
        key: monthKey(start), label: monthLabel(start), firms: list.length,
        base: round2(base), values, retention,
        members: list.map((f) => memberById.get(f.id)!).sort((a, b) => b.base - a.base),
      };
    });

  // Billing-model curves are cohort-size normalised: each firm's own
  // (month N / month 0) is averaged, so a $750/mo firm and a one-case firm
  // each count as one. Volume sums stay on the point for the underlying
  // table, but pct is NOT value/base — that would let whales dominate the
  // shape comparison the section is for. Only firms that have actually
  // reached month N are in the average.
  const curves: RetentionCurve[] = (["subscription", "transactional"] as const)
    .map((kind) => {
      const list = firms.filter((f) => f.billing === kind);
      const points: RetentionCurvePoint[] = [];
      for (let m = 0; m < monthCols; m++) {
        const eligible = list.filter((f) => f.first + m <= nowIdx);
        const ratios: number[] = [];
        let base = 0;
        let value = 0;
        for (const f of eligible) {
          const b = f.series.get(f.first) ?? 0;
          const v = f.series.get(f.first + m) ?? 0;
          base += b;
          value += v;
          if (b > 0) ratios.push(v / b);
        }
        const pct = ratios.length
          ? Math.round((ratios.reduce((s, r) => s + r, 0) / ratios.length) * 100)
          : null;
        points.push({
          month: m,
          firms: eligible.length,
          base: eligible.length ? round2(base) : null,
          value: eligible.length ? round2(value) : null,
          pct,
        });
      }
      return {
        key: kind,
        label: kind === "subscription" ? "Subscription" : "Transactional",
        firms: list.length,
        points,
      };
    });

  return { cohorts, curves, members };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export async function billingRetentionReport(): Promise<BillingRetentionReport> {
  const sb = supabaseService();
  const settings = await loadSettings();
  const price = settings.defaultCasePrice;
  const now = new Date();
  const nowIdx = now.getUTCFullYear() * 12 + now.getUTCMonth();
  const idxOf = (iso: string | null | undefined): number | null => {
    if (!iso) return null;
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? null : d.getUTCFullYear() * 12 + d.getUTCMonth();
  };
  const monthKey = (i: number) => `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`;
  const monthLabel = (i: number) => new Date(`${monthKey(i)}-01T00:00:00Z`)
    .toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });

  const [{ data: companies }, { data: caseRows }, facts] = await Promise.all([
    // select(*) on purpose: subscription_ended_at only exists after migration
    // 0006 and naming a missing column would 400 the whole page. Paged
    // because companies is past PostgREST's 1,000-row cap.
    selectAll<CompanyRow>("companies").then((data) => ({ data })),
    sb.from("cases").select("company_hubspot_id, submitted_date, revenue_amount")
      .not("company_hubspot_id", "is", null),
    loadRevenueFacts(),
  ]);

  const caseRev = new Map<string, Map<number, number>>();
  const caseCount = new Map<string, Map<number, number>>();
  for (const c of caseRows ?? []) {
    const m = idxOf(c.submitted_date);
    if (m === null || !c.company_hubspot_id) continue;
    const f = caseRev.get(c.company_hubspot_id) ?? new Map<number, number>();
    f.set(m, (f.get(m) ?? 0) + caseRevenue(c, price));
    caseRev.set(c.company_hubspot_id, f);
    const n = caseCount.get(c.company_hubspot_id) ?? new Map<number, number>();
    n.set(m, (n.get(m) ?? 0) + 1);
    caseCount.set(c.company_hubspot_id, n);
  }

  const firms: SeriesFirm[] = [];
  const usage: SeriesFirm[] = [];
  // Live subscription value, NOT this month's cash. These differ and the tile
  // wants the plan: a subscriber whose renewal date has not come round yet has
  // collected nothing so far this month but is still worth its monthly fee.
  let mrr = 0;
  for (const co of (companies ?? []) as CompanyRow[]) {
    mrr += facts.ready && facts.inStripe.has(co.hubspot_id)
      ? facts.mrrByCompany.get(co.hubspot_id) ?? 0
      : firmMrr(co);
    // Trial firms (sw_customer_status='trial') never had a paying relationship
    // to retain - keep them out of both retention lenses entirely.
    if ((co.properties as Record<string, unknown> | null)?.sw_customer_status === "trial") continue;
    const cases = caseRev.get(co.hubspot_id) ?? new Map<number, number>();
    const name = co.name ?? co.domain ?? co.hubspot_id;
    // Usage is billing-agnostic: cases are cases whether they were paid for per
    // case or under a flat fee. A firm on a plan that has since been cancelled
    // still belongs to the subscription curve - that IS the churn we want to see.
    const onPlan = firmPlanAmount(co) > 0;
    const counts = caseCount.get(co.hubspot_id);
    if (counts?.size) {
      usage.push({
        id: co.hubspot_id, name,
        billing: onPlan ? "subscription" : "transactional",
        series: counts, first: Math.min(...counts.keys()),
      });
    }
    // Plan amount, not live MRR: a cancelled plan still billed while it ran.
    const amount = onPlan ? firmPlanAmount(co) : 0;
    let rev: Map<number, number>;
    let billing: "subscription" | "transactional";
    const collected = facts.ready && facts.inStripe.has(co.hubspot_id)
      ? facts.byCompanyMonth.get(co.hubspot_id) : undefined;
    if (collected) {
      // Stripe billed this firm, so its curve is the cash it actually paid,
      // month by month. Modelling it instead flattered exactly the firms this
      // chart exists to judge: a plan that was refunded or lapsed kept drawing a
      // full flat fee for every month since, which is the shape of perfect
      // retention on a firm that had stopped paying.
      if (!collected.size) continue;
      rev = collected;
      billing = onPlan || (facts.mrrByCompany.get(co.hubspot_id) ?? 0) > 0
        ? "subscription" : "transactional";
    } else if (amount > 0) {
      // A subscription bills the same every month it is live. No cancellation
      // date recorded = still live: the flat fee runs to today.
      const start = idxOf(co.subscribed_at) ??
        (cases.size ? Math.min(...cases.keys()) : null);
      if (start === null) continue;
      const planEnd = firmPlanEnd(co);
      const end = Math.min(
        planEnd ? planEnd.getUTCFullYear() * 12 + planEnd.getUTCMonth() : nowIdx,
        nowIdx,
      );
      rev = new Map<number, number>();
      // Months before the plan started were still billed per case.
      for (const [m, v] of cases) if (m < start) rev.set(m, v);
      for (let m = start; m <= end; m++) rev.set(m, amount);
      billing = "subscription";
    } else {
      if (!cases.size) continue;
      rev = cases;
      billing = "transactional";
    }
    if (!rev.size) continue;
    firms.push({ id: co.hubspot_id, name, billing, series: rev, first: Math.min(...rev.keys()) });
  }

  const monthCols = 4; // Month 0..3, matching the logo-retention cohorts
  const day = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  return {
    monthCols,
    revenue: buildRetentionView(firms, monthCols, nowIdx, monthKey, monthLabel),
    usage: buildRetentionView(usage, monthCols, nowIdx, monthKey, monthLabel),
    subscriptionFirms: firms.filter((f) => f.billing === "subscription").length,
    transactionalFirms: firms.filter((f) => f.billing === "transactional").length,
    usageFirms: usage.length,
    mrr,
    partialMonth: day < daysInMonth,
    partialMonthLabel: `${monthLabel(nowIdx)} (day ${day} of ${daysInMonth})`,
  };
}

function countByStage(deals: DealRow[]) {
  const out: Record<string, number> = {};
  for (const d of deals) {
    const k = d.stage_label ?? d.stage ?? "?";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
}

// ---------------------------------------------------------------------------
export interface CsCaseRow {
  case_id: string;
  company_hubspot_id: string | null;
  case_status: string | null;
  submitted_date: string | null;
  delivered_date: string | null;
  revenue_amount: number | null;
  expert_review_offered: boolean;
  expert_review_booked: boolean;
  expert_review_completed: boolean;
  case_name: string | null;
  issue_flag: boolean;
}

export interface CsBoardRow {
  companyId: string;
  firm: string;
  segment: string | null;
  monthlyTarget: number | null;
  casesThisMonth: number;
  cases30d: number;
  attainment: number | null;
  lastCaseDate: string | null;
  daysSinceLastCase: number | null;
  health: string | null;
  openIssues: number;
  expertReviewMissing: boolean;
  nextAction: string | null;
  nextActionDue: string | null;
}

export type CsSegment = "all" | "small" | "mid_size" | "large" | "strategic";

export async function csDashboard(segment: CsSegment = "all") {
  const { settings, deals, companies } = await fetchCore();
  const sb = supabaseService();
  const now = new Date();
  const monthStart = startOfMonth(now);

  const [{ data: cases }, { data: handoffs }] = await Promise.all([
    sb.from("cases").select(
      "case_id, company_hubspot_id, case_status, submitted_date, delivered_date, " +
      "revenue_amount, expert_review_offered, expert_review_booked, " +
      "expert_review_completed, case_name, issue_flag",
    ).then((r) => ({ data: (r.data ?? []) as unknown as CsCaseRow[] })),
    sb.from("handoffs").select("*"),
  ]);

  // customer universe = firms with cases OR a signup OR a closed-won/activation deal
  const customerIds = new Set<string>();
  for (const c of cases ?? []) if (c.company_hubspot_id) customerIds.add(c.company_hubspot_id);
  for (const c of companies) if (c.signed_up_at) customerIds.add(c.hubspot_id);
  for (const d of deals) {
    if ((d.stage === SALES_STAGES.closedWon || d.activation_stage) && d.company_hubspot_id) {
      customerIds.add(d.company_hubspot_id);
    }
  }
  let customers = companies.filter((c) => customerIds.has(c.hubspot_id));
  // Firms without an explicit segment default to "small" (their effective rule
  // set), so a "Small" filter must include them - otherwise unsegmented firms
  // vanish under every segment tab.
  if (segment !== "all") customers = customers.filter((c) => (c.firm_segment ?? "small") === segment);
  const custIds = new Set(customers.map((c) => c.hubspot_id));

  const casesForCust = (cases ?? []).filter((c) => c.company_hubspot_id && custIds.has(c.company_hubspot_id));
  const casesByCompany = new Map<string, CsCaseRow[]>();
  for (const c of casesForCust) {
    casesByCompany.set(c.company_hubspot_id!, [...(casesByCompany.get(c.company_hubspot_id!) ?? []), c]);
  }
  const expertMissingByCompany = new Map<string, boolean>();
  for (const [cid, list] of casesByCompany) {
    expertMissingByCompany.set(cid, list.some((c) => c.case_status === "delivered" && !c.expert_review_offered));
  }

  const daysSince = (iso: string | null) => iso ? differenceInDays(now, new Date(iso)) : null;
  const health = (h: string) => customers.filter((c) => c.account_health === h);

  // ---- KPI metrics ----
  const monthCases = casesForCust.filter((c) => c.submitted_date && new Date(c.submitted_date) >= monthStart);
  const activatedFirms = customers.filter((c) => c.first_case_completed_date);
  const secondCaseConv = activatedFirms.length
    ? Math.round((activatedFirms.filter((c) => c.second_case_submitted_date).length / activatedFirms.length) * 100)
    : null;
  const ttfc: number[] = [];
  for (const c of customers) {
    if (c.first_case_at && c.first_case_commitment_date) {
      ttfc.push(differenceInDays(new Date(c.first_case_at), new Date(c.first_case_commitment_date)));
    }
  }
  const attainmentVals = customers.map((c) => c.target_attainment_percent).filter((v): v is number => v != null);

  // Stripe cash where it knows the firm, modelled pricing for the rest. Computed
  // once: it reads three tables and both tiles below want the same answer.
  const csRevenue = monthlyRevenue(
    customers, monthCases, settings.defaultCasePrice,
    await loadRevenueFacts(), monthIndexOf(monthStart.toISOString()) ?? undefined,
  );

  // Signed up (app account) but no case submitted yet - activation cohort.
  const signedUpNoCase = customers.filter(
    (c) => c.signed_up_at && !c.first_case_at,
  );
  // Submitted a case (via intake/manual) but never signed up in-app - the
  // mirror cohort; nudge them to create an account.
  const caseNoSignup = customers.filter(
    (c) => c.first_case_at && !c.signed_up_at,
  );

  const metrics = {
    activatedFirms: activatedFirms.length,
    signedUpNoCase: signedUpNoCase.length,
    caseNoSignup: caseNoSignup.length,
    subscribedFirms: customers.filter((c) => c.subscribed_at).length,
    healthyFirms: health("healthy").length,
    activeBelowTarget: health("active_below_target").length,
    atRiskFirms: health("at_risk").length,
    churnedFirms: health("churned").length,
    reactivationInProgress: deals.filter((d) => d.activation_stage === "reactivation_in_progress").length,
    casesThisMonth: monthCases.length,
    revenueThisMonth: csRevenue.total,
    mrr: csRevenue.mrr,
    expertReviewsOffered: casesForCust.filter((c) => c.expert_review_offered).length,
    expertReviewsBooked: casesForCust.filter((c) => c.expert_review_booked).length,
    expertReviewsCompleted: casesForCust.filter((c) => c.expert_review_completed).length,
    secondCaseConversionRate: secondCaseConv,
    avgDaysToFirstCase: ttfc.length ? Math.round(ttfc.reduce((a, b) => a + b, 0) / ttfc.length) : null,
    targetAttainmentAvg: attainmentVals.length
      ? Math.round(attainmentVals.reduce((a, b) => a + b, 0) / attainmentVals.length) : null,
    totalCustomers: customers.length,
    monthlyActiveFirms: customers.filter((c) => c.cases_30d > 0).length,
  };

  // ---- Account Health Board ----
  const board: CsBoardRow[] = customers.map((c) => ({
    companyId: c.hubspot_id,
    firm: c.name ?? c.domain ?? c.hubspot_id,
    segment: c.firm_segment ?? null,
    monthlyTarget: c.monthly_case_target ?? null,
    casesThisMonth: c.cases_this_month ?? 0,
    cases30d: c.cases_30d ?? 0,
    attainment: c.target_attainment_percent ?? null,
    lastCaseDate: c.last_case_at ?? null,
    daysSinceLastCase: daysSince(c.last_case_at ?? null),
    health: c.account_health ?? null,
    openIssues: c.open_issue_count ?? 0,
    expertReviewMissing: expertMissingByCompany.get(c.hubspot_id) ?? false,
    nextAction: c.next_cs_action,
    nextActionDue: c.next_cs_action_due_date,
  })).sort((a, b) => healthRank(a.health) - healthRank(b.health));

  // ---- Today's CS Priorities (10-step) ----
  const queue: QueueItem[] = [];
  const pushCo = (priority: number, bucket: string, c: { hubspot_id: string; name: string | null; domain: string | null }, detail: string) =>
    queue.push({
      priority, bucket, companyId: c.hubspot_id,
      title: c.name ?? c.domain ?? c.hubspot_id, detail,
      href: `/firms/${c.hubspot_id}`,
    });
  const byId = new Map(customers.map((c) => [c.hubspot_id, c]));
  // Name resolution across ALL firms + deals (handoffs may reference a firm
  // outside the current customer/segment set - never show a raw HubSpot id).
  const firmNameById = new Map(companies.map((c) => [c.hubspot_id, c.name ?? c.domain ?? null]));
  const dealNameById = new Map(deals.map((d) => [d.hubspot_id, d.name ?? null]));
  const handoffTitle = (h: { company_hubspot_id: string | null; deal_hubspot_id: string | null }) =>
    (h.company_hubspot_id && firmNameById.get(h.company_hubspot_id)) ||
    (h.deal_hubspot_id && dealNameById.get(h.deal_hubspot_id)) ||
    h.company_hubspot_id || h.deal_hubspot_id || "Unknown firm";

  // 1. open customer issues
  for (const c of customers) if ((c.open_issue_count ?? 0) > 0) pushCo(1, "Open customer issues", c, `${c.open_issue_count} open issue(s)`);
  // 2. new handoffs not accepted (+SLA overdue)
  for (const h of handoffs ?? []) {
    if (h.handoff_status !== "pending") continue;
    const co = h.company_hubspot_id ? byId.get(h.company_hubspot_id) : null;
    if (segment !== "all" && !co) continue;
    const hrs = h.handoff_created_date ? Math.round((now.getTime() - new Date(h.handoff_created_date).getTime()) / 3600000) : 0;
    queue.push({
      priority: 2, bucket: "New handoffs to accept", companyId: h.company_hubspot_id ?? undefined,
      title: handoffTitle(h),
      detail: hrs > 24 ? `SLA overdue (${hrs}h, target 24h)` : `Pending ${hrs}h`,
      href: h.company_hubspot_id ? `/firms/${h.company_hubspot_id}` : "#",
    });
  }
  // 3/4. commitment with no submitted case after 7/14 days
  for (const c of customers) {
    const cd = daysSince(c.first_case_commitment_date);
    if (c.first_case_commitment_date && !c.first_case_at && cd !== null) {
      if (cd > 14) pushCo(4, "No first case after 14 days", c, `Committed ${cd}d ago, no case`);
      else if (cd > 7) pushCo(3, "No first case after 7 days", c, `Committed ${cd}d ago, no case`);
    }
  }
  // 3. signed up (app account) but no case + no sales commitment - activate them
  for (const c of customers) {
    if (!c.signed_up_at || c.first_case_at || c.first_case_commitment_date) continue;
    const sd = daysSince(c.signed_up_at);
    pushCo(3, "Signed up, no case yet",
      c, `Signed up ${sd ?? "?"}d ago${c.subscribed_at ? " · subscribed" : ""} - drive first case`);
  }
  // 3. submitted a case via intake but never signed up - invite to the app
  for (const c of customers) {
    if (!c.first_case_at || c.signed_up_at) continue;
    pushCo(3, "Case submitted, no signup",
      c, `${c.cases_lifetime} case(s) via intake, no app account - invite to sign up`);
  }
  // 5. delivered cases with expert review not offered
  for (const c of casesForCust) {
    if (c.case_status === "delivered" && !c.expert_review_offered) {
      const co = c.company_hubspot_id ? byId.get(c.company_hubspot_id) : null;
      queue.push({
        priority: 5, bucket: "Offer expert review", companyId: c.company_hubspot_id ?? undefined,
        title: co?.name ?? c.case_name ?? c.case_id, detail: `Delivered case "${c.case_name ?? c.case_id}" - offer 15-min review`,
        href: c.company_hubspot_id ? `/firms/${c.company_hubspot_id}` : "#",
      });
    }
  }
  // 6. expert review offered but not booked
  for (const c of casesForCust) {
    if (c.expert_review_offered && !c.expert_review_booked) {
      const co = c.company_hubspot_id ? byId.get(c.company_hubspot_id) : null;
      queue.push({
        priority: 6, bucket: "Expert review offered, not booked", companyId: c.company_hubspot_id ?? undefined,
        title: co?.name ?? c.case_name ?? c.case_id, detail: "Follow up to book the review",
        href: c.company_hubspot_id ? `/firms/${c.company_hubspot_id}` : "#",
      });
    }
  }
  // 7. first case completed but no second case after 30 days
  for (const c of customers) {
    const fc = daysSince(c.first_case_completed_date);
    if (c.first_case_completed_date && !c.second_case_submitted_date && fc !== null && fc > 30) {
      pushCo(7, "No second case (30d+)", c, `First case completed ${fc}d ago`);
    }
  }
  // 8. at-risk
  for (const c of health("at_risk")) pushCo(8, "At-risk accounts", c, (c.risk_flags ?? []).join("; ") || "At risk");
  // 9. inactive 30+ days
  for (const c of customers) {
    const d = daysSince(c.last_case_at);
    if (d !== null && d > 30 && c.account_health !== "churned") pushCo(9, "Inactive 30+ days", c, `Last case ${d}d ago`);
  }
  // 10. churned for reactivation
  for (const c of health("churned")) pushCo(10, "Churned - reactivate", c, `Last case ${daysSince(c.last_case_at) ?? "?"}d ago`);
  queue.sort((a, b) => a.priority - b.priority);

  return { settings, segment, metrics, board, queue };
}

function healthRank(h: string | null): number {
  const order = ["at_risk", "churned", "active_below_target", "awaiting_first_case",
                 "new_handoff", "activated", "healthy"];
  const i = order.indexOf(h ?? "");
  return i === -1 ? 99 : i;
}

// ---------------------------------------------------------------------------
export async function dataQuality() {
  const { deals, companies, contacts, activities } = await fetchCore();
  const sb = supabaseService();
  const now = new Date();
  const openDeals = deals.filter(isOpenSalesDeal);
  const activation = deals.filter((d) => d.activation_stage);
  const { data: mappings } = await sb.from("firm_mapping").select("*");
  const { data: caseAccounts } = await sb.from("cases").select("sw_account_id, sw_organization_id");
  const { data: failedSyncs } = await sb.from("sync_runs")
    .select("*").eq("status", "error")
    .order("started_at", { ascending: false }).limit(10);

  const mappedCompanyIds = new Set((mappings ?? []).map((m) => m.hubspot_company_id));
  const mappedSwIds = new Set(
    (mappings ?? []).flatMap((m) => [m.sw_account_id, m.sw_organization_id].filter(Boolean)),
  );
  const swIdsWithCases = [...new Set(
    (caseAccounts ?? []).flatMap((c) => [c.sw_organization_id ?? c.sw_account_id]).filter(Boolean),
  )] as string[];

  const dqTouchMaps = buildTouchMaps(activities, now);
  const lastTouch = buildLastTouchLookup(activities, now, dqTouchMaps);

  const dupEmails = findDuplicates(contacts.map((c) => c.email).filter(Boolean) as string[]);
  const dupDomains = findDuplicates(companies.map((c) => c.domain).filter(Boolean) as string[]);

  const checks = [
    check("Deals without owner", openDeals.filter((d) => !d.owner_id)),
    check("Deals without next step", openDeals.filter((d) => !d.properties?.sw_next_step)),
    check("Deals without next-step date", openDeals.filter((d) => !d.properties?.sw_next_step_date)),
    check("Deals without associated company", openDeals.filter((d) => !d.company_hubspot_id)),
    check("Deals missing lead source", openDeals.filter((d) => !d.properties?.sw_lead_source)),
    check("Closed-lost without reason", deals.filter(
      (d) => d.stage === "closedlost" && !d.properties?.sw_closed_lost_reason)),
    check("Closed-won without CS handoff", deals.filter(
      (d) => d.stage === "closedwon" && d.properties?.sw_handoff_completed !== "true")),
    check("Customers without accepted handoff", activation.filter(
      (d) => d.activation_stage !== "handoff_pending" &&
             d.properties?.sw_handoff_accepted_by_cs !== "true")),
    check("Customers without champion", companies.filter(
      (c) => mappedCompanyIds.has(c.hubspot_id) && !c.properties?.sw_active_champion)),
    check("Customers without internal firm ID", companies.filter(
      (c) => activation.some((d) => d.company_hubspot_id === c.hubspot_id) &&
             !mappedCompanyIds.has(c.hubspot_id))),
    {
      label: "App firms without HubSpot mapping",
      count: swIdsWithCases.filter((id) => !mappedSwIds.has(id)).length,
      items: swIdsWithCases.filter((id) => !mappedSwIds.has(id))
        .map((id) => ({ id, name: `SW firm ${id}` })),
    },
    check("Overdue tasks (no touch since due, no upcoming demo)", activities.filter(
      (a) => {
        if (a.kind !== "task" || a.completed || !a.due_at) return false;
        if (new Date(a.due_at) >= now || isTaskSuperseded(a, dqTouchMaps)) return false;
        const demoDeal = deals.find((d) => d.hubspot_id === a.deal_hubspot_id);
        return !(demoDeal && hasFutureDemo(demoDeal, now));
      })
      .map((a) => ({ hubspot_id: a.hubspot_id, name: a.subject }))),
    check("Open deals with no activity 14+ days", openDeals.filter((d) => {
      const last = lastTouch(d) ??
        (d.hs_created_at ? new Date(d.hs_created_at).getTime() : 0);
      return differenceInDays(now, new Date(last)) > 14;
    })),
    {
      label: "Possible duplicate contacts (same email)",
      count: dupEmails.length,
      items: dupEmails.map((e) => ({ id: e, name: e })),
    },
    {
      label: "Possible duplicate companies (same domain)",
      count: dupDomains.length,
      items: dupDomains.map((d) => ({ id: d, name: d })),
    },
    {
      label: "Failed syncs (last 10)",
      count: failedSyncs?.length ?? 0,
      items: (failedSyncs ?? []).map((s) => ({
        id: String(s.id), name: `${s.kind}: ${s.error?.slice(0, 120)}`,
      })),
    },
  ];
  return { checks };
}

function check(
  label: string,
  rows: { hubspot_id: string; name?: string | null }[],
) {
  return {
    label,
    count: rows.length,
    items: rows.slice(0, 50).map((r) => ({ id: r.hubspot_id, name: r.name ?? r.hubspot_id })),
  };
}

function findDuplicates(values: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const v of values.map((x) => x.toLowerCase())) {
    if (seen.has(v)) dups.add(v);
    seen.add(v);
  }
  return [...dups];
}
