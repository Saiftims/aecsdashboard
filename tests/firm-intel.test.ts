import { describe, it, expect } from "vitest";
import {
  extractCaseManagersFromContacts,
  fallbackFirmIntel,
  formatFirmIntelSlackMrkdwn,
  formatFirmSizeLabel,
  inferFirmSizeBand,
} from "@/lib/firm-intel";

describe("firm-intel helpers", () => {
  it("infers small / medium / large from employee headcount and HubSpot segment fallback", () => {
    expect(inferFirmSizeBand(1)).toBe("small");
    expect(inferFirmSizeBand(10)).toBe("small");
    expect(inferFirmSizeBand(11)).toBe("medium");
    expect(inferFirmSizeBand(50)).toBe("medium");
    expect(inferFirmSizeBand(51)).toBe("large");
    expect(inferFirmSizeBand(220)).toBe("large");

    // Employee headcount takes precedence over stale segment
    expect(inferFirmSizeBand(75, "small")).toBe("large");

    // Segment fallback when headcount is missing
    expect(inferFirmSizeBand(null, "small")).toBe("small");
    expect(inferFirmSizeBand(null, "mid_size")).toBe("medium");
    expect(inferFirmSizeBand(null, "large")).toBe("large");
    expect(inferFirmSizeBand(null, null)).toBe("unknown");
  });

  it("extracts case managers and intake/pre-lit leads from contacts without duplicates", () => {
    const cms = extractCaseManagersFromContacts([
      { name: "John Partner", title: "Managing Partner", role: "attorney" },
      { name: "Maria Lopez", title: "Senior Case Manager", role: "case_manager" },
      { name: "Maria Lopez", title: "Case Manager", role: "case_manager" },
      { name: "Devon Cruz", title: "Pre-Litigation Coordinator", role: null },
      { name: "Sara Kim", title: "Intake Director", role: null },
      { name: "Bob IT", title: "IT Administrator", role: "admin" },
    ]);
    expect(cms).toEqual([
      "Maria Lopez (Senior Case Manager)",
      "Devon Cruz (Pre-Litigation Coordinator)",
      "Sara Kim (Intake Director)",
    ]);
  });

  it("builds deterministic fallback intel and formats Slack mrkdwn cleanly", () => {
    const intel = fallbackFirmIntel({
      firmName: "Pius Joseph Law",
      firmDomain: "usa-law.org",
      firmLocation: "Pasadena, CA",
      firmEmployees: 16,
      firmSegment: "mid_size",
      contacts: [
        { name: "Serena Reyes", title: "Case Manager", role: "case_manager" },
      ],
    });
    expect(intel.sizeBand).toBe("medium");
    expect(formatFirmSizeLabel(intel.sizeBand, intel.sizeDetail)).toBe(
      "Medium (11–50 staff) — ~16 employees (HubSpot)",
    );

    const mrkdwn = formatFirmIntelSlackMrkdwn({
      ...intel,
      whoTheyAre: "Pasadena plaintiff personal injury firm handling auto and catastrophic injury cases.",
      practiceType: "Plaintiff Personal Injury (MVA, catastrophic injury)",
    });
    expect(mrkdwn).toContain("*Firm intel*");
    expect(mrkdwn).toContain("*Who:* Pasadena plaintiff personal injury firm");
    expect(mrkdwn).toContain("*Based in:* Pasadena, CA");
    expect(mrkdwn).toContain("*Practice:* Plaintiff Personal Injury");
    expect(mrkdwn).toContain("*Size:* Medium (11–50 staff)");
    expect(mrkdwn).toContain("*Case managers:* Serena Reyes (Case Manager)");
  });
});
