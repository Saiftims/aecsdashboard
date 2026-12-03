/** Which Meta campaigns are run in-house rather than by FlyTech.
 *
 * FlyTech's campaign (`FlyTech_Leads`, ad account act_993053423296349) is
 * screened by FlyTech: a form fill is an MQL only once the person is on its
 * sheet. The in-house campaign (`SW_InHouse_Leads`, ad account
 * act_28858447950500592, built December 2026) has no sheet behind it, so its
 * leads go straight to New MQL for Alex and count as qualified (the owner's
 * decision in the in-house campaign plan, December 2026; FlyTech's leads keep
 * the sheet rule).
 *
 * The key is the campaign NAME prefix, which Meta stamps on every lead
 * record; any future in-house campaign must be named `SW_InHouse...` to get
 * the same treatment. Pure, so the sync and the leads report agree. */
export const IN_HOUSE_CAMPAIGN_PREFIX = "SW_InHouse";

export function isInHouseCampaign(campaignName: string | null | undefined): boolean {
  return (campaignName ?? "").trim().toLowerCase().startsWith(IN_HOUSE_CAMPAIGN_PREFIX.toLowerCase());
}

/** Did the person answer No to the form's personal-injury question?
 *
 * FlyTech's forms close on that answer - none of its 659 archived leads
 * carries a No - and that logic can only be set in Ads Manager's form
 * builder, not through the API the in-house form was made with (owner,
 * 2026-12-03: "customers can select no and then fill the form ... make it
 * match exactly what flytech does"). Matched on the question key, which has
 * been worded six ways across the forms but always names personal injury. */
export function saidNoToPersonalInjury(answers: Record<string, unknown> | null | undefined): boolean {
  return Object.entries(answers ?? {}).some(([key, value]) =>
    /personal[_ ]injury/i.test(key) && String(value ?? "").trim().toLowerCase() === "no");
}

/** An in-house lead is qualified on arrival UNLESS it said No to personal
 * injury: that one lands in Unqualified Lead and counts as `metaUnqualified`.
 * Once the in-house ads run on a form that closes on No, as FlyTech's does,
 * no such lead arrives and this is only a backstop. */
export function inHouseQualified(campaignName: string | null | undefined, answers: Record<string, unknown> | null | undefined): boolean {
  return isInHouseCampaign(campaignName) && !saidNoToPersonalInjury(answers);
}
