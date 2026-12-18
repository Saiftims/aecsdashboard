import { describe, expect, it } from "vitest";
import {
  DEFAULT_LIVE_MODEL,
  buildDelegationQuery,
  buildOpenAiLiveSessionPayload,
  buildRecallBotPayload,
  buildRecallVideoWsUrl,
  buildRelayLatestUrl,
  buildViewerVideoWsUrl,
  createMeetAgentToken,
  normalizeMeetingUrl,
  normalizeSdpOffer,
  resolvePersona,
  sanitizeCommentaryForSpeech,
  verifyMeetAgentToken,
} from "@/lib/meet-agent";
import { computeDemoPulse } from "@/lib/meet-briefing";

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
    expect(buildRelayLatestUrl("wss://sw-meet-relay.fly.dev/", "room123", "sec")).toBe(
      "https://sw-meet-relay.fly.dev/latest?room=room123&token=sec",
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
    expect(payload.recording_config?.video_mixed_mp4).toBeNull();
    expect(payload.recording_config?.video_mixed_layout).toBe("gallery_view_v2");
    expect(payload.recording_config?.realtime_endpoints?.[0]?.url).toBe(videoWsUrl);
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
    expect(payload.recording_config).toEqual({ video_mixed_mp4: null });
  });

  it("builds an OpenAI gpt-live-1.2 WebRTC session payload with client delegation", () => {
    const persona = resolvePersona("newton", { voice: "cedar", speechEagerness: "low" });
    const body = buildOpenAiLiveSessionPayload({ sdp: "v=0\r\n...", persona });
    expect(body.session.model).toBe(DEFAULT_LIVE_MODEL);
    expect(body.session.model).toBe("gpt-live-1.2");
    expect(body.session.delegation).toEqual({ type: "client", acknowledgement_delay_ms: 400 });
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

describe("computeDemoPulse", () => {
  it("computes this-week, last-7d, MTD, and last-month demos run, booked, no-shows, and upcoming", () => {
    // Friday Dec 18, 2026 23:00 UTC = Friday Dec 18, 2026 15:00 PT (week started Mon Dec 14)
    const now = new Date("2026-12-18T23:00:00Z");
    const deals = [
      {
        hubspot_id: "1",
        name: "Alpha Law",
        stage: "demo_completed",
        properties: {
          sw_demo_completed: "true",
          sw_demo_date: "2026-12-16",
          sw_demo_booked_at: "2026-12-14T18:00:00Z",
        },
      },
      {
        hubspot_id: "2",
        name: "Beta Injury",
        stage: "demo_scheduled",
        properties: {
          sw_demo_completed: "false",
          sw_demo_outcome: "no_show",
          sw_demo_date: "2026-12-17",
          sw_demo_booked_at: "2026-12-15T18:00:00Z",
        },
      },
      {
        hubspot_id: "3",
        name: "Gamma Trial",
        stage: "demo_scheduled",
        properties: {
          sw_demo_date: "2026-12-19",
          sw_demo_booked_at: "2026-12-17T19:00:00Z",
        },
      },
      {
        hubspot_id: "4",
        name: "Delta Firm",
        stage: "demo_completed",
        properties: {
          sw_demo_completed: "true",
          sw_demo_date: "2026-12-12",
          sw_demo_booked_at: "2026-12-10T18:00:00Z",
        },
      },
      {
        hubspot_id: "5",
        name: "Nov Firm",
        stage: "demo_completed",
        properties: {
          sw_demo_completed: "true",
          sw_demo_date: "2026-11-20",
          sw_demo_booked_at: "2026-11-18T18:00:00Z",
        },
      },
    ];
    const pulse = computeDemoPulse(deals, now);
    expect(pulse.todayPt).toBe("2026-12-18");
    expect(pulse.weekStartPt).toBe("2026-12-14");
    expect(pulse.thisWeek.demosRun).toBe(1);
    expect(pulse.thisWeek.demosRunDeals).toEqual(["Alpha Law"]);
    expect(pulse.thisWeek.noShows).toBe(1);
    expect(pulse.thisWeek.demosBooked).toBe(3);
    expect(pulse.thisWeek.upcomingRestOfWeek).toBe(1);
    expect(pulse.last7Days.demosRun).toBe(2);
    expect(pulse.thisMonth.demosRun).toBe(2);
    expect(pulse.lastMonth.demosRun).toBe(1);
  });
});
