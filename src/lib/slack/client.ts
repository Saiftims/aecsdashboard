/** Slack Web API + Webhook + Events verification client.
 *
 * Powers both:
 *   1. Daily Call Prep DMs & channel digests (`chat.postMessage`, `conversations.open`,
 *      `users.lookupByEmail`, webhook fallback)
 *   2. The interactive agentic Slack assistant (`verifySlackSignature`,
 *      `conversations.replies`, `users.info`, `reactions.add/remove`, threaded replies). */
import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";

export type SlackBlock = Record<string, unknown>;

export interface SlackMessagePayload {
  text: string;
  blocks?: SlackBlock[];
}

interface SlackApiResponse {
  ok: boolean;
  error?: string;
  user?: {
    id: string;
    real_name?: string;
    name?: string;
    is_bot?: boolean;
    profile?: { email?: string; display_name?: string; real_name?: string };
  };
  channel?: { id: string };
  messages?: {
    ts: string;
    user?: string;
    bot_id?: string;
    text?: string;
    thread_ts?: string;
  }[];
  ts?: string;
}

const MAX_BLOCKS_PER_MSG = 45;
const MAX_TEXT_PER_MSG = 3500;

/** Verify Slack Events API HMAC-SHA256 signature (`v0=<hex>`) with 5-minute
 * replay window. */
export function verifySlackSignature(
  rawBody: string,
  timestampHeader: string | null,
  signatureHeader: string | null,
  signingSecret: string,
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!timestampHeader || !signatureHeader || !signingSecret) return false;
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > 300) return false;
  const base = `v0:${timestampHeader}:${rawBody}`;
  const expected = `v0=${createHmac("sha256", signingSecret).update(base).digest("hex")}`;
  const a = Buffer.from(expected);
  const b = Buffer.from(signatureHeader.trim());
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** Split a large Block Kit array into Slack-safe chunks (<=45 blocks each;
 * Slack's hard API limit is 50). */
export function chunkBlocks(blocks: SlackBlock[], max = MAX_BLOCKS_PER_MSG): SlackBlock[][] {
  if (blocks.length <= max) return [blocks];
  const out: SlackBlock[][] = [];
  for (let i = 0; i < blocks.length; i += max) {
    out.push(blocks.slice(i, i + max));
  }
  return out;
}

/** Split long Slack mrkdwn replies cleanly on paragraph/line boundaries so
 * Slack never truncates a detailed research answer. */
export function chunkSlackText(text: string, max = MAX_TEXT_PER_MSG): string[] {
  const clean = text.trim();
  if (clean.length <= max) return [clean];
  const chunks: string[] = [];
  let rest = clean;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max * 0.4) cut = rest.lastIndexOf("\n", max);
    if (cut < max * 0.4) cut = max;
    chunks.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function slackApi(method: string, body: Record<string, unknown>, isGet = false): Promise<SlackApiResponse> {
  const token = env.slackBotToken();
  if (!token) throw new Error("SLACK_BOT_TOKEN is not set");
  let url = `https://slack.com/api/${method}`;
  const init: RequestInit = {
    method: isGet ? "GET" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      ...(isGet ? {} : { "Content-Type": "application/json; charset=utf-8" }),
    },
    cache: "no-store",
  };
  if (isGet) {
    const qs = new URLSearchParams(Object.entries(body).map(([k, v]) => [k, String(v)]));
    url = `${url}?${qs}`;
  } else {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  if (!res.ok) throw new Error(`Slack ${method} -> HTTP ${res.status}`);
  return (await res.json()) as SlackApiResponse;
}

export async function lookupSlackUserByEmail(email: string): Promise<{ id: string; name: string } | null> {
  const cleanEmail = email.trim().toLowerCase();
  if (!cleanEmail) return null;
  const data = await slackApi("users.lookupByEmail", { email: cleanEmail }, true);
  if (!data.ok || !data.user?.id) {
    if (data.error === "users_not_found") return null;
    throw new Error(`Slack users.lookupByEmail(${cleanEmail}) -> ${data.error ?? "unknown"}`);
  }
  return { id: data.user.id, name: data.user.real_name ?? data.user.name ?? cleanEmail };
}

export async function getSlackUserInfo(userId: string): Promise<{ id: string; name: string; email: string | null } | null> {
  if (!userId) return null;
  try {
    const data = await slackApi("users.info", { user: userId }, true);
    if (!data.ok || !data.user) return null;
    return {
      id: data.user.id,
      name: data.user.profile?.real_name ?? data.user.real_name ?? data.user.name ?? userId,
      email: data.user.profile?.email?.trim().toLowerCase() ?? null,
    };
  } catch {
    return null;
  }
}

export async function openDmChannel(userId: string): Promise<string> {
  const data = await slackApi("conversations.open", { users: userId });
  if (!data.ok || !data.channel?.id) {
    throw new Error(`Slack conversations.open(${userId}) -> ${data.error ?? "unknown"}`);
  }
  return data.channel.id;
}

/** Read recent messages in a Slack thread (or DM conversation) so the assistant
 * supports natural multi-turn follow-up questions. */
export async function getSlackThreadHistory(
  channel: string,
  threadTs: string,
  limit = 12,
): Promise<{ ts: string; isBot: boolean; user?: string; text: string }[]> {
  try {
    const data = await slackApi("conversations.replies", { channel, ts: threadTs, limit }, true);
    if (!data.ok || !data.messages) return [];
    return data.messages
      .filter((m) => (m.text ?? "").trim().length > 0)
      .map((m) => ({
        ts: m.ts,
        isBot: Boolean(m.bot_id),
        user: m.user,
        text: (m.text ?? "").trim(),
      }));
  } catch {
    return [];
  }
}

export async function addReaction(channel: string, timestamp: string, name: string): Promise<void> {
  await slackApi("reactions.add", { channel, timestamp, name }).catch(() => undefined);
}

export async function removeReaction(channel: string, timestamp: string, name: string): Promise<void> {
  await slackApi("reactions.remove", { channel, timestamp, name }).catch(() => undefined);
}

/** Post a plain / mrkdwn reply (auto-chunked if long) in a channel, DM, or thread. */
export async function postSlackReply(channel: string, text: string, threadTs?: string): Promise<void> {
  const parts = chunkSlackText(text);
  for (const part of parts) {
    const data = await slackApi("chat.postMessage", {
      channel,
      text: part,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
      unfurl_media: false,
    });
    if (!data.ok) throw new Error(`Slack chat.postMessage(${channel}) -> ${data.error ?? "unknown"}`);
  }
}

/** Post one or more Block Kit payloads to a Slack channel or DM via bot token. */
export async function postBotMessages(channel: string, payloads: SlackMessagePayload[], threadTs?: string): Promise<{ sent: number; ts: string[] }> {
  const ts: string[] = [];
  for (const payload of payloads) {
    const chunks = payload.blocks?.length ? chunkBlocks(payload.blocks) : [undefined];
    for (let i = 0; i < chunks.length; i++) {
      const data = await slackApi("chat.postMessage", {
        channel,
        text: payload.text,
        ...(chunks[i] ? { blocks: chunks[i] } : {}),
        ...(threadTs ? { thread_ts: threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false,
      });
      if (!data.ok) throw new Error(`Slack chat.postMessage(${channel}) -> ${data.error ?? "unknown"}`);
      if (data.ts) ts.push(data.ts);
    }
  }
  return { sent: ts.length, ts };
}

/** Post one or more Block Kit payloads to an Incoming Webhook URL. */
export async function postWebhookMessages(webhookUrl: string, payloads: SlackMessagePayload[]): Promise<{ sent: number }> {
  let sent = 0;
  for (const payload of payloads) {
    const chunks = payload.blocks?.length ? chunkBlocks(payload.blocks) : [undefined];
    for (const blocks of chunks) {
      const res = await fetch(webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text: payload.text, ...(blocks ? { blocks } : {}) }),
      });
      if (!res.ok) {
        const body = (await res.text().catch(() => "")).slice(0, 200);
        throw new Error(`Slack webhook -> HTTP ${res.status}: ${body}`);
      }
      sent += 1;
    }
  }
  return { sent };
}
