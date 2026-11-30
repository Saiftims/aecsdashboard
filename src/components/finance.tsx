/** The Finance section of the Executive page: cash, burn and runway as tiles,
 * then an income statement and a cash statement by month. All figures come
 * from lib/finance.ts; this file only lays them out. */
import {
  Callout, Card, CardHeader, Cell, Note, Section, Stat, StatGrid, Table, type Column,
} from "@/components/ui";
import { IncomeStatementLines } from "@/components/finance-lines";
import {
  META_ADS, type FinanceMonth, type FinanceResult, type FinanceSummary, type NormalizedLine,
} from "@/lib/finance";

const usd = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;

/** Statement style: whole dollars, a negative in brackets, nothing as a dash. */
function amt(n: number | null | undefined): string {
  if (n === null || n === undefined) return "-";
  const r = Math.round(n);
  if (r === 0) return "-";
  return r < 0 ? `(${(-r).toLocaleString("en-US")})` : r.toLocaleString("en-US");
}

/** "Aug, Sep and Oct" from the month labels the average covers. */
function basisText(labels: string[]): string {
  const short = labels.map((l) => l.split(" ")[0]);
  if (short.length <= 1) return short[0] ?? "";
  return `${short.slice(0, -1).join(", ")} and ${short[short.length - 1]}`;
}

function runwayText(months: number): string {
  if (months >= 36) return `${Math.round(months / 12)} years`;
  return months >= 10 ? `${Math.round(months)} months` : `${months.toFixed(1)} months`;
}

function monthColumns(months: FinanceMonth[]): Column[] {
  return [
    { label: "", key: "line" },
    ...months.map((m): Column => ({
      label: m.partial ? `${m.label} to date` : m.label, align: "right", key: String(m.index),
    })),
  ];
}

const BOLD = "font-semibold";
const MUTED = "text-zinc-500 dark:text-zinc-400";

function Tiles({ s }: { s: FinanceSummary }) {
  const snapshot = s.burnMode === "snapshot";
  const normalized = s.burnMode === "normalized";
  const basis = normalized
    ? "normalized run rate, last 13 weeks"
    : snapshot
    ? `${s.burnBasis[0]}${s.burnBasisPartial ? " to date" : ""}`
    : s.burnBasis.length ? `avg of ${basisText(s.burnBasis)}` : "no complete month yet";
  const notBurning = s.netBurn !== null && s.netBurn <= 0;
  const signed = (net: number) => (net <= 0 ? `+${usd(-net)}` : usd(net));
  // Context beside the headline. Normalized: the running month as it stands
  // and the three-month average, so the reader sees what the rate smoothed.
  // Snapshot: the average it replaced. Average: the latest complete month,
  // because an average of three hides a spend that stepped up in one.
  const cur = s.months.at(-1);
  const curName = cur?.label.split(" ")[0];
  const last = s.burnMode === "average" && s.burnBasis.length ? s.months.filter((m) => !m.partial).at(-1) : undefined;
  const lastName = last?.label.split(" ")[0];
  const lastGross = normalized
    ? `${s.currentMonthGrossBurn !== null ? ` · ${curName} to date ${usd(s.currentMonthGrossBurn)}` : ""}${s.averageGrossBurn !== null ? ` · 3-mo avg ${usd(s.averageGrossBurn)}` : ""}`
    : snapshot
    ? (s.averageGrossBurn !== null ? ` · 3-mo avg ${usd(s.averageGrossBurn)}` : "")
    : last ? ` · ${lastName} ${usd(last.expenses)}` : "";
  const lastNet = normalized
    ? `${s.currentMonthNetBurn !== null ? ` · ${curName} to date ${signed(s.currentMonthNetBurn)}` : ""}${s.averageNetBurn !== null ? ` · 3-mo avg ${signed(s.averageNetBurn)}` : ""}`
    : snapshot
    ? (s.averageNetBurn !== null ? ` · 3-mo avg ${signed(s.averageNetBurn)}` : "")
    : last && last.netIncome !== null ? ` · ${lastName} ${signed(-last.netIncome)}` : "";
  return (
    <StatGrid cols={4}>
      <Stat
        label="Cash in bank"
        value={usd(s.cash)}
        sub={s.accounts.length > 1 ? `Mercury, ${s.accounts.length} accounts, live` : "Mercury, live"}
      />
      <Stat
        label="Gross burn / month"
        value={s.grossBurn === null ? "-" : usd(s.grossBurn)}
        sub={`${basis}${lastGross}`}
      />
      <Stat
        label="Net burn / month"
        value={s.netBurn === null ? "-" : notBurning ? `+${usd(-s.netBurn)}` : usd(s.netBurn)}
        tone={notBurning ? "good" : undefined}
        sub={s.netBurn === null
          ? "needs Stripe revenue"
          : `${notBurning ? "revenue covers spend" : "spend less gross revenue"}${lastNet}`}
      />
      <Stat
        label="Runway"
        value={s.runwayMonths === null ? (notBurning ? "Not burning" : "-") : runwayText(s.runwayMonths)}
        tone={s.runwayMonths === null
          ? (notBurning ? "good" : undefined)
          : s.runwayMonths < 6 ? "bad" : s.runwayMonths < 12 ? "warn" : "good"}
        sub={s.cashOut ? `cash lasts to about ${s.cashOut}` : "cash divided by net burn"}
      />
    </StatGrid>
  );
}

function BurnBasisNote({ s }: { s: FinanceSummary }) {
  if (s.burnMode === "normalized") return <NormalizedBurnCard s={s} />;
  if (s.burnMode !== "snapshot") return null;
  const m = s.burnBasis[0];
  return (
    <Note className="px-0 pb-0">
      Burn, net burn and runway are read from the {m} column of the income
      statement below{s.burnBasisPartial
        ? `, as it stands today - ${m} is still running and nothing is prorated, so runway will shorten as the month's remaining bills land`
        : ""}. Switch the burn method in Settings to normalize it instead.
    </Note>
  );
}

const METHOD_LABEL: Record<NormalizedLine["method"], string> = {
  weekly: "weekly", biweekly: "every 2 weeks", monthly: "monthly", spread: "spread over 13 wks",
  actual: "month's actual", ads: "Meta reported", card_other: "card less ads", excluded: "excluded",
};

/** How the normalized rate was built, payee by payee, so the headline can
 * be audited from the page. */
function NormalizedBurnCard({ s }: { s: FinanceSummary }) {
  const n = s.normalized;
  if (!n) return null;
  const from = new Date(n.from).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const to = new Date(n.to).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  const rows: React.ReactNode[][] = n.lines.map((l) => [
    <Cell key="p" sub={l.category}>{l.payee}</Cell>,
    l.payments ? String(l.payments) : "-",
    amt(l.total),
    <Cell key="m" sub={l.note}>{METHOD_LABEL[l.method]}</Cell>,
    amt(l.monthly),
  ]);
  rows.push(["Gross burn / month", "", "", "", amt(n.gross)]);
  if (n.revenue !== null) {
    rows.push([<Cell key="r" sub={n.revenueNote}>Less: revenue run rate (Stripe, gross)</Cell>, "", "", "", amt(-n.revenue)]);
    rows.push(["Net burn / month", "", "", "", amt(n.net)]);
  }
  const fixed = n.revenue !== null ? 3 : 1;
  return (
    <Card>
      <CardHeader
        title="How burn is normalized"
        description={`Payroll and taxes rated at their own cadence over ${from} to ${to} (13 weeks); everything else at the month's actual`}
      />
      <Table
        headers={["Payee", { label: "Payments", align: "right" }, { label: "Paid", align: "right" }, "Rated as", { label: "Per month", align: "right" }]}
        rows={rows}
        dense
        rowClassName={(i) => (i >= rows.length - fixed && i !== rows.length - 2 ? BOLD : i === rows.length - 2 ? MUTED : n.lines[i]?.method === "excluded" ? MUTED : undefined)}
      />
      <Note>
        Only payroll and taxes are normalized. A payroll or tax payee paid
        weekly, fortnightly or monthly counts its average payment times 52/12,
        26/12 or 1 a month, so a calendar month that caught three payroll
        debits instead of two reads the same as one that caught two; one
        without a cadence - a quarterly remittance - is spread evenly over the
        13 weeks rather than booked to the month it left. Everything else is
        the month&apos;s actual: Meta is this month&apos;s spend as Meta
        reports it, prorated to a full month, so a budget change shows at
        once; contractors, software and the card are what the month was
        actually charged (this month from the 24th, else the last complete
        month), with Meta&apos;s figure taken out of the card so the ads count
        once. Payees marked excluded are no longer being paid and are left out
        going forward (Settings &gt; Finance). The tiles above use these
        rates; the income statement below still shows each month as it
        actually fell.
      </Note>
    </Card>
  );
}

function IncomeStatement({ s }: { s: FinanceSummary }) {
  const above: React.ReactNode[][] = [
    ["Revenue (Stripe, gross)", ...s.months.map((m) => amt(m.revenue))],
  ];
  const below: React.ReactNode[][] = [
    ["Total expenses", ...s.months.map((m) => amt(m.expenses))],
    ["Net income (loss)", ...s.months.map((m) => amt(m.netIncome))],
    ["Memo: revenue later refunded", ...s.months.map((m) => amt(m.refunded))],
  ];
  const hasMetaLine = s.categories.includes(META_ADS);
  const uncategorizedPct = s.totalExpenses > 0
    ? Math.round((s.uncategorized / s.totalExpenses) * 100) : 0;
  return (
    <Card>
      <CardHeader title="Income statement" description="Revenue from Stripe, expenses from Mercury · click an expense figure to see the payments behind it" />
      <IncomeStatementLines
        months={s.months}
        categories={s.categories}
        headers={monthColumns(s.months)}
        fixedRows={{ above, below, belowClasses: [BOLD, BOLD, MUTED] }}
      />
      <Note>
        Revenue is every Stripe charge in the month, gross: refunds are not
        deducted, and the memo line shows how much of it was later refunded.
        Expenses are the payments that left Mercury, under the category each
        carries in Mercury; where a payment has none, the dashboard files it
        from its payee and memo (payroll runs, contractor invoices).
        {s.uncategorized >= 1
          ? ` ${usd(s.uncategorized)}${uncategorizedPct > 0 ? ` (${uncategorizedPct}%)` : ""} could not be placed; set a category in Mercury and it moves to its own line here.`
          : ""}
        {s.vendorRefunds >= 1
          ? ` ${usd(s.vendorRefunds)} a vendor refunded is taken off that vendor's line.`
          : ""}
        {hasMetaLine
          ? " Meta ads are what Meta reports for the month the ads ran. They are billed to the Chase card, which Mercury has paid since October 2026: from then on the same amount is taken out of the card payments, leaving that line as everything else bought on the card, which the bank cannot break down. Earlier months' ads were paid for outside Mercury and are added on top."
          : " A card paid off from Mercury is one payment, not what was bought on it."}
      </Note>
    </Card>
  );
}

function CashStatement({ s }: { s: FinanceSummary }) {
  const rows: React.ReactNode[][] = [
    ["Opening cash", ...s.months.map((m) => amt(m.openingCash))],
    ["Stripe payouts received", ...s.months.map((m) => amt(m.stripePayouts))],
    ["Other receipts", ...s.months.map((m) => amt(m.otherReceipts))],
    ["Payments out", ...s.months.map((m) => amt(-m.paidOut))],
    ["Transfers from own accounts", ...s.months.map((m) => amt(m.transfers))],
    ["Closing cash", ...s.months.map((m) => amt(m.closingCash))],
  ];
  return (
    <Card>
      <CardHeader title="Cash" description="What moved through Mercury" />
      <Table
        headers={monthColumns(s.months)}
        rows={rows}
        rowClassName={(i) => (i === 0 || i === rows.length - 1 ? BOLD : undefined)}
      />
      <Note>
        Transfers are money moved between the company&apos;s own accounts
        {s.transferSources.length ? ` (from ${s.transferSources.join(", ")})` : ""}
        , so they count as neither income nor spend. Stripe pays out after
        refunds and its fees, a few days behind, so payouts will not match the
        revenue line above. Other receipts are not counted as revenue and do
        not reduce burn, except a vendor&apos;s refund, which comes off that
        vendor&apos;s expense line above. Cash held in, or bills paid from, any
        other bank account is not in these figures.
      </Note>
    </Card>
  );
}

export function Finance({ result }: { result: FinanceResult }) {
  if (result.status === "off") return null;
  if (result.status === "error") {
    return (
      <Section title="Finance">
        <Callout tone="warn" title="Mercury could not be read just now">
          Cash, burn and runway are read live from the bank and it did not
          answer; reload to try again. ({result.message.slice(0, 160)})
        </Callout>
      </Section>
    );
  }
  const s = result.summary;
  return (
    <Section
      title="Finance"
      description="Cash and spend from Mercury; revenue is gross Stripe charges, before refunds. Executives only."
    >
      <div className="space-y-4">
        <Tiles s={s} />
        <BurnBasisNote s={s} />
        <IncomeStatement s={s} />
        <CashStatement s={s} />
      </div>
    </Section>
  );
}
