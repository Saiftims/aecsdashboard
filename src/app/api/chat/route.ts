/** Authenticated in-dashboard AI assistant endpoint.
 *
 * Uses the shared multi-tool Claude (`claude-sonnet-5-5`) agent in
 * `src/lib/slack/assistant.ts` with live HubSpot, Read.ai, Quo, Stripe,
 * PostHog, Calendly, Meta Ads, CS Portfolio, and web-search tools, plus
 * structured context about the dashboard page/filters/firm the rep is viewing.
 *
 * Strictly READ-ONLY: zero CRM/DB mutations. */
import { NextResponse } from "next/server";
import { z } from "zod";
import { runDashboardAssistant } from "@/lib/slack/assistant";
import { currentAppUser } from "@/lib/supabase/server";
import type { WebPageContext } from "@/lib/chat-context";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const accountPreviewSchema = z.object({
  companyId: z.string(),
  firm: z.string(),
  owner: z.string().nullable().optional(),
  plan: z.string().nullable().optional(),
  mrr: z.number().nullable().optional(),
  healthBucket: z.string().nullable().optional(),
  healthScore: z.number().nullable().optional(),
  onboardingPct: z.number().nullable().optional(),
  cycleCases: z.number().nullable().optional(),
  cycleAllowance: z.number().nullable().optional(),
  daysSinceLastCase: z.number().nullable().optional(),
  renewalDays: z.number().nullable().optional(),
  nextAction: z.string().nullable().optional(),
  expansion: z.boolean().optional(),
  priorityWhy: z.string().nullable().optional(),
});

const pageContextSchema = z.object({
  pathname: z.string().max(300),
  pageTitle: z.string().max(160),
  badgeLabel: z.string().max(160).optional(),
  summary: z.string().max(600).optional(),
  firm: z.object({
    companyId: z.string().max(80),
    name: z.string().max(200),
    domain: z.string().max(200).nullable().optional(),
    segment: z.string().max(60).nullable().optional(),
    health: z.string().max(60).nullable().optional(),
    casesLifetime: z.number().nullable().optional(),
    cases30d: z.number().nullable().optional(),
    cms: z.string().max(120).nullable().optional(),
  }).optional(),
  activeFilters: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
  visibleMetrics: z.record(z.string(), z.union([z.string(), z.number(), z.null()])).optional(),
  visibleAccounts: z.array(accountPreviewSchema).max(20).optional(),
  topPriorities: z.array(accountPreviewSchema).max(8).optional(),
});

const chatRequestSchema = z.object({
  message: z.string().trim().min(1).max(4000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        content: z.string().max(8000),
      }),
    )
    .max(16)
    .optional(),
  pageContext: pageContextSchema.nullable().optional(),
});

export async function POST(req: Request) {
  const user = await currentAppUser();
  if (!user) {
    return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid chat request", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  try {
    const result = await runDashboardAssistant({
      question: parsed.data.message,
      history: parsed.data.history,
      askerName: user.full_name ?? user.email,
      askerEmail: user.email,
      pageContext: (parsed.data.pageContext ?? null) as WebPageContext | null,
    });
    return NextResponse.json(result);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return NextResponse.json(
      { error: msg.slice(0, 300) },
      { status: 500 },
    );
  }
}
