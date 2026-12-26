import { redirect } from "next/navigation";
import { MappingEditor, SettingField, SyncButton } from "@/components/admin-widgets";
import { Badge, Card, CardBody, CardHeader, PageHeader, Table } from "@/components/ui";
import { loadSettings } from "@/lib/settings";
import { currentAppUser, selectAll, supabaseService } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function SettingsPage() {
  const user = await currentAppUser();
  if (!user) redirect("/login");

  const sb = supabaseService();
  const settings = await loadSettings();
  const [companiesRaw, { data: mappings }, { data: syncs }, cases] =
    await Promise.all([
      selectAll<{ hubspot_id: string; name: string | null; domain: string | null }>("companies", "hubspot_id, name, domain", "hubspot_id"),
      sb.from("firm_mapping").select("*"),
      sb.from("sync_runs").select("*").order("started_at", { ascending: false }).limit(15),
      selectAll<{ sw_account_id: string | null; sw_organization_id: string | null }>("cases", "sw_account_id, sw_organization_id", "case_id"),
    ]);
  const companies = [...companiesRaw].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));

  const mappingByCompany = new Map((mappings ?? []).map((m) => [m.hubspot_company_id, m]));
  const swIds = [...new Set(
    (cases ?? []).flatMap((c) => [c.sw_organization_id, c.sw_account_id]).filter(Boolean),
  )] as string[];
  const swOptions = swIds.map((id) => ({ id, label: id }));
  const lastOk = (syncs ?? []).find((s) => s.status === "ok");

  return (
    <div className="space-y-6">
      <PageHeader
        title="Admin Settings"
        actions={<>
          <SyncButton />
          <SyncButton full />
        </>}
      />

      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader title="Business thresholds" />
          <CardBody className="space-y-3">
            <SettingField settingKey="default_case_price" label="Default case price ($)" defaultValue={settings.defaultCasePrice} />
            <SettingField settingKey="first_case_target_days" label="First-case target (days after closed won)" defaultValue={settings.firstCaseTargetDays} />
            <SettingField settingKey="second_case_target_days" label="Second-case target (days)" defaultValue={settings.secondCaseTargetDays} />
            <SettingField settingKey="at_risk_inactivity_days" label="At-risk inactivity threshold (days)" defaultValue={settings.atRiskInactivityDays} />
            <SettingField settingKey="healthy_cases_per_30d" label="Healthy account: cases per 30 days" defaultValue={settings.healthyCasesPer30d} />
            <SettingField settingKey="stalled_deal_days" label="Stalled deal threshold (days without touch)" defaultValue={settings.stalledDealDays} />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Daily targets by role" />
          <CardBody className="space-y-3">
            <p className="text-xs text-zinc-500">
              AEs prospect and CSMs work a book of accounts, so each role is
              charted against its own number. The activity target is the total
              across every channel - calls, emails, texts and DMs - so a rep who
              gets there by texting has still done the day&apos;s work. Anyone
              not listed in <code>rep_roles</code> counts as an AE.
            </p>
            <SettingField settingKey="ae_daily_activity_target" label="AE total activity per day" defaultValue={settings.aeDailyActivityTarget} />
            <SettingField settingKey="cs_daily_activity_target" label="CSM total activity per day" defaultValue={settings.csDailyActivityTarget} />
            <p className="text-xs text-zinc-500">
              The per-channel numbers below are kept for reference only - nothing
              is measured against them since the activity target replaced them.
            </p>
            <SettingField settingKey="ae_daily_calls_target" label="AE calls per day" defaultValue={settings.aeDailyCallsTarget} />
            <SettingField settingKey="ae_daily_emails_target" label="AE emails per day" defaultValue={settings.aeDailyEmailsTarget} />
            <SettingField settingKey="daily_calls_target" label="CSM calls per day" defaultValue={settings.dailyCallsTarget} />
            <SettingField settingKey="daily_emails_target" label="CSM emails per day" defaultValue={settings.dailyEmailsTarget} />
            <SettingField settingKey="daily_followups_target" label="Follow-ups completed per day" defaultValue={settings.dailyFollowupsTarget} />
            <SettingField settingKey="daily_new_leads_target" label="New leads contacted per day (fallback when none arrive)" defaultValue={settings.dailyNewLeadsTarget} />
            <SettingField settingKey="daily_tasks_target" label="Tasks completed per day" defaultValue={settings.dailyTasksTarget} />
            <SettingField settingKey="sla_first_contact_hours" label="First-contact SLA (hours)" defaultValue={settings.slaFirstContactHours} />
            <SettingField settingKey="dashboard_timezone" label="Dashboard timezone (day boundaries)" defaultValue={settings.dashboardTimezone} type="text" />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Monthly targets" />
          <CardBody className="space-y-3">
            <p className="text-xs text-zinc-500">
              Company-wide goals for each calendar month, drawn as a dotted line
              on the Activity page&apos;s monthly charts.
            </p>
            <SettingField settingKey="monthly_mqls_target" label="MQLs per month" defaultValue={settings.monthlyMqlsTarget} />
            <SettingField settingKey="monthly_demos_target" label="Demos run per month" defaultValue={settings.monthlyDemosTarget} />
            <SettingField settingKey="monthly_new_firms_target" label="New firms (first case) per month" defaultValue={settings.monthlyNewFirmsTarget} />
            <SettingField settingKey="monthly_cases_target" label="Cases submitted per month" defaultValue={settings.monthlyCasesTarget} />
            <SettingField settingKey="monthly_revenue_target" label="Revenue per month ($)" defaultValue={settings.monthlyRevenueTarget} />
            <SettingField settingKey="monthly_targets_by_month" type="text" label='Targets for specific months, overriding the five above; an optional "stretch" draws a second line (JSON, e.g. {"2026-11": {"mqls": 240, "demos": 75, "newFirms": 24, "cases": 110, "revenue": 27500, "stretch": {"mqls": 350, "demos": 110}}})' defaultValue={JSON.stringify(settings.monthlyTargetsByMonth)} />
            <p className="pt-2 text-xs text-zinc-500">
              Paid acquisition, for the unit economics at the bottom of the
              Activity page. Update the spend each month.
            </p>
            <SettingField settingKey="ad_spend_by_month" type="text" label='Actual ad spend by month (JSON, e.g. {"2026-10": 10000})' defaultValue={JSON.stringify(settings.adSpendByMonth)} />
            <SettingField settingKey="monthly_ad_spend" label="Planned ad spend for a month not listed above ($)" defaultValue={settings.monthlyAdSpend} />
            <SettingField settingKey="people_cost_by_month" type="text" label='Sales + CS salaries per YEAR, from the month each applies (JSON, e.g. {"2026-07": 60000, "2026-08": 85000})' defaultValue={JSON.stringify(settings.peopleCostByMonth)} />
            <SettingField settingKey="monthly_team_cost" label="People cost per month for a month before that ledger starts ($)" defaultValue={settings.monthlyTeamCost} />
            <SettingField settingKey="agency_cost_by_month" type="text" label='Marketing agency retainer (FlyTech) per MONTH, from the month each applies (JSON, e.g. {"2026-05": 3000})' defaultValue={JSON.stringify(settings.agencyCostByMonth)} />
            <SettingField settingKey="gross_margin_pct" label="Gross margin (%)" defaultValue={settings.grossMarginPct} />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="Finance" />
          <CardBody className="space-y-3">
            <p className="text-xs text-zinc-500">
              How the Executive page reads burn, net burn and runway.
              <strong> normalized</strong> (default) rates payroll and taxes
              from their own cadence over the last 13 weeks, so a month with
              three payroll debits or a tax remittance does not distort it,
              and takes everything else - Meta, contractors, software - at
              its actual for the month; <strong>snapshot</strong> reads one
              month&apos;s column as it stands; <strong>average</strong> takes
              the last three complete months.
            </p>
            <SettingField settingKey="burn_method" type="text" label="Burn method (normalized / snapshot / average)" defaultValue={settings.burnMethod} />
            <SettingField settingKey="burn_basis_month" type="text" label='Snapshot month (YYYY-MM, e.g. "2026-11"), used only by the snapshot method' defaultValue={settings.burnBasisMonth} />
            <SettingField settingKey="auto_stage_moves" type="text" label="Move HubSpot deals automatically on recorded facts: missed or attended demo, booked onboarding, payment, first case, cancellation (true or false)" defaultValue={String(settings.autoStageMoves)} />
            <SettingField settingKey="burn_excluded_payees" type="text" label="Payees excluded from burn going forward (comma-separated, matched on the start of the payee name; the income statement still shows them)" defaultValue={settings.burnExcludedPayees.join(", ")} />
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="HubSpot" />
          <CardBody className="space-y-3">
            <SettingField settingKey="hubspot_portal_id" label="Portal ID" defaultValue={settings.hubspotPortalId} type="text" />
            <SettingField settingKey="hubspot_sales_pipeline_id" label="Sales pipeline ID" defaultValue={settings.hubspotSalesPipelineId} type="text" />
            <p className="text-xs text-zinc-500">
              AE/CS weekly targets and scorecard weights live in the settings table
              (keys <code>ae_weekly_targets</code>, <code>cs_targets</code>,
              <code>ae_scorecard_weights</code>, <code>cs_scorecard_weights</code>)
              and are editable via the API or Supabase Studio.
            </p>
          </CardBody>
        </Card>
      </div>

      <Card>
        <CardHeader
          title="Firm mapping (Silent Witness -> HubSpot company)"
          action={<Badge tone={mappingByCompany.size ? "green" : "yellow"}>{mappingByCompany.size} mapped</Badge>}
        />
        <CardBody className="space-y-2">
          <p className="text-xs text-zinc-500">
            Map each customer firm once using its stable Silent Witness id (never by
            name). Unmapped firms with case data appear in Data Quality. Optional
            per-firm price overrides the default case price.
          </p>
          {(companies ?? []).map((c) => {
            const m = mappingByCompany.get(c.hubspot_id);
            return (
              <MappingEditor
                key={c.hubspot_id}
                hubspotCompanyId={c.hubspot_id}
                companyName={c.name ?? c.domain ?? c.hubspot_id}
                current={m ? {
                  swAccountId: m.sw_account_id,
                  swOrganizationId: m.sw_organization_id,
                  perCasePrice: m.per_case_price,
                } : undefined}
                swOptions={swOptions}
              />
            );
          })}
        </CardBody>
      </Card>

      <Card>
        <CardHeader
          title="Sync status"
          action={lastOk ? <span>Last OK: {new Date(lastOk.finished_at).toLocaleString()}</span> : undefined}
        />
        <Table
          headers={["Kind", "Status", "Started", "Finished", "Stats / error"]}
          rows={(syncs ?? []).map((s) => [
            s.kind,
            <Badge key="b" tone={s.status === "ok" ? "green" : s.status === "error" ? "red" : "yellow"}>
              {s.status}
            </Badge>,
            new Date(s.started_at).toLocaleString(),
            s.finished_at ? new Date(s.finished_at).toLocaleString() : "-",
            s.error ?? JSON.stringify(s.stats),
          ])}
        />
      </Card>
    </div>
  );
}
