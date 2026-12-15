import { describe, it, expect } from "vitest";
import { internalCallInvitees, formatCallNotesDm, type ReadAiPayload, type Extraction } from "@/lib/sync/readai";

describe("Read.ai post-call notes DMs", () => {
  it("collects every internal @silentwitness.ai invitee (participants + owner) and excludes prospects", () => {
    const payload: ReadAiPayload = {
      session_id: "sess_1",
      title: "Demo — Smith Injury Law",
      owner: { name: "Chris Sanz", email: "chris@silentwitness.ai" },
      participants: [
        { name: "Chris Sanz", email: "Chris@SilentWitness.ai" },
        { name: "Alex Q", email: "alex@silentwitness.ai" },
        { name: "Saif", email: "saif@silentwitness.ai" },
        { name: "Jane Smith", email: "jane@smithinjurylaw.com" },
      ],
    };
    const internal = internalCallInvitees(payload, [
      { name: "Chris Sanz", email: "chris@silentwitness.ai" },
    ]);
    expect(internal).toEqual([
      "chris@silentwitness.ai",
      "alex@silentwitness.ai",
      "saif@silentwitness.ai",
    ]);
  });

  it("formats a structured Slack Block Kit DM with summary, CRM facts, questions, action items, next step, and links", () => {
    const payload: ReadAiPayload = {
      session_id: "sess_2",
      title: "Silent Witness Demo with Smith Injury Law",
      report_url: "https://app.read.ai/analytics/meetings/sess_2",
      key_questions: [{ text: "How fast is turnaround on biomechanics reports?" }],
      action_items: [{ text: "Send sample Delta-V report and Solo signup link" }],
    };
    const extracted: Extraction = {
      is_sales_or_cs_call: true,
      firm_name: "Smith Injury Law",
      primary_contact: { name: "Jane Smith", email: "jane@smithinjurylaw.com", role: "Managing Partner" },
      other_firm_attendees: [],
      silent_witness_attendees: ["Chris Sanz", "Alex Q"],
      case_management_system: "filevine",
      mva_cases_per_month: 25,
      total_caseload: 180,
      intake_handled_by: "in_house",
      intake_tools: "Filevine + LeadDocket",
      intake_documents: "Police report, crash photos",
      intake_notes: null,
      plan_discussed: "boutique",
      plan_chosen: null,
      price_concerns: "Asked if unused monthly cases roll over",
      next_step: "Send 1 sample report and follow up Thursday",
      summary: "Strong discovery call; firm processes ~25 MVA cases/mo on Filevine and wants to test a low-impact rear-end case.",
      evidence: {},
    };

    const dm = formatCallNotesDm(
      payload,
      extracted,
      {
        hubspotUrl: "https://app.hubspot.com/contacts/123/record/0-3/456",
        dashboardUrl: "https://gtm-dashboard-fawn.vercel.app/firms/789",
        reportUrl: payload.report_url,
      },
      null,
      {
        whoTheyAre: "Los Angeles plaintiff PI firm focusing on motor vehicle and trucking crashes.",
        location: "Los Angeles, CA",
        practiceType: "Plaintiff Personal Injury (MVA, trucking)",
        sizeBand: "medium",
        sizeDetail: "~22 staff (7 attorneys + support per team page)",
        caseManagers: ["Elena Park (Senior Case Manager)"],
      },
    );

    expect(dm.text).toContain("Call Notes — Smith Injury Law");
    expect(dm.text).toContain("Send 1 sample report");
    const serialized = JSON.stringify(dm.blocks);
    expect(serialized).toContain("*Firm intel*");
    expect(serialized).toContain("Los Angeles, CA");
    expect(serialized).toContain("Medium (11–50 staff)");
    expect(serialized).toContain("Elena Park (Senior Case Manager)");
    expect(serialized).toContain("CMS: Filevine");
    expect(serialized).toContain("MVA/mo: 25");
    expect(serialized).toContain("Asked if unused monthly cases roll over");
    expect(serialized).toContain("How fast is turnaround on biomechanics reports?");
    expect(serialized).toContain("Send sample Delta-V report and Solo signup link");
    expect(serialized).toContain("Full Read.ai report");
    expect(serialized).toContain("Reply in this thread");
  });
});
