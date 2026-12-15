import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { runCallPrep } from "@/lib/sync/call-prep";
import { alertOnEdge, syncResponse } from "@/lib/sync/run";
import { supabaseService } from "@/lib/supabase/server";

export const maxDuration = 300;

/** Daily Call Preparation Slack bot.
 *
 * Scheduled at `30 14,15 * * 1-5` (UTC) in `vercel.json` so it fires strictly
 * at 7:30 AM America/Los_Angeles on weekdays across both PST and PDT, at most
 * once per PT day (idempotency stored in `settings.call_prep_last_sent_day`).
 *
 * On-demand query params (with `Authorization: Bearer <CRON_SECRET>`):
 *   - `?dryRun=1`       build & return full briefings + Slack preview without posting
 *   - `?force=1`        send immediately regardless of 7 AM PT window / already-sent
 *   - `?date=YYYY-MM-DD` run for a specific Pacific date
 *   - `?channelOnly=1`  skip rep DMs
 *   - `?dmOnly=1`       skip combined channel digest */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const sp = req.nextUrl.searchParams;
  const dryRun = sp.get("dryRun") === "1";
  const force = sp.get("force") === "1";
  const date = sp.get("date") ?? undefined;
  const channelOnly = sp.get("channelOnly") === "1";
  const dmOnly = sp.get("dmOnly") === "1";

  if (dryRun) {
    try {
      const result = await runCallPrep({ date, dryRun: true, force: true, channelOnly, dmOnly });
      return NextResponse.json({ ok: true, result });
    } catch (e) {
      return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  }

  const sb = supabaseService();
  let runId: number | null = null;
  try {
    const result = await runCallPrep({ date, dryRun: false, force, channelOnly, dmOnly });
    // Skipped DST-offset hour or already-sent check: return 200 without cluttering sync_runs.
    if (result.skipped) {
      return NextResponse.json({ ok: true, skipped: result.skipped, day: result.day });
    }
    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "call_prep",
        status: "ok",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        stats: {
          day: result.day,
          scheduled: result.scheduled,
          briefed: result.briefed,
          fallbacks: result.fallbacks,
          dmsSent: result.delivery.dms.filter((d) => d.sent).length,
          channelSent: result.delivery.channel.sent,
        },
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "call_prep", runId, "ok");
    return NextResponse.json({ ok: true, result });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "call_prep",
        status: "error",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        error,
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "call_prep", runId, "error", error);
    return syncResponse({ call_prep: { ok: false, error } });
  }
}
