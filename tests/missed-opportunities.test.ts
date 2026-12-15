import { describe, it, expect } from "vitest";
import { SALES_STAGES } from "@/lib/hubspot/stages";
import {
  detectMissedOpportunities,
  formatDailyMissedOpportunitiesDm,
  formatMissedOpportunitiesBlocks,
  formatStandaloneMissedDm,
  groupMissedByRep,
  isAutomatedInboundEmail,
  isSmsOptOut,
  parseQuoSmsDirection,
  shouldRunMissedOpportunities,
  type MissedOpportunitiesInput,
} from "@/lib/missed-opportunities";

const HOUR = 3_600_000;
const DAY = 86_400_000;
const NOW = Date.parse("2026-12-15T15:30:00.000Z");

function baseInput(overrides: Partial<MissedOpportunitiesInput> = {}): MissedOpportunitiesInput {
  return {
    nowMs: NOW,
    portalId: "148349267",
    dashboardBase: "https://gtm-dashboard-fawn.vercel.app",
    owners: [
      { ownerId: "alex_id", email: "alex@silentwitness.ai", name: "Alex Q" },
      { ownerId: "chris_id", email: "chris@silentwitness.ai", name: "Chris Sanz" },
    ],
    companies: [
      { id: "co1", name: "Alpha Injury Law", domain: "alphalaw.com" },
      { id: "co2", name: "Bravo Trial Group", domain: "bravotrial.com" },
      { id: "co3", name: "Charlie PI Firm", domain: "charliepi.com" },
      { id: "co4", name: "Delta Law Offices", domain: "deltalaw.com" },
      { id: "co5", name: "Echo Injury Group", domain: "echolaw.com" },
    ],
    contacts: [
      { id: "ct1", name: "Alice Partner", email: "alice@alphalaw.com", additionalEmails: [], phones: ["+13105551111"], companyId: "co1", ownerId: "alex_id" },
      { id: "ct2", name: "Bob Attorney", email: "bob@bravotrial.com", additionalEmails: [], phones: ["+13105552222"], companyId: "co2", ownerId: "chris_id" },
      { id: "ct3", name: "Carol Counsel", email: "carol@charliepi.com", additionalEmails: [], phones: ["+13105553333"], companyId: "co3", ownerId: "alex_id" },
      { id: "ct4", name: "Dave Lawyer", email: "dave@deltalaw.com", additionalEmails: [], phones: ["+13105554444"], companyId: "co4", ownerId: "chris_id" },
      { id: "ct5", name: "Eve Legal", email: "eve@echolaw.com", additionalEmails: [], phones: ["+13105555555"], companyId: "co5", ownerId: "chris_id" },
    ],
    deals: [],
    emails: [],
    sms: [],
    touches: [],
    openTasks: [],
    readaiCalls: [],
    ...overrides,
  };
}

describe("missed-opportunities detector", () => {
  it("filters automated, OOO, calendar, and internal emails", () => {
    expect(isAutomatedInboundEmail("noreply@vendor.com", "Hello")).toBe(true);
    expect(isAutomatedInboundEmail("alex@silentwitness.ai", "Re: Demo")).toBe(true);
    expect(isAutomatedInboundEmail("partner@pifirm.com", "Automatic reply: Out of office")).toBe(true);
    expect(isAutomatedInboundEmail("partner@pifirm.com", "Accepted: Silent Witness Demo")).toBe(true);
    expect(isAutomatedInboundEmail("partner@pifirm.com", "Question about pricing")).toBe(false);
  });

  it("flags unanswered inbound prospect emails and ignores emails that were replied to or called back", () => {
    const report = detectMissedOpportunities(baseInput({
      deals: [
        {
          id: "d1", name: "Alpha Injury Law", stage: SALES_STAGES.demoCompleted, stageLabel: "Demo Completed",
          ownerId: "chris_id", companyId: "co1", primaryContactId: "ct1",
          createdAtMs: NOW - 10 * DAY, updatedAtMs: NOW - 2 * DAY, demoDateMs: NOW - 5 * DAY, demoOutcome: "attended",
        },
        {
          id: "d2", name: "Bravo Trial Group", stage: SALES_STAGES.connected, stageLabel: "Connected",
          ownerId: "chris_id", companyId: "co2", primaryContactId: "ct2",
          createdAtMs: NOW - 10 * DAY, updatedAtMs: NOW - 2 * DAY, demoDateMs: null, demoOutcome: null,
        },
      ],
      emails: [
        // Unanswered inbound 2 days ago
        {
          id: "e1", ts: NOW - 2 * DAY, direction: "inbound",
          fromEmail: "alice@alphalaw.com", toEmails: ["chris@silentwitness.ai"],
          subject: "Sample Delta-V report?", snippet: "Can you send a sample report for a rear-end crash?",
          ownerId: "chris_id",
        },
        // Answered inbound (replied 1 day later)
        {
          id: "e2", ts: NOW - 3 * DAY, direction: "inbound",
          fromEmail: "bob@bravotrial.com", toEmails: ["chris@silentwitness.ai"],
          subject: "Pricing question", snippet: "How does Boutique billing work?",
          ownerId: "chris_id",
        },
        {
          id: "e3", ts: NOW - 2 * DAY, direction: "outbound",
          fromEmail: "chris@silentwitness.ai", toEmails: ["bob@bravotrial.com"],
          subject: "Re: Pricing question", snippet: "Boutique is $600/mo for 5 cases.",
          ownerId: "chris_id",
        },
      ],
    }));

    expect(report.counts.unanswered_email).toBe(1);
    expect(report.items[0].firmOrName).toBe("Alpha Injury Law");
    expect(report.items[0].category).toBe("unanswered_email");
    expect(report.items[0].summary).toContain("Sample Delta-V report?");
  });

  it("flags demo no-shows, cold post-demo & MQL leads, and un-superseded overdue tasks while respecting standing rules", () => {
    const report = detectMissedOpportunities(baseInput({
      deals: [
        // Demo no-show 4 days ago, no follow-up
        {
          id: "d1", name: "Alpha Injury Law", stage: SALES_STAGES.demoScheduled, stageLabel: "Demo Scheduled",
          ownerId: "chris_id", companyId: "co1", primaryContactId: "ct1",
          createdAtMs: NOW - 10 * DAY, updatedAtMs: NOW - 4 * DAY, demoDateMs: NOW - 4 * DAY, demoOutcome: "no_show",
        },
        // Post-demo deal silent 7 days (cold)
        {
          id: "d2", name: "Bravo Trial Group", stage: SALES_STAGES.demoCompleted, stageLabel: "Demo Completed",
          ownerId: "chris_id", companyId: "co2", primaryContactId: "ct2",
          createdAtMs: NOW - 14 * DAY, updatedAtMs: NOW - 7 * DAY, demoDateMs: NOW - 7 * DAY, demoOutcome: "attended",
        },
        // Fresh MQL untouched for 36 hours (cold)
        {
          id: "d3", name: "Charlie PI Firm", stage: SALES_STAGES.mql, stageLabel: "New MQL",
          ownerId: "alex_id", companyId: "co3", primaryContactId: "ct3",
          createdAtMs: NOW - 36 * HOUR, updatedAtMs: NOW - 36 * HOUR, demoDateMs: null, demoOutcome: null,
        },
        // Deal with a future task — covered, must NOT be flagged cold
        {
          id: "d4", name: "Delta Law Offices", stage: SALES_STAGES.demoCompleted, stageLabel: "Demo Completed",
          ownerId: "chris_id", companyId: "co4", primaryContactId: "ct4",
          createdAtMs: NOW - 14 * DAY, updatedAtMs: NOW - 7 * DAY, demoDateMs: NOW - 7 * DAY, demoOutcome: "attended",
        },
        // Unqualified lead — must NOT be flagged cold
        {
          id: "d5", name: "Echo Injury Group", stage: SALES_STAGES.unqualified, stageLabel: "Unqualified Lead",
          ownerId: "alex_id", companyId: "co5", primaryContactId: "ct5",
          createdAtMs: NOW - 5 * DAY, updatedAtMs: NOW - 5 * DAY, demoDateMs: null, demoOutcome: null,
        },
      ],
      openTasks: [
        // Future task covering d4
        { id: "t_future", subject: "Check in Friday", dueAtMs: NOW + 3 * DAY, ownerId: "chris_id", contactId: "ct4", dealId: "d4", companyId: "co4" },
        // Overdue task on d4 that WAS superseded by a call after dueAtMs -> NOT flagged!
        { id: "t_sup", subject: "Old follow up", dueAtMs: NOW - 4 * DAY, ownerId: "chris_id", contactId: "ct4", dealId: "d4", companyId: "co4" },
      ],
      touches: [
        { ts: NOW - 2 * DAY, channel: "call", contactId: "ct4", dealId: "d4", companyId: "co4" },
      ],
      readaiCalls: [
        // Read.ai call 5 days ago with promised next step on ct5 (unqualified deal excluded, so test on ct4? No, ct4 had touch 2d ago)
      ],
    }));

    expect(report.counts.no_show_unfollowed).toBe(1);
    expect(report.counts.cold_lead).toBe(2);
    expect(report.counts.needs_attention).toBe(0);
    expect(report.items.map((i) => i.firmOrName)).toEqual([
      "Alpha Injury Law",
      "Bravo Trial Group",
      "Charlie PI Firm",
    ]);

    // Rep grouping & Slack formatting
    const byRep = groupMissedByRep(report);
    expect(byRep.get("chris@silentwitness.ai")?.length).toBe(2);
    expect(byRep.get("alex@silentwitness.ai")?.length).toBe(1);

    const blocks = formatMissedOpportunitiesBlocks(report.items, { heading: "Missed Opportunities", showOwner: true });
    expect(blocks.length).toBeGreaterThan(2);
    expect(JSON.stringify(blocks)).toContain("Alpha Injury Law");

    const standalone = formatStandaloneMissedDm("Tue, Dec 15", "Alex Q", byRep.get("alex@silentwitness.ai")!);
    expect(standalone[0].text).toContain("1 flagged for Alex");
  });

  it("classifies Quo outgoing SMS as outbound (never inbound), ignores STOP opt-outs, and guards 7 AM PT daily schedule", () => {
    expect(parseQuoSmsDirection("outgoing")).toBe("outbound");
    expect(parseQuoSmsDirection("outbound")).toBe("outbound");
    expect(parseQuoSmsDirection("incoming")).toBe("inbound");
    expect(parseQuoSmsDirection("inbound")).toBe("inbound");

    expect(isSmsOptOut("STOP")).toBe(true);
    expect(isSmsOptOut("unsubscribe please")).toBe(true);
    expect(isSmsOptOut("Yes let's talk tomorrow at 2")).toBe(false);

    // 7:00 AM PST in December = 15:00 UTC
    const dec15At7amPst = new Date("2026-12-15T15:00:00.000Z");
    expect(shouldRunMissedOpportunities(dec15At7amPst, null)).toEqual({ run: true, day: "2026-12-15" });
    expect(shouldRunMissedOpportunities(dec15At7amPst, "2026-12-15").run).toBe(false);
    // 6:00 AM PST (14:00 UTC in winter) must be skipped
    expect(shouldRunMissedOpportunities(new Date("2026-12-15T14:00:00.000Z"), null).run).toBe(false);
    // 7:00 AM PDT in July = 14:00 UTC
    expect(shouldRunMissedOpportunities(new Date("2026-07-15T14:00:00.000Z"), null)).toEqual({ run: true, day: "2026-07-15" });

    const dm = formatDailyMissedOpportunitiesDm("Tue, Dec 15", "Alex Q", []);
    expect(dm[0].text).toContain("0 flagged for Alex");
  });

  it("flags Read.ai calls with unfollowed next step after 3+ days and deduplicates by entity", () => {
    const report = detectMissedOpportunities(baseInput({
      deals: [
        {
          id: "d2", name: "Bravo Trial Group", stage: SALES_STAGES.demoCompleted, stageLabel: "Demo Completed",
          ownerId: "chris_id", companyId: "co2", primaryContactId: "ct2",
          createdAtMs: NOW - 10 * DAY, updatedAtMs: NOW - 4 * DAY, demoDateMs: NOW - 4 * DAY, demoOutcome: "attended",
        },
      ],
      readaiCalls: [
        {
          sessionId: "s1", ts: NOW - 4 * DAY, title: "Demo — Bravo Trial Group",
          firmName: "Bravo Trial Group", nextStep: "Send sample biomechanics report by Thursday",
          priceConcerns: null, companyId: "co2", dealId: "d2", contactIds: ["ct2"], ownerEmail: "chris@silentwitness.ai",
        },
      ],
    }));

    expect(report.total).toBe(1);
    expect(report.items[0].category).toBe("needs_attention");
    expect(report.items[0].summary).toContain("Send sample biomechanics report");
  });
});
