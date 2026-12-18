import { selectAll } from "@/lib/supabase/server";
import { monthlyRevenueBreakdown } from "@/lib/queries";
import { loadSettings, monthlyTargetsFor } from "@/lib/settings";
import { unitEconomicsSnapshot } from "@/lib/unit-economics";
import { csPortfolio } from "@/lib/cs-portfolio";
import { marketingReport } from "@/lib/marketing";

interface DealRow {
  hubspot_id: string;
  deal_name: string | null;
  stage: string | null;
  properties: Record<string, unknown> | null;
}

interface CaseRow {
  case_id: string;
  submitted_date: string | null;
}

export interface DemoPulseSummary {
  todayPt: string;
  weekStartPt: string;
  sevenDaysAgoPt: string;
  currentMonthKey: string;
  lastMonthKey: string;
  thisWeek: {
    demosRun: number;
    demosRunDeals: string[];
    demosBooked: number;
    noShows: number;
    noShowDeals: string[];
    upcomingRestOfWeek: number;
  };
  last7Days: {
    demosRun: number;
    demosRunDeals: string[];
    demosBooked: number;
    noShows: number;
  };
  thisMonth: {
    demosRun: number;
    demosBooked: number;
    noShows: number;
    upcomingRestOfMonth: number;
  };
  lastMonth: {
    demosRun: number;
    demosBooked: number;
    noShows: number;
  };
}

function ptDateString(d: Date): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(d);
  const y = parts.find((p) => p.type === "year")?.value ?? "2026";
  const m = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${y}-${m}-${day}`;
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, (d || 1) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

function mondayOfWeekYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 1, d || 1));
  const dow = dt.getUTCDay(); // 0=Sun, 1=Mon...
  const offset = dow === 0 ? -6 : 1 - dow;
  return addDaysYmd(ymd, offset);
}

function prevMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split("-").map(Number);
  const dt = new Date(Date.UTC(y, (m || 1) - 2, 1));
  return dt.toISOString().slice(0, 7);
}

/** Pure canonical demo pulse computation using `sw_demo_completed`, `sw_demo_date`, `sw_demo_booked_at`, `sw_demo_outcome`. */
export function computeDemoPulse(deals: DealRow[], now = new Date()): DemoPulseSummary {
  const todayPt = ptDateString(now);
  const weekStartPt = mondayOfWeekYmd(todayPt);
  const weekEndPt = addDaysYmd(weekStartPt, 6);
  const sevenDaysAgoPt = addDaysYmd(todayPt, -6);
  const currentMonthKey = todayPt.slice(0, 7);
  const lastMonthKey = prevMonthKey(currentMonthKey);

  const thisWeekRun: string[] = [];
  const thisWeekNoShow: string[] = [];
  const last7Run: string[] = [];
  let thisWeekBooked = 0;
  let thisWeekUpcoming = 0;
  let last7Booked = 0;
  let last7NoShows = 0;

  let mtdRun = 0;
  let mtdBooked = 0;
  let mtdNoShows = 0;
  let mtdUpcoming = 0;

  let lastMoRun = 0;
  let lastMoBooked = 0;
  let lastMoNoShows = 0;

  for (const d of deals) {
    const props = d.properties ?? {};
    const name = (d.deal_name || d.hubspot_id).trim();
    const completed = String(props.sw_demo_completed ?? "").toLowerCase() === "true";
    const outcome = String(props.sw_demo_outcome ?? "").toLowerCase();
    const demoDateRaw = typeof props.sw_demo_date === "string" ? props.sw_demo_date.trim() : "";
    const demoDate = demoDateRaw ? demoDateRaw.slice(0, 10) : "";
    const bookedRaw = typeof props.sw_demo_booked_at === "string" ? props.sw_demo_booked_at.trim() : "";
    const bookedDate = bookedRaw ? ptDateString(new Date(bookedRaw)) : "";

    if (demoDate) {
      if (completed) {
        if (demoDate >= weekStartPt && demoDate <= todayPt) thisWeekRun.push(name);
        if (demoDate >= sevenDaysAgoPt && demoDate <= todayPt) last7Run.push(name);
        if (demoDate.startsWith(currentMonthKey)) mtdRun += 1;
        if (demoDate.startsWith(lastMonthKey)) lastMoRun += 1;
      } else if (outcome === "no_show") {
        if (demoDate >= weekStartPt && demoDate <= todayPt) thisWeekNoShow.push(name);
        if (demoDate >= sevenDaysAgoPt && demoDate <= todayPt) last7NoShows += 1;
        if (demoDate.startsWith(currentMonthKey)) mtdNoShows += 1;
        if (demoDate.startsWith(lastMonthKey)) lastMoNoShows += 1;
      } else if (demoDate >= todayPt) {
        if (demoDate <= weekEndPt) thisWeekUpcoming += 1;
        if (demoDate.startsWith(currentMonthKey)) mtdUpcoming += 1;
      }
    }

    if (bookedDate && /^\d{4}-\d{2}-\d{2}$/.test(bookedDate)) {
      if (bookedDate >= weekStartPt && bookedDate <= todayPt) thisWeekBooked += 1;
      if (bookedDate >= sevenDaysAgoPt && bookedDate <= todayPt) last7Booked += 1;
      if (bookedDate.startsWith(currentMonthKey)) mtdBooked += 1;
      if (bookedDate.startsWith(lastMonthKey)) lastMoBooked += 1;
    }
  }

  return {
    todayPt,
    weekStartPt,
    sevenDaysAgoPt,
    currentMonthKey,
    lastMonthKey,
    thisWeek: {
      demosRun: thisWeekRun.length,
      demosRunDeals: thisWeekRun.slice(0, 20),
      demosBooked: thisWeekBooked,
      noShows: thisWeekNoShow.length,
      noShowDeals: thisWeekNoShow.slice(0, 15),
      upcomingRestOfWeek: thisWeekUpcoming,
    },
    last7Days: {
      demosRun: last7Run.length,
      demosRunDeals: last7Run.slice(0, 20),
      demosBooked: last7Booked,
      noShows: last7NoShows,
    },
    thisMonth: {
      demosRun: mtdRun,
      demosBooked: mtdBooked,
      noShows: mtdNoShows,
      upcomingRestOfMonth: mtdUpcoming,
    },
    lastMonth: {
      demosRun: lastMoRun,
      demosBooked: lastMoBooked,
      noShows: lastMoNoShows,
    },
  };
}

/** Fast pure-Supabase weekly demos + case pulse (no external HubSpot/Sheet HTTP calls). */
export async function loadWeeklyDemosAndPulse(now = new Date()) {
  const [deals, cases] = await Promise.all([
    selectAll<DealRow>("deals", "hubspot_id, deal_name, stage, properties", "hubspot_id"),
    selectAll<CaseRow>("cases", "case_id, submitted_date", "case_id"),
  ]);
  const demos = computeDemoPulse(deals, now);

  let casesThisWeek = 0;
  let casesLast7d = 0;
  let casesMtd = 0;
  let casesLastMonth = 0;
  for (const c of cases) {
    if (!c.submitted_date) continue;
    const ymd = c.submitted_date.slice(0, 10);
    if (ymd >= demos.weekStartPt && ymd <= demos.todayPt) casesThisWeek += 1;
    if (ymd >= demos.sevenDaysAgoPt && ymd <= demos.todayPt) casesLast7d += 1;
    if (ymd.startsWith(demos.currentMonthKey)) casesMtd += 1;
    if (ymd.startsWith(demos.lastMonthKey)) casesLastMonth += 1;
  }

  return {
    as_of_pt: demos.todayPt,
    week_window_pt: `${demos.weekStartPt} to ${demos.todayPt}`,
    rolling_7d_window_pt: `${demos.sevenDaysAgoPt} to ${demos.todayPt}`,
    demos,
    cases: {
      this_week: casesThisWeek,
      last_7_days: casesLast7d,
      this_month_mtd: casesMtd,
      last_month: casesLastMonth,
    },
  };
}

/**
 * Build compact (<1,350 chars each) live GTM pulse briefing chunks injected into
 * GPT-Live-1.2 right after `session.started` so common executive questions answer
 * in <0.5s with zero delegation round-trip.
 */
export async function buildLiveMeetBriefingChunks(now = new Date()): Promise<{
  asOfPt: string;
  chunks: string[];
}> {
  const [pulse, rev, settings, snap, portfolio, mkt7d] = await Promise.all([
    loadWeeklyDemosAndPulse(now),
    monthlyRevenueBreakdown(),
    loadSettings(),
    unitEconomicsSnapshot(),
    csPortfolio(),
    marketingReport("7d"),
  ]);

  const curMonth = pulse.demos.currentMonthKey;
  const lastMonth = pulse.demos.lastMonthKey;
  const targets = monthlyTargetsFor(settings, curMonth);
  const curRev = rev.rows.find((r) => r.key === curMonth);
  const lastRev = rev.rows.find((r) => r.key === lastMonth);
  const dayOfMonth = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  const paceRev = curRev && dayOfMonth > 0 ? Math.round((curRev.total / dayOfMonth) * daysInMonth) : null;

  const d = pulse.demos;
  const runNames = d.thisWeek.demosRunDeals.length
    ? ` (${d.thisWeek.demosRunDeals.slice(0, 8).join(", ")}${d.thisWeek.demosRunDeals.length > 8 ? ", and more" : ""})`
    : "";

  const chunk1 = [
    `LIVE GTM PULSE BRIEFING (as of ${pulse.as_of_pt} PT; use these verified figures directly without delegating):`,
    `DEMOS THIS WEEK (${d.weekStartPt} to ${d.todayPt}): ${d.thisWeek.demosRun} demos ran${runNames}, ${d.thisWeek.demosBooked} demos booked, ${d.thisWeek.noShows} no-shows, ${d.thisWeek.upcomingRestOfWeek} more scheduled this week.`,
    `DEMOS LAST 7 DAYS: ${d.last7Days.demosRun} ran, ${d.last7Days.demosBooked} booked, ${d.last7Days.noShows} no-shows.`,
    `DEMOS THIS MONTH (${curMonth} MTD): ${d.thisMonth.demosRun} ran, ${d.thisMonth.demosBooked} booked (target ${targets.demos}), ${d.thisMonth.noShows} no-shows, ${d.thisMonth.upcomingRestOfMonth} upcoming. Last month (${lastMonth}): ${d.lastMonth.demosRun} ran, ${d.lastMonth.demosBooked} booked.`,
    `CASES: ${pulse.cases.this_week} this week, ${pulse.cases.last_7_days} last 7 days, ${pulse.cases.this_month_mtd} MTD (target ${targets.cases}), ${pulse.cases.last_month} last month.`,
    `REVENUE & MRR: ${curMonth} MTD gross revenue is $${(curRev?.total ?? 0).toLocaleString()} (target $${targets.revenue.toLocaleString()}${paceRev ? `, pacing ~$${paceRev.toLocaleString()}` : ""}; subscription $${(curRev?.subscription ?? 0).toLocaleString()}, transactional $${(curRev?.transactional ?? 0).toLocaleString()}). Last month (${lastMonth}) total $${(lastRev?.total ?? 0).toLocaleString()}. Live MRR is $${Math.round(snap.liveMrr).toLocaleString()} ($${Math.round(snap.liveMrr * 12).toLocaleString()} ARR) across ${snap.activeSubscribers} active subscribers (${snap.newSubscribers} new this month, +$${Math.round(snap.newSubscriberMrr).toLocaleString()} MRR).`,
  ]
    .join(" ")
    .slice(0, 1350);

  const accts = portfolio.accounts;
  const healthy = accts.filter((a) => a.healthBucket === "healthy").length;
  const attn = accts.filter((a) => a.healthBucket === "attention" || a.healthBucket === "insufficient").length;
  const risk = accts.filter((a) => a.healthBucket === "risk").length;
  const paused = accts.filter((a) => a.healthBucket === "paused").length;
  const churned = accts.filter((a) => a.healthBucket === "churned").length;
  const expansion = accts.filter((a) => a.expansion).length;
  const topPriorities = accts
    .filter((a) => !a.churned && a.priorityScore > 0 && a.priorityWhy)
    .slice(0, 5)
    .map((a) => `${a.firm} (${a.priorityWhy})`)
    .join("; ");
  const cpl7d = mkt7d.totals.leads > 0 ? Math.round(mkt7d.totals.spend / mkt7d.totals.leads) : null;

  const chunk2 = [
    `LIVE CS & MARKETING SNAPSHOT (${pulse.as_of_pt} PT):`,
    `CS PORTFOLIO (${accts.length} total accounts): ${healthy} healthy, ${attn} needs attention, ${risk} at risk, ${paused} paused, ${churned} churned, ${expansion} expansion candidates.`,
    topPriorities ? `TOP CS PRIORITIES TODAY: ${topPriorities}.` : "",
    `META ADS (last 7 days across FlyTech + In-House): $${Math.round(mkt7d.totals.spend).toLocaleString()} spend, ${mkt7d.totals.leads} leads${cpl7d ? ` ($${cpl7d} CPL)` : ""}, ${mkt7d.totals.delivering} active ads.`,
    `For specific firm dossiers, Read.ai transcripts/notes, Quo calls/SMS, missed opportunities, Mercury cash/burn/runway, or CAC/LTV cohorts, delegate to the backend.`,
  ]
    .filter(Boolean)
    .join(" ")
    .slice(0, 1350);

  return {
    asOfPt: pulse.as_of_pt,
    chunks: [chunk1, chunk2],
  };
}
