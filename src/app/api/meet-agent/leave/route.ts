import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized, env } from "@/lib/env";
import { leaveRecallBot } from "@/lib/meet-agent";

export const maxDuration = 30;

/** Remove a Recall.ai voice bot from a Google Meet call. */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const recallKey = env.recallApiKey();
  if (!recallKey) {
    return NextResponse.json({ error: "RECALL_API_KEY is not configured" }, { status: 500 });
  }

  let body: { botId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const botId = (body.botId || "").trim();
  if (!botId) {
    return NextResponse.json({ error: "botId is required" }, { status: 400 });
  }

  try {
    await leaveRecallBot({
      apiKey: recallKey,
      region: env.recallRegion(),
      botId,
    });
    return NextResponse.json({ ok: true, botId });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
