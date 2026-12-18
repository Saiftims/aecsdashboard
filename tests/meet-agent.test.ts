import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIVE_MODEL,
  buildDelegationQuery,
  buildOpenAiLiveSessionPayload,
  buildRecallBotPayload,
  buildRecallVideoWsUrl,
  buildViewerVideoWsUrl,
  createMeetAgentToken,
  normalizeMeetingUrl,
  normalizeSdpOffer,
  resolvePersona,
  sanitizeCommentaryForSpeech,
  verifyMeetAgentToken,
} from "@/lib/meet-agent";

describe("meet-agent tokens", () => {
  const secret = "test-secret-key-123";
  const now = Date.UTC(2026, 11, 18, 22, 0, 0);

  it("signs and verifies a valid token", () => {
    const token = createMeetAgentToken(
      {
        persona: "newton",
        botName: "Newton",
        voice: "cedar",
        speechEagerness: "medium",
        askerEmail: "saif@silentwitness.ai",
      },
      secret,
      now,
      3600,
    );
    const decoded = verifyMeetAgentToken(token, secret, now + 60_000);
    expect(decoded).toEqual({
      persona: "newton",
      botName: "Newton",
      voice: "cedar",
      speechEagerness: "medium",
      askerEmail: "saif@silentwitness.ai",
      exp: Math.floor(now / 1000) + 3600,
    });
  });

  it("rejects tampered tokens, wrong secrets, and expired tokens", () => {
    const token = createMeetAgentToken({ persona: "newton" }, secret, now, 60);
    expect(verifyMeetAgentToken(token, "wrong-secret", now)).toBeNull();
    expect(verifyMeetAgentToken(`${token}x`, secret, now)).toBeNull();
    expect(verifyMeetAgentToken(token, secret, now + 61_000)).toBeNull();
    expect(verifyMeetAgentToken("", secret, now)).toBeNull();
  });
});

describe("normalizeMeetingUrl", () => {
  it("accepts Google Meet links with or without https scheme", () => {
    expect(normalizeMeetingUrl("https://meet.google.com/abc-defg-hij")).toBe(
      "https://meet.google.com/abc-defg-hij",
    );
    expect(normalizeMeetingUrl("meet.google.com/abc-defg-hij?authuser=0")).toBe(
      "https://meet.google.com/abc-defg-hij?authuser=0",
    );
  });

  it("rejects non-Meet or empty URLs", () => {
    expect(normalizeMeetingUrl("")).toBeNull();
    expect(normalizeMeetingUrl("https://meet.google.com/")).toBeNull();
    expect(normalizeMeetingUrl("https://example.com/abc")).toBeNull();
    expect(normalizeMeetingUrl("http://meet.google.com/abc-defg-hij")).toBeNull();
  });
});

describe("payload builders", () => {
  it("builds a Recall web_4_core output_media webpage payload with optional video stream", () => {
    const videoWsUrl = buildRecallVideoWsUrl("wss://sw-meet-relay.fly.dev/", "room123", "sec");
    expect(videoWsUrl).toBe("wss://sw-meet-relay.fly.dev/recall/?room=room123&token=sec");
    expect(buildViewerVideoWsUrl("wss://sw-meet-relay.fly.dev", "room123", "sec")).toBe(
      "wss://sw-meet-relay.fly.dev/viewer/?room=room123&token=sec",
    );

    const payload = buildRecallBotPayload({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      agentUrl: "https://gtm-dashboard-fawn.vercel.app/meet-agent?token=tok",
      botName: "Newton (Silent Witness AI)",
      videoWsUrl,
    });
    expect(payload.variant.google_meet).toBe("web_4_core");
    expect(payload.output_media.camera).toEqual({
      kind: "webpage",
      config: { url: "https://gtm-dashboard-fawn.vercel.app/meet-agent?token=tok" },
    });
    expect(payload.recording_config?.video_mixed_layout).toBe("gallery_view_v2");
    expect(payload.recording_config?.realtime_endpoints[0]?.url).toBe(videoWsUrl);
  });

  it("supports optional web_gpu variant and audio-only mode", () => {
    const payload = buildRecallBotPayload({
      meetingUrl: "https://meet.google.com/abc-defg-hij",
      agentUrl: "https://gtm-dashboard-fawn.vercel.app/meet-agent?token=tok",
      botName: "Newton",
      videoWsUrl: null,
      variant: "web_gpu",
    });
    expect(payload.variant.google_meet).toBe("web_gpu");
    expect(payload.recording_config).toBeUndefined();
  });

  it("builds an OpenAI gpt-live-1.2 WebRTC session payload with client delegation", () => {
    const persona = resolvePersona("newton", { voice: "cedar", speechEagerness: "low" });
    const body = buildOpenAiLiveSessionPayload({ sdp: "v=0\r\n...", persona });
    expect(body.session.model).toBe(DEFAULT_LIVE_MODEL);
    expect(body.session.model).toBe("gpt-live-1.2");
    expect(body.session.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 800 });
    expect(body.session.audio.output.voice).toBe("cedar");
    expect(body.session.speech_eagerness).toBe("low");
    expect(body.transport).toEqual({ type: "webrtc", sdp: "v=0\r\n..." });
  });

  it("preserves CRLF line endings and trailing CRLF on SDP offers", () => {
    expect(normalizeSdpOffer("v=0\no=- 1 2 IN IP4 127.0.0.1")).toBe("v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\n");
    expect(normalizeSdpOffer("v=0\r\ns=-\r\n\r\n")).toBe("v=0\r\ns=-\r\n");
    expect(normalizeSdpOffer("not-an-sdp")).toBeNull();
  });
});

describe("client delegation helpers", () => {
  it("extracts latest user question and preserves prior conversation history", () => {
    const { question, history } = buildDelegationQuery(
      [
        { role: "user", content: "What's our revenue this month?" },
        { role: "assistant", content: "December gross revenue is $31,400 so far." },
      ],
      "And how many active subscribers do we have?",
    );
    expect(question).toBe("And how many active subscribers do we have?");
    expect(history).toEqual([
      { role: "user", content: "What's our revenue this month?" },
      { role: "assistant", content: "December gross revenue is $31,400 so far." },
    ]);
  });

  it("strips markdown/URLs and splits long replies cleanly for speech", () => {
    const res = sanitizeCommentaryForSpeech(
      "**December revenue** is $31,400 ([Chudacoff](/firms/123)) — see https://gtm-dashboard-fawn.vercel.app for details.",
    );
    expect(res.commentary).toBe("December revenue is $31,400 (Chudacoff) — see for details.");
    expect(res.background).toBeNull();

    const longText = `${"First sentence about MRR and active plans. ".repeat(30)}Final note.`;
    const split = sanitizeCommentaryForSpeech(longText, 200);
    expect(split.commentary.length).toBeLessThanOrEqual(200);
    expect(split.commentary.endsWith(".")).toBe(true);
    expect(split.background).toBeTruthy();
  });
});
