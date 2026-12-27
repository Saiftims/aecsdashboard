import { NextRequest, NextResponse } from "next/server";
import { cronUnauthorized, env } from "@/lib/env";
import { announcedByMetaSync, DEMO_DM_EMAIL, MQL_DM_EMAIL, openDm, postToMarketing, postToSales, sendDm } from "@/lib/slack/channels";
import { must, supabaseService } from "@/lib/supabase/server";

export const maxDuration = 60;

/** POST `{channel: "marketing" | "sales", text, blocks?, fallback?, newMqlDealId?}`: lets the
 * Python agent post to #marketing without holding the bot token itself. With
 * `newMqlDealId` the lead is also sent to Alex as a DM, and a deal the Meta sync
 * already announced is skipped, since the agent cannot see those posts. */
export async function POST(req: NextRequest) {
  const denied = cronUnauthorized(req);
  if (denied) return denied;
  const b = (await req.json().catch(() => ({}))) as { channel?: string; text?: string; blocks?: Record<string, unknown>[]; fallback?: boolean; newMqlDealId?: string };
  if (!b.text || (b.channel !== "marketing" && b.channel !== "sales")) {
    return NextResponse.json({ ok: false, error: "channel (marketing|sales) and text are required" }, { status: 400 });
  }
  const payload = { text: b.text, blocks: b.blocks };
  if (b.newMqlDealId) {
    const { data } = await must("meta_leads announced check",
      supabaseService().from("meta_leads").select("hubspot_push_note").eq("hubspot_deal_id", String(b.newMqlDealId)));
    if (announcedByMetaSync((data ?? []).map((r) => r.hubspot_push_note as string | null))) {
      return NextResponse.json({ ok: true, channel: "already announced" });
    }
  }
  const r = b.channel === "marketing" ? await postToMarketing(payload, b.fallback !== false) : await postToSales(payload);
  const dm = r.ok && b.newMqlDealId ? await sendDm(MQL_DM_EMAIL, payload) : undefined;
  return NextResponse.json({ ...r, dm }, { status: r.ok ? 200 : 502 });
}

/** GET: can the bot see #marketing and open the DMs it sends to? Sends nothing. */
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
  const canDm = (email: string) => openDm(email).then(() => true, (e: unknown) => String(e));
  return NextResponse.json({
    dms: { [MQL_DM_EMAIL]: await canDm(MQL_DM_EMAIL), [DEMO_DM_EMAIL]: await canDm(DEMO_DM_EMAIL) },
    target: env.slackMarketingChannel(), bot: auth.body.user, team: auth.body.team, authError: auth.body.error, scopes: auth.scopes,
    listError: list.body.error, channels: channels.map((c) => ({ id: c.id, name: c.name, member: c.is_member })),
  });
}
