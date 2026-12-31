/** Which deals recorded facts should move, and where (owner, 2026-12-26).
 *
 * Pure: facts in, moves out. Demo results are handled in `demo-outcome.ts`;
 * this covers onboarding, payment, first case and cancellation, in both the
 * Sales and the Customer Success (CS) pipeline.
 *
 * What a customer books moves the CS deal (owner, 2026-12-30): a first session
 * to its Scheduled stage and, once held, to First Case Submission Pending; a
 * training to Team Onboarding In Progress and, once held with a first case in,
 * to Activated; a held account review confirms Active Account. A booking never
 * moves a customer backwards.
 *
 * Every move has a KEY naming the fact. The runner records the key and never
 * acts on it again, so a deal a person has since moved stays where they put it.
 */
import { isFirstSession, isTraining, type CsSession } from "@/lib/cs-sessions";
import { CS_STAGES as CS, OPEN_SALES_STAGES, SALES_STAGES as S } from "@/lib/hubspot/stages";

const DAY = 86_400_000;

export interface MoveSalesDeal {
  id: string; name: string | null; stage: string | null; companyId: string | null;
  contactId: string | null; createdAt: string | null;
  onboardingDate: string | null; onboardingOutcome: string | null;
}
export interface MoveCsDeal { id: string; stage: string | null }
export interface MoveFirm {
  id: string; name: string | null;
  /** First payment or plan start; null = not paid. `since` null = paid, date unknown. */
  paid: { since: string | null; why: string; livePlan: boolean } | null;
  pausedSubId: string | null;
  /** Had a plan, has none now. */
  cancelledAt: string | null;
  firstCaseAt: string | null;
  lastCaseAt: string | null;
  sales: MoveSalesDeal[];
  cs: MoveCsDeal | null;
  /** What the firm booked through the customer links. */
  sessions: CsSession[];
}
export interface StageMove {
  key: string;
  subject: string;
  pipeline: "sales" | "cs";
  /** null = create the firm's CS deal. */
  dealId: string | null;
  companyId: string | null;
  name: string | null;
  from: string | null;
  to: string;
  why: string;
  /** When the fact happened. A stage a person set after it is left alone; null
   * = not known, so any stage a person set is (see `stage-guard.ts`). */
  factAt: string | null;
  /** Date the fact by this deal property's last change instead. */
  factProperty?: string;
  closeDate?: string;
}

const CS_CLOSED = new Set<string>([CS.cancelledOrPaused, CS.didNotStart]);
const CS_BEFORE_CASE = new Set<string>([
  CS.attorneyOnboardingScheduled, CS.discoveryCallScheduled, CS.onboardingNoShow, CS.firstCasePending,
]);
const CS_APPOINTMENT = new Set<string>([CS.attorneyOnboardingScheduled, CS.discoveryCallScheduled]);
const SALES_ONBOARDING = new Set<string>([S.onboardingScheduled, S.onboardingNoShow, S.onboardingCompleted]);

const day = (v: string | null) => (v ?? "").slice(0, 10);

/** Days without a case after which a firm needs CS to reach out. */
export const QUIET_DAYS = 60;

/** The session that says where things stand: the next one booked, else the last. */
function currentSession(sessions: CsSession[]): CsSession | null {
  const byStart = [...sessions].sort((a, b) => a.start.localeCompare(b.start));
  return byStart.find((s) => s.status === "upcoming") ?? byStart[byStart.length - 1] ?? null;
}
const lastHeld = (sessions: CsSession[]) => currentSession(sessions.filter((s) => s.status === "held"));
const scheduledStage = (s: CsSession) => (s.type === "discovery" ? CS.discoveryCallScheduled : CS.attorneyOnboardingScheduled);
const sessionName = (s: CsSession) =>
  ({ attorney: "attorney onboarding", discovery: "discovery call", case_manager: "case manager training", intake: "intake training", review: "account review" })[s.type];

/** Where a firm's CS deal starts, from everything known about it today. */
export function csStartStage(f: MoveFirm, now: Date): { stage: string; why: string } | null {
  const deal = onboardingDeal(f.sales);
  if (f.cancelledAt && !f.paid?.livePlan) return { stage: CS.cancelledOrPaused, why: `plan cancelled ${day(f.cancelledAt)}` };
  if (f.pausedSubId) return { stage: CS.cancelledOrPaused, why: "Stripe plan paused" };
  if (f.firstCaseAt) {
    const quiet = Math.floor((now.getTime() - Date.parse(f.lastCaseAt ?? f.firstCaseAt)) / DAY);
    if (quiet >= QUIET_DAYS) return { stage: CS.reengagement, why: `no case for ${quiet} days` };
    if (now.getTime() - Date.parse(f.firstCaseAt) < 30 * DAY) return { stage: CS.firstCaseSubmitted, why: `first case ${day(f.firstCaseAt)}` };
    return { stage: CS.activeAccount, why: `last case ${quiet} days ago` };
  }
  // Sessions of a firm whose deals are all lost or parked are history.
  const live = !!f.paid || !f.sales.length || f.sales.some((d) => OPEN_SALES_STAGES.has(d.stage ?? "") || d.stage === S.closedWon);
  const first = live ? currentSession(f.sessions.filter((s) => isFirstSession(s.type))) : null;
  // Nothing says whether it ran: a result the rep recorded on the deal decides.
  const recorded = !!deal && (!!deal.onboardingOutcome || deal.stage === S.onboardingNoShow || deal.stage === S.onboardingCompleted);
  if (first && !(first.status === "unconfirmed" && recorded)) {
    if (first.status === "held") return { stage: CS.firstCasePending, why: `${sessionName(first)} held ${day(first.start)}, no case yet` };
    if (first.status === "missed") return { stage: CS.onboardingNoShow, why: `missed ${sessionName(first)} ${day(first.start)}` };
    return { stage: scheduledStage(first), why: `${sessionName(first)} booked for ${day(first.start)}` };
  }
  const training = live ? currentSession(f.sessions.filter((s) => isTraining(s.type) && s.status !== "missed")) : null;
  if (training) return { stage: CS.teamOnboarding, why: `${sessionName(training)} booked for ${day(training.start)}` };
  if (deal?.stage === S.onboardingNoShow || (deal?.onboardingOutcome === "no_show" && deal.stage !== S.onboardingCompleted)) {
    return { stage: CS.onboardingNoShow, why: "missed the onboarding appointment" };
  }
  if (deal && (deal.stage === S.onboardingCompleted || deal.onboardingOutcome === "attended")) {
    return { stage: CS.firstCasePending, why: "onboarding held, no case yet" };
  }
  if (deal) return { stage: CS.attorneyOnboardingScheduled, why: `onboarding booked${deal.onboardingDate ? ` for ${day(deal.onboardingDate)}` : ""}` };
  if (f.paid) return { stage: CS.firstCasePending, why: `${f.paid.why}, no case yet` };
  return null;
}

/** The deal that carries the firm's onboarding, if any. Lost and parked deals
 * do not count: the appointment on them is history. */
function onboardingDeal(sales: MoveSalesDeal[]): MoveSalesDeal | null {
  return sales.find((d) => SALES_ONBOARDING.has(d.stage ?? ""))
    ?? sales.find((d) => d.onboardingDate && (OPEN_SALES_STAGES.has(d.stage ?? "") || d.stage === S.closedWon))
    ?? null;
}

/** Onboarding moves on one sales deal. Works without a company. */
export function planOnboarding(d: MoveSalesDeal, today: string): StageMove[] {
  const stage = d.stage ?? "", date = day(d.onboardingDate);
  if (!date) return [];
  // Only the DAY of the appointment is known. From Onboarding Scheduled the
  // result is news to the end of that day (reps book and hold it on one day);
  // a rep who already recorded a no-show that day is not contradicted.
  const factAt = `${date}T${stage === S.onboardingScheduled ? "23:59:59" : "00:00:00"}Z`;
  const mv = (fact: string, to: string, why: string): StageMove[] => [{
    key: `deal:${d.id}:${fact}:${date}`, subject: d.id, pipeline: "sales", dealId: d.id,
    companyId: d.companyId, name: d.name, from: d.stage, to, why, factAt,
    ...(fact === "onboarding_booked" ? { factProperty: "sw_onboarding_date" } : {}),
  }];
  if (d.onboardingOutcome === "attended") {
    return stage === S.onboardingScheduled || stage === S.onboardingNoShow
      ? mv("onboarding_attended", S.onboardingCompleted, `onboarding held ${date}`) : [];
  }
  if (d.onboardingOutcome === "no_show") {
    return stage === S.onboardingScheduled ? mv("onboarding_no_show", S.onboardingNoShow, `missed onboarding ${date}`) : [];
  }
  if (date >= today && OPEN_SALES_STAGES.has(stage) && stage !== S.onboardingScheduled && stage !== S.onboardingCompleted) {
    return mv("onboarding_booked", S.onboardingScheduled, `onboarding booked for ${date}`);
  }
  return [];
}

export function planFirm(f: MoveFirm, now: Date): StageMove[] {
  const out: StageMove[] = [];
  const today = now.toISOString().slice(0, 10);

  // ---- Closed Won: the firm has paid. At most one deal per firm, and only one
  // that already existed then; a later deal is a re-engagement or a duplicate.
  let wonDealId: string | null = null;
  if (f.paid && !f.sales.some((d) => d.stage === S.closedWon)) {
    const paidMs = f.paid.since ? Date.parse(f.paid.since) : now.getTime();
    const d = f.sales
      .filter((x) => OPEN_SALES_STAGES.has(x.stage ?? "") && (!x.createdAt || Date.parse(x.createdAt) <= paidMs + DAY))
      .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))[0];
    if (d) {
      wonDealId = d.id;
      out.push({
        key: `deal:${d.id}:paid`, subject: d.id, pipeline: "sales", dealId: d.id, companyId: f.id,
        name: d.name, from: d.stage, to: S.closedWon, why: f.paid.why, factAt: f.paid.since,
        closeDate: f.paid.since ?? now.toISOString(),
      });
    }
  }
  for (const d of f.sales) if (d.id !== wonDealId) out.push(...planOnboarding(d, today));

  // ---- Customer Success ----
  const cs = (fact: string, to: string, why: string, factAt: string | null = null): StageMove => ({
    key: `firm:${f.id}:${fact}`, subject: f.id, pipeline: "cs", dealId: f.cs?.id ?? null,
    companyId: f.id, name: f.name, from: f.cs?.stage ?? null, to, why, factAt,
  });
  if (!f.cs) {
    const start = csStartStage(f, now);
    if (start) out.push(cs("cs_open", start.stage, start.why));
    return out;
  }
  const stage = f.cs.stage ?? "";
  if (CS_CLOSED.has(stage)) return out;
  if (f.cancelledAt && !f.paid?.livePlan) {
    out.push(cs(`cs_cancelled:${day(f.cancelledAt)}`, CS.cancelledOrPaused, `plan cancelled ${day(f.cancelledAt)}`, f.cancelledAt));
    return out;
  }
  if (f.pausedSubId) {
    out.push(cs(`cs_paused:${f.pausedSubId}`, CS.cancelledOrPaused, "Stripe plan paused"));
    return out;
  }
  if (f.firstCaseAt && CS_BEFORE_CASE.has(stage)) {
    out.push(cs("cs_first_case", CS.firstCaseSubmitted, `first case ${day(f.firstCaseAt)}`, f.firstCaseAt));
    return out;
  }
  const bySession = (fact: string, s: CsSession, to: string, why: string, factAt: string | null) =>
    out.push(cs(`${fact}:${s.type}:${s.start.slice(0, 16)}`, to, why, factAt));
  const firsts = f.sessions.filter((s) => isFirstSession(s.type));
  const first = currentSession(firsts);
  const trainings = f.sessions.filter((s) => isTraining(s.type) && s.status !== "missed");
  const training = currentSession(trainings), trained = lastHeld(trainings);
  const review = lastHeld(f.sessions.filter((s) => s.type === "review"));

  if (f.firstCaseAt && review && (stage === CS.firstCaseSubmitted || stage === CS.activated)) {
    bySession("cs_review_held", review, CS.activeAccount, `account review held ${day(review.start)}`, review.end);
    return out;
  }
  if (f.firstCaseAt && trained && training?.status !== "upcoming" && (stage === CS.firstCaseSubmitted || stage === CS.teamOnboarding)) {
    const factAt = Date.parse(f.firstCaseAt) > Date.parse(trained.end) ? f.firstCaseAt : trained.end;
    bySession("cs_trained", trained, CS.activated, `${sessionName(trained)} held ${day(trained.start)} and first case in`, factAt);
    return out;
  }
  if (training && first?.status !== "upcoming" && (CS_BEFORE_CASE.has(stage) || stage === CS.firstCaseSubmitted)) {
    bySession("cs_training_booked", training, CS.teamOnboarding, `${sessionName(training)} booked for ${day(training.start)}`, training.bookedAt);
    return out;
  }
  if (f.firstCaseAt) return out;
  if (first && first.status !== "unconfirmed") {
    const waiting = CS_APPOINTMENT.has(stage) || stage === CS.onboardingNoShow;
    if (first.status === "held") {
      if (waiting) bySession("cs_session_held", first, CS.firstCasePending, `${sessionName(first)} held ${day(first.start)}`, first.end);
    } else if (first.status === "missed") {
      if (CS_APPOINTMENT.has(stage)) bySession("cs_session_missed", first, CS.onboardingNoShow, `missed ${sessionName(first)} ${day(first.start)}`, first.end);
    } else if (first.status === "upcoming" && stage !== scheduledStage(first) &&
      (waiting || (stage === CS.firstCasePending && !lastHeld(firsts)))) {
      bySession("cs_session_booked", first, scheduledStage(first), `${sessionName(first)} booked for ${day(first.start)}`, first.bookedAt);
    }
    return out;
  }
  // No session, or none with a known result: what the sales deal says.
  const d = onboardingDeal(f.sales), date = day(d?.onboardingDate ?? null);
  if (!d || !date) return out;
  if (d.onboardingOutcome === "no_show") {
    if (CS_APPOINTMENT.has(stage)) out.push(cs(`cs_onboarding_no_show:${date}`, CS.onboardingNoShow, `missed onboarding ${date}`, `${date}T23:59:59Z`));
  } else if (d.onboardingOutcome === "attended") {
    if (CS_APPOINTMENT.has(stage) || stage === CS.onboardingNoShow) out.push(cs(`cs_onboarding_attended:${date}`, CS.firstCasePending, `onboarding held ${date}`, `${date}T${stage === CS.onboardingNoShow ? "00:00:00" : "23:59:59"}Z`));
  } else if (date >= today && stage === CS.onboardingNoShow) {
    out.push(cs(`cs_onboarding_booked:${date}`, CS.attorneyOnboardingScheduled, `onboarding re-booked for ${date}`));
  }
  return out;
}
