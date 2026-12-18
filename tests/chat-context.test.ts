import { describe, expect, it } from "vitest";
import {
  describeRoute,
  formatPageContextForPrompt,
  suggestedPromptsForContext,
  type WebPageContext,
} from "@/lib/chat-context";
import { assistantSystemPrompt } from "@/lib/slack/assistant";

describe("In-dashboard chat widget context", () => {
  it("describes dashboard routes and extracts firm IDs and drill metrics", () => {
    expect(describeRoute("/cs")).toMatchObject({ pageTitle: "Customer success", firmId: null });
    expect(describeRoute("/firms/428093705407")).toMatchObject({
      pageTitle: "Firm profile",
      firmId: "428093705407",
    });
    expect(describeRoute("/drill/month_booked_2026-12")).toMatchObject({
      drillMetric: "month_booked_2026-12",
    });
    expect(describeRoute("/")).toMatchObject({ pageTitle: "Executive overview" });
  });

  it("tailors suggested prompts to firm pages, filtered CS views, and other tabs", () => {
    const firmCtx: WebPageContext = {
      pathname: "/firms/123",
      pageTitle: "Firm profile",
      firm: { companyId: "123", name: "Stitt Vu Trial Lawyers" },
    };
    const firmPrompts = suggestedPromptsForContext(firmCtx);
    expect(firmPrompts[0].label).toContain("Stitt Vu Trial Lawyers");

    const csFiltered: WebPageContext = {
      pathname: "/cs",
      pageTitle: "Customer success",
      activeFilters: { kpiTile: "At risk", territory: "CA" },
    };
    const csFilteredPrompts = suggestedPromptsForContext(csFiltered);
    expect(csFilteredPrompts[0].label).toContain("this view");

    const csAll: WebPageContext = { pathname: "/cs", pageTitle: "Customer success" };
    expect(suggestedPromptsForContext(csAll)[0].label).toContain("prioritize today");
  });

  it("formats live CS filters, metrics, priorities, and firm context into the web system prompt", () => {
    const ctx: WebPageContext = {
      pathname: "/cs",
      pageTitle: "Customer success",
      badgeLabel: "Customer success · At risk (12)",
      summary: "Viewing 12 of 128 customer accounts (table view, date range: 30d).",
      activeFilters: { kpiTile: "At risk", territory: "CA", cms: "Filevine" },
      visibleMetrics: { matchingAccounts: 12, atRisk: 12, visibleMrrUsd: 4200 },
      topPriorities: [
        {
          companyId: "555",
          firm: "Stitt Vu Trial Lawyers",
          plan: "Solo",
          mrr: 300,
          healthBucket: "risk",
          healthScore: 15,
          priorityWhy: "Stripe subscription payment is past due.",
        },
      ],
      visibleAccounts: [
        {
          companyId: "555",
          firm: "Stitt Vu Trial Lawyers",
          owner: "Chris Sanz",
          plan: "Solo",
          mrr: 300,
          healthBucket: "risk",
          healthScore: 15,
          cycleCases: 0,
          cycleAllowance: 2,
          daysSinceLastCase: 37,
        },
      ],
    };

    const block = formatPageContextForPrompt(ctx);
    expect(block).toContain("Route: /cs (Customer success)");
    expect(block).toContain("kpiTile=At risk");
    expect(block).toContain("territory=CA");
    expect(block).toContain("Stitt Vu Trial Lawyers");
    expect(block).toContain("company_id=555");

    const webPrompt = assistantSystemPrompt("web", ctx);
    expect(webPrompt).toContain("CURRENT DASHBOARD PAGE CONTEXT");
    expect(webPrompt).toContain("get_cs_portfolio");
    expect(webPrompt).toContain("[Firm Name](/firms/<company_id>)");

    // Slack prompt stays untouched and uses Slack mrkdwn
    const slackPrompt = assistantSystemPrompt("slack");
    expect(slackPrompt).toContain("Slack mrkdwn");
    expect(slackPrompt).not.toContain("CURRENT DASHBOARD PAGE CONTEXT");
  });
});
