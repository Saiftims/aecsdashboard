import { NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import {
  DEFAULT_MEET_ASKER_EMAIL,
  sanitizeCommentaryForSpeech,
  verifyMeetAgentToken,
  type TranscriptTurn,
} from "@/lib/meet-agent";
import { runVoiceAssistant } from "@/lib/slack/assistant";

export const maxDuration = 120;

/**
 * Client-delegation backend for OpenAI `gpt-live-1.2` in Google Meet.
 * Gives Newton live read-only access to all 10 Silent Witness GTM data sources
 * (GTM Dashboard metrics, CS portfolio, HubSpot CRM, Read.ai transcripts, Quo
 * calls/SMS, Stripe plans, PostHog cases, Calendly call prep, missed
 * opportunities, Mercury finance for executives, and live web search).
 */
export async function POST(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const payload = verifyMeetAgentToken(token, env.cronSecret());
  if (!payload) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  let body: {
    delegationId?: string;
    question?: string;
    history?: TranscriptTurn[];
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const question = typeof body.question === "string" ? body.question.trim() : "";
  if (!question) {
    return NextResponse.json({ error: "question is required" }, { status: 400 });
  }

  const history = Array.isArray(body.history)
    ? body.history
        .filter(
          (m): m is TranscriptTurn =>
            Boolean(m) &&
            (m.role === "user" || m.role === "assistant") &&
            typeof m.content === "string" &&
            m.content.trim().length > 0,
        )
        .slice(-10)
    : [];

  try {
    const result = await runVoiceAssistant({
      question,
      history,
      askerName: "Meeting Participant",
      askerEmail: payload.askerEmail || DEFAULT_MEET_ASKER_EMAIL,
      videoRoom: payload.videoRoom ?? null,
    });

    const { commentary, background } = sanitizeCommentaryForSpeech(result.reply);
    return NextResponse.json({
      ok: true,
      delegationId: body.delegationId ?? null,
      commentary,
      background,
      toolsUsed: result.toolsUsed,
      rounds: result.rounds,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json(
      {
        ok: false,
        error: message,
        commentary:
          "I ran into a quick error pulling that live data from the dashboard — could you ask again in a second?",
      },
      { status: 502 },
    );
  }
}
