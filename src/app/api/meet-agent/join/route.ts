import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized, env } from "@/lib/env";
import {
  DEFAULT_MEET_ASKER_EMAIL,
  buildRecallVideoWsUrl,
  createMeetAgentToken,
  createRecallBot,
  getRecallBot,
  normalizeMeetingUrl,
  resolvePersona,
  type RecallGoogleMeetVariant,
  type SpeechEagerness,
} from "@/lib/meet-agent";

export const maxDuration = 60;

/**
 * Dispatch a GPT-Live-1.2 voice agent into a Google Meet call via Recall.ai.
 * Authenticated with `Authorization: Bearer <CRON_SECRET>`.
 */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const recallKey = env.recallApiKey();
  const openaiKey = env.openaiApiKey();
  const signingSecret = env.cronSecret();
  if (!recallKey) {
    return NextResponse.json({ error: "RECALL_API_KEY is not configured" }, { status: 500 });
  }
  if (!openaiKey) {
    return NextResponse.json({ error: "OPENAI_API_KEY is not configured" }, { status: 500 });
  }
  if (!signingSecret) {
    return NextResponse.json({ error: "CRON_SECRET is not configured" }, { status: 500 });
  }

  let body: {
    meetingUrl?: string;
    persona?: string;
    botName?: string;
    voice?: string;
    speechEagerness?: SpeechEagerness;
    video?: boolean;
    askerEmail?: string;
    variant?: RecallGoogleMeetVariant;
  };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const meetingUrl = normalizeMeetingUrl(body.meetingUrl);
  if (!meetingUrl) {
    return NextResponse.json(
      { error: "Provide a valid https://meet.google.com/... meetingUrl" },
      { status: 400 },
    );
  }

  const persona = resolvePersona(body.persona, {
    botName: body.botName,
    voice: body.voice,
    speechEagerness: body.speechEagerness,
  });

  const relayUrl = env.meetVideoRelayUrl();
  const relaySecret = env.meetVideoRelaySecret();
  const videoEnabled = body.video !== false && Boolean(relayUrl && relaySecret);
  const videoRoom = videoEnabled ? crypto.randomBytes(12).toString("hex") : undefined;
  const videoWsUrl =
    videoEnabled && videoRoom ? buildRecallVideoWsUrl(relayUrl, videoRoom, relaySecret) : null;
  const askerEmail = body.askerEmail?.trim() || DEFAULT_MEET_ASKER_EMAIL;
  const variant: RecallGoogleMeetVariant = body.variant === "web_gpu" ? "web_gpu" : "web_4_core";

  const token = createMeetAgentToken(
    {
      persona: persona.id,
      botName: persona.botName,
      voice: persona.voice,
      speechEagerness: persona.speechEagerness,
      videoRoom,
      askerEmail,
    },
    signingSecret,
  );

  const baseUrl = env.appBaseUrl().replace(/\/+$/, "");
  const agentUrl = `${baseUrl}/meet-agent?token=${encodeURIComponent(token)}`;

  try {
    const bot = await createRecallBot({
      apiKey: recallKey,
      region: env.recallRegion(),
      meetingUrl,
      agentUrl,
      botName: persona.botName,
      videoWsUrl,
      variant,
    });
    const latestStatus = bot.status_changes?.[bot.status_changes.length - 1]?.code ?? "joining";
    return NextResponse.json({
      botId: bot.id,
      botName: persona.botName,
      persona: persona.id,
      voice: persona.voice,
      variant,
      videoEnabled,
      status: latestStatus,
      meetingUrl,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}

/** Check Recall.ai bot status (`GET /api/meet-agent/join?botId=...`). */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;

  const recallKey = env.recallApiKey();
  if (!recallKey) {
    return NextResponse.json({ error: "RECALL_API_KEY is not configured" }, { status: 500 });
  }
  const botId = req.nextUrl.searchParams.get("botId")?.trim();
  if (!botId) {
    return NextResponse.json({ error: "botId query param is required" }, { status: 400 });
  }
  try {
    const bot = await getRecallBot({
      apiKey: recallKey,
      region: env.recallRegion(),
      botId,
    });
    return NextResponse.json({
      botId: bot.id,
      botName: bot.bot_name,
      statusChanges: bot.status_changes ?? [],
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
