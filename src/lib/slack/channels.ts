/** Which Slack channel a lead or demo post goes to (owner, 2026-12-27): MQLs in
 * #marketing, booked demos in #sales.
 *
 * The incoming webhook is tied to #sales, so #marketing is reached with the bot
 * token. If the bot cannot post there (not in the channel, renamed, token
 * revoked) the message falls back to #sales: a lead in the wrong channel beats
 * a lead nobody sees. Neither function throws. */
import { env } from "@/lib/env";
import { lookupSlackUserByEmail, openDmChannel, postBotMessages, postWebhookMessages, type SlackMessagePayload } from "@/lib/slack/client";

export interface SlackDelivery { ok: boolean; channel: "marketing" | "sales" | null; error?: string }

/** Who is messaged directly, on top of the channel post (owner, 2026-12-27):
 * Alex for every new MQL, Chris for every booked demo. */
export const MQL_DM_EMAIL = "alex@silentwitness.ai";
export const DEMO_DM_EMAIL = "chris@silentwitness.ai";

const msg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);

export async function openDm(email: string): Promise<string> {
  const user = await lookupSlackUserByEmail(email);
  if (!user) throw new Error(`no Slack user for ${email}`);
  return openDmChannel(user.id);
}

/** Never throws and is never retried: the channel post is the record, and a
 * retry would repeat it. */
export async function sendDm(email: string, payload: SlackMessagePayload): Promise<{ ok: boolean; error?: string }> {
  try {
    await postBotMessages(await openDm(email), [payload]);
    return { ok: true };
  } catch (e) {
    console.error(`[slack] DM to ${email} failed: ${msg(e)}`);
    return { ok: false, error: msg(e) };
  }
}

/** Did the Meta sync already announce this deal as a new lead? `notes` are the
 * deal's `meta_leads.hubspot_push_note` values. A repeat submission does not
 * count: that post is about a lead who came back, and nobody was messaged. */
export function announcedByMetaSync(notes: (string | null)[]): boolean {
  return notes.some((n) => Boolean(n) && (
    (n!.startsWith("created deal") && n!.includes("Slack posted")) || n!.includes("moved to MQL, Slack posted")));
}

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
