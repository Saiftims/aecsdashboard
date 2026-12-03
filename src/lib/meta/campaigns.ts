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
