import { NextResponse } from "next/server";
import { z } from "zod";
import { logAudit } from "@/lib/audit";
import { saveSetting } from "@/lib/settings";
import { currentAppUser } from "@/lib/supabase/server";

const ALLOWED_KEYS = new Set([
  "default_case_price", "at_risk_inactivity_days", "first_case_target_days",
  "second_case_target_days", "healthy_cases_per_30d", "stalled_deal_days",
  "hubspot_portal_id", "hubspot_sales_pipeline_id",
  "ae_weekly_targets", "cs_targets", "ae_scorecard_weights", "cs_scorecard_weights",
  "dashboard_timezone", "sla_first_contact_hours",
  "daily_calls_target", "daily_emails_target", "daily_followups_target",
  "daily_new_leads_target", "daily_tasks_target",
  "ae_daily_activity_target", "cs_daily_activity_target",
  "ae_daily_calls_target", "ae_daily_emails_target",
  "monthly_mqls_target", "monthly_demos_target", "monthly_new_firms_target",
  "monthly_cases_target", "monthly_revenue_target", "monthly_targets_by_month",
  "burn_basis_month", "burn_method", "burn_excluded_payees", "auto_stage_moves",
  // Ledgers the Settings page already shows but this list never admitted, so
  // their Save button answered 400 until 2026-11-02.
  "people_cost_by_month", "agency_cost_by_month",
  "monthly_ad_spend", "ad_spend_by_month", "ad_lead_share_pct", "monthly_team_cost", "gross_margin_pct",
]);

const schema = z.object({ key: z.string(), value: z.unknown() });

export async function POST(req: Request) {
  const user = await currentAppUser();
  if (!user) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });

  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success || !ALLOWED_KEYS.has(parsed.data.key)) {
    return NextResponse.json({ error: "invalid setting" }, { status: 400 });
  }
  await saveSetting(parsed.data.key, parsed.data.value, user.id);
  await logAudit({
    actor: user.id, actorEmail: user.email, action: "settings.update",
    objectType: "setting", objectId: parsed.data.key,
    payload: parsed.data, hubspotResult: "n/a",
  });
  return NextResponse.json({ ok: true });
}
