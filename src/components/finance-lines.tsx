"use client";
/** The income statement's expense lines, each cell a button: click a month's
 * figure to see the payments behind it and how the line moved against the
 * month before, payee by payee (owner, 2026-11-29: "why did contractors and
 * consulting go up? from october?"). Everything shown is already on the page
 * - `FinanceMonth.payments` - so no request is made. */
import { useState, type ReactNode } from "react";
import { Badge, Card, CardBody, CardHeader, Table, type Column } from "@/components/ui";
import type { FinanceMonth, FinancePayment } from "@/lib/finance";

const usd = (n: number) => `$${Math.round(Math.abs(n)).toLocaleString("en-US")}`;
const signed = (n: number) => (n < 0 ? `(${usd(n)})` : usd(n));
const day = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });

function amt(n: number | null | undefined): string {
  if (n === null || n === undefined) return "-";
  const r = Math.round(n);
  if (r === 0) return "-";
  return r < 0 ? `(${(-r).toLocaleString("en-US")})` : r.toLocaleString("en-US");
}

const VIA: Record<FinancePayment["via"], { label: string; tone: "default" | "blue" | "yellow" | "violet" }> = {
  mercury: { label: "Mercury category", tone: "blue" },
  rule: { label: "filed by rule", tone: "violet" },
  none: { label: "uncategorized", tone: "yellow" },
  derived: { label: "derived", tone: "default" },
};

export function IncomeStatementLines({ months, categories, headers, fixedRows }: {
  months: FinanceMonth[];
  categories: string[];
  headers: Column[];
  /** [revenue row, ...] rendered above the lines and [totals...] below, with
   * a class per "below" row. Plain data only: this is a client component and
   * a function prop from the server component crashes the page. */
  fixedRows: { above: ReactNode[][]; below: ReactNode[][]; belowClasses: (string | undefined)[] };
}) {
  const [sel, setSel] = useState<{ category: string; index: number } | null>(null);

  const lineRows: ReactNode[][] = categories.map((c) => [
    c,
    ...months.map((m) => {
      const v = m.byCategory[c];
      const active = sel?.category === c && sel.index === m.index;
      if (!v) return amt(v);
      return (
        <button
          key={`${c}-${m.index}`}
          type="button"
          onClick={() => setSel(active ? null : { category: c, index: m.index })}
          className={`rounded px-1 -mx-1 tabular-nums underline decoration-dotted underline-offset-2 hover:bg-zinc-100 dark:hover:bg-zinc-800 ${active ? "bg-zinc-200 font-semibold dark:bg-zinc-700" : ""}`}
          title={`Payments behind ${c}, ${m.label}`}
        >
          {amt(v)}
        </button>
      );
    }),
  ]);
  const rows = [...fixedRows.above, ...lineRows, ...fixedRows.below];
  const nAbove = fixedRows.above.length;
  const nLines = lineRows.length;

  const month = sel ? months.find((m) => m.index === sel.index) : undefined;
  const prev = sel ? months.find((m) => m.index === sel.index - 1) : undefined;

  return (
    <>
      <Table
        headers={headers}
        rows={rows}
        rowClassName={(i) => (i < nAbove ? "font-semibold" : i >= nAbove + nLines ? fixedRows.belowClasses[i - nAbove - nLines] : undefined)}
      />
      {sel && month ? <LineDetail category={sel.category} month={month} prev={prev} onClose={() => setSel(null)} /> : null}
    </>
  );
}

function LineDetail({ category, month, prev, onClose }: {
  category: string; month: FinanceMonth; prev?: FinanceMonth; onClose: () => void;
}) {
  const list = month.payments[category] ?? [];
  const total = month.byCategory[category] ?? 0;
  const prevTotal = prev?.byCategory[category] ?? 0;
  const delta = total - prevTotal;

  // Payee by payee against the month before: the one table that says why.
  const byPayee = new Map<string, { now: number; before: number; nNow: number; nBefore: number }>();
  const key = (p: FinancePayment) => p.payee.trim().toLowerCase();
  for (const p of list) {
    const r = byPayee.get(key(p)) ?? { now: 0, before: 0, nNow: 0, nBefore: 0 };
    r.now += p.amount; r.nNow += 1; byPayee.set(key(p), r);
  }
  for (const p of prev?.payments[category] ?? []) {
    const r = byPayee.get(key(p)) ?? { now: 0, before: 0, nNow: 0, nBefore: 0 };
    r.before += p.amount; r.nBefore += 1; byPayee.set(key(p), r);
  }
  const names = new Map<string, string>();
  for (const p of [...list, ...(prev?.payments[category] ?? [])]) names.set(key(p), p.payee);
  const compare = [...byPayee.entries()]
    .map(([k, r]) => ({ payee: names.get(k) ?? k, ...r, change: r.now - r.before }))
    .sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || b.now - a.now);

  const monthName = month.partial ? `${month.label} to date` : month.label;
  const desc = prev
    ? `${usd(total)} across ${list.length} payment${list.length === 1 ? "" : "s"} · ${delta === 0 ? "unchanged" : `${delta > 0 ? "up" : "down"} ${usd(delta)}`} from ${prev.label} (${usd(prevTotal)})${month.partial ? " - this month is not over" : ""}`
    : `${usd(total)} across ${list.length} payment${list.length === 1 ? "" : "s"}`;

  return (
    <Card className="mt-3">
      <CardHeader
        title={`${category} - ${monthName}`}
        description={desc}
        action={<button type="button" onClick={onClose} className="text-xs text-zinc-500 hover:underline">Close</button>}
      />
      <CardBody className="space-y-4">
        {prev && compare.length ? (
          <div>
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">By payee vs {prev.label}</div>
            <Table
              dense
              headers={["Payee", { label: prev.label, align: "right" }, { label: monthName, align: "right" }, { label: "Change", align: "right" }, { label: "Payments", align: "right" }]}
              rows={compare.map((r) => [
                r.payee,
                r.before ? signed(r.before) : "-",
                r.now ? signed(r.now) : "-",
                <span key="c" className={r.change > 0 ? "text-red-600 dark:text-red-400" : r.change < 0 ? "text-emerald-600 dark:text-emerald-400" : undefined}>
                  {r.change === 0 ? "-" : `${r.change > 0 ? "+" : "-"}${usd(r.change)}`}
                </span>,
                `${r.nBefore} → ${r.nNow}`,
              ])}
            />
          </div>
        ) : null}
        <div>
          <div className="mb-1 text-xs font-medium uppercase tracking-wide text-zinc-500">Payments in {monthName}</div>
          <Table
            dense
            headers={["Date", "Payee", "Memo", { label: "Amount", align: "right" }, "Filed from"]}
            rows={list.map((p) => [
              day(p.at),
              p.payee,
              <span key="m" className="text-zinc-500">{p.memo ?? ""}</span>,
              signed(p.amount),
              <Badge key="v" tone={VIA[p.via].tone}>{VIA[p.via].label}</Badge>,
            ])}
            empty="No payments on this line this month."
          />
        </div>
      </CardBody>
    </Card>
  );
}
