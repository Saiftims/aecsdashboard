import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized, env } from "@/lib/env";
import { postToMarketing, postToSales } from "@/lib/slack/channels";

export const maxDuration = 60;

/** POST `{channel: "marketing" | "sales", text, blocks?, fallback?}`: lets the Python agent
 * post to #marketing without holding the bot token itself. */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const b = (await req.json().catch(() => ({}))) as { channel?: string; text?: string; blocks?: Record<string, unknown>[]; fallback?: boolean };
  if (!b.text || (b.channel !== "marketing" && b.channel !== "sales")) {
    return NextResponse.json({ ok: false, error: "channel (marketing|sales) and text are required" }, { status: 400 });
  }
  const payload = { text: b.text, blocks: b.blocks };
  const r = b.channel === "marketing" ? await postToMarketing(payload, b.fallback !== false) : await postToSales(payload);
  return NextResponse.json(r, { status: r.ok ? 200 : 502 });
}

/** GET: can the bot see and post to #marketing? Sends nothing. */
export async function GET(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const call = async (method: string) => {
    const r = await fetch(`https://slack.com/api/${method}`, { headers: { Authorization: `Bearer ${env.slackBotToken()}` }, cache: "no-store" });
    return { scopes: r.headers.get("x-oauth-scopes"), body: (await r.json()) as Record<string, unknown> };
  };
  const auth = await call("auth.test");
  const list = await call("conversations.list?types=public_channel&exclude_archived=true&limit=1000");
  const channels = (list.body.channels as { id: string; name: string; is_member?: boolean }[] | undefined) ?? [];
  return NextResponse.json({
    target: env.slackMarketingChannel(), bot: auth.body.user, team: auth.body.team, authError: auth.body.error, scopes: auth.scopes,
    listError: list.body.error, channels: channels.map((c) => ({ id: c.id, name: c.name, member: c.is_member })),
  });
}
