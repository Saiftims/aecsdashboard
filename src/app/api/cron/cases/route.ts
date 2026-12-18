import { NextRequest } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { enrichMissingCsStaffCounts } from "@/lib/sync/enrich-cs-staff";
import { runSync, syncResponse } from "@/lib/sync/run";

export const maxDuration = 300;

/** Hourly (at :05): case pull + rollups + lifecycle automation + HubSpot
 * write-back. Also opportunistically researches missing total-staff headcount
 * for up to 3 newly added CS firms via Claude web search. */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const result = await runSync(["cases", "rollup"]);
  try {
    await enrichMissingCsStaffCounts(3);
  } catch {
    // non-fatal best-effort enrichment
  }
  return syncResponse(result);
}
