import { describe, expect, it } from "vitest";
import {
  buildPrepPrompt,
  callReminderBaseKey,
  dedupeScheduledCalls,
  fallbackBriefing,
  filterCallsDueForReminder,
  formatOneHourReminderMessages,
  formatRepPrepMessages,
  formatTeamDigestMessages,
  groupCallsByRep,
  pacificDayBounds,
  parseBriefingJson,
  pruneRemindedMap,
  repReminderKey,
  shouldRunScheduledPrep,
  type CallDossier,
  type PreparedCall,
  type ScheduledCall,
} from "@/lib/call-prep";
import { chunkBlocks } from "@/lib/slack/client";

function makeCall(overrides: Partial<ScheduledCall>): ScheduledCall {
  return {
    id: "cal:1",
    source: "calendly",
    title: "Silent Witness Demo",
    startTime: "2026-12-15T18:00:00.000Z", // 10:00 AM PST
    endTime: "2026-12-15T18:30:00.000Z",
    joinUrl: "https://zoom.us/j/123",
    hostEmails: ["chris@silentwitness.ai"],
    hostNames: ["Chris Sanz"],
    invitees: [{ name: "Jane Doe", email: "jane@doelaw.com", phone: "+13105551234" }],
    bookingNotes: [],
    contactIds: ["c1"],
    companyId: "co1",
    dealId: "d1",
    hubspotOwnerId: "36148171",
    ...overrides,
  };
}

function makeDossier(overrides: Partial<CallDossier> = {}): CallDossier {
  return {
    call: makeCall({}),
    firmName: "Doe Injury Law",
    firmDomain: "doelaw.com",
    firmSegment: "mid_size",
    cms: "Filevine",
    caseVolumeTier: "26-50",
    estMonthlyCases: "35",
    intakeSummary: "in-house team of 3, Lead Docket",
    dealName: "Doe Injury Law",
    dealStage: "Demo Scheduled",
    dealOwnerEmail: "chris@silentwitness.ai",
    dealOwnerName: "Chris Sanz",
    previousDemoOutcome: "no_show",
    metaAd: "SW Ad 3A - Rotator Cuff",
    metaAnswers: { do_you_handle_personal_injury: "yes", side: "plaintiff" },
    customerStatus: {
      isCustomer: false,
      planName: null,
      planStatus: null,
      renewsAt: null,
      casesLifetime: 0,
      cases30d: 0,
      recentCases: [],
    },
    readaiCalls: [{
      date: "2026-12-08",
      title: "Intro call with Doe Law",
      summary: "Managing partner interested in crash analysis for soft-tissue cases.",
      priceConcerns: "Asked whether $300 Solo covers 2 cases or unlimited",
      nextStep: "Send sample rotator cuff report before demo",
      actionItems: ["Send sample report"],
      keyQuestions: ["Does it integrate with Filevine?"],
      reportUrl: "https://app.read.ai/analytics/meetings/abc",
    }],
    emails: [{
      date: "2026-12-10",
      direction: "inbound",
      subject: "Re: Sample report",
      snippet: "Thanks Chris, let's walk through one of our open rear-end cases Tuesday.",
    }],
    otherTouches: [{ date: "2026-12-11", channel: "SMS (outgoing)", snippet: "Confirmed Tuesday at 10 AM PT." }],
    openTasks: [{ dueDate: "2026-12-14", overdue: true, subject: "Send Filevine export example", body: null }],
    links: {
      hubspotDealUrl: "https://app.hubspot.com/contacts/148349267/record/0-3/d1",
      hubspotCompanyUrl: "https://app.hubspot.com/contacts/148349267/record/0-2/co1",
      dashboardFirmUrl: "https://gtm-dashboard-fawn.vercel.app/firms/co1",
      lastReadAiUrl: "https://app.read.ai/analytics/meetings/abc",
    },
    ...overrides,
  };
}

describe("Pacific timezone & DST schedule", () => {
  it("computes exact PST (-08:00) and PDT (-07:00) day bounds", () => {
    const winter = pacificDayBounds("2026-12-15");
    expect(winter.startIso).toBe("2026-12-15T08:00:00.000Z");
    expect(winter.endIso).toBe("2026-12-16T08:00:00.000Z");

    const summer = pacificDayBounds("2026-07-15");
    expect(summer.startIso).toBe("2026-07-15T07:00:00.000Z");
    expect(summer.endIso).toBe("2026-07-16T07:00:00.000Z");
  });

  it("fires strictly at 7 AM PT on weekdays across both PST and PDT, once per day", () => {
    // Winter (PST): 14:30 UTC = 6:30 AM PT (skip), 15:30 UTC = 7:30 AM PT (run)
    expect(shouldRunScheduledPrep(new Date("2026-12-15T14:30:00Z"), null).run).toBe(false);
    expect(shouldRunScheduledPrep(new Date("2026-12-15T15:30:00Z"), null).run).toBe(true);
    // Idempotent: already sent today -> skip
    expect(shouldRunScheduledPrep(new Date("2026-12-15T15:35:00Z"), "2026-12-15").run).toBe(false);
    // Summer (PDT): 14:30 UTC = 7:30 AM PT (run), 15:30 UTC = 8:30 AM PT (skip)
    expect(shouldRunScheduledPrep(new Date("2026-07-15T14:30:00Z"), null).run).toBe(true);
    expect(shouldRunScheduledPrep(new Date("2026-07-15T15:30:00Z"), null).run).toBe(false);
    // Weekend -> skip
    expect(shouldRunScheduledPrep(new Date("2026-12-19T15:30:00Z"), null).run).toBe(false);
  });
});

describe("dedupeScheduledCalls", () => {
  it("merges a HubSpot meeting that mirrors a Calendly booking and keeps distinct meetings", () => {
    const cal = makeCall({ id: "cal:1", dealId: null, companyId: "co1", bookingNotes: ["Firm size: 15"] });
    const hsMirror = makeCall({
      id: "hs:99",
      source: "hubspot",
      title: "Jane Doe and Chris Sanz",
      dealId: "d1",
      companyId: "co1",
      hostEmails: ["alex@silentwitness.ai"],
      hostNames: ["Alex Q"],
      bookingNotes: ["Follow up on Filevine"],
    });
    const hsSeparate = makeCall({
      id: "hs:100",
      source: "hubspot",
      title: "Check-in with Smith Law",
      startTime: "2026-12-15T20:00:00.000Z",
      invitees: [{ name: "Bob Smith", email: "bob@smithlaw.com", phone: null }],
      contactIds: ["c2"],
      companyId: "co2",
      dealId: "d2",
    });

    const merged = dedupeScheduledCalls([cal, hsMirror, hsSeparate]);
    expect(merged).toHaveLength(2);
    expect(merged[0].id).toBe("cal:1");
    expect(merged[0].dealId).toBe("d1");
    expect(merged[0].hostEmails).toEqual(["chris@silentwitness.ai", "alex@silentwitness.ai"]);
    expect(merged[0].bookingNotes).toEqual(["Firm size: 15", "Follow up on Filevine"]);
    expect(merged[1].id).toBe("hs:100");
  });
});

describe("prompt, JSON parsing, fallback, rep grouping, and Slack formatting", () => {
  it("parses fenced Claude JSON and falls back cleanly on missing data", () => {
    const raw = '```json\n{"headline":"Demo with Doe Law","previousConversations":["Dec 8 intro call"],"emailExchanges":["Dec 10 inbound"],"objections":["Asked about Solo case cap"],"outstandingFollowUps":["Overdue: Send Filevine export example"],"talkingPoints":["Show Filevine workflow","Confirm first test case"]}\n```';
    const b = parseBriefingJson(raw);
    expect(b.headline).toBe("Demo with Doe Law");
    expect(b.talkingPoints).toHaveLength(2);

    const fb = fallbackBriefing(makeDossier());
    expect(fb.headline).toContain("Rebooked after prior no-show");
    expect(fb.objections[0]).toContain("$300 Solo");
    expect(fb.outstandingFollowUps[0]).toContain("Send Filevine export example");
    expect(buildPrepPrompt(makeDossier())).toContain("SW Ad 3A - Rotator Cuff");
  });

  it("groups multi-host calls into each rep's DM and formats Block Kit payloads", () => {
    const dossier = makeDossier({
      call: makeCall({
        hostEmails: ["chris@silentwitness.ai", "alex@silentwitness.ai"],
        hostNames: ["Chris Sanz", "Alex Q"],
      }),
    });
    const prepared: PreparedCall[] = [{ dossier, briefing: fallbackBriefing(dossier), usedFallback: false }];
    const groups = groupCallsByRep(prepared);
    expect(groups.map((g) => g.email)).toEqual(["alex@silentwitness.ai", "chris@silentwitness.ai"]);

    const dm = formatRepPrepMessages("2026-12-15", groups[0]);
    expect(dm[0].text).toContain("1 call for Alex");
    expect(dm[0].blocks?.length).toBeGreaterThan(4);

    const digest = formatTeamDigestMessages("2026-12-15", prepared);
    expect(digest[0].text).toContain("1 scheduled call");
  });

  it("chunks >45 Slack blocks cleanly", () => {
    const blocks = Array.from({ length: 100 }, (_, i) => ({ type: "divider", i }));
    const chunks = chunkBlocks(blocks, 45);
    expect(chunks.map((c) => c.length)).toEqual([45, 45, 10]);
  });
});

describe("1-hour-before-call reminder helpers", () => {
  it("builds stable idempotency keys across Calendly & HubSpot and changes key on reschedule", () => {
    const cal = makeCall({ id: "cal:abc", source: "calendly", startTime: "2026-12-15T20:00:00.000Z" });
    const hs = makeCall({ id: "hs:999", source: "hubspot", startTime: "2026-12-15T20:02:00.000Z" });
    expect(callReminderBaseKey(cal)).toBe(callReminderBaseKey(hs));
    expect(repReminderKey(cal, "Chris@SilentWitness.ai")).toBe(repReminderKey(hs, "chris@silentwitness.ai"));

    const rescheduled = makeCall({ id: "cal:abc", startTime: "2026-12-15T21:00:00.000Z" });
    expect(callReminderBaseKey(rescheduled)).not.toBe(callReminderBaseKey(cal));
  });

  it("filters calls due within the 15-70 minute window and prunes >7d entries", () => {
    const nowMs = Date.parse("2026-12-15T19:00:00.000Z");
    const calls = [
      makeCall({ id: "too-soon", startTime: "2026-12-15T19:10:00.000Z" }), // 10 min
      makeCall({ id: "right-on-time", startTime: "2026-12-15T20:00:00.000Z" }), // 60 min
      makeCall({ id: "late-booking", startTime: "2026-12-15T19:30:00.000Z" }), // 30 min
      makeCall({ id: "too-far", startTime: "2026-12-15T20:30:00.000Z" }), // 90 min
    ];
    const due = filterCallsDueForReminder(calls, nowMs);
    expect(due.map((c) => c.id)).toEqual(["right-on-time", "late-booking"]);

    const pruned = pruneRemindedMap(
      {
        old: "2026-12-01T12:00:00.000Z",
        recent: "2026-12-14T12:00:00.000Z",
      },
      nowMs,
      7,
    );
    expect(Object.keys(pruned)).toEqual(["recent"]);
  });

  it("formats 1-hour-before DM payload with firm name, timing, and thread hint", () => {
    const dossier = makeDossier();
    const pc: PreparedCall = { dossier, briefing: fallbackBriefing(dossier), usedFallback: false };
    const msgs = formatOneHourReminderMessages(pc, "Chris Sanz", 60);
    expect(msgs).toHaveLength(1);
    expect(msgs[0].text).toContain("Call in ~1 hour: Doe Injury Law");
    expect(msgs[0].blocks?.length).toBeGreaterThan(4);
  });

  it("merges extra internal calendar invitees 1:1 without misaligning host names", () => {
    const cal = makeCall({
      id: "cal:1",
      source: "calendly",
      hostEmails: ["chris@silentwitness.ai"],
      hostNames: ["Chris Sanz"],
      dealId: "d1",
    });
    const hs = makeCall({
      id: "hs:1",
      source: "hubspot",
      hostEmails: ["chris@silentwitness.ai", "alex@silentwitness.ai", "saif@silentwitness.ai"],
      hostNames: ["Chris", "Alex Q", "Saif"],
      dealId: "d1",
    });
    const merged = dedupeScheduledCalls([cal, hs]);
    expect(merged).toHaveLength(1);
    expect(merged[0].hostEmails).toEqual([
      "chris@silentwitness.ai",
      "alex@silentwitness.ai",
      "saif@silentwitness.ai",
    ]);
    expect(merged[0].hostNames).toEqual(["Chris Sanz", "Alex Q", "Saif"]);

    const groups = groupCallsByRep([
      { dossier: makeDossier({ call: merged[0] }), briefing: fallbackBriefing(makeDossier()), usedFallback: false },
    ]);
    expect(groups.map((g) => ({ email: g.email, name: g.name }))).toEqual([
      { email: "alex@silentwitness.ai", name: "Alex Q" },
      { email: "chris@silentwitness.ai", name: "Chris Sanz" },
      { email: "saif@silentwitness.ai", name: "Saif" },
    ]);
  });
});
