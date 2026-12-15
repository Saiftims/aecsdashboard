import { after, NextRequest, NextResponse } from "next/server";
import { env } from "@/lib/env";
import { runSlackAssistant, stripBotMentions, type AssistantMessage } from "@/lib/slack/assistant";
import {
  addReaction,
  getSlackThreadHistory,
  getSlackUserInfo,
  postSlackReply,
  removeReaction,
  verifySlackSignature,
} from "@/lib/slack/client";

export const maxDuration = 300;

interface SlackEventEnvelope {
  type?: string;
  challenge?: string;
  event_id?: string;
  event?: {
    type?: string;
    subtype?: string;
    bot_id?: string;
    user?: string;
    text?: string;
    channel?: string;
    channel_type?: string;
    ts?: string;
    thread_ts?: string;
  };
}

/** Slack Events API webhook for the interactive agentic sales/CS assistant.
 *
 * Handles:
 *   - `url_verification` (Slack app setup handshake)
 *   - `app_mention` (reps @mentioning the bot in any channel)
 *   - `message` with `channel_type === "im"` (reps DMing the bot directly)
 *
 * Returns HTTP 200 immediately (<100ms, as Slack requires) and runs the
 * multi-step Claude research & tool loop inside Next.js `after()`. */
export async function POST(req: NextRequest) {
  // Ignore Slack retries (if a previous invocation took >3s or restarted).
  if (req.headers.get("x-slack-retry-num")) {
    return NextResponse.json({ ok: true, ignored: "retry" });
  }

  const rawBody = await req.text();
  let body: SlackEventEnvelope;
  try {
    body = JSON.parse(rawBody) as SlackEventEnvelope;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }

  // Slack app manifest / Events API URL handshake.
  if (body.type === "url_verification" && typeof body.challenge === "string") {
    return NextResponse.json({ challenge: body.challenge });
  }

  const secret = env.slackSigningSecret();
  if (secret) {
    const valid = verifySlackSignature(
      rawBody,
      req.headers.get("x-slack-request-timestamp"),
      req.headers.get("x-slack-signature"),
      secret,
    );
    if (!valid) {
      return NextResponse.json({ error: "invalid signature" }, { status: 401 });
    }
  } else if (env.isVercel()) {
    return NextResponse.json({ error: "SLACK_SIGNING_SECRET is not set" }, { status: 503 });
  }

  if (body.type !== "event_callback" || !body.event) {
    return NextResponse.json({ ok: true });
  }

  const ev = body.event;
  // Ignore bot messages (prevent self-loops) and message edits/deletes/joins.
  if (ev.bot_id || ev.subtype || !ev.channel || !ev.ts || !ev.user) {
    return NextResponse.json({ ok: true, ignored: "non-user-message" });
  }

  const isMention = ev.type === "app_mention";
  const isDm = ev.type === "message" && ev.channel_type === "im";
  if (!isMention && !isDm) {
    return NextResponse.json({ ok: true, ignored: "unhandled-event" });
  }

  const question = stripBotMentions(ev.text ?? "");
  if (!question) {
    return NextResponse.json({ ok: true, ignored: "empty" });
  }

  const channel = ev.channel;
  const messageTs = ev.ts;
  const replyThreadTs = ev.thread_ts ?? (isMention ? ev.ts : undefined);
  const userId = ev.user;

  after(async () => {
    await addReaction(channel, messageTs, "eyes");
    try {
      const [userInfo, threadMsgs] = await Promise.all([
        getSlackUserInfo(userId),
        ev.thread_ts ? getSlackThreadHistory(channel, ev.thread_ts, 12) : Promise.resolve([]),
      ]);

      const history: AssistantMessage[] = threadMsgs
        .filter((m) => m.ts !== messageTs)
        .map((m): AssistantMessage => ({
          role: m.isBot ? "assistant" : "user",
          content: stripBotMentions(m.text),
        }))
        .filter((m) => m.content.length > 0);

      const result = await runSlackAssistant({
        question,
        history,
        askerName: userInfo?.name ?? null,
        askerEmail: userInfo?.email ?? null,
      });

      await postSlackReply(channel, result.reply, replyThreadTs);
    } catch (e) {
      console.error("slack assistant error:", e instanceof Error ? e.message : e);
      await postSlackReply(
        channel,
        `Sorry, I hit an error looking that up: ${e instanceof Error ? e.message.slice(0, 180) : "unknown error"}`,
        replyThreadTs,
      ).catch(() => undefined);
    } finally {
      await removeReaction(channel, messageTs, "eyes");
    }
  });

  return NextResponse.json({ ok: true });
}
