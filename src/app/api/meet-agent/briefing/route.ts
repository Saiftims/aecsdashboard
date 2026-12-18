import { NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import { verifyMeetAgentToken } from "@/lib/meet-agent";
import { buildLiveMeetBriefingChunks } from "@/lib/meet-briefing";

export const maxDuration = 30;

/**
 * Returns compact live GTM pulse chunks injected into `gpt-live-1.2` right after
 * `session.started` via `session.thinking.append`, so common executive questions
 * (demos this week/MTD, revenue, MRR, cases, CS health, Meta ads) answer in <0.5s.
 */
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const payload = verifyMeetAgentToken(token, env.cronSecret());
  if (!payload) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  try {
    const briefing = await buildLiveMeetBriefingChunks();
    return NextResponse.json({ ok: true, ...briefing });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ ok: false, error: message, chunks: [] }, { status: 502 });
  }
}
