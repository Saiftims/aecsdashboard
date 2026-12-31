/** The post-demo part of the Activity page, laid out for the weekly review:
 * where customers are, what was booked, who moved, who needs a call. */
import { Card, CardHeader, Note, Section, Table, TextLink, type Column } from "@/components/ui";
import { STUCK_DAYS, type FirmLine, type OnboardingReport, type StageRow } from "@/lib/onboarding-report";

const SHOWN = 12;
const right = (label: string): Column => ({ label, align: "right" });
const n = (v: number | null) => (v === null ? "" : v === 0 ? <span key="z" className="text-zinc-400">0</span> : String(v));
const day = (iso: string) => (iso
  ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "America/Los_Angeles" }) : "");

function StageTable({ title, rows }: { title: string; rows: StageRow[] }) {
  return (
    <Card>
      <CardHeader title={title} />
      <Table dense
        headers={["Stage", right("Now"), right("Moved in, 7 days"), right(`Over ${STUCK_DAYS} days`)]}
        rows={rows.map((r) => [
          <TextLink key="s" href={r.href}>{r.label}</TextLink>, n(r.count), n(r.movedIn), n(r.stuck),
        ])}
      />
    </Card>
  );
}

function FirmTable({ title, headers, lines, empty }: { title: string; headers: string[]; lines: FirmLine[]; empty: string }) {
  return (
    <Card>
      <CardHeader title={title} action={<span>{lines.length}</span>} />
      <Table dense headers={headers} empty={empty}
        rows={lines.slice(0, SHOWN).map((l) => [
          l.companyId ? <TextLink key="f" href={`/firms/${l.companyId}`}>{l.firm}</TextLink> : l.firm, l.detail, day(l.at),
        ])}
      />
      {lines.length > SHOWN ? <Note>And {lines.length - SHOWN} more.</Note> : null}
    </Card>
  );
}

export function OnboardingReview({ report }: { report: OnboardingReport }) {
  return (
    <Section title="After the demo: onboarding and customer success">
      <div className="grid items-start gap-4 lg:grid-cols-2">
        <div className="space-y-4">
          <StageTable title="Sales: demo to onboarding" rows={report.sales} />
          <StageTable title="Customer success: every customer by stage" rows={report.cs} />
        </div>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Sessions booked through Calendly" />
            <Table dense
              headers={["Last 7 days", right("Booked"), right("Held"), right("No-show"), right("To mark"), right("Upcoming")]}
              rows={report.sessions.map((s) => [s.label, n(s.booked), n(s.held), n(s.missed), n(s.unconfirmed), n(s.upcoming)])}
            />
          </Card>
          <FirmTable title="Needs attention" headers={["Firm", "Why", "Since"]} lines={report.attention} empty="Nobody is stuck" />
          <FirmTable title="Moved this week" headers={["Firm", "Now in", "On"]} lines={report.moved} empty="No customer changed stage this week" />
        </div>
      </div>
      <Note className="px-0 pb-0">
        Stages are HubSpot&apos;s. Customers were placed in the new stages on Dec 26, 2026, so their time in stage
        counts from then. A session counts as held on a Read.ai recording or a HubSpot meeting marked Completed;
        &ldquo;to mark&rdquo; means neither exists yet.
      </Note>
    </Section>
  );
}
