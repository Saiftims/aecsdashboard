/** Canonical HubSpot stage ids/labels (EU portal 148349267, pipeline `default`).
 * IDs verified by the Phase-1 migration; labels are display-only and may be
 * re-fetched live, but ids are stable. */

export const SALES_PIPELINE_ID = "default";
/** Customer Success pipeline: one deal per firm, cached in `cs_deals` and never
 * in `deals`, so it can never count in a sales funnel or as revenue won. */
export const CS_PIPELINE_ID = "3998848195";

export const CS_STAGES = {
  attorneyOnboardingScheduled: "5778719933",
  discoveryCallScheduled: "5778719932",
  onboardingNoShow: "5778719934",
  firstCasePending: "5778719935",
  firstCaseSubmitted: "5778719936",
  teamOnboarding: "5778719937",
  activated: "5778719938",
  activeAccount: "5778719940",
  reengagement: "5778719941",
  cancelledOrPaused: "5778719943",
  didNotStart: "5778719942",
} as const;

/** Board order. */
export const CS_STAGE_ORDER: string[] = Object.values(CS_STAGES);

export const CS_STAGE_LABELS: Record<string, string> = {
  [CS_STAGES.attorneyOnboardingScheduled]: "Attorney Onboarding Scheduled",
  [CS_STAGES.discoveryCallScheduled]: "Discovery Call Scheduled",
  [CS_STAGES.onboardingNoShow]: "Initial Onboarding No-Show",
  [CS_STAGES.firstCasePending]: "First Case Submission Pending",
  [CS_STAGES.firstCaseSubmitted]: "First Case Submitted",
  [CS_STAGES.teamOnboarding]: "Team Onboarding In Progress",
  [CS_STAGES.activated]: "Activated / Training Completed",
  [CS_STAGES.activeAccount]: "Active Account",
  [CS_STAGES.reengagement]: "Re-engagement Required",
  [CS_STAGES.cancelledOrPaused]: "Cancellation / Pause",
  [CS_STAGES.didNotStart]: "Did Not Start",
};

/** Whether a HubSpot deal belongs in the sales cache. A deal with no pipeline
 * value predates the second pipeline and is a sales deal. */
export function isSalesPipeline(pipeline: string | null | undefined): boolean {
  return !pipeline || pipeline === SALES_PIPELINE_ID;
}

export const SALES_STAGES = {
  /** Added 2026-10-13: every new Meta form fill lands here under Alex. */
  unqualified: "6219565278",
  mql: "5242041534",
  expleeMql: "6640466117",
  attemptingContact: "5242041535",
  connected: "5656197328",
  qualified: "5656197329",
  noShowAfterDemo: "6640672966",
  demoScheduled: "5242041536",
  demoCompleted: "5603791089",
  firstCaseIdentified: "5242041537",
  firstCaseCommitted: "5656264907",
  closedWon: "closedwon",
  closedLost: "closedlost",
  nurture: "5243024611",
  webinarRegistrations: "6640672965",
} as const;

export const SALES_STAGE_ORDER: string[] = [
  SALES_STAGES.unqualified,
  SALES_STAGES.mql,
  SALES_STAGES.expleeMql,
  SALES_STAGES.attemptingContact,
  SALES_STAGES.connected,
  SALES_STAGES.qualified,
  SALES_STAGES.noShowAfterDemo,
  SALES_STAGES.demoScheduled,
  SALES_STAGES.demoCompleted,
  SALES_STAGES.firstCaseIdentified,
  SALES_STAGES.firstCaseCommitted,
  SALES_STAGES.closedWon,
  SALES_STAGES.closedLost,
  SALES_STAGES.nurture,
  SALES_STAGES.webinarRegistrations,
];

export const SALES_STAGE_LABELS: Record<string, string> = {
  [SALES_STAGES.unqualified]: "Unqualified Lead",
  [SALES_STAGES.mql]: "New MQL",
  [SALES_STAGES.expleeMql]: "Explee MQL",
  [SALES_STAGES.attemptingContact]: "Attempting Contact",
  [SALES_STAGES.connected]: "Connected",
  [SALES_STAGES.qualified]: "Qualified",
  [SALES_STAGES.noShowAfterDemo]: "No show/No response after demo",
  [SALES_STAGES.demoScheduled]: "Demo Scheduled",
  [SALES_STAGES.demoCompleted]: "Demo Completed",
  [SALES_STAGES.firstCaseIdentified]: "First Case Identified",
  [SALES_STAGES.firstCaseCommitted]: "First Case Committed",
  [SALES_STAGES.closedWon]: "Closed Won",
  [SALES_STAGES.closedLost]: "Closed Lost",
  [SALES_STAGES.nurture]: "Nurture",
  [SALES_STAGES.webinarRegistrations]: "Webinar registrations",
};

/** Virtual activation pipeline: stored in the `sw_activation_stage` deal
 * property because the current HubSpot tier allows only one deal pipeline. */
export const ACTIVATION_STAGES = [
  "handoff_pending",
  "onboarding_scheduled",
  "onboarding_completed",
  "first_case_identified",
  "first_case_submitted",
  "first_case_delivered",
  "activated",
  "repeat_user",
  "healthy_account",
  "at_risk",
  "reactivation_in_progress",
  "churned_or_inactive",
] as const;

export type ActivationStage = (typeof ACTIVATION_STAGES)[number];

export const ACTIVATION_STAGE_LABELS: Record<ActivationStage, string> = {
  handoff_pending: "Handoff Pending",
  onboarding_scheduled: "Onboarding Scheduled",
  onboarding_completed: "Onboarding Completed",
  first_case_identified: "First Case Identified",
  first_case_submitted: "First Case Submitted",
  first_case_delivered: "First Case Delivered",
  activated: "Activated",
  repeat_user: "Repeat User",
  healthy_account: "Healthy Account",
  at_risk: "At Risk",
  reactivation_in_progress: "Reactivation in Progress",
  churned_or_inactive: "Churned or Inactive",
};

/** Rank for "never downgrade" automation decisions. */
export const ACTIVATION_RANK: Record<ActivationStage, number> = {
  handoff_pending: 1,
  onboarding_scheduled: 2,
  onboarding_completed: 3,
  first_case_identified: 4,
  first_case_submitted: 5,
  first_case_delivered: 6,
  activated: 7,
  repeat_user: 8,
  healthy_account: 9,
  at_risk: 4.5, // parked lane; movement handled by explicit rules, not rank
  reactivation_in_progress: 4.6,
  churned_or_inactive: 0,
};

export function hubspotDealUrl(portalId: string, dealId: string): string {
  return `https://app-eu1.hubspot.com/contacts/${portalId}/record/0-3/${dealId}`;
}

export function hubspotCompanyUrl(portalId: string, companyId: string): string {
  return `https://app-eu1.hubspot.com/contacts/${portalId}/record/0-2/${companyId}`;
}
