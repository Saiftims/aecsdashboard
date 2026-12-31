/** The weekly onboarding review on the Activity page: how many customers sit in
 * each stage after the demo, who moved, what was booked and who needs a call.
 * `buildOnboardingReport` is pure; `onboardingReport` loads its inputs. */
import {
  CS_SESSION_LABEL, CS_SESSION_TYPES, isFirstSession, loadCsSessions, type CsSession, type CsSessionType,
} from "@/lib/cs-sessions";
import { CS_STAGE_LABELS, CS_STAGE_ORDER, CS_STAGES as CS, SALES_STAGE_LABELS, SALES_STAGES as S } from "@/lib/hubspot/stages";
import { selectAll } from "@/lib/supabase/server";

const DAY = 86_400_000;
export const STUCK_DAYS = 14;
/** Every deal was put in its new stage on this day (the pipeline migration),
 * so an entry dated then is not a customer moving. */
const MIGRATION_DAY = "2026-12-26";

const SALES_AFTER_DEMO: string[] = [
  S.demoCompleted, S.postDemo, S.onboardingScheduled, S.onboardingNoShow, S.onboardingCompleted,
];
/** Stages a customer is meant to pass through, not stay in. */
const PASSING = new Set<string>([
  ...SALES_AFTER_DEMO, CS.attorneyOnboardingScheduled, CS.discoveryCallScheduled, CS.onboardingNoShow,
  CS.firstCasePending, CS.firstCaseSubmitted, CS.teamOnboarding,
]);
const CS_ONBOARDING = new Set<string>(CS_STAGE_ORDER.filter((s) => PASSING.has(s)));

export interface StageDeal {
  hubspot_id: string; name: string | null; stage: string | null;
  company_hubspot_id: string | null; properties: Record<string, unknown> | null;
}
export interface StageRow { id: string; label: string; count: number; movedIn: number; stuck: number | null; href: string }
export interface FirmLine { firm: string; companyId: string | null; detail: string; at: string }
export interface OnboardingReport {
  sales: StageRow[];
  cs: StageRow[];
  sessions: { type: CsSessionType; label: string; booked: number; held: number; missed: number; unconfirmed: number; upcoming: number }[];
  moved: FirmLine[];
  attention: FirmLine[];
}

export const enteredStageAt = (d: StageDeal): string | null => {
  const v = d.properties?.hs_v2_date_entered_current_stage;
  return typeof v === "string" && v ? v : null;
};
const shortDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" });

export function buildOnboardingReport(i: {
  sales: StageDeal[]; cs: StageDeal[]; sessions: CsSession[]; firmName: Map<string, string>; now: Date;
}): OnboardingReport {
  const now = i.now.getTime(), weekAgo = now - 7 * DAY;
  const thisWeek = (iso: string | null) => !!iso && Date.parse(iso) >= weekAgo && Date.parse(iso) <= now;
  const moved = (d: StageDeal) => { const at = enteredStageAt(d); return thisWeek(at) && at!.slice(0, 10) !== MIGRATION_DAY; };
  const daysIn = (d: StageDeal) => { const at = enteredStageAt(d); return at ? Math.floor((now - Date.parse(at)) / DAY) : 0; };
  const nameOf = (d: StageDeal) => (d.company_hubspot_id && i.firmName.get(d.company_hubspot_id)) ||
    (d.name ?? d.hubspot_id).replace(/ - Customer Success$/, "");

  const rows = (deals: StageDeal[], ids: string[], labels: Record<string, string>, base: string): StageRow[] =>
    ids.map((id) => {
      const here = deals.filter((d) => d.stage === id);
      return {
        id, label: labels[id], count: here.length, movedIn: here.filter(moved).length,
        stuck: PASSING.has(id) ? here.filter((d) => daysIn(d) >= STUCK_DAYS).length : null, href: `/drill/${base}${id}`,
      };
    });

  const sessions = CS_SESSION_TYPES.map(({ key, label }) => {
    const mine = i.sessions.filter((s) => s.type === key);
    const ran = (status: CsSession["status"]) => mine.filter((s) => s.status === status && thisWeek(s.start)).length;
    return {
      type: key, label, booked: mine.filter((s) => thisWeek(s.bookedAt)).length,
      held: ran("held"), missed: ran("missed"), unconfirmed: ran("unconfirmed"),
      upcoming: mine.filter((s) => s.status === "upcoming").length,
    };
  });

  const line = (d: StageDeal, label: string): FirmLine =>
    ({ firm: nameOf(d), companyId: d.company_hubspot_id, detail: label, at: enteredStageAt(d) ?? "" });
  const movedLines = [
    ...i.cs.filter(moved).map((d) => line(d, CS_STAGE_LABELS[d.stage ?? ""] ?? "")),
    ...i.sales.filter((d) => moved(d) && ([S.onboardingScheduled, S.onboardingNoShow, S.onboardingCompleted] as string[]).includes(d.stage ?? ""))
      .map((d) => line(d, `${SALES_STAGE_LABELS[d.stage ?? ""]} (sales)`)),
  ].sort((a, b) => b.at.localeCompare(a.at));

  // One line per firm; the first reason found is the most pressing.
  const attention = new Map<string, FirmLine>();
  const booked = new Set(i.sessions.filter((s) => s.status === "upcoming" && s.companyId).map((s) => s.companyId));
  const stageOf = new Map(i.cs.map((d) => [d.company_hubspot_id, d.stage ?? ""]));
  const add = (key: string, l: FirmLine) => { if (!attention.has(key)) attention.set(key, l); };
  for (const s of [...i.sessions].reverse()) {
    if (now - Date.parse(s.start) > 30 * DAY || (s.companyId && booked.has(s.companyId))) continue;
    const stage = stageOf.get(s.companyId);
    // A missed first session stops mattering once the firm is up and running.
    const settled = isFirstSession(s.type) && stage !== undefined && !CS_ONBOARDING.has(stage);
    const l = (detail: string): FirmLine => ({
      firm: (s.companyId && i.firmName.get(s.companyId)) || s.name || s.email, companyId: s.companyId, detail, at: s.start,
    });
    if (s.status === "missed" && !settled) add(s.companyId ?? s.email, l(`Missed ${CS_SESSION_LABEL[s.type].toLowerCase()} on ${shortDay(s.start)}, not re-booked`));
    if (s.status === "unconfirmed" && now - Date.parse(s.end) > DAY) add(s.companyId ?? s.email, l(`${CS_SESSION_LABEL[s.type]} on ${shortDay(s.start)}: mark it held or no-show in HubSpot`));
  }
  // A no-show is a call to make now; every other stage gets its two weeks.
  for (const d of [...i.cs, ...i.sales]) {
    if ((d.stage !== CS.onboardingNoShow && d.stage !== S.onboardingNoShow) || booked.has(d.company_hubspot_id)) continue;
    add(d.company_hubspot_id ?? d.hubspot_id, line(d, "Missed onboarding, nothing re-booked"));
  }
  for (const d of i.cs) {
    if (!CS_ONBOARDING.has(d.stage ?? "") || daysIn(d) < STUCK_DAYS || booked.has(d.company_hubspot_id)) continue;
    add(d.company_hubspot_id ?? d.hubspot_id, line(d, `${CS_STAGE_LABELS[d.stage!]} for ${daysIn(d)} days, nothing booked`));
  }

  return {
    sales: rows(i.sales, SALES_AFTER_DEMO, SALES_STAGE_LABELS, "stage_"),
    cs: rows(i.cs, CS_STAGE_ORDER, CS_STAGE_LABELS, "cs_stage_"),
    sessions, moved: movedLines,
    attention: [...attention.values()].sort((a, b) => a.at.localeCompare(b.at)),
  };
}

export async function onboardingReport(now = new Date()): Promise<OnboardingReport> {
  const cols = "hubspot_id, name, stage, company_hubspot_id, properties";
  const [sales, cs, companies, sessions] = await Promise.all([
    selectAll<StageDeal>("deals", cols),
    selectAll<StageDeal>("cs_deals", cols),
    selectAll<{ hubspot_id: string; name: string | null }>("companies", "hubspot_id, name"),
    loadCsSessions(),
  ]);
  const firmName = new Map(companies.filter((c) => c.name).map((c) => [c.hubspot_id, c.name!]));
  return buildOnboardingReport({ sales, cs, sessions, firmName, now });
}
