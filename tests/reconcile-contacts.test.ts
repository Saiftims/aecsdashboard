import { describe, expect, it } from "vitest";
import {
  extractEmailsFromText,
  extractPhonesFromText,
  formatE164,
  isExcludedEmail,
  normEmail,
  normPhone,
  planReconciliation,
  type ExistingContact,
  type ExistingHubSpotState,
  type RawCandidate,
} from "../src/lib/reconcile-contacts";

function emptyState(overrides: Partial<ExistingHubSpotState> = {}): ExistingHubSpotState {
  return {
    contactsByEmail: new Map(),
    contactsByPhone: new Map(),
    companyByDomain: new Map(),
    companyPhones: new Set(),
    ...overrides,
  };
}

function contact(p: Partial<ExistingContact> & { id: string }): ExistingContact {
  return {
    email: null,
    additionalEmails: [],
    phone: null,
    mobilephone: null,
    firstname: null,
    lastname: null,
    company: null,
    companyHubspotId: null,
    ownerId: null,
    ...p,
  };
}

describe("normalization & exclusions", () => {
  it("normalizes emails and phones consistently across formats", () => {
    expect(normEmail(" <Jane.Doe@LawFirm.COM> ")).toBe("jane.doe@lawfirm.com");
    expect(normEmail("not-an-email")).toBe("");
    expect(normPhone("+1 (213) 555-8291")).toBe("2135558291");
    expect(normPhone("213.555.8291 ext 402")).toBe("2135558291");
    expect(formatE164("2135558291")).toBe("+12135558291");
    expect(normPhone("12345")).toBe("");
    expect(normPhone("000-000-0000")).toBe("");
    expect(normPhone("555-555-5555")).toBe("");
    expect(normPhone("213-555-0199")).toBe("");
  });

  it("excludes internal staff, interview candidates, automated addresses, and tombstones — never real firms", () => {
    const tombstones = new Set(["deleted@firm.com"]);
    expect(isExcludedEmail("chris@silentwitness.ai", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("diego+10@gmail.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("saif+test@gmail.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("csanz2121@gmail.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("lst.clair45@gmail.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("noreply@calendly.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("billing@stripe.com", tombstones).excluded).toBe(true);
    expect(isExcludedEmail("deleted@firm.com", tombstones)).toEqual({ excluded: true, reason: "tombstoned" });

    // Real firm addresses including info@, intake@, sandiegolaw@, and personal gmails MUST pass
    expect(isExcludedEmail("info@smithinjurylaw.com", tombstones).excluded).toBe(false);
    expect(isExcludedEmail("intake@joneslaw.com", tombstones).excluded).toBe(false);
    expect(isExcludedEmail("sandiegolaw@gmail.com", tombstones).excluded).toBe(false);
    expect(isExcludedEmail("attorney@gmail.com", tombstones).excluded).toBe(false);
  });

  it("extracts emails and phone numbers from SMS / note text", () => {
    expect(extractEmailsFromText("Sure send it to Jane@FirmLaw.com or copy bob@firmlaw.com.")).toEqual([
      "jane@firmlaw.com",
      "bob@firmlaw.com",
    ]);
    expect(extractPhonesFromText("Call me at (310) 444-8821 or 213-888-9000")).toEqual([
      "3104448821",
      "2138889000",
    ]);
  });
});

describe("planReconciliation", () => {
  it("merges multi-source candidates for a new person into one HubSpot contact and links to known firm domain", () => {
    const state = emptyState({
      companyByDomain: new Map([["smithlaw.com", { id: "co_1", name: "Smith Law", ownerId: "36148171" }]]),
    });
    const candidates: RawCandidate[] = [
      { source: "hs_email", email: "alice@smithlaw.com" },
      { source: "stripe", email: "alice@smithlaw.com", name: "Alice Smith", phone: "(310) 888-1234" },
      { source: "quo_call", phone: "+13108881234", ownerId: "36480771" },
    ];
    const plan = planReconciliation(candidates, state);
    expect(plan.toEnrich).toHaveLength(0);
    expect(plan.toCreate).toHaveLength(1);
    expect(plan.toCreate[0]).toMatchObject({
      keyType: "email",
      keyValue: "alice@smithlaw.com",
      companyHubspotId: "co_1",
      sources: ["stripe", "hs_email", "quo_call"],
      properties: {
        email: "alice@smithlaw.com",
        firstname: "Alice",
        lastname: "Smith",
        phone: "+13108881234",
        company: "Smith Law",
      },
    });
  });

  it("enriches an existing contact missing a phone without overwriting existing fields", () => {
    const existing = contact({
      id: "ct_1",
      email: "bob@firm.com",
      firstname: "Robert",
      lastname: "Lee",
      company: "Lee Injury",
      companyHubspotId: "co_9",
    });
    const state = emptyState({
      contactsByEmail: new Map([["bob@firm.com", existing]]),
    });
    const plan = planReconciliation(
      [{ source: "calendly", email: "bob@firm.com", name: "Bob Lee", phone: "415-222-3344", company: "Different Name" }],
      state,
    );
    expect(plan.toCreate).toHaveLength(0);
    expect(plan.toEnrich).toHaveLength(1);
    expect(plan.toEnrich[0].contactId).toBe("ct_1");
    // Only phone is written; existing firstname ("Robert") and company ("Lee Injury") are untouched
    expect(plan.toEnrich[0].properties).toEqual({ phone: "+14152223344" });
  });

  it("recognizes secondary emails (hs_additional_emails) and never duplicates them", () => {
    const existing = contact({
      id: "ct_2",
      email: "primary@firm.com",
      additionalEmails: ["alt@gmail.com"],
      phone: "+12138889999",
      firstname: "Dan",
      lastname: "F",
      company: "Firm",
      companyHubspotId: "co_2",
    });
    const state = emptyState({
      contactsByEmail: new Map([
        ["primary@firm.com", existing],
        ["alt@gmail.com", existing],
      ]),
      contactsByPhone: new Map([["2138889999", existing]]),
    });
    const plan = planReconciliation([{ source: "readai", email: "alt@gmail.com", name: "Dan F" }], state);
    expect(plan.toCreate).toHaveLength(0);
    expect(plan.toEnrich).toHaveLength(0);
    expect(plan.skipped.alreadyOnContact).toBe(1);
  });

  it("adds an email onto an existing phone-only contact instead of creating a duplicate", () => {
    const phoneContact = contact({ id: "ct_ph", phone: "+16197778899" });
    const state = emptyState({
      contactsByPhone: new Map([["6197778899", phoneContact]]),
    });
    const plan = planReconciliation(
      [{ source: "quo_sms", email: "new@law.com", phone: "+16197778899" }],
      state,
    );
    expect(plan.toCreate).toHaveLength(0);
    expect(plan.toEnrich).toHaveLength(1);
    expect(plan.toEnrich[0].contactId).toBe("ct_ph");
    expect(plan.toEnrich[0].properties).toEqual({ email: "new@law.com" });
  });

  it("skips Quo phones that belong to our own lines or already sit on a HubSpot company, and creates truly unknown ones", () => {
    const state = emptyState({
      companyPhones: new Set(["3109998888"]),
    });
    const ownPhones = new Set(["6895297984"]);
    const plan = planReconciliation(
      [
        { source: "quo_call", phone: "+16895297984", ownerId: "36480771" },
        { source: "quo_call", phone: "+13109998888", ownerId: "36480771" },
        { source: "quo_call", phone: "+14159997777", ownerId: "36480771" },
      ],
      state,
      { ownPhones },
    );
    expect(plan.toCreate).toHaveLength(1);
    expect(plan.toCreate[0].keyValue).toBe("+14159997777");
    expect(plan.toCreate[0].properties.hubspot_owner_id).toBe("36480771");
    expect(plan.skipped.excludedPhone).toBe(1);
    expect(plan.skipped.alreadyOnCompanyPhone).toBe(1);
  });

  it("never associates a personal gmail address by domain", () => {
    const state = emptyState({
      companyByDomain: new Map([["gmail.com", { id: "bad_co", name: "Gmail", ownerId: null }]]),
    });
    const plan = planReconciliation([{ source: "posthog", email: "lawyer@gmail.com", name: "Pat Lawyer" }], state);
    expect(plan.toCreate[0].companyHubspotId).toBeNull();
  });
});
