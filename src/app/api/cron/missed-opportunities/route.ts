import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { runDailyMissedOpportunitiesDm } from "@/lib/sync/missed-opportunities";
import { alertOnEdge, syncResponse } from "@/lib/sync/run";
import { supabaseService } from "@/lib/supabase/server";

export const maxDuration = 300;

/** Daily 7:00 AM PT Missed Opportunities Slack DM to Alex & Chris.
 *
 * Scheduled at `0 14,15 * * *` (UTC) in `vercel.json` so it fires strictly
 * at 7:00 AM America/Los_Angeles daily across both PST and PDT, at most once
 * per PT day (idempotency stored in `settings.missed_opps_last_sent_day`).
 *
 * On-demand query params (with `Authorization: Bearer <CRON_SECRET>`):
 *   - `?dryRun=1`                         build & return preview without DMing
 *   - `?force=1`                          send immediately regardless of 7 AM window
 *   - `?recipients=alex@...,chris@...`    override recipient email list */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const sp = req.nextUrl.searchParams;
  const dryRun = sp.get("dryRun") === "1";
  const force = sp.get("force") === "1";
  const rawRecip = (sp.get("recipients") ?? "").trim();
  const recipients = rawRecip ? rawRecip.split(",").map((s) => s.trim()).filter(Boolean) : undefined;

  if (dryRun) {
    try {
      const result = await runDailyMissedOpportunitiesDm({ dryRun: true, force: true, recipients });
      return NextResponse.json({ ok: true, result });
    } catch (e) {
      return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  }

  const sb = supabaseService();
  let runId: number | null = null;
  try {
    const result = await runDailyMissedOpportunitiesDm({ dryRun: false, force, recipients });
    if (result.skipped) {
      return NextResponse.json({ ok: true, skipped: result.skipped, day: result.day });
    }
    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "missed_opportunities",
        status: "ok",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        stats: {
          day: result.day,
          totalTeamFlagged: result.totalTeamFlagged,
          counts: result.counts,
          dmsSent: result.delivery.dms.filter((d) => d.sent).length,
        },
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "missed_opportunities", runId, "ok");
    return NextResponse.json({ ok: true, result });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "missed_opportunities",
        status: "error",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        error,
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "missed_opportunities", runId, "error", error);
    return syncResponse({ missed_opportunities: { ok: false, error } });
  }
}
