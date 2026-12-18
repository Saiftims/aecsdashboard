/** Shared types and pure page-context helpers for the in-dashboard AI chat widget.
 *
 * Used by both client components (Shell, ChatWidget, CsWorkspace, FirmPage)
 * and server-side prompt construction (assistant.ts, /api/chat). */

export interface PageContextAccountPreview {
  companyId: string;
  firm: string;
  owner?: string | null;
  plan?: string | null;
  mrr?: number | null;
  healthBucket?: string | null;
  healthScore?: number | null;
  onboardingPct?: number | null;
  cycleCases?: number | null;
  cycleAllowance?: number | null;
  daysSinceLastCase?: number | null;
  renewalDays?: number | null;
  nextAction?: string | null;
  expansion?: boolean;
  priorityWhy?: string | null;
}

export interface WebPageContext {
  /** Current Next.js pathname, e.g. "/cs" or "/firms/428093705407". */
  pathname: string;
  /** Human-readable tab/page name, e.g. "Customer success" or "Firm detail". */
  pageTitle: string;
  /** Short badge label shown in the chat header, e.g. "Customer success · At risk (64)". */
  badgeLabel?: string;
  /** Extra description of what the user is viewing right now. */
  summary?: string;
  /** When viewing a single firm (/firms/[id]), its HubSpot company ID and profile. */
  firm?: {
    companyId: string;
    name: string;
    domain?: string | null;
    segment?: string | null;
    health?: string | null;
    casesLifetime?: number | null;
    cases30d?: number | null;
    cms?: string | null;
  };
  /** Active filters/controls on the current screen (e.g. /cs owner, date range, KPI tile, filters). */
  activeFilters?: Record<string, string | number | boolean | null>;
  /** Summary counts for the currently visible slice (e.g. filtered CS accounts). */
  visibleMetrics?: Record<string, string | number | null>;
  /** Top currently visible accounts so follow-up questions like "these accounts" resolve immediately. */
  visibleAccounts?: PageContextAccountPreview[];
  /** Current top priorities shown on the screen (e.g. Today's priorities on /cs). */
  topPriorities?: PageContextAccountPreview[];
}

export interface SuggestedPrompt {
  label: string;
  prompt: string;
}

/** Derive baseline page metadata from a dashboard URL pathname. */
export function describeRoute(pathname: string): {
  pageTitle: string;
  badgeLabel: string;
  firmId: string | null;
  drillMetric: string | null;
} {
  const clean = (pathname || "/").split("?")[0].replace(/\/+$/, "") || "/";
  if (clean === "/") {
    return { pageTitle: "Executive overview", badgeLabel: "Executive", firmId: null, drillMetric: null };
  }
  if (clean === "/cs") {
    return { pageTitle: "Customer success", badgeLabel: "Customer success", firmId: null, drillMetric: null };
  }
  if (clean === "/ae") {
    return { pageTitle: "Sales (AE)", badgeLabel: "Sales (AE)", firmId: null, drillMetric: null };
  }
  if (clean === "/activity") {
    return { pageTitle: "Activity & funnel", badgeLabel: "Activity & funnel", firmId: null, drillMetric: null };
  }
  if (clean === "/marketing") {
    return { pageTitle: "Marketing", badgeLabel: "Marketing", firmId: null, drillMetric: null };
  }
  if (clean === "/product" || clean.startsWith("/product/")) {
    const sub = clean === "/product/ui" ? "New UI port review" : "Product";
    return { pageTitle: sub, badgeLabel: sub, firmId: null, drillMetric: null };
  }
  if (clean === "/firms") {
    return { pageTitle: "Firms directory", badgeLabel: "Firms", firmId: null, drillMetric: null };
  }
  if (clean.startsWith("/firms/")) {
    const firmId = clean.slice("/firms/".length).split("/")[0] || null;
    return { pageTitle: "Firm profile", badgeLabel: firmId ? `Firm · ${firmId}` : "Firm profile", firmId, drillMetric: null };
  }
  if (clean.startsWith("/drill/")) {
    const drillMetric = decodeURIComponent(clean.slice("/drill/".length));
    return { pageTitle: `Metric drill (${drillMetric})`, badgeLabel: `Drill · ${drillMetric}`, firmId: null, drillMetric };
  }
  if (clean === "/data-quality") {
    return { pageTitle: "Data quality", badgeLabel: "Data quality", firmId: null, drillMetric: null };
  }
  if (clean === "/health") {
    return { pageTitle: "System health", badgeLabel: "System health", firmId: null, drillMetric: null };
  }
  if (clean === "/settings") {
    return { pageTitle: "Settings", badgeLabel: "Settings", firmId: null, drillMetric: null };
  }
  return { pageTitle: "GTM Dashboard", badgeLabel: "GTM Dashboard", firmId: null, drillMetric: null };
}

/** Suggested quick prompts tailored to the active dashboard tab & context. */
export function suggestedPromptsForContext(ctx: WebPageContext): SuggestedPrompt[] {
  const path = ctx.pathname || "/";
  if (ctx.firm) {
    const n = ctx.firm.name;
    return [
      { label: `Last meeting & next steps for ${n}`, prompt: `Summarize our last meeting, key takeaways, and open next steps for ${n}.` },
      { label: "Recent notes, emails & objections", prompt: `What are the most recent HubSpot notes, emails, texts, and any price objections for ${n}?` },
      { label: "Usage, renewal & case pace", prompt: `How is ${n}'s current plan usage, renewal date, and recent case submission pace?` },
      { label: "Draft a short check-in email", prompt: `Draft a brief, personalized check-in email for ${n} grounded in our latest call notes and case activity.` },
    ];
  }
  if (path === "/cs") {
    const hasFilter = ctx.activeFilters && Object.values(ctx.activeFilters).some((v) => v != null && v !== "" && v !== "all" && v !== false);
    if (hasFilter) {
      return [
        { label: "Who should I call first in this view?", prompt: "Out of the accounts currently filtered on my Customer Success view, who should I call first and why?" },
        { label: "Last meeting notes on top at-risk firms", prompt: "What happened in our last meetings with the top at-risk accounts in this view?" },
        { label: "Renewals with unused cases", prompt: "Which accounts are renewing in the next 14 days with unused cases remaining?" },
        { label: "Expansion opportunities right now", prompt: "Which customer accounts have expansion potential right now and what is the signal?" },
      ];
    }
    return [
      { label: "Who should I prioritize today?", prompt: "Which Customer Success accounts should I prioritize calling today and why?" },
      { label: "Renewing soon with unused cases", prompt: "Which active subscribers are renewing in the next 14 days with unused cases left?" },
      { label: "Active accounts quiet 30+ days", prompt: "Which paying accounts haven't submitted a case in 30+ days, and what was our last touch or meeting with them?" },
      { label: "Expansion candidates right now", prompt: "Which accounts have expansion potential right now and what should we pitch?" },
    ];
  }
  if (path === "/ae") {
    return [
      { label: "Missed opportunities & unanswered messages", prompt: "What unanswered emails, SMS, cold leads, or overdue follow-ups need attention right now?" },
      { label: "Recent demo no-shows to chase", prompt: "Which recent demo no-shows haven't been rebooked yet?" },
      { label: "Prep me for today's scheduled calls", prompt: "Prep me for today's scheduled calls with firm context and recent notes." },
      { label: "Speed to lead & booking pace", prompt: "How is our 7-day speed to lead and demos per qualified lead trending?" },
    ];
  }
  if (path === "/marketing") {
    return [
      { label: "30-day Meta spend & CPL by campaign", prompt: "Break down our last 30 days of Meta ad spend, leads, and CPL by campaign across both ad accounts." },
      { label: "Top performing ads this month", prompt: "Which Meta ads are driving the most leads and lowest CPL this month?" },
      { label: "Blended CAC vs Channel CAC", prompt: "What is our current Blended CAC, Meta+FlyTech Channel CAC, and LTV/CAC payback?" },
    ];
  }
  if (path === "/activity") {
    return [
      { label: "This month vs Option B targets", prompt: "How are we tracking this month on MQLs, demos booked/run, new firms, cases, and revenue vs target?" },
      { label: "Current Blended CAC & LTV", prompt: "Give me our latest Blended CAC, 36-month LTV, and payback months." },
      { label: "7-day rep activity & speed to lead", prompt: "Summarize the last 7 days of AE and CS activity, speed to lead, and funnel conversion." },
    ];
  }
  if (path === "/health") {
    return [
      { label: "Any failing feeds or data traps?", prompt: "Summarize all current System Health warnings, failing sync feeds, and active data traps." },
      { label: "Meta token & freshness check", prompt: "Check our sync freshness watermarks and Meta token expiry status." },
    ];
  }
  return [
    { label: "How is revenue & MRR tracking MTD?", prompt: "How is our month-to-date revenue (subscription vs transactional) and live MRR tracking vs target?" },
    { label: "Top CS accounts needing attention", prompt: "Which customer accounts are most at risk or renewing soon with unused cases?" },
    { label: "Unanswered emails, SMS & no-shows", prompt: "What missed opportunities, unanswered prospect replies, or demo no-shows need action today?" },
    { label: "Recent Read.ai call objections", prompt: "What price objections or recurring customer questions came up on recent Read.ai calls?" },
  ];
}

/** Serialize a WebPageContext into a compact, high-signal prompt section for Claude. */
export function formatPageContextForPrompt(ctx: WebPageContext | null | undefined): string {
  if (!ctx) return "";
  const lines: string[] = [
    "CURRENT DASHBOARD PAGE CONTEXT (what the rep is looking at right now):",
    `- Route: ${ctx.pathname} (${ctx.pageTitle})`,
  ];
  if (ctx.summary) lines.push(`- View summary: ${ctx.summary}`);
  if (ctx.firm) {
    const f = ctx.firm;
    const parts = [
      `company_id=${f.companyId}`,
      `name="${f.name}"`,
      f.domain ? `domain=${f.domain}` : null,
      f.segment ? `segment=${f.segment}` : null,
      f.cms ? `cms=${f.cms}` : null,
      f.health ? `health=${f.health}` : null,
      f.casesLifetime != null ? `cases_lifetime=${f.casesLifetime}` : null,
      f.cases30d != null ? `cases_30d=${f.cases30d}` : null,
    ].filter(Boolean);
    lines.push(`- Active firm record on screen: ${parts.join(", ")}`);
    lines.push("  -> If the rep refers to 'this firm', 'this account', 'them', 'last meeting', or 'notes', immediately call get_firm_dossier with this company_id.");
  }
  if (ctx.activeFilters && Object.keys(ctx.activeFilters).length) {
    const active = Object.entries(ctx.activeFilters)
      .filter(([, v]) => v != null && v !== "" && v !== "all" && v !== false)
      .map(([k, v]) => `${k}=${String(v)}`);
    if (active.length) lines.push(`- Active filters on screen: ${active.join(", ")}`);
  }
  if (ctx.visibleMetrics && Object.keys(ctx.visibleMetrics).length) {
    const m = Object.entries(ctx.visibleMetrics)
      .filter(([, v]) => v != null && v !== "")
      .map(([k, v]) => `${k}=${String(v)}`);
    if (m.length) lines.push(`- Visible KPIs on screen: ${m.join(", ")}`);
  }
  if (ctx.topPriorities?.length) {
    lines.push("- Today's priorities currently shown on screen:");
    for (const p of ctx.topPriorities.slice(0, 6)) {
      lines.push(
        `  • ${p.firm} (company_id=${p.companyId}, plan=${p.plan ?? "n/a"}, mrr=$${p.mrr ?? 0}, health=${p.healthBucket ?? "n/a"}${p.healthScore != null ? ` ${p.healthScore}` : ""}${p.renewalDays != null ? `, renews in ${p.renewalDays}d` : ""}) — ${p.priorityWhy ?? p.nextAction ?? ""}`,
      );
    }
  }
  if (ctx.visibleAccounts?.length) {
    lines.push(`- Sample of currently filtered accounts on screen (showing ${Math.min(ctx.visibleAccounts.length, 15)}):`);
    for (const a of ctx.visibleAccounts.slice(0, 15)) {
      const usage = a.cycleAllowance != null ? `${a.cycleCases ?? 0}/${a.cycleAllowance} cycle` : `${a.cycleCases ?? 0} cycle`;
      const last = a.daysSinceLastCase != null ? `last case ${a.daysSinceLastCase}d ago` : "no cases";
      lines.push(
        `  • ${a.firm} (id=${a.companyId}, owner=${a.owner ?? "unassigned"}, plan=${a.plan ?? "n/a"}, mrr=$${a.mrr ?? 0}, health=${a.healthBucket ?? "n/a"}${a.healthScore != null ? ` ${a.healthScore}` : ""}, usage=${usage}, ${last}${a.renewalDays != null ? `, renews ${a.renewalDays}d` : ""}${a.expansion ? ", expansion" : ""})`,
      );
    }
  }
  return lines.join("\n");
}
