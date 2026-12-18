import { NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import {
  buildOpenAiLiveSessionPayload,
  normalizeSdpOffer,
  resolvePersona,
  verifyMeetAgentToken,
} from "@/lib/meet-agent";

export const maxDuration = 30;

/**
 * WebRTC SDP handshake proxy for OpenAI GPT-Live-1.2 (`POST /v1/live/sessions`).
 * Authenticated via the short-lived HMAC token issued to the Recall bot webpage.
 * Keeps `OPENAI_API_KEY` strictly on the server.
 */
export async function POST(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  const payload = verifyMeetAgentToken(token, env.cronSecret());
  if (!payload) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const openaiKey = env.openaiApiKey();
  if (!openaiKey) {
    return NextResponse.json({ error: "OPENAI_API_KEY is not configured" }, { status: 500 });
  }

  let body: { sdp?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const sdp = normalizeSdpOffer(body.sdp);
  if (!sdp) {
    return NextResponse.json({ error: "Valid WebRTC SDP offer is required" }, { status: 400 });
  }

  const persona = resolvePersona(payload.persona, {
    botName: payload.botName,
    voice: payload.voice,
    speechEagerness: payload.speechEagerness,
  });

  const liveRequest = buildOpenAiLiveSessionPayload({ sdp, persona });

  const res = await fetch("https://api.openai.com/v1/live/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${openaiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(liveRequest),
  });

  const text = await res.text();
  if (!res.ok) {
    return NextResponse.json(
      { error: `OpenAI Live API error (${res.status}): ${text.slice(0, 500)}` },
      { status: 502 },
    );
  }

  try {
    const parsed = JSON.parse(text) as {
      session?: { id?: string };
      transport?: { type?: string; sdp?: string };
    };
    return NextResponse.json({
      sessionId: parsed.session?.id ?? null,
      sdp: parsed.transport?.sdp ?? null,
    });
  } catch {
    return NextResponse.json({ error: "Unexpected OpenAI Live response" }, { status: 502 });
  }
}
