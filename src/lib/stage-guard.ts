/** May an automatic process move this deal? (owner, 2026-12-26: "if team
 * manually moves something the agent does not override it")
 *
 * Pure. `hubspot/stage-history.ts` reads the facts. A person's move wins over
 * any fact older than it; a NEWER fact (a demo missed after the rep parked the
 * deal in Connected) may still move it.
 */

export interface StageEntry {
  stage: string;
  /** ISO time the deal entered the stage. */
  at: string;
  /** HubSpot's `sourceType`: CRM_UI, MOBILE_IOS, INTEGRATION, MERGE_OBJECTS ... */
  source: string | null;
  /** Set by HubSpot only when a signed-in person made the change. */
  userId: string | null;
}

/** A stage move someone made on our dashboard. HubSpot records it under the
 * app's token with no user, so `audit_log` is what says a person did it. */
export interface DashboardMove { stage: string; at: string }

export type StageVerdict = "ok" | "hand" | "stale" | "unreadable";

const DASHBOARD_MATCH_MS = 2 * 60_000;

export function movedByPerson(e: StageEntry, dashboard: DashboardMove[] = []): boolean {
  if (e.userId) return true;
  // Someone merged two deals and kept this one's stage.
  if (e.source === "MERGE_OBJECTS") return true;
  return dashboard.some((m) => m.stage === e.stage && Math.abs(Date.parse(m.at) - Date.parse(e.at)) <= DASHBOARD_MATCH_MS);
}

export function judgeStageMove(i: {
  history: StageEntry[];
  dashboard?: DashboardMove[];
  /** The stage the caller planned from (our cache can be minutes behind). */
  expected: string | null;
  /** When the fact behind the move happened. null = unknown, or a move no fact
   * justifies over a person: any stage a person set is then left alone. */
  factAt: Date | string | null;
}): StageVerdict {
  const h = [...i.history].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const current = h[h.length - 1];
  if (!current) return "unreadable";
  if (current.stage !== i.expected) return "stale";
  const fact = i.factAt === null ? NaN : new Date(i.factAt).getTime();
  // The latest hand move counts even if another app has moved the deal since.
  const hand = h.filter((e) => movedByPerson(e, i.dashboard)).pop();
  // Same stage, not same entry: an app may have moved it away and put it back.
  if (Number.isNaN(fact)) return hand?.stage === current.stage ? "hand" : "ok";
  return hand && Date.parse(hand.at) >= fact ? "hand" : "ok";
}
