import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { runSync, syncResponse } from "@/lib/sync/run";
import { syncStageMoves } from "@/lib/sync/stage-moves";

export const maxDuration = 300;

/** Every 15 min: onboarding, payment, first case and cancellation move deals.
 * `?dryRun=1` lists what is due, `?baseline=1` records what already holds,
 * `?csBackfill=1` opens CS deals for existing customers (`&dryRun=1` first). */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const q = req.nextUrl.searchParams;
  const dryRun = q.get("dryRun") === "1", baseline = q.get("baseline") === "1", csBackfill = q.get("csBackfill") === "1";
  if (dryRun || baseline || csBackfill) return NextResponse.json(await syncStageMoves({ dryRun, baseline, csBackfill }));
  return syncResponse(await runSync(["stage_moves"]));
}
