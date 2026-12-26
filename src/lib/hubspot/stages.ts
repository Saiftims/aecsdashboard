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
  qualifiedCold: "5656197329",
  /** Added 2026-10-13: every new Meta form fill lands here under Alex. */
  unqualified: "6219565278",
  expleeMql: "6640466117",
  mql: "5242041534",
  attemptingContact: "5242041535",
  connected: "5656197328",
  demoScheduled: "5242041536",
  demoNoShow: "6718840010",
  /** RETIRING: "No show/No response after demo". Mixes people who missed a demo
   * with people who went quiet after one; split into demoNoShow / postDemo. */
  noShowAfterDemo: "6640672966",
  demoCompleted: "5603791089",
  postDemo: "6718850291",
  /** RETIRING: "Expected first case submission". */
  expectedFirstCase: "6701649131",
  onboardingScheduled: "6718840011",
  onboardingNoShow: "6718840012",
  onboardingCompleted: "6718840013",
  closedWon: "closedwon",
  closedLost: "closedlost",
  notAFit: "6718840014",
  firstCaseNurture: "6701650109",
  nurture: "5243024611",
  webinarRegistrations: "6640672965",
} as const;

/** Board order in HubSpot (`pipeline_2027.py` in the agent repo sets it). */
export const SALES_STAGE_ORDER: string[] = Object.values(SALES_STAGES);

/** Stages being emptied: still labelled and counted, not offered for new moves. */
export const RETIRING_STAGES = new Set<string>([
  SALES_STAGES.noShowAfterDemo, SALES_STAGES.expectedFirstCase,
]);

export const SALES_STAGE_LABELS: Record<string, string> = {
  [SALES_STAGES.qualifiedCold]: "Qualified Cold",
  [SALES_STAGES.unqualified]: "Unqualified Lead",
  [SALES_STAGES.expleeMql]: "Explee MQL",
  [SALES_STAGES.mql]: "New MQL",
  [SALES_STAGES.attemptingContact]: "Attempting Contact",
  [SALES_STAGES.connected]: "Connected",
  [SALES_STAGES.demoScheduled]: "Demo Scheduled",
  [SALES_STAGES.demoNoShow]: "Demo No-Show",
  [SALES_STAGES.noShowAfterDemo]: "No show/No response after demo",
  [SALES_STAGES.demoCompleted]: "Demo Completed",
  [SALES_STAGES.postDemo]: "Post-Demo Follow-Up",
  [SALES_STAGES.expectedFirstCase]: "Expected first case submission",
  [SALES_STAGES.onboardingScheduled]: "Onboarding Scheduled",
  [SALES_STAGES.onboardingNoShow]: "Onboarding No-Show",
  [SALES_STAGES.onboardingCompleted]: "Onboarding Completed",
  [SALES_STAGES.closedWon]: "Closed Won",
  [SALES_STAGES.closedLost]: "Closed Lost",
  [SALES_STAGES.notAFit]: "Not a Fit Right Now",
  [SALES_STAGES.firstCaseNurture]: "First Case Submission - Nurture",
  [SALES_STAGES.nurture]: "Nurture",
  [SALES_STAGES.webinarRegistrations]: "Webinar registrations",
};

/** How far a deal in each stage has PROVABLY got. One table for every funnel;
 * the pages used to carry their own copies. Parked and lost stages count as a
 * lead only, because the stage says nothing about how far the deal went. */
export const FUNNEL = {
  lead: 1, contacted: 2, connected: 3, demoBooked: 4, demoAttended: 5,
  onboardingBooked: 6, onboarded: 7, won: 8,
} as const;

export const SALES_STAGE_RANK: Record<string, number> = {
  [SALES_STAGES.mql]: FUNNEL.lead,
  [SALES_STAGES.attemptingContact]: FUNNEL.contacted,
  [SALES_STAGES.connected]: FUNNEL.connected,
  [SALES_STAGES.demoScheduled]: FUNNEL.demoBooked,
  [SALES_STAGES.demoNoShow]: FUNNEL.demoBooked,
  [SALES_STAGES.demoCompleted]: FUNNEL.demoAttended,
  [SALES_STAGES.postDemo]: FUNNEL.demoAttended,
  [SALES_STAGES.expectedFirstCase]: FUNNEL.demoAttended,
  [SALES_STAGES.onboardingScheduled]: FUNNEL.onboardingBooked,
  [SALES_STAGES.onboardingNoShow]: FUNNEL.onboardingBooked,
  [SALES_STAGES.onboardingCompleted]: FUNNEL.onboarded,
  [SALES_STAGES.closedWon]: FUNNEL.won,
  [SALES_STAGES.closedLost]: FUNNEL.lead,
  [SALES_STAGES.notAFit]: FUNNEL.lead,
  [SALES_STAGES.firstCaseNurture]: FUNNEL.lead,
  [SALES_STAGES.nurture]: FUNNEL.lead,
  // noShowAfterDemo is left out on purpose: an hourly job was filling it with
  // contact-less deals, so it proves nothing until it has been emptied.
};

export const stageRank = (stage: string | null | undefined): number =>
  SALES_STAGE_RANK[stage ?? ""] ?? 0;

/** Deals somebody is expected to be working. */
export const OPEN_SALES_STAGES = new Set<string>([
  SALES_STAGES.qualifiedCold, SALES_STAGES.mql, SALES_STAGES.attemptingContact,
  SALES_STAGES.connected, SALES_STAGES.demoScheduled, SALES_STAGES.demoNoShow,
  SALES_STAGES.demoCompleted, SALES_STAGES.postDemo, SALES_STAGES.expectedFirstCase,
  SALES_STAGES.onboardingScheduled, SALES_STAGES.onboardingNoShow,
  SALES_STAGES.onboardingCompleted,
]);

/** Stages Alex owns outside California (mirror of ALEX_STAGES in config.py). A
 * missed demo is his to re-book (owner, 2026-12-26). */
export const ALEX_STAGES = new Set<string>([
  SALES_STAGES.unqualified, SALES_STAGES.mql, SALES_STAGES.attemptingContact,
  SALES_STAGES.connected, SALES_STAGES.demoNoShow,
]);

/** Older activation tracking, stored in the `sw_activation_stage` property of
 * the SALES deal. The Customer Success pipeline above is what replaces it. */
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
