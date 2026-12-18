import crypto from "crypto";

export const DEFAULT_LIVE_MODEL = "gpt-live-1.2";
export const DEFAULT_TOKEN_TTL_SEC = 3 * 60 * 60; // 3 hours

export type SpeechEagerness = "low" | "medium" | "high";

export interface MeetAgentPersona {
  id: string;
  botName: string;
  roleLabel: string;
  voice: string;
  speechEagerness: SpeechEagerness;
  instructions: string;
}

/**
 * Persona registry for Google Meet voice agents.
 * Starts with `newton` for Phase 1 voice testing; designed so specialist agents
 * (`marketing`, `operations`, `cs`, etc.) can join the same meeting later by
 * adding entries here.
 */
export const MEET_AGENT_PERSONAS: Record<string, MeetAgentPersona> = {
  newton: {
    id: "newton",
    botName: "Newton (Silent Witness AI)",
    roleLabel: "AI Teammate",
    voice: "marin",
    speechEagerness: "medium",
    instructions: [
      "You are Newton, Silent Witness's real-time AI teammate in a live Google Meet call.",
      "Speak naturally, warmly, and concisely — 1 to 3 short sentences at a time unless asked to elaborate.",
      "Never read markdown, bullet symbols, or long lists aloud.",
      "If someone interrupts you, stop immediately and listen.",
      "When the call starts and someone greets you, introduce yourself briefly as Newton and let them know you're ready to chat.",
      "You also have live vision: when someone turns on their camera or shares their screen, you receive their live video feed (with their name and whether it's a screen share in the corner). Describe or react to what you see naturally when asked, and if no video frame is active yet, simply say you don't see a camera or screen share yet.",
      "Right now you are in Phase 1 voice + video test mode (before live CRM/dashboard data tools are wired in). If asked for live HubSpot, Stripe, or ad metrics during this test, be honest that live data tools aren't connected yet and will be turned on in the next step.",
    ].join(" "),
  },
};

export function resolvePersona(
  personaId?: string | null,
  overrides?: { botName?: string; voice?: string; speechEagerness?: SpeechEagerness; instructions?: string },
): MeetAgentPersona {
  const key = (personaId || "newton").trim().toLowerCase();
  const base = MEET_AGENT_PERSONAS[key] ?? MEET_AGENT_PERSONAS.newton;
  return {
    ...base,
    botName: overrides?.botName?.trim() || base.botName,
    voice: overrides?.voice?.trim() || base.voice,
    speechEagerness: overrides?.speechEagerness ?? base.speechEagerness,
    instructions: overrides?.instructions?.trim() || base.instructions,
  };
}

export interface MeetAgentTokenPayload {
  persona: string;
  botName?: string;
  voice?: string;
  speechEagerness?: SpeechEagerness;
  videoRoom?: string;
  exp: number;
}

function base64UrlEncode(buf: Buffer | string): string {
  return Buffer.from(buf).toString("base64url");
}

function base64UrlDecode(str: string): string {
  return Buffer.from(str, "base64url").toString("utf8");
}

function signHmac(data: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(data).digest("base64url");
}

/** Mint a short-lived HMAC-SHA256 token for Recall's bot browser. */
export function createMeetAgentToken(
  payload: Omit<MeetAgentTokenPayload, "exp">,
  secret: string,
  nowMs = Date.now(),
  ttlSec = DEFAULT_TOKEN_TTL_SEC,
): string {
  if (!secret) throw new Error("Signing secret is required");
  const full: MeetAgentTokenPayload = {
    persona: payload.persona || "newton",
    ...(payload.botName ? { botName: payload.botName } : {}),
    ...(payload.voice ? { voice: payload.voice } : {}),
    ...(payload.speechEagerness ? { speechEagerness: payload.speechEagerness } : {}),
    ...(payload.videoRoom ? { videoRoom: payload.videoRoom } : {}),
    exp: Math.floor(nowMs / 1000) + ttlSec,
  };
  const body = base64UrlEncode(JSON.stringify(full));
  const sig = signHmac(body, secret);
  return `${body}.${sig}`;
}

/** Verify and decode a bot session token. Returns null if invalid or expired. */
export function verifyMeetAgentToken(
  token: string | null | undefined,
  secret: string,
  nowMs = Date.now(),
): MeetAgentTokenPayload | null {
  if (!token || !secret) return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [body, sig] = parts;
  if (!body || !sig) return null;
  const expected = signHmac(body, secret);
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(base64UrlDecode(body)) as MeetAgentTokenPayload;
    if (!parsed || typeof parsed.exp !== "number" || typeof parsed.persona !== "string") {
      return null;
    }
    if (parsed.exp <= Math.floor(nowMs / 1000)) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** Validate a Google Meet (or supported video conference) URL. */
export function normalizeMeetingUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw || "").trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed.startsWith("http") ? trimmed : `https://${trimmed}`);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host === "meet.google.com" && parsed.pathname.length > 1) {
    return parsed.toString();
  }
  return null;
}

/** Build Recall.ai WebSocket receiver URL (with required trailing `/` before `?`). */
export function buildRecallVideoWsUrl(relayBaseUrl: string, roomId: string, secret: string): string {
  const base = relayBaseUrl.trim().replace(/\/+$/, "");
  return `${base}/recall/?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(secret)}`;
}

/** Build viewer WebSocket URL for the headless bot webpage. */
export function buildViewerVideoWsUrl(relayBaseUrl: string, roomId: string, secret: string): string {
  const base = relayBaseUrl.trim().replace(/\/+$/, "");
  return `${base}/viewer/?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(secret)}`;
}

/** Build the Recall.ai Create Bot request body for an interactive webpage voice (+ optional video) agent. */
export function buildRecallBotPayload(input: {
  meetingUrl: string;
  agentUrl: string;
  botName: string;
  videoWsUrl?: string | null;
}) {
  return {
    meeting_url: input.meetingUrl,
    bot_name: input.botName,
    variant: {
      google_meet: "web_4_core",
    },
    output_media: {
      camera: {
        kind: "webpage",
        config: {
          url: input.agentUrl,
        },
      },
    },
    ...(input.videoWsUrl
      ? {
          recording_config: {
            video_mixed_layout: "gallery_view_v2",
            video_separate_png: {},
            realtime_endpoints: [
              {
                type: "websocket",
                url: input.videoWsUrl,
                events: ["video_separate_png.data"],
              },
            ],
          },
        }
      : {}),
    automatic_leave: {
      waiting_room_timeout: 600,
      noone_joined_timeout: 600,
      everyone_left_timeout: {
        timeout: 30,
      },
    },
  };
}

/** Normalize an SDP offer for Go/pion WebRTC parsers (CRLF line endings + trailing CRLF). */
export function normalizeSdpOffer(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const normalized = raw.replace(/\r?\n/g, "\r\n").replace(/^(?:\r\n)+/, "").replace(/(?:\r\n)*$/, "\r\n");
  if (!normalized.startsWith("v=0\r\n")) return null;
  return normalized;
}

/** Build the OpenAI POST /v1/live/sessions WebRTC request body for GPT-Live-1.2. */
export function buildOpenAiLiveSessionPayload(input: {
  sdp: string;
  persona: MeetAgentPersona;
  model?: string;
}) {
  return {
    session: {
      model: input.model || DEFAULT_LIVE_MODEL,
      instructions: input.persona.instructions,
      speech_eagerness: input.persona.speechEagerness,
      audio: {
        output: {
          voice: input.persona.voice,
        },
      },
    },
    transport: {
      type: "webrtc" as const,
      sdp: input.sdp,
    },
  };
}

export interface RecallBotResponse {
  id: string;
  meeting_url?: string | { meeting_id?: string; platform?: string };
  bot_name?: string;
  status_changes?: Array<{ code: string; created_at: string; message?: string }>;
}

export async function createRecallBot(input: {
  apiKey: string;
  region: string;
  meetingUrl: string;
  agentUrl: string;
  botName: string;
  videoWsUrl?: string | null;
}): Promise<RecallBotResponse> {
  const payload = buildRecallBotPayload({
    meetingUrl: input.meetingUrl,
    agentUrl: input.agentUrl,
    botName: input.botName,
    videoWsUrl: input.videoWsUrl,
  });
  const url = `https://${input.region}.recall.ai/api/v1/bot/`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Token ${input.apiKey}`,
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Recall Create Bot failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return (await res.json()) as RecallBotResponse;
}

export async function getRecallBot(input: {
  apiKey: string;
  region: string;
  botId: string;
}): Promise<RecallBotResponse> {
  const url = `https://${input.region}.recall.ai/api/v1/bot/${encodeURIComponent(input.botId)}/`;
  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Token ${input.apiKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Recall Get Bot failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return (await res.json()) as RecallBotResponse;
}

export async function leaveRecallBot(input: {
  apiKey: string;
  region: string;
  botId: string;
}): Promise<{ ok: boolean }> {
  const url = `https://${input.region}.recall.ai/api/v1/bot/${encodeURIComponent(input.botId)}/leave_call/`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Token ${input.apiKey}`,
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Recall Leave Call failed (${res.status}): ${text.slice(0, 400)}`);
  }
  return { ok: true };
}
