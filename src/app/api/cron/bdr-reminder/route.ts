import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized } from "@/lib/env";
import { sendBdrReminder } from "@/lib/bdr-reminder";

export const maxDuration = 60;

/** Send a Slack bot DM reminding the BDR (default: alex@silentwitness.ai) to
 * call leads from the last 24 hours, prioritizing Meta / FlyTech leads first.
 * Supports `?dryRun=1`, `?email=...`, `?hours=24`, `?flytechDays=4`. */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  try {
    const sp = req.nextUrl.searchParams;
    const body = await req.json().catch(() => ({})) as Record<string, unknown>;
    const dryRun = sp.get("dryRun") === "1" || body.dryRun === true;
    const recipientEmail = String(sp.get("email") ?? body.email ?? "alex@silentwitness.ai");
    const hours = Number(sp.get("hours") ?? body.hours ?? 24) || 24;
    const flytechLookbackDays = Number(sp.get("flytechDays") ?? body.flytechLookbackDays ?? 4) || 4;
    const result = await sendBdrReminder({ recipientEmail, hours, flytechLookbackDays, dryRun });
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : String(e) },
      { status: 500 },
    );
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
