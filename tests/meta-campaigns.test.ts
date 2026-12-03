import { describe, expect, it } from "vitest";
import { inHouseQualified, isInHouseCampaign, saidNoToPersonalInjury } from "@/lib/meta/campaigns";
import { sumSpendByDay } from "@/lib/meta/client";

describe("sumSpendByDay", () => {
  const day = (d: string, spendCents: number, leads = 0) => ({ day: d, spendCents, impressions: spendCents * 2, clicks: 3, leads });

  it("adds the accounts together day by day", () => {
    const flytech = [day("2026-12-01", 60000, 5), day("2026-12-02", 61000, 4)];
    const inHouse = [day("2026-12-02", 25000, 2), day("2026-12-03", 24000, 1)];
    expect(sumSpendByDay([flytech, inHouse])).toEqual([
      { day: "2026-12-01", spendCents: 60000, impressions: 120000, clicks: 3, leads: 5 },
      { day: "2026-12-02", spendCents: 86000, impressions: 172000, clicks: 6, leads: 6 },
      { day: "2026-12-03", spendCents: 24000, impressions: 48000, clicks: 3, leads: 1 },
    ]);
  });

  it("is unchanged by an account that has not spent yet, and does not mutate its input", () => {
    const flytech = [day("2026-12-01", 60000, 5)];
    expect(sumSpendByDay([flytech, []])).toEqual(flytech);
    sumSpendByDay([flytech, [day("2026-12-01", 100)]]);
    expect(flytech[0].spendCents).toBe(60000);
  });
});

describe("isInHouseCampaign", () => {
  it("recognises the in-house campaign by its name prefix", () => {
    expect(isInHouseCampaign("SW_InHouse_Leads")).toBe(true);
    expect(isInHouseCampaign("SW_InHouse_Retargeting_2027")).toBe(true);
    expect(isInHouseCampaign("  sw_inhouse_leads ")).toBe(true);
  });

  it("leaves FlyTech's campaigns and unnamed leads alone - the sheet decides those", () => {
    expect(isInHouseCampaign("FlyTech_Leads")).toBe(false);
    expect(isInHouseCampaign("FlyTech_Submissions")).toBe(false);
    expect(isInHouseCampaign("Leads SW_InHouse")).toBe(false);
    expect(isInHouseCampaign(null)).toBe(false);
    expect(isInHouseCampaign(undefined)).toBe(false);
    expect(isInHouseCampaign("")).toBe(false);
  });
});

describe("inHouseQualified", () => {
  const form = (pi: string, side = "plaintiff") => ({
    "do_you_handle_personal_injury_cases?": pi,
    "do_you_handle_plaintiff_or_defense_cases?": side,
    full_name: "A Lawyer",
    company_name: "No Limit Law",
  });

  it("qualifies an in-house lead on arrival", () => {
    expect(inHouseQualified("SW_InHouse_Leads", form("yes"))).toBe(true);
    expect(inHouseQualified("SW_InHouse_Leads", form("yes", "defense"))).toBe(true);
    expect(inHouseQualified("SW_InHouse_Leads", {})).toBe(true);
    expect(inHouseQualified("SW_InHouse_Leads", null)).toBe(true);
  });

  it("does not qualify one who answered No to personal injury - FlyTech's form closes on that answer", () => {
    expect(inHouseQualified("SW_InHouse_Leads", form("no"))).toBe(false);
    expect(inHouseQualified("SW_InHouse_Leads", form(" No "))).toBe(false);
    expect(saidNoToPersonalInjury({ "does_you_handle_personal_injury_cases?": "no" })).toBe(true);
  });

  it("reads only the personal-injury question, never another field that happens to say no", () => {
    expect(saidNoToPersonalInjury({ "do_you_handle_personal_injury_cases?": "yes", company_name: "no" })).toBe(false);
    expect(saidNoToPersonalInjury({ "do_you_handle_plaintiff_or_defense_cases?": "no" })).toBe(false);
  });

  it("never qualifies a FlyTech lead - the sheet decides those", () => {
    expect(inHouseQualified("FlyTech_Leads", form("yes"))).toBe(false);
  });
});
