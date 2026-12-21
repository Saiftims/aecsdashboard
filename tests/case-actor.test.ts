import { describe, expect, it } from "vitest";
import { REAL_DESPITE_STAFF_EMAIL, isTestCaseActor } from "@/lib/cases/provider";
import { isExcludedEmail } from "@/lib/reconcile-contacts";

describe("case actor classification (REAL_DESPITE_STAFF_EMAIL)", () => {
  it("admits Quantum Alliance (sachi+quantum@silentwitness.ai & acc_98afa32976bf4b6f9924e4fa97ba6e32)", () => {
    expect(isTestCaseActor("sachi+quantum@silentwitness.ai", null)).toBe(false);
    expect(isTestCaseActor("Sachi+Quantum@SilentWitness.ai", null)).toBe(false);
    expect(
      isTestCaseActor("sachi+quantum@silentwitness.ai", "acc_98afa32976bf4b6f9924e4fa97ba6e32"),
    ).toBe(false);
    expect(
      isTestCaseActor("sachi@silentwitness.ai", "acc_98afa32976bf4b6f9924e4fa97ba6e32"),
    ).toBe(false);
    expect(
      REAL_DESPITE_STAFF_EMAIL.accountToCompany["acc_98afa32976bf4b6f9924e4fa97ba6e32"],
    ).toBe("463589752021");
    expect(
      REAL_DESPITE_STAFF_EMAIL.emailToCompany["sachi+quantum@silentwitness.ai"],
    ).toBe("463589752021");
  });

  it("keeps other sachi/diego/saif staff actors internal", () => {
    expect(isTestCaseActor("sachi@silentwitness.ai", null)).toBe(true);
    expect(
      isTestCaseActor("sachi@silentwitness.ai", "acc_288f6554fd2e4e0d850a734d25f2f799"),
    ).toBe(true);
    expect(isTestCaseActor("sachi+test@silentwitness.ai", null)).toBe(true);
    expect(isTestCaseActor("diego+10@silentwitness.ai", null)).toBe(true);
    expect(
      isTestCaseActor("diego+10@silentwitness.ai", "acc_58715619ff50400c8330ceeba77c220d"),
    ).toBe(false);
    expect(isTestCaseActor("sandiegolaw@gmail.com", null)).toBe(false);
  });

  it("still prevents reconcile-contacts from creating a HubSpot contact for sachi+quantum@silentwitness.ai", () => {
    expect(isExcludedEmail("sachi+quantum@silentwitness.ai")).toEqual({
      excluded: true,
      reason: "internal",
    });
  });
});
