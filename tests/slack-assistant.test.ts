import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { stripBotMentions } from "@/lib/slack/assistant";
import { chunkSlackText, verifySlackSignature } from "@/lib/slack/client";

describe("Slack Events signature & helpers", () => {
  it("verifies valid Slack HMAC-SHA256 signatures and rejects tampered or stale ones", () => {
    const secret = "test_signing_secret_123";
    const body = JSON.stringify({ type: "event_callback", event: { type: "app_mention" } });
    const now = 1_765_800_000;
    const sig = `v0=${createHmac("sha256", secret).update(`v0:${now}:${body}`).digest("hex")}`;

    expect(verifySlackSignature(body, String(now), sig, secret, now + 10)).toBe(true);
    expect(verifySlackSignature(body, String(now), sig, "wrong_secret", now + 10)).toBe(false);
    expect(verifySlackSignature(`${body} `, String(now), sig, secret, now + 10)).toBe(false);
    // Replay older than 5 minutes -> rejected
    expect(verifySlackSignature(body, String(now), sig, secret, now + 400)).toBe(false);
  });

  it("strips Slack bot mentions cleanly", () => {
    expect(stripBotMentions("<@U0123ABCD> prep me for Pius Joseph")).toBe("prep me for Pius Joseph");
    expect(stripBotMentions("  <@U1>   what objections came up? <@U2> ")).toBe("what objections came up?");
  });

  it("chunks long replies on paragraph boundaries", () => {
    const para = "A".repeat(1200);
    const full = [para, para, para, para].join("\n\n");
    const chunks = chunkSlackText(full, 2500);
    expect(chunks.length).toBe(2);
    expect(chunks.every((c) => c.length <= 2500)).toBe(true);
  });
});
