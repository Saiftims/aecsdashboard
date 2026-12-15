/** Minimal Slack Web API + Webhook client for rep DMs and channel digests.
 *
 * Uses `SLACK_BOT_TOKEN` (xoxb-...) with scopes `chat:write`, `users:read`,
 * `users:read.email` to resolve each rep's `@silentwitness.ai` email to their
 * Slack user ID, open a DM channel, and post Block Kit messages. Falls back
 * cleanly to an Incoming Webhook (`SLACK_CALL_PREP_WEBHOOK_URL` /
 * `SLACK_WEBHOOK_URL`) for channel delivery when no bot channel ID is set. */
import { env } from "@/lib/env";

export type SlackBlock = Record<string, unknown>;

export interface SlackMessagePayload {
  text: string;
  blocks?: SlackBlock[];
}

interface SlackApiResponse {
  ok: boolean;
  error?: string;
  user?: { id: string; real_name?: string; name?: string };
  channel?: { id: string };
  ts?: string;
}

const MAX_BLOCKS_PER_MSG = 45;

/** Split a large Block Kit array into Slack-safe chunks (<=45 blocks each,
 * Slack's hard API limit is 50). */
export function chunkBlocks(blocks: SlackBlock[], max = MAX_BLOCKS_PER_MSG): SlackBlock[][] {
  if (blocks.length <= max) return [blocks];
  const out: SlackBlock[][] = [];
  for (let i = 0; i < blocks.length; i += max) {
    out.push(blocks.slice(i, i + max));
  }
  return out;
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

export async function openDmChannel(userId: string): Promise<string> {
  const data = await slackApi("conversations.open", { users: userId });
  if (!data.ok || !data.channel?.id) {
    throw new Error(`Slack conversations.open(${userId}) -> ${data.error ?? "unknown"}`);
  }
  return data.channel.id;
}

/** Post one or more Block Kit payloads to a Slack channel or DM via bot token.
 * Multi-message briefings are posted in sequence into the same conversation. */
export async function postBotMessages(channel: string, payloads: SlackMessagePayload[]): Promise<{ sent: number; ts: string[] }> {
  const ts: string[] = [];
  for (const payload of payloads) {
    const chunks = payload.blocks?.length ? chunkBlocks(payload.blocks) : [undefined];
    for (let i = 0; i < chunks.length; i++) {
      const data = await slackApi("chat.postMessage", {
        channel,
        text: payload.text,
        ...(chunks[i] ? { blocks: chunks[i] } : {}),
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
