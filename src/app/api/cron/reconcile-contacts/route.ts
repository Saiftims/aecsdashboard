import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import {
  syncReconcileContacts,
  type SourceGroup,
} from "@/lib/sync/reconcile-contacts";
import { runSync, syncResponse } from "@/lib/sync/run";

export const maxDuration = 300;

const VALID_SOURCES = new Set<SourceGroup>([
  "readai", "calendly", "quo", "meta", "stripe", "posthog", "hs_email", "hs_note",
]);

/** Hourly cron (and on-demand backfill): scan every source our org uses and
 * add any missing email, phone number, or contact to HubSpot. Never deletes.
 *
 * Routine Vercel cron calls GET with no params -> runs through `runSync` so
 * `sync_runs` records the heartbeat, `/health` monitors it, and Slack alerts
 * only after two consecutive failures.
 *
 * Optional query params for manual runs:
 *   ?dryRun=1              plan only, write nothing
 *   ?full=1                deep history scan across all sources
 *   ?limit=N               max HubSpot writes this invocation (default 150 / 400)
 *   ?sources=stripe,readai restrict to a subset of source groups */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const p = req.nextUrl.searchParams;
  const dryRun = p.get("dryRun") === "1";
  const full = p.get("full") === "1";
  const limitParam = Number(p.get("limit") ?? "");
  const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(1000, Math.floor(limitParam)) : undefined;
  const sourcesParam = (p.get("sources") ?? "")
    .split(",")
    .map((s) => s.trim() as SourceGroup)
    .filter((s) => VALID_SOURCES.has(s));
  const sources = sourcesParam.length ? sourcesParam : undefined;

  if (dryRun || limit !== undefined || sources !== undefined) {
    const out = await syncReconcileContacts({ dryRun, full, limit, sources });
    return NextResponse.json(out);
  }

  return syncResponse(await runSync([full ? "reconcile_contacts_full" : "reconcile_contacts"]));
}
