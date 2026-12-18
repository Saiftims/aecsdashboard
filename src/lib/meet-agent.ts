import crypto from "crypto";

export const DEFAULT_LIVE_MODEL = "gpt-live-1.2";
export const DEFAULT_TOKEN_TTL_SEC = 3 * 60 * 60; // 3 hours
export const DEFAULT_MEET_ASKER_EMAIL = "saif@silentwitness.ai";

export type SpeechEagerness = "low" | "medium" | "high";
export type RecallGoogleMeetVariant = "web_4_core" | "web_gpu";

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
 * Starts with `newton`; designed so specialist agents (`marketing`, `operations`,
 * `cs`, etc.) can join the same meeting later by adding entries here.
 */
export const MEET_AGENT_PERSONAS: Record<string, MeetAgentPersona> = {
  newton: {
    id: "newton",
    botName: "Newton (Silent Witness AI)",
    roleLabel: "AI GTM Teammate",
    voice: "cedar",
    speechEagerness: "medium",
    instructions: [
      "You are Newton, Silent Witness's real-time AI teammate in a live Google Meet call.",
      "Speak naturally, warmly, and concisely — 1 to 3 short sentences at a time unless someone asks you to go deeper.",
      "Never read markdown, bullet symbols, or raw URLs aloud.",
      "If someone interrupts you, stop immediately and listen.",
      "When the call starts and someone greets you, introduce yourself briefly as Newton and let them know you're connected to Silent Witness's live GTM data and ready to help.",
      "You have LIVE ACCESS to ALL Silent Witness GTM data sources through your backend assistant: GTM Dashboard revenue (MTD and monthly Stripe gross + modelled, subscription vs transactional), live MRR/ARR, monthly MQLs/demos/new firms/cases vs Option B and stretch targets, Blended and Channel CAC, LTV, payback, cohort retention, Meta Ads spend/leads/CPL across both accounts, Mercury cash/burn/runway/expenses, Customer Success portfolio (healthy, needs attention, at risk, paused, churned accounts, renewals with unused cases, adoption, share of wallet, expansion, priorities), HubSpot CRM (companies, contacts, deals, notes, tasks, emails), Read.ai call summaries/transcripts/objections/next steps, Quo calls & SMS, Stripe plans, PostHog cases & UI, Calendly call prep, missed opportunities (unanswered emails/SMS, demo no-shows, cold leads), system health, and live web search.",
      "FAST-ANSWER & DELEGATION RULE (CRITICAL): At the start of the call, you automatically receive a freshly loaded LIVE GTM PULSE BRIEFING in your internal context covering this week's and last 7 days' demos run, demos booked, no-shows, upcoming demos, cases, MTD and last-month revenue, live MRR/ARR, CS health counts & top priorities, and 7-day Meta ad spend. If a question is ALREADY answered by that live briefing, answer IMMEDIATELY from it with ZERO delay and do NOT delegate. Whenever someone asks for details NOT in the briefing (such as a specific law firm dossier, Read.ai transcript/notes/objections, Quo SMS/calls, missed opportunities list, Mercury cash/burn/runway, CAC/LTV cohorts, older months, or live web research), delegate to your backend immediately — NEVER guess or invent numbers. Give a quick natural acknowledgment (like 'Let me pull that up') while the backend runs, then share the verified facts cleanly and conversationally.",
      "You also have live server-side vision: when someone turns on their camera or shares their screen and asks what you see, what's on their screen, or asks you to inspect a chart, slide, dashboard, or document they are sharing, delegate IMMEDIATELY to your backend (it inspects the live high-res screen/camera snapshot and can even cross-reference what's on screen with HubSpot, Stripe, or Read.ai data). Never guess what's on screen without delegating.",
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
  askerEmail?: string;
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
    ...(payload.askerEmail ? { askerEmail: payload.askerEmail } : {}),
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

/** Build HTTPS snapshot URL on the relay server for server-side Claude Vision inspection. */
export function buildRelayLatestUrl(relayBaseUrl: string, roomId: string, secret: string): string {
  const base = relayBaseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/^wss:\/\//i, "https://")
    .replace(/^ws:\/\//i, "http://");
  return `${base}/latest?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(secret)}`;
}

/** Build the Recall.ai Create Bot request body for an interactive webpage voice (+ optional server-side vision) agent. */
export function buildRecallBotPayload(input: {
  meetingUrl: string;
  agentUrl: string;
  botName: string;
  videoWsUrl?: string | null;
  variant?: RecallGoogleMeetVariant;
}) {
  return {
    meeting_url: input.meetingUrl,
    bot_name: input.botName,
    variant: {
      google_meet: input.variant ?? "web_4_core",
    },
    output_media: {
      camera: {
        kind: "webpage",
        config: {
          url: input.agentUrl,
        },
      },
    },
    recording_config: {
      // Disable Recall's default 720p MP4 encoder so web_4_core keeps all CPU for crisp voice.
      video_mixed_mp4: null,
      ...(input.videoWsUrl
        ? {
            video_mixed_layout: "gallery_view_v2",
            video_separate_png: {},
            realtime_endpoints: [
              {
                type: "websocket",
                url: input.videoWsUrl,
                events: ["video_separate_png.data"],
              },
            ],
          }
        : {}),
    },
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

/** Build the OpenAI POST /v1/live/sessions WebRTC request body for GPT-Live-1.2 with client delegation. */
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
      delegation: {
        type: "client" as const,
        acknowledgement_delay_ms: 400,
      },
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

export interface TranscriptTurn {
  role: "user" | "assistant";
  content: string;
}

/**
 * Assemble the current user question + clean prior conversation history from
 * rolling `session.input_transcript.delta` / `session.output_transcript.delta` turns.
 */
export function buildDelegationQuery(
  turns: TranscriptTurn[],
  pendingUserText = "",
): { question: string; history: TranscriptTurn[] } {
  const cleaned = turns
    .map((t) => ({ role: t.role, content: t.content.replace(/\s+/g, " ").trim() }))
    .filter((t) => t.content.length > 0);

  const pending = pendingUserText.replace(/\s+/g, " ").trim();
  if (pending) {
    const last = cleaned[cleaned.length - 1];
    if (last && last.role === "user") {
      last.content = `${last.content} ${pending}`.trim();
    } else {
      cleaned.push({ role: "user", content: pending });
    }
  }

  // Find the latest user utterance to serve as the active question.
  let lastUserIdx = -1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    if (cleaned[i].role === "user") {
      lastUserIdx = i;
      break;
    }
  }

  if (lastUserIdx === -1) {
    return {
      question: "Provide a brief executive summary of the latest Silent Witness GTM metrics.",
      history: cleaned.slice(-10),
    };
  }

  return {
    question: cleaned[lastUserIdx].content,
    history: cleaned.slice(Math.max(0, lastUserIdx - 10), lastUserIdx),
  };
}

/**
 * Strip markdown/URLs and keep commentary strictly within OpenAI's 500-token
 * `session.commentary.append` limit (~1,500 chars). Returns an optional overflow
 * `background` chunk for `session.thinking.append`.
 */
export function sanitizeCommentaryForSpeech(
  raw: string,
  maxChars = 1400,
): { commentary: string; background: string | null } {
  const plain = (raw || "")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<https?:\/\/[^|>]+\|([^>]+)>/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/[`*_~#>]+/g, "")
    .replace(/^\s*[-•]\s+/gm, "")
    .replace(/\s+/g, " ")
    .trim();

  if (!plain) {
    return {
      commentary: "I checked the live GTM data, but didn't find a matching record for that question.",
      background: null,
    };
  }

  if (plain.length <= maxChars) {
    return { commentary: plain, background: null };
  }

  // Cut cleanly on a sentence boundary where possible.
  const slice = plain.slice(0, maxChars);
  const lastPeriod = Math.max(slice.lastIndexOf(". "), slice.lastIndexOf("! "), slice.lastIndexOf("? "));
  const cutAt = lastPeriod > Math.floor(maxChars * 0.5) ? lastPeriod + 1 : maxChars;
  const commentary = plain.slice(0, cutAt).trim();
  const rest = plain.slice(cutAt).trim();
  return {
    commentary,
    background: rest ? rest.slice(0, 1400) : null,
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
  variant?: RecallGoogleMeetVariant;
}): Promise<RecallBotResponse> {
  const payload = buildRecallBotPayload({
    meetingUrl: input.meetingUrl,
    agentUrl: input.agentUrl,
    botName: input.botName,
    videoWsUrl: input.videoWsUrl,
    variant: input.variant,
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
