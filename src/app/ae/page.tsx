import { redirect } from "next/navigation";
import { ActionQueue } from "@/components/action-queue";
import { Card, CardHeader, PageHeader, Section, Stat, StatGrid, Table, TargetCard, TextLink } from "@/components/ui";
import { aeDashboard } from "@/lib/queries";
import { currentAppUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";

export default async function AePage() {
  const user = await currentAppUser();
  if (!user) redirect("/login");

  // Everyone sees the whole team's book (owner, 2026-10-27).
  const { metrics, queue, stageCounts, today } = await aeDashboard(null);

  return (
    <div className="space-y-6">
      <PageHeader title="AE Dashboard" />

      <Section title="Today">
        <StatGrid cols={4}>
          <TargetCard
            label="Activity today"
            value={today.activity.value}
            target={today.activity.target}
            sub={`${today.activity.breakdown.calls} calls · ${today.activity.breakdown.emails} emails · ${today.activity.breakdown.sms} texts · ${today.activity.breakdown.other} other · 7-day view →`}
            href="/activity"
          />
          <TargetCard label="Follow-ups completed" value={today.followups.value} target={today.followups.target} sub="due tasks cleared · 7-day view →" href="/activity" />
          <TargetCard
            label="New leads in SLA"
            value={today.newLeadsSla.value}
            target={today.newLeadsSla.target}
            sub={today.newLeadsSla.isSla ? "of today's new leads · 7-day view →" : "no new leads yet today · 7-day view →"}
            href="/activity"
          />
          <TargetCard label="Tasks completed" value={today.tasksCompleted.value} target={today.tasksCompleted.target} sub="7-day view →" href="/activity" />
        </StatGrid>
      </Section>

      <StatGrid cols={6}>
        <Stat label="Leads assigned" value={metrics.leadsAssigned} href="/drill/leads_assigned" />
        <Stat
          label="Awaiting first contact"
          value={metrics.newAwaitingContact}
          tone={metrics.newAwaitingContact ? "warn" : "good"}
          href="/drill/awaiting_first_contact"
        />
        <Stat
          label="Speed to lead (median)"
          value={metrics.medianSpeedToLeadHours === null ? "-" : `${metrics.medianSpeedToLeadHours.toFixed(1)}h`}
          tone={metrics.medianSpeedToLeadHours !== null && metrics.medianSpeedToLeadHours <= 2 ? "good" : "warn"}
        />
        <Stat label="Calls (7d)" value={metrics.calls} href="/drill/calls_7d" />
        <Stat label="Emails (7d)" value={metrics.emails} href="/drill/emails_7d" />
        <Stat label="Voicemails (7d)" value={metrics.voicemails} href="/drill/voicemails_7d" />
        <Stat label="LinkedIn (7d)" value={metrics.linkedin} href="/drill/linkedin_7d" />
        <Stat label="In-person visits (7d)" value={metrics.inPersonVisits} href="/drill/visits_7d" />
        <Stat label="Connected convos (7d)" value={metrics.connected} href="/drill/connected_7d" />
        <Stat label="Post-demo follow-up" value={metrics.postDemo} sub="interested, no onboarding yet" href="/drill/post_demo" />
        <Stat label="Demos booked" value={metrics.demosBooked} href="/drill/demos_booked" />
        <Stat label="Demos completed" value={metrics.demosCompleted} href="/drill/demos_completed" />
        <Stat label="Demo no-shows (7d)" value={metrics.demoNoShows} href="/drill/demo_noshows_7d" />
        <Stat
          label="Onboarding scheduled"
          value={metrics.onboardingScheduled}
          tone="good"
          href="/drill/onboarding_scheduled"
        />
        <Stat
          label="Onboarding no-shows"
          value={metrics.onboardingNoShows}
          tone={metrics.onboardingNoShows ? "warn" : "good"}
          sub="to re-book"
          href="/drill/onboarding_no_shows"
        />
        <Stat
          label="Firms closed"
          value={metrics.newFirmsClosed}
          tone="good"
          sub="closed won"
          href="/drill/firms_closed"
        />
        <Stat label="Revenue closed" value={`$${Math.round(metrics.revenueClosed).toLocaleString()}`} href="/drill/firms_closed" />
        <Stat
          label="Overdue tasks"
          value={metrics.overdueTasks}
          tone={metrics.overdueTasks ? "bad" : "good"}
          sub="no touch since due"
          href="/drill/overdue_tasks"
        />
        <Stat
          label="Deals w/o follow-up"
          value={metrics.dealsNoFutureTask}
          tone={metrics.dealsNoFutureTask ? "bad" : "good"}
          sub="no task + no recent touch"
          href="/drill/deals_no_future_task"
        />
        <Stat label="Stalled deals" value={metrics.stalledDeals} tone={metrics.stalledDeals ? "warn" : "good"} href="/drill/stalled" />
      </StatGrid>

      <div className="grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <ActionQueue title="Today's priorities" items={queue} />
        </div>
        <Card>
          <CardHeader title="Sales pipeline" />
          <Table
            headers={["Stage", "Deals"]}
            rows={stageCounts.map((s) => [
              <TextLink key={s.id} href={`/drill/stage_${s.id}`}>{s.label}</TextLink>, String(s.count),
            ])}
          />
        </Card>
      </div>
    </div>
  );
}
