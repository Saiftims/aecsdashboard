/** Drill-down lists behind the dashboard stat tiles. Each metric returns the
 * underlying records with links to the related firm/deal. */
import { differenceInDays, subDays } from "date-fns";
import { bucketOf, isOutreach, isSms } from "@/lib/activity-channels";
import { demosPerLeadReport, pctOf } from "@/lib/demos-per-lead";
import { CS_STAGE_LABELS, FUNNEL, SALES_STAGE_LABELS, SALES_STAGES, stageRank } from "@/lib/hubspot/stages";
import { LEAD_SOURCES, leadsReport } from "@/lib/leads";
import { CHANNEL_WORD, fmtHours, speedToLeadReport } from "@/lib/speed-to-lead";
import { loadSettings } from "@/lib/settings";
import {
  FOLLOWUP_GRACE_DAYS, buildLastTouchLookup, buildTouchMaps, fetchCore,
  billingRetentionReport, hasFutureDemo, isOpenSalesDeal, isRecentNoShow, isTaskSuperseded,
  monthlyRevenueBreakdown, retentionReport,
  type ActivityRow, type CompanyRow, type DealRow, type RetentionMember,
} from "@/lib/queries";
import { enteredStageAt, type StageDeal } from "@/lib/onboarding-report";
import { selectAll, supabaseService } from "@/lib/supabase/server";

export interface DrillRow {
  title: string;
  subtitle?: string;
  companyId?: string | null;
  dealId?: string | null;
  when?: string | null;
  nextStep?: string | null;
  nextStepDate?: string | null;
  /** Most recent logged activity: "Call · Alex · Aug 6". */
  lastTouch?: string | null;
}

export interface DrillResult {
  label: string;
  rows: DrillRow[];
}

interface Ctx {
  deals: DealRow[];
  companies: CompanyRow[];
  activities: ActivityRow[];
  companyName: Map<string, string>;
  dealCompany: Map<string, string>;    // deal id -> company id
  contactCompany: Map<string, string>; // contact id -> company id
  lastTouch: (d: DealRow) => number | null;
  isSuperseded: (a: ActivityRow) => boolean;
  futureTaskDealIds: Set<string>;
  /** deal/company id -> most recent past activity on it. */
  lastActivityByTarget: Map<string, ActivityRow>;
  /** deal id -> soonest open future task. */
  nextTaskByDeal: Map<string, ActivityRow>;
  ownerName: Map<string, string>;
  stalledDealDays: number;
  now: Date;
}

const KIND_LABEL: Record<string, string> = {
  note: "Note", task: "Task", call: "Call", email: "Email", meeting: "Meeting",
};

/** "Call · Alex · Aug 6" for the freshest activity on the deal (or its firm). */
function lastTouchLabel(ctx: Ctx, d: DealRow): string | null {
  const a = ctx.lastActivityByTarget.get(d.hubspot_id) ??
    (d.company_hubspot_id
      ? ctx.lastActivityByTarget.get(d.company_hubspot_id) : undefined);
  if (!a?.occurred_at) return null;
  const kind = KIND_LABEL[a.kind ?? ""] ?? a.kind ?? "Touch";
  const who = (a.owner_id && ctx.ownerName.get(a.owner_id)) ?? "agent";
  const when = new Date(a.occurred_at).toLocaleDateString("en-US", {
    month: "short", day: "numeric",
  });
  return `${kind} · ${who} · ${when}`;
}

/** Covered = future task scheduled OR touched within the grace window OR a
 * demo booked today/later (the demo IS the plan). */
function isCovered(ctx: Ctx, d: DealRow): boolean {
  if (ctx.futureTaskDealIds.has(d.hubspot_id)) return true;
  if (hasFutureDemo(d, ctx.now)) return true;
  const t = ctx.lastTouch(d);
  return t !== null && differenceInDays(ctx.now, new Date(t)) <= FOLLOWUP_GRACE_DAYS;
}

/** Best-effort firm resolution for an activity: direct company association,
 * else via its deal, else via its contact. */
function activityCompanyId(ctx: Ctx, a: ActivityRow): string | null {
  return (
    a.company_hubspot_id ??
    (a.deal_hubspot_id ? ctx.dealCompany.get(a.deal_hubspot_id) : null) ??
    (a.contact_hubspot_id ? ctx.contactCompany.get(a.contact_hubspot_id) : null) ??
    null
  );
}

const EMAIL_DIRECTIONS: Record<string, string> = {
  EMAIL: "sent",
  INCOMING_EMAIL: "received",
  FORWARDED_EMAIL: "forwarded",
};

function dealRow(ctx: Ctx, d: DealRow, subtitle?: string): DrillRow {
  // Demos: prefer the Calendly-synced demo date over deal creation date.
  const when = (d.stage === SALES_STAGES.demoScheduled || d.stage === SALES_STAGES.demoNoShow || d.stage === SALES_STAGES.demoCompleted)
    ? (d.properties?.sw_demo_date ?? d.hs_created_at)
    : d.hs_created_at;
  // Next step: the manually-set property wins; else the soonest open task;
  // else an upcoming demo (the demo IS the plan).
  const task = ctx.nextTaskByDeal.get(d.hubspot_id);
  let nextStep = d.properties?.sw_next_step ?? null;
  let nextStepDate = nextStep ? (d.properties?.sw_next_step_date ?? null) : null;
  if (!nextStep && task) {
    nextStep = task.subject || "Follow-up task";
    nextStepDate = task.due_at ? task.due_at.slice(0, 10) : null;
  }
  if (!nextStep && hasFutureDemo(d, ctx.now)) {
    nextStep = "Run demo";
    nextStepDate = d.properties?.sw_demo_date?.slice(0, 10) ?? null;
  }
  return {
    title: d.name ?? d.hubspot_id,
    subtitle: subtitle ?? d.stage_label ?? undefined,
    companyId: d.company_hubspot_id,
    dealId: d.hubspot_id,
    when,
    nextStep,
    nextStepDate,
    lastTouch: lastTouchLabel(ctx, d),
  };
}

function activityRows(ctx: Ctx, filter: (a: ActivityRow) => boolean): DrillRow[] {
  const weekStart = subDays(ctx.now, 7);
  return ctx.activities
    .filter((a) => a.occurred_at && new Date(a.occurred_at) >= weekStart && filter(a))
    .sort((a, b) => (b.occurred_at ?? "").localeCompare(a.occurred_at ?? ""))
    .map((a) => {
      const companyId = activityCompanyId(ctx, a);
      const firm = companyId ? ctx.companyName.get(companyId) : null;
      const outcome = a.outcome ? (EMAIL_DIRECTIONS[a.outcome] ?? a.outcome) : null;
      return {
        // Firm first - that's what you scan the list by.
        title: firm || a.subject || a.outcome || a.kind,
        subtitle: [a.subject, outcome].filter(Boolean).join(" - ") || undefined,
        companyId,
        dealId: a.deal_hubspot_id,
        when: a.occurred_at,
      };
    });
}

const stageMetric = (stageId: string) => (ctx: Ctx) =>
  ctx.deals.filter((d) => d.stage === stageId).map((d) => dealRow(ctx, d));

// ---- 7-day funnel cohort drill-downs --------------------------------------
function cohort(ctx: Ctx): DealRow[] {
  const weekAgo = subDays(ctx.now, 7);
  return ctx.deals.filter(
    (d) => d.hs_created_at && new Date(d.hs_created_at) >= weekAgo,
  );
}

const funnelReached = (rank: number, label: string) => (ctx: Ctx) =>
  cohort(ctx)
    .filter((d) => stageRank(d.stage) >= rank)
    .map((d) => dealRow(ctx, d, `${d.stage_label} · reached ${label}`));

const METRICS: Record<string, { label: string; rows: (ctx: Ctx) => DrillRow[] }> = {
  leads_assigned: {
    label: "Leads assigned",
    rows: (ctx) => ctx.deals.map((d) => dealRow(ctx, d)),
  },
  awaiting_first_contact: {
    label: "Awaiting first contact",
    rows: (ctx) =>
      ctx.deals
        .filter((d) =>
          (d.stage === SALES_STAGES.mql || d.stage === SALES_STAGES.attemptingContact) &&
          ctx.lastTouch(d) === null)
        .map((d) => dealRow(ctx, d, `No outreach logged (${d.stage_label})`)),
  },
  calls_7d: { label: "Calls (7d)", rows: (ctx) => activityRows(ctx, (a) => (a.activity_type ?? a.kind) === "call") },
  emails_7d: { label: "Emails (7d)", rows: (ctx) => activityRows(ctx, (a) => (a.activity_type ?? a.kind) === "email") },
  voicemails_7d: { label: "Voicemails (7d)", rows: (ctx) => activityRows(ctx, (a) => a.activity_type === "voicemail") },
  linkedin_7d: { label: "LinkedIn (7d)", rows: (ctx) => activityRows(ctx, (a) => a.activity_type === "linkedin") },
  // Only the texts HubSpot managed to attach to a record, so this list is
  // shorter than the Texts tile: that counts every text Quo saw, including ones
  // to numbers HubSpot has no contact for.
  sms_7d: { label: "Texts (7d)", rows: (ctx) => activityRows(ctx, (a) => isSms(a.activity_type)) },
  // Everything that is not a dial, an email or a text - the DMs plus meetings,
  // demos and visits - matching the band of the same name on the daily charts.
  other_channels_7d: {
    label: "Other channels (7d)",
    rows: (ctx) => activityRows(
      ctx,
      (a) => isOutreach(a.kind, a.activity_type) &&
        bucketOf(a.activity_type ?? a.kind) === "other",
    ),
  },
  visits_7d: { label: "In-person visits (7d)", rows: (ctx) => activityRows(ctx, (a) => a.activity_type === "in_person_visit") },
  connected_7d: { label: "Connected conversations (7d)", rows: (ctx) => activityRows(ctx, (a) => a.outcome === "connected") },
  demo_noshows_7d: {
    label: "Demo no-shows (7d)",
    rows: (ctx) => ctx.deals
      .filter((d) => isRecentNoShow(d, ctx.now))
      .sort((a, b) => (b.properties?.sw_demo_date ?? "").localeCompare(a.properties?.sw_demo_date ?? ""))
      .map((d) => dealRow(ctx, d, `No-show on ${(d.properties?.sw_demo_date ?? "").slice(0, 10)} - re-book`)),
  },
  post_demo: { label: "Post-Demo Follow-Up", rows: stageMetric(SALES_STAGES.postDemo) },
  demos_booked: { label: "Demos booked", rows: stageMetric(SALES_STAGES.demoScheduled) },
  demos_completed: {
    label: "Demos completed",
    rows: (ctx) => ctx.deals
      .filter((d) => stageRank(d.stage) >= FUNNEL.demoAttended)
      .map((d) => dealRow(ctx, d)),
  },
  onboarding_scheduled: { label: "Onboarding scheduled", rows: stageMetric(SALES_STAGES.onboardingScheduled) },
  onboarding_no_shows: { label: "Onboarding no-shows", rows: stageMetric(SALES_STAGES.onboardingNoShow) },
  firms_closed: { label: "Firms closed", rows: stageMetric(SALES_STAGES.closedWon) },
  overdue_tasks: {
    label: "Overdue tasks (no touch since due, no upcoming demo)",
    rows: (ctx) =>
      ctx.activities
        .filter((a) => {
          if (a.kind !== "task" || a.completed || !a.due_at) return false;
          if (new Date(a.due_at) >= ctx.now || ctx.isSuperseded(a)) return false;
          const deal = a.deal_hubspot_id
            ? ctx.deals.find((d) => d.hubspot_id === a.deal_hubspot_id) : undefined;
          return !(deal && hasFutureDemo(deal, ctx.now));
        })
        .map((a) => ({
          title: a.subject ?? "Task",
          subtitle: `due ${differenceInDays(ctx.now, new Date(a.due_at!))}d ago`,
          companyId: a.company_hubspot_id,
          dealId: a.deal_hubspot_id,
          when: a.due_at,
        })),
  },
  deals_no_future_task: {
    label: "Open deals without follow-up coverage",
    rows: (ctx) =>
      ctx.deals
        .filter((d) => isOpenSalesDeal(d) && !isCovered(ctx, d))
        .map((d) => dealRow(ctx, d, "No future task + no recent touch")),
  },
  stalled: {
    label: "Stalled deals",
    rows: (ctx) =>
      ctx.deals
        .filter((d) => {
          if (!isOpenSalesDeal(d)) return false;
          const last = ctx.lastTouch(d) ??
            (d.hs_created_at ? new Date(d.hs_created_at).getTime() : 0);
          return differenceInDays(ctx.now, new Date(last)) > ctx.stalledDealDays;
        })
        .map((d) => dealRow(ctx, d, "No recent touch")),
  },
  // ---- 7-day funnel cohort (this week's new leads) ----
  funnel_leads: {
    label: "Leads created this week",
    rows: (ctx) => cohort(ctx).map((d) => dealRow(ctx, d)),
  },
  funnel_contacted: {
    label: "Contacted (this week's leads)",
    rows: (ctx) => cohort(ctx).filter((d) => ctx.lastTouch(d) !== null)
      .map((d) => dealRow(ctx, d, "touched")),
  },
  funnel_connected: { label: "Connected (this week's leads)", rows: funnelReached(FUNNEL.connected, "Connected") },
  funnel_demo_booked: { label: "Demo booked (this week's leads)", rows: funnelReached(FUNNEL.demoBooked, "Demo Booked") },
  funnel_demo_attended: { label: "Demo attended (this week's leads)", rows: funnelReached(FUNNEL.demoAttended, "Demo Attended") },
  funnel_onboarding_booked: { label: "Onboarding booked (this week's leads)", rows: funnelReached(FUNNEL.onboardingBooked, "Onboarding Booked") },
  funnel_closed_won: {
    label: "Closed Won (this week's leads)",
    rows: (ctx) => cohort(ctx).filter((d) => d.stage === SALES_STAGES.closedWon)
      .map((d) => dealRow(ctx, d, "Closed Won")),
  },
  funnel_revenue: {
    label: "Revenue won this week",
    rows: (ctx) => cohort(ctx).filter((d) => d.stage === SALES_STAGES.closedWon)
      .map((d) => dealRow(ctx, d, `$${Math.round(Number(d.amount ?? 0)).toLocaleString()}`)),
  },

  // ---- CS account-health cohorts ----
  cs_activated: {
    label: "Activated firms",
    rows: (ctx) => ctx.companies.filter((c) => c.first_case_completed_date)
      .map((c) => companyRow(c)),
  },
  cs_healthy: {
    label: "Healthy firms",
    rows: (ctx) => ctx.companies.filter((c) => c.account_health === "healthy").map((c) => companyRow(c)),
  },
  cs_below_target: {
    label: "Active below target",
    rows: (ctx) => ctx.companies.filter((c) => c.account_health === "active_below_target")
      .map((c) => companyRow(c, `${c.cases_this_month}/${c.monthly_case_target ?? "?"} this month`)),
  },
  cs_at_risk: {
    label: "At-risk firms",
    rows: (ctx) => ctx.companies.filter((c) => c.account_health === "at_risk")
      .map((c) => companyRow(c, (c.risk_flags ?? []).join("; "))),
  },
  cs_churned: {
    label: "Churned firms",
    rows: (ctx) => ctx.companies.filter((c) => c.account_health === "churned").map((c) => companyRow(c)),
  },
  cs_signed_up_no_case: {
    label: "Signed up, no case yet",
    rows: (ctx) => ctx.companies
      .filter((c) => c.signed_up_at && !c.first_case_at)
      .map((c) => companyRow(c, c.subscribed_at ? "Subscribed" : "Signed up")),
  },
  cs_case_no_signup: {
    label: "Case submitted (intake), no signup",
    rows: (ctx) => ctx.companies
      .filter((c) => c.first_case_at && !c.signed_up_at)
      .map((c) => companyRow(c, `${c.cases_lifetime} case(s), no app account`)),
  },
  cs_active_firms: {
    label: "Monthly active firms (case in last 30 days)",
    rows: (ctx) => ctx.companies
      .filter((c) => (c.cases_30d ?? 0) > 0)
      .map((c) => companyRow(c, `${c.cases_30d} case(s) in 30d`)),
  },
  cs_cases_month: {
    label: "Firms with a case this month",
    rows: (ctx) => ctx.companies
      .filter((c) => (c.cases_this_month ?? 0) > 0)
      .map((c) => companyRow(c, `${c.cases_this_month} case(s) this month`)),
  },
  new_customers_7d: {
    label: "New customers this week (first case, signup, subscription, or closed-won)",
    rows: (ctx) => {
      const weekAgo = ctx.now.getTime() - 7 * 86400000;
      const wonBy = new Map<string, number>();
      for (const d of ctx.deals) {
        if (d.stage !== SALES_STAGES.closedWon || !d.closed_at || !d.company_hubspot_id) continue;
        const t = new Date(d.closed_at).getTime();
        const p = wonBy.get(d.company_hubspot_id);
        if (p == null || t < p) wonBy.set(d.company_hubspot_id, t);
      }
      const onset = (c: CompanyRow): { ms: number; via: string } | null => {
        const sigs: { ms: number; via: string }[] = [];
        if (c.first_case_at) sigs.push({ ms: new Date(c.first_case_at).getTime(), via: "first case" });
        if (c.signed_up_at) sigs.push({ ms: new Date(c.signed_up_at).getTime(), via: "signup" });
        if (c.subscribed_at) sigs.push({ ms: new Date(c.subscribed_at).getTime(), via: "subscription" });
        const won = wonBy.get(c.hubspot_id);
        if (won != null) sigs.push({ ms: won, via: "closed-won" });
        sigs.sort((a, b) => a.ms - b.ms);
        return sigs[0] ?? null;
      };
      return ctx.companies
        .map((c) => ({ c, o: onset(c) }))
        .filter(({ o }) => o != null && o.ms >= weekAgo && o.ms <= ctx.now.getTime())
        .sort((a, b) => b.o!.ms - a.o!.ms)
        .map(({ c, o }) => companyRow(c, `became a customer via ${o!.via} on ${new Date(o!.ms).toISOString().slice(0, 10)}`));
    },
  },
  new_customers_month: {
    label: "New customers this month (first case this month)",
    rows: (ctx) => {
      const ms = new Date(ctx.now.getFullYear(), ctx.now.getMonth(), 1).getTime();
      return ctx.companies
        .filter((c) => c.first_case_at && new Date(c.first_case_at).getTime() >= ms)
        .map((c) => companyRow(c, "first case this month"));
    },
  },
  cases_7d: {
    label: "Firms with a case in the last 7 days",
    rows: (ctx) => ctx.companies
      .filter((c) => (c.cases_7d ?? 0) > 0)
      .map((c) => companyRow(c, `${c.cases_7d} case(s) in 7d`)),
  },
  cs_expert_missing: {
    label: "Delivered cases missing expert review",
    rows: (ctx) => ctx.companies
      .filter((c) => (c.risk_flags ?? []).some((f) => f.toLowerCase().includes("expert review")))
      .map((c) => companyRow(c, "Delivered case without expert review offered")),
  },

  // ---- CS activation-stage ----
  activation: {
    label: "Activation accounts",
    rows: (ctx) =>
      ctx.deals.filter((d) => d.activation_stage)
        .map((d) => dealRow(ctx, d, d.activation_stage ?? undefined)),
  },
  inactive_30: {
    label: "Firms inactive 30+ days",
    rows: (ctx) => inactiveFirms(ctx, 30),
  },
  inactive_45: {
    label: "Firms inactive 45+ days",
    rows: (ctx) => inactiveFirms(ctx, 45),
  },
};

function companyRow(c: CompanyRow, subtitle?: string): DrillRow {
  return {
    title: c.name ?? c.domain ?? c.hubspot_id,
    subtitle: subtitle ?? (c.account_health ?? undefined),
    companyId: c.hubspot_id,
    when: c.last_case_at,
  };
}

function inactiveFirms(ctx: Ctx, days: number): DrillRow[] {
  return ctx.companies
    .filter((c) => c.last_case_at &&
      differenceInDays(ctx.now, new Date(c.last_case_at)) > days)
    .map((c) => ({
      title: c.name ?? c.domain ?? c.hubspot_id,
      subtitle: `last case ${differenceInDays(ctx.now, new Date(c.last_case_at!))}d ago`,
      companyId: c.hubspot_id,
    }));
}

/** Any sales pipeline stage by HubSpot id, e.g. metric=stage_6718840010. */
function pipelineStageMetric(stageId: string) {
  const label = SALES_STAGE_LABELS[stageId];
  return label ? { label, rows: stageMetric(stageId) } : undefined;
}

/** Customers in one Customer Success stage, longest there first. */
async function csStageDrill(stageId: string): Promise<DrillResult | null> {
  const label = CS_STAGE_LABELS[stageId];
  if (!label) return null;
  const deals = await selectAll<StageDeal>("cs_deals", "hubspot_id, name, stage, company_hubspot_id, properties");
  const now = new Date();
  return {
    label,
    rows: deals.filter((d) => d.stage === stageId)
      .map((d) => ({ d, at: enteredStageAt(d) }))
      .sort((a, b) => (a.at ?? "").localeCompare(b.at ?? ""))
      .map(({ d, at }) => ({
        title: (d.name ?? d.hubspot_id).replace(/ - Customer Success$/, ""),
        subtitle: at ? `${differenceInDays(now, new Date(at))} days in this stage` : undefined,
        companyId: d.company_hubspot_id, dealId: d.hubspot_id, when: at,
      })),
  };
}

/** Activation-stage drills, e.g. metric=activation_at_risk. */
function activationMetric(stage: string) {
  return {
    label: `Activation: ${stage.replaceAll("_", " ")}`,
    rows: (ctx: Ctx) =>
      ctx.deals.filter((d) => d.activation_stage === stage)
        .map((d) => dealRow(ctx, d, stage.replaceAll("_", " "))),
  };
}

/** Firms in a logo-retention cohort (key = "YYYY-MM"). Membership and
 * retained/churned status come from the same report the chart plots. */
async function cohortDrill(key: string): Promise<DrillResult | null> {
  if (!/^\d{4}-\d{2}$/.test(key)) return null;
  const report = await retentionReport();
  const c = report.cohorts.find((x) => x.key === key);
  if (!c) return null;
  const last = (m: typeof c.members[number]) => m.retained[m.retained.length - 1] ?? true;
  const day = (iso: string | null) => iso ? new Date(iso).toLocaleDateString() : null;
  return {
    label: `Retention cohort — ${c.label} · ${c.firms} firm(s) ` +
      `(${c.subscribers} subscription, ${c.transactional} transactional)`,
    rows: [...c.members].sort((a, b) => Number(last(b)) - Number(last(a))).map((m) => ({
      title: m.name,
      subtitle: [
        m.billing === "subscription" ? "subscription" : "per case",
        last(m)
          ? (m.billing === "subscription" ? "still on plan" : "retained (case in last 90 days)")
          : (m.billing === "subscription"
            ? `cancelled${m.planEnd ? ` ${day(m.planEnd)}` : ""}`
            : `churned (no case in 90 days${m.lastCaseAt ? ` · last ${day(m.lastCaseAt)}` : ""})`),
        m.lastCaseAt ? `last case ${day(m.lastCaseAt)}` : "no cases",
      ].join(" · "),
      companyId: m.id,
      when: `${c.key}-01T00:00:00Z`,
    })),
  };
}

/** Firms behind a billing-retention chart: one cohort month, or one billing
 * model, in either dollars or cases. Kept separate from the Ctx-based metrics
 * because it needs the cases table, which fetchCore() does not load. */
async function revenueDrill(metric: string): Promise<DrillResult | null> {
  const report = await billingRetentionReport();
  const dollars = metric.startsWith("rev");
  const view = dollars ? report.revenue : report.usage;
  const unit = (n: number) => dollars
    ? `$${Math.round(n).toLocaleString()}`
    : `${n} case${n === 1 ? "" : "s"}`;
  const verb = dollars ? "billed" : "submitted";
  const row = (m: RetentionMember): DrillRow => {
    const series = m.months
      .map((v, i) => `M${i} ${v === null ? "—" : unit(v)}`).join(" → ");
    return {
      title: m.name,
      subtitle: [
        m.billing === "subscription" ? "subscription" : "per case",
        `first ${verb} ${m.cohortLabel}`,
        series,
        m.lapsed ? (dollars ? "STOPPED PAYING" : "STOPPED USING") : null,
      ].filter(Boolean).join(" · "),
      companyId: m.id,
      when: `${m.cohortKey}-01T00:00:00Z`,
    };
  };

  const cohortPrefix = dollars ? "revcohort_" : "usecohort_";
  if (metric.startsWith(cohortPrefix)) {
    const key = metric.slice(cohortPrefix.length);
    const c = view.cohorts.find((x) => x.key === key);
    if (!c) return null;
    const lapsed = c.members.filter((m) => m.lapsed).length;
    return {
      label: `${dollars ? "Revenue" : "Usage"} cohort — ${c.label} · ${c.firms} firm(s), ` +
             `${unit(c.base)} in month 0` +
             (lapsed ? ` · ${lapsed} since stopped` : ""),
      rows: c.members.map(row),
    };
  }

  const kind = metric.slice((dollars ? "revbilling_" : "usebilling_").length);
  if (kind !== "subscription" && kind !== "transactional") return null;
  const members = view.members.filter((m) => m.billing === kind);
  // Deliberately not a sum of each firm's "latest month": those months are
  // different calendar months, so adding them would be a meaningless total.
  const stopped = members.filter((m) => m.lapsed).length;
  const tail = dollars && kind === "subscription"
    ? `${unit(report.mrr)}/month combined`
    : `${stopped} stopped ${dollars ? "billing" : "submitting"}`;
  return {
    label: `${kind === "subscription" ? "Subscription" : "Transactional"} firms — ` +
           `${dollars ? "dollars" : "usage"} · ${members.length} · ${tail}`,
    rows: members.map(row),
  };
}

/** The records behind one bar of a monthly chart, e.g. month_mqls_2026-10.
 * Read from the same report the chart plots, so the list matches the bar. */
async function monthDrill(metric: string): Promise<DrillResult | null> {
  const m = /^month_(mqls|demos|booked|firms|cases|revenue)_(\d{4}-\d{2})$/.exec(metric);
  if (!m) return null;
  const [, kind, key] = m;
  const monthLabel = new Date(`${key}-01T00:00:00Z`)
    .toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const [companies, deals] = await Promise.all([
    selectAll<{ hubspot_id: string; name: string | null; domain: string | null; cases_lifetime: number | null }>(
      "companies", "hubspot_id, name, domain, cases_lifetime"),
    selectAll<{ hubspot_id: string; name: string | null; stage_label: string | null; company_hubspot_id: string | null }>(
      "deals", "hubspot_id, name, stage_label, company_hubspot_id"),
  ]);
  const company = new Map(companies.map((c) => [c.hubspot_id, c]));
  const deal = new Map(deals.map((d) => [d.hubspot_id, d]));
  const firmName = (id: string | null) =>
    (id && (company.get(id)?.name || company.get(id)?.domain)) || null;
  const money = (n: number) => `$${Math.round(n).toLocaleString()}`;

  if (kind === "revenue") {
    const { rows, firms } = await monthlyRevenueBreakdown();
    const bar = rows.find((r) => r.key === key);
    if (!bar) return null;
    return {
      label: `Revenue — ${monthLabel} · ${money(bar.total)}`,
      rows: (firms.get(key) ?? []).map((f) => ({
        title: firmName(f.companyId) ?? (f.companyId ? f.companyId : "No firm matched"),
        subtitle: [
          f.subscription ? `${money(f.subscription)} subscription` : null,
          f.transactional ? `${money(f.transactional)} transactional` : null,
          f.modelled ? `${money(f.modelled)} of it estimated (not in Stripe)` : null,
        ].filter(Boolean).join(" · "),
        companyId: f.companyId,
        when: `${key}-01T00:00:00Z`,
      })),
    };
  }

  const { monthMembers } = await retentionReport();
  const dealRowFor = (dealId: string, at: string, detail: string): DrillRow => {
    const d = deal.get(dealId);
    return {
      title: d?.name ?? dealId,
      subtitle: [detail, d?.stage_label].filter(Boolean).join(" · "),
      companyId: d?.company_hubspot_id ?? null,
      dealId,
      when: at,
    };
  };
  const byDateDesc = <T extends { at: string }>(xs: T[]) =>
    [...xs].sort((a, b) => b.at.localeCompare(a.at));

  if (kind === "mqls") {
    // Same rows, same wording as the 7-day "New leads" drill: they are the
    // same leads.
    const list = byDateDesc(monthMembers.mqls[key] ?? []);
    const label = new Map(LEAD_SOURCES.map((s) => [s.key, s.label]));
    const split = LEAD_SOURCES
      .map((s) => [s.label, list.filter((l) => l.source === s.key).length] as const)
      .filter(([, n]) => n > 0)
      .map(([l, n]) => `${n} ${l.toLowerCase()}`).join(", ");
    return {
      label: `MQLs (new leads) — ${monthLabel} · ${list.length} (${split})`,
      rows: list.map((l) => l.dealId
        ? { ...dealRowFor(l.dealId, l.at, `${label.get(l.source)} · ${l.detail}`), title: deal.get(l.dealId)?.name ?? l.name }
        : { title: l.name, subtitle: `${label.get(l.source)} · ${l.detail}`, dealId: null, when: l.at }),
    };
  }
  if (kind === "demos") {
    const list = byDateDesc(monthMembers.demos[key] ?? []);
    return {
      label: `Demos run — ${monthLabel} · ${list.length}`,
      rows: list.map((x) => dealRowFor(x.dealId, x.at, "demo attended")),
    };
  }
  if (kind === "booked") {
    const list = byDateDesc(monthMembers.demosBooked[key] ?? []);
    if (!list.length && (monthMembers.demos[key] ?? []).length) {
      // Before Aug 2026 nothing was stamped at booking; the chart shows the
      // demos that ran, so list those.
      const ran = byDateDesc(monthMembers.demos[key]);
      return {
        label: `Demos booked — ${monthLabel} · ${ran.length} (no booking stamp before Aug 2026; demos run stand in)`,
        rows: ran.map((x) => dealRowFor(x.dealId, x.at, "demo attended")),
      };
    }
    const selfServe = list.filter((x) => x.selfServe).length;
    const attended = list.filter((x) => x.status === "attended").length;
    const noShow = list.filter((x) => x.status === "no_show").length;
    const upcoming = list.filter((x) => x.status === "upcoming").length;
    const statusLabel: Record<string, string> = {
      attended: "ran",
      no_show: "no-show",
      upcoming: "upcoming",
      pending: "unconfirmed",
    };
    const day = (iso: string) => new Date(`${iso}T00:00:00Z`)
      .toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    const summaryParts = [
      `${attended} ran`,
      noShow ? `${noShow} no-show` : null,
      upcoming ? `${upcoming} upcoming` : null,
      `${list.length - selfServe} by rep, ${selfServe} self-serve`,
    ].filter(Boolean).join(" · ");
    return {
      label: `Demos booked — ${monthLabel} · ${list.length} (${summaryParts})`,
      rows: list.map((x) => dealRowFor(x.dealId, x.at,
        `${statusLabel[x.status] ?? x.status} · ${x.selfServe ? "self-serve" : "booked by rep"}${x.demoDate ? ` · demo ${day(x.demoDate)}` : ""}`)),
    };
  }
  if (kind === "firms") {
    const list = byDateDesc(monthMembers.newFirms[key] ?? []);
    const noCase = list.filter((x) => !x.firstCaseAt).length;
    const day = (iso: string) => new Date(iso).toLocaleDateString();
    return {
      label: `New firms — ${monthLabel} · ${list.length} ` +
        `(${list.length - noCase} submitted a case, ${noCase} no case yet)`,
      rows: list.map((x) => ({
        title: firmName(x.companyId) ?? x.companyId,
        subtitle: [
          x.firstCaseAt ? "Submitted a case" : x.planStartedAt ? "On a plan, no case yet" : "Signed up, no case yet",
          x.signedUpAt ? `signed up ${day(x.signedUpAt)}` : x.firstCaseAt ? "no app signup (intake)" : "no app signup on record",
          x.planStartedAt ? `plan started ${day(x.planStartedAt)}` : null,
          x.firstCaseAt ? `first case ${day(x.firstCaseAt)}` : null,
          `${company.get(x.companyId)?.cases_lifetime ?? 0} lifetime case(s)`,
        ].filter(Boolean).join(" · "),
        companyId: x.companyId,
        when: x.at,
      })),
    };
  }
  // cases: one row per firm, so a firm that sent five reads as one line.
  const list = monthMembers.cases[key] ?? [];
  const perFirm = new Map<string, { companyId: string | null; n: number; last: string }>();
  for (const c of list) {
    const k = c.companyId ?? "";
    const f = perFirm.get(k) ?? { companyId: c.companyId, n: 0, last: c.at };
    f.n += 1;
    if (c.at > f.last) f.last = c.at;
    perFirm.set(k, f);
  }
  return {
    label: `Cases submitted — ${monthLabel} · ${list.length} from ${perFirm.size} firm(s)`,
    rows: [...perFirm.values()].sort((a, b) => b.n - a.n).map((f) => ({
      title: firmName(f.companyId) ?? (f.companyId ?? "No firm (analyst-worked case)"),
      subtitle: `${f.n} case${f.n === 1 ? "" : "s"} this month`,
      companyId: f.companyId,
      when: f.last,
    })),
  };
}

async function leadsDrill(): Promise<DrillResult | null> {
  const settings = await loadSettings();
  const report = await leadsReport(settings.dashboardTimezone);
  if (!report.ok) return null;
  const label = new Map(LEAD_SOURCES.map((s) => [s.key, s.label]));
  const split = LEAD_SOURCES
    .map((s) => [s.label, report.leads.filter((l) => l.source === s.key).length] as const)
    .filter(([, n]) => n > 0)
    .map(([l, n]) => `${n} ${l.toLowerCase()}`).join(", ");
  return {
    label: `New leads — last 7 days · ${report.leads.length} (${split})`,
    rows: report.leads.map((l) => ({
      title: l.name,
      subtitle: `${label.get(l.source)} · ${l.detail}`,
      dealId: l.dealId,
      when: l.at,
    })),
  };
}

async function speedToLeadDrill(): Promise<DrillResult | null> {
  const r = await speedToLeadReport();
  if (!r.ok) return null;
  const label = new Map(LEAD_SOURCES.map((s) => [s.key, s.label]));
  return {
    label: `Speed to lead — last ${r.days} days · ${r.total} inbound leads, ${r.touched} touched, median ${fmtHours(r.medianHours)}`,
    rows: r.leads.map((l) => ({
      title: l.name,
      subtitle: `${label.get(l.source)} · ${l.detail}`,
      dealId: l.dealId,
      when: l.arrivedAt,
      lastTouch: l.hours === null
        ? `Not yet touched · waiting ${fmtHours(l.waitingHours)}`
        : `${CHANNEL_WORD[l.channel!]} · ${l.by} · ${fmtHours(l.hours)} after the form`,
    })),
  };
}

async function demosPerLeadDrill(): Promise<DrillResult | null> {
  const r = await demosPerLeadReport();
  if (!r.ok) return null;
  const label = new Map(LEAD_SOURCES.map((s) => [s.key, s.label]));
  const booked = r.leads.filter((l) => l.booked).length;
  const who: Record<string, string> = {
    ae: "booked by the AE", self: "self-serve booking", other: "booked by another rep",
    pending: "demo on the deal, credit not yet stamped",
  };
  return {
    label: `Demos per qualified lead — last ${r.weeks.length} weeks · ${r.leads.length} qualified leads, ${booked} with a demo (${pctOf(r.leads.length ? booked / r.leads.length : null)})`,
    rows: r.leads.map((l) => ({
      title: l.name,
      subtitle: `${label.get(l.source)} · ${l.detail}`,
      dealId: l.dealId,
      when: l.arrivedAt,
      lastTouch: l.booked
        ? `Demo · ${who[l.bookedBy ?? "pending"]}${l.bookedAt ? ` · ${l.bookedAt.slice(0, 10)}` : ""}`
        : `No demo · ${l.stage ? SALES_STAGE_LABELS[l.stage] ?? l.stage : "no deal"}`,
    })),
  };
}

export async function drill(metric: string, ownerId?: string | null): Promise<DrillResult | null> {
  if (/^(rev|use)(cohort|billing)_/.test(metric)) return revenueDrill(metric);
  if (metric.startsWith("month_")) return monthDrill(metric);
  if (metric === "leads_7d") return leadsDrill();
  if (metric.startsWith("cs_stage_")) return csStageDrill(metric.slice("cs_stage_".length));
  if (metric === "speed_to_lead") return speedToLeadDrill();
  if (metric === "demos_per_lead") return demosPerLeadDrill();

  if (metric.startsWith("cohort_")) return cohortDrill(metric.slice("cohort_".length));

  const def = metric.startsWith("activation_")
    ? activationMetric(metric.slice("activation_".length))
    : metric.startsWith("stage_") ? pipelineStageMetric(metric.slice("stage_".length))
    : METRICS[metric];
  if (!def) return null;

  const { settings, deals, companies, contacts, activities } = await fetchCore();
  const now = new Date();
  const mine = <T extends { owner_id: string | null }>(xs: T[]) =>
    ownerId ? xs.filter((x) => x.owner_id === ownerId) : xs;

  const scopedDeals = mine(deals);
  const scopedActivities = mine(activities);
  const touchMaps = buildTouchMaps(activities, now);
  const lastTouch = buildLastTouchLookup(activities, now, touchMaps);
  const futureTaskDealIds = new Set(
    activities
      .filter((a) => a.kind === "task" && !a.completed && a.due_at &&
                     new Date(a.due_at) >= now)
      .map((a) => a.deal_hubspot_id)
      .filter(Boolean) as string[],
  );

  // Owner roster for "who touched it" labels; tolerant of a missing table.
  const ownerName = new Map<string, string>();
  {
    const { data } = await supabaseService()
      .from("crm_owners").select("owner_id, email, first_name");
    for (const o of data ?? []) {
      // alex@ signs in as Alex even though the seat says Ahmad.
      const fromEmail = (o.email ?? "").split("@")[0];
      const name = fromEmail.toLowerCase() === "alex"
        ? "Alex" : (o.first_name || fromEmail || o.owner_id);
      ownerName.set(o.owner_id, name);
    }
  }

  // Freshest past activity per deal and per company (future tasks are plans,
  // not touches), and the soonest open future task per deal.
  const lastActivityByTarget = new Map<string, ActivityRow>();
  const nextTaskByDeal = new Map<string, ActivityRow>();
  for (const a of activities) {
    if (a.occurred_at && new Date(a.occurred_at) <= now) {
      for (const key of [a.deal_hubspot_id, a.company_hubspot_id]) {
        if (!key) continue;
        const prev = lastActivityByTarget.get(key);
        if (!prev || (prev.occurred_at ?? "") < a.occurred_at) {
          lastActivityByTarget.set(key, a);
        }
      }
    }
    if (a.kind === "task" && !a.completed && a.due_at &&
        new Date(a.due_at) >= now && a.deal_hubspot_id) {
      const prev = nextTaskByDeal.get(a.deal_hubspot_id);
      if (!prev || (prev.due_at ?? "") > a.due_at) {
        nextTaskByDeal.set(a.deal_hubspot_id, a);
      }
    }
  }

  const ctx: Ctx = {
    deals: scopedDeals,
    companies,
    activities: scopedActivities,
    companyName: new Map(companies.map((c) => [c.hubspot_id, c.name ?? c.domain ?? ""])),
    dealCompany: new Map(
      deals.filter((d) => d.company_hubspot_id)
        .map((d) => [d.hubspot_id, d.company_hubspot_id as string]),
    ),
    contactCompany: new Map(
      (contacts as { hubspot_id: string; company_hubspot_id: string | null }[])
        .filter((c) => c.company_hubspot_id)
        .map((c) => [c.hubspot_id, c.company_hubspot_id as string]),
    ),
    lastTouch,
    isSuperseded: (a: ActivityRow) => isTaskSuperseded(a, touchMaps),
    futureTaskDealIds,
    lastActivityByTarget,
    nextTaskByDeal,
    ownerName,
    stalledDealDays: settings.stalledDealDays,
    now,
  };
  return { label: def.label, rows: def.rows(ctx) };
}
