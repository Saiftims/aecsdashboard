"use client";

/** Shared palette - the HSL triplets live in globals.css so charts follow the theme. */
const C = {
  blue: "hsl(var(--chart-1))",
  green: "hsl(var(--chart-2))",
  greenSoft: "hsl(var(--chart-2) / 0.35)",
  amber: "hsl(var(--chart-3))",
  violet: "hsl(var(--chart-4))",
  violetSoft: "hsl(var(--chart-4) / 0.35)",
  red: "hsl(var(--chart-5))",
  slate: "hsl(var(--chart-6))",
  text: "hsl(var(--chart-text))",
  grid: "hsl(var(--chart-grid))",
};
/** Ordered series colours for multi-line charts. */
const SERIES_COLOURS = [C.blue, C.green, C.amber, C.violet, C.red, C.slate];

import { useRouter } from "next/navigation";
import {
  Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart, ReferenceLine,
  ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts";

/** Click a month to open `${drillBase}${row.key}`. Two handlers, because
 * recharts 3's chart-level click only knows the month through the TOOLTIP's
 * hover state - a tap on a phone, or a click that lands before the hover
 * registers, arrives with no index and did nothing (owner, 2026-11-27: "i
 * want to open new firms for month when i click on bar chart"). The bar-level
 * handler gets the index straight from the bar, so spread `bar` onto every
 * <Bar> and `chart` onto the <BarChart> (which still covers the empty column
 * above a short bar on desktop). */
function useMonthDrill(data: { key?: string }[], drillBase?: string) {
  const router = useRouter();
  const go = (index: number | string | null | undefined) => {
    const key = data[Number(index)]?.key;
    if (drillBase && index != null && key) router.push(`${drillBase}${key}`);
  };
  if (!drillBase) return { chart: {}, bar: {} };
  return {
    chart: {
      style: { cursor: "pointer" },
      onClick: (state: { activeIndex?: number | string | null } | null) => go(state?.activeIndex),
    },
    bar: {
      cursor: "pointer",
      onClick: (_: unknown, index: number) => go(index),
    },
  };
}

export function FunnelChart({ data }: { data: { label: string; count: number }[] }) {
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={data} layout="vertical" margin={{ left: 40, right: 24 }}>
        <CartesianGrid strokeDasharray="3 3" horizontal={false} />
        <XAxis type="number" allowDecimals={false} />
        <YAxis type="category" dataKey="label" width={140} tick={{ fontSize: 12 }} />
        <Tooltip />
        <Bar dataKey="count" radius={[0, 6, 6, 0]}>
          {data.map((_, i) => (
            <Cell key={i} fill={`hsl(var(--chart-1) / ${Math.max(0.35, 1 - i * 0.09)})`} />
          ))}
        </Bar>
      </BarChart>
    </ResponsiveContainer>
  );
}

/** One stacked bar per day - every channel a rep can touch a lead through -
 * measured against a single total-activity target. Channel-level targets would
 * punish a rep who hit the number a different way. */
export function DailyActivityChart({
  data,
  activityTarget,
}: {
  data: {
    day: string; calls: number; emails: number;
    sms?: number; other?: number; total?: number;
  }[];
  activityTarget?: number;
}) {
  const height = (d: (typeof data)[number]) =>
    d.total ?? d.calls + d.emails + (d.sms ?? 0) + (d.other ?? 0);
  // Keep the target line in frame even on a quiet week, and leave headroom
  // above the tallest stack so its label is readable.
  const maxVal = Math.max(activityTarget ?? 0, ...data.map(height), 1);
  const SERIES = [
    { key: "calls", name: "Calls", fill: C.blue, always: true,
      get: (d: (typeof data)[number]) => d.calls },
    { key: "emails", name: "Emails", fill: C.green, always: true,
      get: (d: (typeof data)[number]) => d.emails },
    { key: "sms", name: "Texts", fill: C.amber, always: false,
      get: (d: (typeof data)[number]) => d.sms },
    // DMs, meetings, demos and visits together. Split out, each was a sliver
    // too thin to read on the stack.
    { key: "other", name: "Other channels", fill: C.violet, always: false,
      get: (d: (typeof data)[number]) => d.other },
  ];
  // Hide a channel nobody used, so a team that only calls and emails still
  // reads as a two-colour chart. The topmost drawn bar gets the rounded cap.
  const shown = SERIES.filter(
    (s) => s.always || data.some((d) => (s.get(d) ?? 0) > 0));
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={data} margin={{ top: 8, right: 56 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="day" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={28} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip />
        <Legend />
        {shown.map((s, i) => (
          <Bar
            key={s.key}
            dataKey={s.key}
            stackId="activity"
            fill={s.fill}
            name={s.name}
            radius={i === shown.length - 1 ? [3, 3, 0, 0] : undefined}
          />
        ))}
        {activityTarget ? (
          <ReferenceLine
            y={activityTarget}
            stroke={C.text}
            strokeDasharray="5 4"
            label={{
              value: `Target ${activityTarget}/day`,
              position: "right", fontSize: 10, fill: C.text,
            }}
          />
        ) : null}
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Cohort retention curves: x = months since the firm became a customer,
 * y = % still a customer (plan live, or a case in the last 90 days). */
export function RetentionChart({
  cohorts,
  monthCols,
}: {
  cohorts: { label: string; retention: (number | null)[] }[];
  monthCols: number;
}) {
  const data = Array.from({ length: monthCols }, (_, m) => {
    const row: Record<string, number | string | null> = { month: `Month ${m}` };
    for (const c of cohorts) row[c.label] = c.retention[m] ?? null;
    return row;
  });
  return (
    <ResponsiveContainer width="100%" height={280}>
      <LineChart data={data} margin={{ top: 8, right: 24, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis width={40} domain={[0, 100]} tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11 }} />
        <Tooltip formatter={(v) => (v === null ? "-" : `${v}%`)} />
        <Legend />
        {cohorts.map((c, i) => (
          <Line
            key={c.label}
            type="monotone"
            dataKey={c.label}
            stroke={SERIES_COLOURS[i % SERIES_COLOURS.length]}
            strokeWidth={2}
            connectNulls
            dot={{ r: 3 }}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Dollar retention by cohort: x = months since a cohort's first revenue,
 * y = % of that cohort's month-0 dollars. Unlike logo retention this can exceed
 * 100% when firms expand, so the axis is not clamped. */
export function RevenueRetentionChart({
  cohorts,
  monthCols,
}: {
  cohorts: { label: string; retention: (number | null)[] }[];
  monthCols: number;
}) {
  const data = Array.from({ length: monthCols }, (_, m) => {
    const row: Record<string, number | string | null> = { month: `Month ${m}` };
    for (const c of cohorts) row[c.label] = c.retention[m] ?? null;
    return row;
  });
  const peak = Math.max(100, ...cohorts.flatMap((c) => c.retention.map((v) => v ?? 0)));
  return (
    <ResponsiveContainer width="100%" height={280}>
      <LineChart data={data} margin={{ top: 8, right: 24, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis width={44} domain={[0, Math.ceil((peak * 1.1) / 10) * 10]}
               tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11 }} />
        <Tooltip formatter={(v) => (v === null ? "-" : `${v}% of month 0`)} />
        <Legend />
        <ReferenceLine y={100} stroke={C.slate} strokeDasharray="5 4" />
        {cohorts.map((c, i) => (
          <Line
            key={c.label}
            type="monotone"
            dataKey={c.label}
            stroke={SERIES_COLOURS[i % SERIES_COLOURS.length]}
            strokeWidth={2}
            connectNulls
            dot={{ r: 3 }}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Subscription vs transactional retention. Each point is the mean of every
 * eligible firm's own (month N / month 0), so firm size cancels out and the
 * two billing models are compared on shape, not volume. */
export function BillingRetentionChart({
  curves,
  monthCols,
}: {
  curves: { label: string; points: { month: number; pct: number | null }[] }[];
  monthCols: number;
}) {
  const data = Array.from({ length: monthCols }, (_, m) => {
    const row: Record<string, number | string | null> = { month: `Month ${m}` };
    for (const c of curves) row[c.label] = c.points[m]?.pct ?? null;
    return row;
  });
  const peak = Math.max(100, ...curves.flatMap((c) => c.points.map((p) => p.pct ?? 0)));
  const color: Record<string, string> = {
    Subscription: C.green,
    Transactional: C.blue,
  };
  return (
    <ResponsiveContainer width="100%" height={280}>
      <LineChart data={data} margin={{ top: 8, right: 24, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis width={44} domain={[0, Math.ceil((peak * 1.1) / 10) * 10]}
               tickFormatter={(v) => `${v}%`} tick={{ fontSize: 11 }} />
        <Tooltip formatter={(v) => (v === null ? "-" : `${v}% of month 0`)} />
        <Legend />
        <ReferenceLine y={100} stroke={C.slate} strokeDasharray="5 4"
                       label={{ value: "held", position: "right", fontSize: 10, fill: C.text }} />
        {curves.map((c) => (
          <Line
            key={c.label}
            type="monotone"
            dataKey={c.label}
            stroke={color[c.label] ?? C.violet}
            strokeWidth={2.5}
            connectNulls
            dot={{ r: 4 }}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

/** Revenue per month, stacked by billing model (owner, 2026-10-22: "segment it
 * by subscription and transactional" rather than Stripe vs estimated). Same
 * colours as the retention charts: green = subscription, blue = transactional.
 * The tooltip still says how much of the month is Stripe cash, because the
 * two cuts are of the same total. */
export function MonthlyRevenueChart({
  data,
  target,
  stretch,
  drillBase,
}: {
  data: {
    month: string; key?: string; collected: number; modelled: number; total: number;
    subscription: number; transactional: number;
  }[];
  target?: number;
  /** Stretch goal, drawn as a second, amber dotted line above the target. */
  stretch?: number;
  drillBase?: string;
}) {
  const drill = useMonthDrill(data, drillBase);
  const money = (v: number) => `$${Math.round(v).toLocaleString()}`;
  const maxVal = Math.max(target ?? 0, stretch ?? 0, ...data.map((d) => d.total), 1);
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: 8, right: target || stretch ? 72 : 8 }} {...drill.chart}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis width={58} tick={{ fontSize: 11 }} domain={[0, Math.ceil(maxVal * 1.15)]}
               tickFormatter={(v) => `$${(Number(v) / 1000).toFixed(0)}k`} />
        {target ? targetLine(target, `Target ${money(target)}`) : null}
        {stretch ? targetLine(stretch, `Stretch ${money(stretch)}`, C.amber) : null}
        <Tooltip
          formatter={(v, name) => [money(Number(v)), name]}
          labelFormatter={(label, payload) => {
            const d = payload?.[0]?.payload as { total: number; collected: number; modelled: number } | undefined;
            if (!d) return label;
            return `${label} · ${money(d.total)}${d.modelled > 0 ? ` (${money(d.collected)} in Stripe, ${money(d.modelled)} estimated)` : ""}`;
          }}
        />
        <Legend wrapperStyle={{ fontSize: 11 }} />
        <Bar dataKey="subscription" stackId="rev" name="Subscription" fill={C.green} {...drill.bar} />
        <Bar dataKey="transactional" stackId="rev" name="Transactional" fill={C.blue} radius={[4, 4, 0, 0]}
             {...drill.bar} />
      </BarChart>
    </ResponsiveContainer>
  );
}

/** MQLs (new leads) per month, stacked by source with the same series and
 * colours as the 7-day leads chart - they are the same leads. A source with
 * no leads in the range is left out of the legend. */
export function MonthlyMqlChart<K extends string>({
  data,
  series,
  target,
  stretch,
  drillBase,
}: {
  data: ({ month: string; key?: string; count: number } & Record<K, number>)[];
  series: { key: K; label: string; color: string }[];
  target?: number;
  /** Stretch goal, drawn as a second, amber dotted line above the target. */
  stretch?: number;
  drillBase?: string;
}) {
  const drill = useMonthDrill(data, drillBase);
  const shown = series.filter((s) => data.some((d) => Number(d[s.key] ?? 0) > 0));
  const maxVal = Math.max(target ?? 0, stretch ?? 0, ...data.map((d) => d.count), 1);
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={data} margin={{ top: 8, right: target || stretch ? 64 : 8 }} {...drill.chart}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={36} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip />
        <Legend wrapperStyle={{ fontSize: 11 }} />
        {shown.map((s, i) => (
          <Bar key={s.key} dataKey={s.key} stackId="mql" name={s.label} fill={s.color}
               radius={i === shown.length - 1 ? [4, 4, 0, 0] : undefined} {...drill.bar} />
        ))}
        {target ? targetLine(target, `Target ${target}`) : null}
        {stretch ? targetLine(stretch, `Stretch ${stretch}`, C.amber) : null}
      </BarChart>
    </ResponsiveContainer>
  );
}

/** New leads per day, stacked by where each came from. A source with no leads
 * in the window is left out of the legend. Clicking opens the full list. */
export function LeadSourceChart({
  data,
  series,
  drillHref,
}: {
  data: ({ day: string; total: number } & Record<string, number | string>)[];
  series: { key: string; label: string; color: string }[];
  drillHref?: string;
}) {
  const router = useRouter();
  const shown = series.filter((s) => data.some((d) => Number(d[s.key] ?? 0) > 0));
  const maxVal = Math.max(...data.map((d) => d.total), 1);
  return (
    <ResponsiveContainer width="100%" height={260}>
      <BarChart data={data} margin={{ top: 8, right: 8 }}
        {...(drillHref ? { style: { cursor: "pointer" }, onClick: () => router.push(drillHref) } : {})}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="day" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={28} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip />
        <Legend wrapperStyle={{ fontSize: 11 }} />
        {shown.map((s, i) => (
          <Bar key={s.key} dataKey={s.key} stackId="leads" name={s.label} fill={s.color}
               radius={i === shown.length - 1 ? [4, 4, 0, 0] : undefined} />
        ))}
      </BarChart>
    </ResponsiveContainer>
  );
}

/** New firms per month, split into firms that have submitted a case and firms
 * that have signed up or started a plan but not sent one yet. */
export function MonthlyNewFirmsChart({
  data,
  target,
  stretch,
  drillBase,
}: {
  data: { month: string; key?: string; count: number; firstCase: number; noCase: number }[];
  target?: number;
  /** Stretch goal, drawn as a second, amber dotted line above the target. */
  stretch?: number;
  drillBase?: string;
}) {
  const drill = useMonthDrill(data, drillBase);
  const maxVal = Math.max(target ?? 0, stretch ?? 0, ...data.map((d) => d.count), 1);
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart data={data} margin={{ top: 8, right: target || stretch ? 64 : 8 }} {...drill.chart}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={28} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip />
        <Legend wrapperStyle={{ fontSize: 11 }} />
        <Bar dataKey="firstCase" stackId="firms" name="Submitted a case" fill={C.violet} {...drill.bar} />
        <Bar dataKey="noCase" stackId="firms" name="Signed up or on a plan, no case yet" fill={C.violetSoft}
             radius={[4, 4, 0, 0]} {...drill.bar} />
        {target ? targetLine(target, `Target ${target}`) : null}
        {stretch ? targetLine(stretch, `Stretch ${stretch}`, C.amber) : null}
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Demos booked vs demos run per month (owner, 2026-12-17: show both on the
 * monthly chart; the delta is the no-shows / uncompleted, plus upcoming in the
 * current month). Clicking the booked bar drills into booked deals; clicking
 * the ran bar drills into demos run. */
export function MonthlyDemosChart({
  data,
  target,
  stretch,
}: {
  data: {
    month: string;
    key: string;
    booked: number;
    ran: number;
    delta: number;
    noShows: number;
    upcoming: number;
  }[];
  target?: number;
  /** Stretch goal, drawn as a second, amber dotted line above the target. */
  stretch?: number;
}) {
  const router = useRouter();
  const maxVal = Math.max(
    target ?? 0,
    stretch ?? 0,
    ...data.map((d) => Math.max(d.booked, d.ran)),
    1,
  );
  const go = (base: string, index: number | string | null | undefined) => {
    const key = data[Number(index)]?.key;
    if (index != null && key) router.push(`${base}${key}`);
  };
  return (
    <ResponsiveContainer width="100%" height={240}>
      <BarChart
        data={data}
        margin={{ top: 8, right: target || stretch ? 64 : 8 }}
        style={{ cursor: "pointer" }}
        onClick={(state: { activeIndex?: number | string | null } | null) => go("/drill/month_booked_", state?.activeIndex)}
      >
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={32} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip
          labelFormatter={(label, payload) => {
            const d = payload?.[0]?.payload as (typeof data)[number] | undefined;
            if (!d) return label;
            const rate = d.booked > 0 ? Math.round((d.ran / d.booked) * 100) : 0;
            const gapNote = d.delta > 0
              ? ` · Δ ${d.delta} (${d.upcoming > 0 ? `${d.upcoming} upcoming, ` : ""}${d.noShows > 0 ? `${d.noShows} flagged no-show` : "no-shows / uncompleted"})`
              : "";
            return `${label} · ${rate}% ran${gapNote}`;
          }}
        />
        <Legend wrapperStyle={{ fontSize: 11 }} />
        <Bar
          dataKey="booked"
          name="Demos booked"
          fill={C.blue}
          radius={[4, 4, 0, 0]}
          cursor="pointer"
          onClick={(_: unknown, index: number) => go("/drill/month_booked_", index)}
        />
        <Bar
          dataKey="ran"
          name="Demos run"
          fill={C.green}
          radius={[4, 4, 0, 0]}
          cursor="pointer"
          onClick={(_: unknown, index: number) => go("/drill/month_demos_", index)}
        />
        {target ? targetLine(target, `Target ${target}`) : null}
        {stretch ? targetLine(stretch, `Stretch ${stretch}`, C.amber) : null}
      </BarChart>
    </ResponsiveContainer>
  );
}

/** Called as a function, not rendered as a component: recharts only draws
 * a ReferenceLine that is a direct child of the chart. */
function targetLine(y: number, label: string, colour: string = C.text) {
  return (
    <ReferenceLine
      y={y}
      stroke={colour}
      strokeDasharray="5 4"
      ifOverflow="extendDomain"
      label={{ value: label, position: "right", fontSize: 10, fill: colour }}
    />
  );
}

export function MonthlyBarChart({
  data,
  color = C.blue,
  target,
  stretch,
  drillBase,
}: {
  data: { month: string; key?: string; count: number }[];
  color?: string;
  target?: number;
  /** Stretch goal, drawn as a second, amber dotted line above the target. */
  stretch?: number;
  drillBase?: string;
}) {
  const drill = useMonthDrill(data, drillBase);
  const maxVal = Math.max(target ?? 0, stretch ?? 0, ...data.map((d) => d.count), 1);
  return (
    <ResponsiveContainer width="100%" height={220}>
      <BarChart data={data} margin={{ top: 8, right: target || stretch ? 64 : 8 }} {...drill.chart}>
        <CartesianGrid strokeDasharray="3 3" vertical={false} />
        <XAxis dataKey="month" tick={{ fontSize: 11 }} />
        <YAxis allowDecimals={false} width={28} domain={[0, Math.ceil(maxVal * 1.15)]} />
        <Tooltip />
        <Bar dataKey="count" fill={color} radius={[4, 4, 0, 0]} {...drill.bar} />
        {target ? targetLine(target, `Target ${target}`) : null}
        {stretch ? targetLine(stretch, `Stretch ${stretch}`, C.amber) : null}
      </BarChart>
    </ResponsiveContainer>
  );
}
