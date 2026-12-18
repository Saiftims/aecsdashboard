import { describe, expect, it } from "vitest";
import { parseSheetDate, type MetaSheetRow } from "@/lib/meta-leads";
import { sheetRowsToFallbackMetaLeads } from "@/lib/sync/meta";
import { formatBdrReminderDm } from "@/lib/bdr-reminder";

describe("parseSheetDate", () => {
  it("parses single-digit and double-digit UTC timestamps from the FlyTech sheet", () => {
    expect(parseSheetDate("2026-12-17 0:30:07")).toBe("2026-12-17T00:30:07.000Z");
    expect(parseSheetDate("2026-12-14 19:19:55")).toBe("2026-12-14T19:19:55.000Z");
    expect(parseSheetDate("2026-12-15 1:32:44")).toBe("2026-12-15T01:32:44.000Z");
  });

  it("parses Pacific Time webinar timestamps", () => {
    expect(parseSheetDate("2026-12-13 6:15 AM PT")).toBe("2026-12-13T14:15:00.000Z");
    expect(parseSheetDate("2026-12-12 12:01 PM PT")).toBe("2026-12-12T20:01:00.000Z");
  });

  it("returns null on empty or garbage dates", () => {
    expect(parseSheetDate("")).toBeNull();
    expect(parseSheetDate("not a date")).toBeNull();
  });
});

describe("sheetRowsToFallbackMetaLeads", () => {
  const sheet: MetaSheetRow[] = [
    {
      tab: "form",
      name: "Henry W. Davoli",
      email: "hdavoliesq@gmail.vom",
      phone: "15166392633",
      company: "The law offices of Henry W. Davoli Jr.",
      firmType: "Plaintiff",
      adName: "SW_Video_01",
      adSetName: "TopPerformers",
      formName: "FT_SettleStronger_12.3.26_v2",
      at: "2026-12-13T17:52:12.000Z",
    },
    {
      tab: "form",
      name: "Sean Akari",
      email: "sean@akarilaw.com",
      phone: "17023558599",
      company: "Akari Law",
      firmType: "Plaintiff",
      adName: "SW Ad 04A",
      adSetName: "TESTAttorneys",
      formName: "FT_SettleStronger_12.3.26_v2",
      at: "2026-12-14T19:19:55.000Z",
    },
    {
      tab: "form",
      name: "Douglas M. Colbert",
      email: "dmc1nylawyer@aol.com",
      phone: "16466213407",
      company: "The Law Office of Douglas M. Colbert",
      firmType: "Plaintiff",
      at: "2026-12-17T00:30:07.000Z",
    },
    {
      tab: "booking",
      name: "Douglas M. Colbert",
      email: "dmc1nylawyer@aol.com",
      at: "2026-12-17T00:32:00.000Z",
    },
  ];

  it("ingests only post-cutoff form rows not already present in meta_leads", () => {
    const existing = [
      { leadgen_id: "12345", email: "sean@akarilaw.com", created_time: "2026-12-14T19:20:00Z" },
    ];
    const rows = sheetRowsToFallbackMetaLeads(sheet, existing, "2026-12-13T21:00:00Z", "2026-12-18T09:00:00Z");
    expect(rows).toHaveLength(1);
    expect(rows[0].email).toBe("dmc1nylawyer@aol.com");
    expect(String(rows[0].leadgen_id)).toMatch(/^sheet_[a-f0-9]{24}$/);
    expect(rows[0].campaign_name).toBe("FlyTech_Leads");
  });

  it("produces deterministic ids so repeated runs are idempotent", () => {
    const a = sheetRowsToFallbackMetaLeads(sheet, [], "2026-12-13T21:00:00Z", "2026-12-18T09:00:00Z");
    const b = sheetRowsToFallbackMetaLeads(sheet, [], "2026-12-13T21:00:00Z", "2026-12-18T09:00:00Z");
    expect(a.map((r) => r.leadgen_id)).toEqual(b.map((r) => r.leadgen_id));
    expect(a).toHaveLength(2);
  });
});

describe("formatBdrReminderDm", () => {
  it("puts Meta via FlyTech leads first and renders clickable HubSpot links and call badges", () => {
    const msg = formatBdrReminderDm({
      repFirstName: "Alex",
      hours: 24,
      portalId: "146350614",
      leads: [
        {
          priority: "flytech_meta",
          name: "Douglas M. Colbert",
          firm: "The Law Office of Douglas M. Colbert",
          email: "dmc1nylawyer@aol.com",
          phone: "16466213407",
          arrivedAt: "2026-12-17T00:30:07Z",
          source: "Meta via FlyTech (Plaintiff)",
          dealId: "529446887654",
          contactId: "898571738359",
          stageLabel: "Demo Scheduled",
          calledCount: 0,
          lastCallAt: null,
          smsCount: 0,
        },
        {
          priority: "other_24h",
          name: "Robin Ricks — Allenstein & Allenstein LLC (Outreach)",
          firm: null,
          email: "robin@allenstein.com",
          phone: null,
          arrivedAt: "2026-12-17T19:51:49Z",
          source: "HubSpot new deal (24h)",
          dealId: "556591472860",
          contactId: "957169476825",
          stageLabel: "Attempting Contact",
          calledCount: 0,
          lastCallAt: null,
          smsCount: 0,
        },
      ],
    });
    expect(msg.text).toContain("Alex");
    expect(msg.text).toContain("Meta via FlyTech");
    const serialized = JSON.stringify(msg.blocks);
    expect(serialized).toContain("Priority 1 — Meta via FlyTech");
    expect(serialized).toContain("529446887654");
    expect(serialized).toContain("0 calls yet");
  });
});
