import { describe, expect, it } from "vitest";
import {
  formatStopTime,
  formatVisitDateLabel,
  renderFieldVisitEmail,
  type FieldVisitBrief,
} from "../src/lib/field-visit";
import {
  googleMapsRouteUrl,
  googleMapsSearchUrl,
  milesBetween,
  stateCentroidFallback,
  stateCodeFromGeoName,
} from "../src/lib/us-geo";

describe("us-geo helpers", () => {
  it("resolves GeoJSON state names to two-letter codes", () => {
    expect(stateCodeFromGeoName("California")).toBe("CA");
    expect(stateCodeFromGeoName("texas")).toBe("TX");
    expect(stateCodeFromGeoName("District of Columbia")).toBe("DC");
    expect(stateCodeFromGeoName("Narnia")).toBeNull();
  });

  it("computes deterministic state centroid fallback with jitter per company", () => {
    const a1 = stateCentroidFallback("CA", "1001");
    const a2 = stateCentroidFallback("CA", "1001");
    const b = stateCentroidFallback("CA", "1002");
    expect(a1).toEqual(a2);
    expect(a1).not.toEqual(b);
    expect(a1!.lat).toBeGreaterThan(34);
    expect(a1!.lat).toBeLessThan(39);
    expect(stateCentroidFallback("XX", "1001")).toBeNull();
  });

  it("builds Google Maps search and multi-stop route URLs", () => {
    expect(googleMapsSearchUrl("123 Main St, Los Angeles, CA")).toContain("google.com/maps/search");
    expect(googleMapsSearchUrl("")).toBeNull();
    expect(googleMapsRouteUrl([])).toBeNull();
    expect(googleMapsRouteUrl(["A St, LA, CA"])).toContain("maps/search");
    const route = googleMapsRouteUrl(["A St, LA, CA", "B St, LA, CA", "C St, LA, CA"]);
    expect(route).toContain("maps/dir");
    expect(route).toContain("origin=");
    expect(route).toContain("destination=");
    expect(route).toContain("waypoints=");
  });

  it("computes haversine distance in miles", () => {
    // Los Angeles to San Diego is ~111 miles straight-line
    const mi = milesBetween({ lat: 34.0522, lng: -118.2437 }, { lat: 32.7157, lng: -117.1611 });
    expect(mi).toBeGreaterThan(100);
    expect(mi).toBeLessThan(125);
  });
});

describe("field-visit formatting & email rendering", () => {
  it("formats 24h stop-by times cleanly", () => {
    expect(formatStopTime("09:30")).toBe("9:30 AM");
    expect(formatStopTime("12:00")).toBe("12:00 PM");
    expect(formatStopTime("14:45")).toBe("2:45 PM");
    expect(formatStopTime("00:15")).toBe("12:15 AM");
  });

  it("formats visit date labels cleanly", () => {
    expect(formatVisitDateLabel("2026-12-21")).toContain("Dec");
    expect(formatVisitDateLabel("2026-12-21")).toContain("2026");
  });

  it("renders complete HTML & plain-text field visit briefing email with all required sections", () => {
    const sampleBrief: FieldVisitBrief = {
      companyId: "451234567",
      firmName: "Sunset West Trial Lawyers",
      domain: "sunsetwestlg.com",
      stopTime: "10:00 AM",
      repNote: "Bring printed biomechanics sample & ask about Filevine intake.",
      planSummary: "Boutique ($700/mo, active)",
      healthSummary: "14 cases lifetime (2 in last 30d)",
      casesSummary: "14 lifetime · 2 in 30d",
      renewalSummary: "Renews 2026-12-28 (10d)",
      cms: "Filevine",
      verifiedAddress: "1234 Wilshire Blvd, Suite 400, Los Angeles, CA 90017",
      googleMapsUrl: "https://www.google.com/maps/search/?api=1&query=1234+Wilshire+Blvd",
      hoursOfOperation: "Mon–Fri 8:30 AM – 5:30 PM PT",
      officePhone: "(310) 555-0199",
      arrivalAndParkingNotes: "Underground garage off Lucas Ave; validate at Suite 400 reception.",
      firmDescription: "Boutique Los Angeles personal injury firm focused on catastrophic MVA and premises cases.",
      practiceFocus: "Plaintiff Personal Injury (MVA)",
      firmSizeSummary: "Mid-size (~18 staff, 5 attorneys)",
      previousContextSummary: "Active Boutique subscriber with 2 cases this month; asked on Read.ai demo about quicker crash photo turnaround.",
      accountContacts: [
        { name: "Maria Lopez", role: "Case Manager", contact: "maria@sunsetwestlg.com · (310) 555-0101", note: "Primary submitter" },
      ],
      firmOwnersAndPartners: [
        { name: "David Chen", role: "Managing Partner", contact: "david@sunsetwestlg.com", note: "Decision maker" },
      ],
      leadCaseManagerAndOps: [
        { name: "Elena Ramirez", role: "Lead Case Manager & Operations Director", contact: "elena@sunsetwestlg.com", note: "Runs pre-lit intake" },
      ],
      otherStaff: [
        { name: "Marcus Bell", role: "Pre-Lit Paralegal", contact: null, note: null },
      ],
      lastMeetings: [
        {
          date: "2026-12-10",
          title: "Sunset West Check-In",
          summary: "Reviewed 2 rear-end MVA cases; firm loves biomechanics visuals.",
          nextStep: "Walk case managers through Filevine extension.",
          priceConcerns: null,
          reportUrl: "https://app.read.ai/analytics/meetings/abc",
        },
      ],
      recentNotes: [
        { date: "2026-12-12", kind: "NOTE", summary: "Sent updated sample demand packet." },
      ],
      openTasks: [
        { due: "2026-12-20", title: "Follow up on unused Boutique allowance" },
      ],
      visitTalkingPoints: [
        "Walk Elena & the case managers through the 1-click Filevine extension.",
        "Review their 3 remaining Boutique allowance cases before Dec 28 renewal.",
      ],
      dashboardUrl: "https://gtm-dashboard-fawn.vercel.app/firms/451234567",
      hubspotUrl: "https://app.hubspot.com/contacts/243412198/record/0-2/451234567",
      usedWebSearch: true,
    };

    const email = renderFieldVisitEmail({
      recipientName: "Nick Salazar",
      visitDate: "2026-12-21",
      generalNotes: "LA Westside cluster run <check parking>",
      briefs: [sampleBrief],
    });

    expect(email.subject).toContain("Field Visit Brief");
    expect(email.subject).toContain("Sunset West Trial Lawyers");

    const multi = renderFieldVisitEmail({
      recipientName: "Nick Salazar",
      visitDate: "2026-12-21",
      briefs: [sampleBrief, { ...sampleBrief, companyId: "451234568", firmName: "Omega Law Group", stopTime: "11:30 AM" }],
    });
    expect(multi.subject).toContain("2 Firms");
    expect(multi.html).toContain("Open Full 2-Stop Route in Google Maps");

    // Verify all requested dossier sections appear in HTML
    expect(email.html).toContain("Sunset West Trial Lawyers");
    expect(email.html).toContain("10:00 AM");
    expect(email.html).toContain("Mon–Fri 8:30 AM – 5:30 PM PT");
    expect(email.html).toContain("1234 Wilshire Blvd, Suite 400, Los Angeles, CA 90017");
    expect(email.html).toContain("Boutique Los Angeles personal injury firm");
    expect(email.html).toContain("Active Boutique subscriber");
    expect(email.html).toContain("Maria Lopez");
    expect(email.html).toContain("David Chen");
    expect(email.html).toContain("Elena Ramirez");
    expect(email.html).toContain("Marcus Bell");
    expect(email.html).toContain("Bring printed biomechanics sample");
    expect(email.html).toContain("Walk Elena");
    expect(email.html).toContain("Open in GTM Dashboard");
    expect(email.html).toContain("Open in HubSpot");
    // HTML escaping check
    expect(email.html).toContain("&lt;check parking&gt;");

    // Verify plain-text version also contains core details
    expect(email.text).toContain("Sunset West Trial Lawyers");
    expect(email.text).toContain("Mon–Fri 8:30 AM – 5:30 PM PT");
    expect(email.text).toContain("Elena Ramirez");
    expect(email.text).toContain("David Chen");
  });
});
