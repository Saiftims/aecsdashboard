import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { runOneHourCallReminders } from "@/lib/sync/call-prep";
import { alertOnEdge, syncResponse } from "@/lib/sync/run";
import { supabaseService } from "@/lib/supabase/server";

export const maxDuration = 300;

/** 1-hour-before-call Slack DM reminder cron.
 *
 * Scheduled every 5 minutes (`*\/5 * * * *`) in `vercel.json`. Checks active
 * Calendly bookings and HubSpot scheduled meetings starting in 15–70 minutes
 * (so normal bookings receive their prep DM ~1 hour before start, and late
 * same-day bookings are still caught). Idempotent per `(callSlot, repEmail)`
 * in `settings.call_prep_reminded_calls`.
 *
 * Quiet ticks with 0 due calls fast-exit without writing `sync_runs`.
 *
 * On-demand query params (with `Authorization: Bearer <CRON_SECRET>`):
 *   - `?dryRun=1`           compute and return due reminders without sending DMs
 *   - `?force=1`            ignore already-reminded keys
 *   - `?windowMin=N`        override lower bound in minutes (default 15)
 *   - `?windowMax=N`        override upper bound in minutes (default 70) */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const sp = req.nextUrl.searchParams;
  const dryRun = sp.get("dryRun") === "1";
  const force = sp.get("force") === "1";
  const windowMin = sp.get("windowMin") ? Number(sp.get("windowMin")) : undefined;
  const windowMax = sp.get("windowMax") ? Number(sp.get("windowMax")) : undefined;

  if (dryRun) {
    try {
      const result = await runOneHourCallReminders({
        dryRun: true,
        force,
        ...(Number.isFinite(windowMin) ? { windowMin } : {}),
        ...(Number.isFinite(windowMax) ? { windowMax } : {}),
      });
      return NextResponse.json({ ok: true, result });
    } catch (e) {
      return NextResponse.json({ ok: false, error: e instanceof Error ? e.message : String(e) }, { status: 500 });
    }
  }

  const sb = supabaseService();
  let runId: number | null = null;
  try {
    const result = await runOneHourCallReminders({
      dryRun: false,
      force,
      ...(Number.isFinite(windowMin) ? { windowMin } : {}),
      ...(Number.isFinite(windowMax) ? { windowMax } : {}),
    });

    // Quiet 5-minute tick with no reminders due: skip writing sync_runs noise.
    if (result.dueCalls === 0) {
      return NextResponse.json({ ok: true, result });
    }

    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "call_prep_reminders",
        status: "ok",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        stats: {
          checkedCalls: result.checkedCalls,
          dueCalls: result.dueCalls,
          briefed: result.briefed,
          fallbacks: result.fallbacks,
          sent: result.sent,
        },
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "call_prep_reminders", runId, "ok");
    return NextResponse.json({ ok: true, result });
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e);
    const { data } = await sb
      .from("sync_runs")
      .insert({
        kind: "call_prep_reminders",
        status: "error",
        started_at: new Date().toISOString(),
        finished_at: new Date().toISOString(),
        error,
      })
      .select("id")
      .single();
    runId = (data?.id as number | undefined) ?? null;
    await alertOnEdge(sb, "call_prep_reminders", runId, "error", error);
    return syncResponse({ call_prep_reminders: { ok: false, error } });
  }
}
