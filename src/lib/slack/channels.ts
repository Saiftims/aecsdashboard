/** Which Slack channel a lead or demo post goes to (owner, 2026-12-27): MQLs in
 * #marketing, booked demos in #sales.
 *
 * The incoming webhook is tied to #sales, so #marketing is reached with the bot
 * token. If the bot cannot post there (not in the channel, renamed, token
 * revoked) the message falls back to #sales: a lead in the wrong channel beats
 * a lead nobody sees. Neither function throws. */
import { env } from "@/lib/env";
import { postBotMessages, postWebhookMessages, type SlackMessagePayload } from "@/lib/slack/client";

export interface SlackDelivery { ok: boolean; channel: "marketing" | "sales" | null; error?: string }

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export async function postToSales(payload: SlackMessagePayload): Promise<SlackDelivery> {
  const url = env.slackWebhookUrl();
  if (!url) return { ok: false, channel: null, error: "SLACK_WEBHOOK_URL not set" };
  try {
    await postWebhookMessages(url, [payload]);
    return { ok: true, channel: "sales" };
  } catch (e) { return { ok: false, channel: null, error: msg(e) }; }
}

export async function postToMarketing(payload: SlackMessagePayload, fallback = true): Promise<SlackDelivery> {
  let error: string;
  try {
    await postBotMessages(env.slackMarketingChannel(), [payload]);
    return { ok: true, channel: "marketing" };
  } catch (e) { error = msg(e); }
  if (!fallback) return { ok: false, channel: null, error };
  console.error(`[slack] #marketing post failed, using #sales: ${error}`);
  return { ...(await postToSales(payload)), error };
}
