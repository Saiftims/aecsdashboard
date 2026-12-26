"use client";

import { clsx } from "clsx";
import {
  ChevronDown,
  ChevronRight,
  Columns3,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  Badge,
  Button,
  Card,
  Empty,
  Pills,
  inputCls,
  selectCls,
  type BadgeTone,
} from "@/components/ui";
import { useRegisterChatContext } from "@/components/chat-context";
import { CS_STAGE_LABELS, CS_STAGE_ORDER } from "@/lib/hubspot/stages";
import type {
  CsAccount,
  CsHealthBucket,
  CsPeriodId,
  CsPortfolioData,
} from "@/lib/cs-portfolio";

type KpiFilter = "total" | "healthy" | "attention" | "risk" | "paused" | "churned" | "expansion";
type ViewMode = "table" | "map" | "cards";
type SortCol = "firm" | "owner" | "stage" | "health" | "onboarding" | "usage" | "adoption" | "wallet" | "last" | "next";
type ColKey = SortCol;

const CsMapView = dynamic(() => import("@/components/cs-map-view"), {
  ssr: false,
  loading: () => (
    <Card className="flex h-[612px] items-center justify-center text-xs text-zinc-500">
      Loading US customer map…
    </Card>
  ),
});

const PERIOD_OPTIONS: { id: CsPeriodId; label: string }[] = [
  { id: "this_month", label: "This month" },
  { id: "30d", label: "Last 30 days" },
  { id: "90d", label: "Last 90 days" },
  { id: "6m", label: "Last 6 months" },
];

const ALL_COLS: { key: ColKey; label: string; numeric?: boolean; tip?: string }[] = [
  { key: "firm", label: "Firm" },
  { key: "owner", label: "Owner" },
  { key: "stage", label: "Stage", tip: "Where the firm sits in the Customer Success pipeline in HubSpot." },
  { key: "health", label: "Health", tip: "Composite 0–100 score. Insufficient means required inputs are missing and are never scored as zero." },
  { key: "onboarding", label: "Onboarding", numeric: true, tip: "Share of onboarding milestones completed (signup, billing/plan, 1st case, 2nd case, activated)." },
  { key: "usage", label: "Usage", numeric: true, tip: "Cases submitted this billing cycle (against plan allowance) and in the selected date range." },
  { key: "adoption", label: "Adoption", numeric: true, tip: "Unique active case submitters in the selected period over total staff at the firm (from HubSpot / LLM headcount research)." },
  { key: "wallet", label: "Share of wallet", numeric: true, tip: "Verified cases in the period divided by estimated monthly MVA cases from Read.ai & HubSpot (or derived from active caseload). Unknown when not on file." },
  { key: "last", label: "Last case", numeric: true, tip: "Days since the last verified case submission." },
  { key: "next", label: "Next action" },
];

const HEALTH_META: Record<CsHealthBucket, { label: string; tone: BadgeTone }> = {
  healthy: { label: "Healthy", tone: "green" },
  attention: { label: "Needs attention", tone: "yellow" },
  risk: { label: "At risk", tone: "red" },
  paused: { label: "Paused", tone: "violet" },
  churned: { label: "Churned", tone: "red" },
  insufficient: { label: "Insufficient", tone: "default" },
};

const SNOOZE_KEY = "sw_cs_snoozed_v1";
const NO_STAGE = "none";
const csStageRank = (a: CsAccount) => (a.csStage ? CS_STAGE_ORDER.indexOf(a.csStage) : CS_STAGE_ORDER.length);

function fmtShortDate(iso: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso.length === 10 ? `${iso}T00:00:00Z` : iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 10);
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
}

function MiniBar({ pct, over = false, className }: { pct: number; over?: boolean; className?: string }) {
  const width = Math.max(0, Math.min(100, Math.round(pct || 0)));
  return (
    <span
      className={clsx(
        "inline-block h-1.5 w-14 shrink-0 overflow-hidden rounded-full bg-zinc-200 align-middle dark:bg-zinc-700",
        className,
      )}
      title={`${Math.round(pct || 0)}%`}
    >
      <span
        className={clsx(
          "block h-full rounded-full transition-all",
          over ? "bg-violet-500 dark:bg-violet-400" : "bg-blue-600 dark:bg-blue-500",
        )}
        style={{ width: `${width}%` }}
      />
    </span>
  );
}

function healthTooltip(a: CsAccount): string {
  if (a.healthBucket === "churned") {
    return a.churnReason ?? "Canceled subscription or transactional account inactive 90+ days.";
  }
  if (a.healthBucket === "paused") {
    return a.pauseResumesAt
      ? `Stripe subscription payment collection is paused (resumes ${fmtShortDate(a.pauseResumesAt)}).`
      : "Stripe subscription payment collection is paused.";
  }
  if (a.healthScore == null) {
    return "Not enough reliable inputs to score this account. Missing factors are never treated as zero.";
  }
  const lows = a.healthFactors
    .filter((f) => !f.missing && f.score != null)
    .sort((x, y) => (x.score ?? 0) - (y.score ?? 0))
    .slice(0, 2);
  return `Score ${a.healthScore}/100. ${lows.map((f) => `${f.label}: ${f.note}`).join(" ")}`;
}

function adoptionDenom(a: CsAccount): { count: number | null; label: string } {
  if (a.staffCount != null && a.staffCount > 0) {
    return { count: a.staffCount, label: "total staff at firm" };
  }
  if (a.contactCount > 0) {
    return { count: a.contactCount, label: "known HubSpot contacts (firm headcount not on file)" };
  }
  return { count: null, label: "staff count unavailable" };
}

function walletFor(a: CsAccount, period: CsPeriodId): { rate: number | null; tip: string } {
  if (a.estimatedMonthlyCases == null || a.estimatedMonthlyCases <= 0) {
    const note = a.caseloadNotes ? ` Notes: ${a.caseloadNotes}` : "";
    return { rate: null, tip: `Estimated monthly case volume is not on file. Share of wallet is Unknown, not zero.${note}` };
  }
  const p = a.periods[period];
  const eligible = a.estimatedMonthlyCases * p.months;
  const rate = eligible > 0 ? p.cases / eligible : null;
  const src = a.estimatedVolumeSource === "readai"
    ? "Read.ai call estimate"
    : a.estimatedVolumeSource === "deal"
      ? "HubSpot deal estimate"
      : a.estimatedVolumeSource === "tier"
        ? "HubSpot volume tier midpoint"
        : a.estimatedVolumeSource === "caseload"
          ? `derived from ${a.totalCaseload ?? "?"} active caseload (~${a.estimatedMonthlyCases}/mo)`
          : "HubSpot / Read.ai monthly estimate";
  const note = a.caseloadNotes ? `\n${a.caseloadNotes}` : "";
  return {
    rate,
    tip: `${p.cases} verified cases / ~${eligible} est. eligible cases (${a.estimatedMonthlyCases}/mo · ${src}).${note}`,
  };
}

function matchKpi(a: CsAccount, kpi: KpiFilter): boolean {
  if (kpi === "total") return true;
  if (kpi === "healthy") return a.healthBucket === "healthy";
  if (kpi === "attention") return a.healthBucket === "attention" || a.healthBucket === "insufficient";
  if (kpi === "risk") return a.healthBucket === "risk";
  if (kpi === "paused") return a.healthBucket === "paused";
  if (kpi === "churned") return a.healthBucket === "churned";
  if (kpi === "expansion") return a.expansion;
  return true;
}

function healthSortRank(a: CsAccount): number {
  if (a.healthBucket === "churned") return -3;
  if (a.healthBucket === "paused") return -2;
  if (a.healthScore == null) return -1;
  return a.healthScore;
}

export function CsWorkspace({ data }: { data: CsPortfolioData }) {
  const [query, setQuery] = useState("");
  const [owner, setOwner] = useState("all");
  const [period, setPeriod] = useState<CsPeriodId>("this_month");
  const [kpi, setKpi] = useState<KpiFilter>("total");
  const [view, setView] = useState<ViewMode>("table");

  // Advanced filters (inside Filters popover)
  const [territory, setTerritory] = useState("");
  const [segment, setSegment] = useState("");
  const [plan, setPlan] = useState("");
  const [cms, setCms] = useState("");
  const [onboard, setOnboard] = useState("");
  const [stage, setStage] = useState("");
  const [renewDays, setRenewDays] = useState("");
  const [expandOnly, setExpandOnly] = useState(false);

  // Popovers & table UI state
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [colsOpen, setColsOpen] = useState(false);
  const [visibleCols, setVisibleCols] = useState<ColKey[]>(ALL_COLS.map((c) => c.key));
  const [sortCol, setSortCol] = useState<SortCol | null>(null);
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25);
  const [page, setPage] = useState(0);
  const [prioritiesOpen, setPrioritiesOpen] = useState(true);

  // Done / Snoozed priority items
  const [doneIds, setDoneIds] = useState<Set<string>>(new Set());
  const [snoozed, setSnoozed] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const filterRef = useRef<HTMLDivElement>(null);
  const colsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(SNOOZE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, number>;
        const now = Date.now();
        const active: Record<string, number> = {};
        for (const [k, until] of Object.entries(parsed)) {
          if (until > now) active[k] = until;
        }
        setSnoozed(active);
      }
    } catch { /* ignore storage errors */ }
  }, []);

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (filtersOpen && filterRef.current && !filterRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
      if (colsOpen && colsRef.current && !colsRef.current.contains(e.target as Node)) {
        setColsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [filtersOpen, colsOpen]);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 3200);
    return () => clearTimeout(t);
  }, [toast]);

  const activeAdvancedCount = [
    territory, segment, plan, cms, onboard, renewDays, expandOnly ? "yes" : "",
  ].filter(Boolean).length;

  // Base filtered book (excludes KPI tile quick filter so the 6 KPI tiles always add up cleanly)
  const kpiBook = useMemo(() => {
    const q = query.trim().toLowerCase();
    return data.accounts.filter((a) => {
      if (owner !== "all" && a.ownerId !== owner) return false;
      if (territory && a.territory !== territory) return false;
      if (segment && a.segment !== segment) return false;
      if (plan && a.planKey !== plan) return false;
      if (cms && a.cms !== cms) return false;
      if (onboard === "complete" && a.onboardingPct < 100) return false;
      if (onboard === "incomplete" && a.onboardingPct >= 100) return false;
      if (renewDays) {
        const d = Number(renewDays);
        if (!a.paying || a.renewalDays == null || a.renewalDays < 0 || a.renewalDays > d) return false;
      }
      if (expandOnly && !a.expansion) return false;
      if (q) {
        const hay = [
          a.firm, a.domain ?? "", a.city ?? "", a.state ?? "", a.cms ?? "", a.planName,
          ...a.searchContacts,
        ].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [data.accounts, owner, territory, segment, plan, cms, onboard, renewDays, expandOnly, query]);

  // Pipeline counts over the base book, so they add up to Total accounts.
  const stageCounts = useMemo(() => {
    const n = new Map<string, number>();
    for (const a of kpiBook) n.set(a.csStage ?? NO_STAGE, (n.get(a.csStage ?? NO_STAGE) ?? 0) + 1);
    return [
      ...CS_STAGE_ORDER.map((id) => ({ id, label: CS_STAGE_LABELS[id], count: n.get(id) ?? 0 })),
      ...(n.get(NO_STAGE) ? [{ id: NO_STAGE, label: "No CS deal", count: n.get(NO_STAGE)! }] : []),
    ];
  }, [kpiBook]);

  // 7 KPI counts over the base book
  const kpiCounts = useMemo(() => {
    let healthy = 0, attention = 0, unscored = 0, risk = 0, paused = 0, churned = 0, expansion = 0;
    for (const a of kpiBook) {
      if (a.healthBucket === "healthy") healthy += 1;
      else if (a.healthBucket === "attention") attention += 1;
      else if (a.healthBucket === "insufficient") { attention += 1; unscored += 1; }
      else if (a.healthBucket === "risk") risk += 1;
      else if (a.healthBucket === "paused") paused += 1;
      else if (a.healthBucket === "churned") churned += 1;
      if (a.expansion) expansion += 1;
    }
    return { total: kpiBook.length, healthy, attention, unscored, risk, paused, churned, expansion };
  }, [kpiBook]);

  // Top 5 Today's priorities (diverse primary signal first, then backfill)
  const priorities = useMemo(() => {
    const candidates = kpiBook
      .filter((a) => !a.churned && a.priorityScore >= 30 && !doneIds.has(a.companyId) && !snoozed[a.companyId])
      .sort((a, b) => b.priorityScore - a.priorityScore || b.mrr - a.mrr);
    const picked: CsAccount[] = [];
    const seenCode = new Set<string>();
    const take = (allowRepeat: boolean) => {
      for (const a of candidates) {
        if (picked.length >= 5) return;
        if (picked.some((p) => p.companyId === a.companyId)) continue;
        if (!allowRepeat && seenCode.has(a.prioritySignalCode)) continue;
        seenCode.add(a.prioritySignalCode);
        picked.push(a);
      }
    };
    take(false);
    take(true);
    return picked;
  }, [kpiBook, doneIds, snoozed]);

  // Table rows (base book + KPI tile filter + sort)
  const rows = useMemo(() => {
    const filtered = kpiBook.filter((a) => matchKpi(a, kpi) && (!stage || (a.csStage ?? NO_STAGE) === stage));
    if (!sortCol) return filtered;
    const dir = sortDir === "asc" ? 1 : -1;
    const sorted = [...filtered].sort((a, b) => {
      switch (sortCol) {
        case "firm": return a.firm.localeCompare(b.firm) * dir;
        case "owner": return a.ownerName.localeCompare(b.ownerName) * dir;
        case "stage": return (csStageRank(a) - csStageRank(b)) * dir;
        case "health": return (healthSortRank(a) - healthSortRank(b)) * dir;
        case "onboarding": return (a.onboardingPct - b.onboardingPct) * dir;
        case "usage": {
          const av = a.periods[period].cases;
          const bv = b.periods[period].cases;
          return (av - bv) * dir;
        }
        case "adoption": {
          const ad = adoptionDenom(a).count;
          const bd = adoptionDenom(b).count;
          const ar = ad && ad > 0 ? a.periods[period].activeUsers / ad : -1;
          const br = bd && bd > 0 ? b.periods[period].activeUsers / bd : -1;
          return (ar - br) * dir;
        }
        case "wallet": {
          const ar = walletFor(a, period).rate ?? -1;
          const br = walletFor(b, period).rate ?? -1;
          return (ar - br) * dir;
        }
        case "last": {
          const ad = a.daysSinceLastCase ?? 99999;
          const bd = b.daysSinceLastCase ?? 99999;
          return (ad - bd) * dir;
        }
        case "next": return a.nextAction.localeCompare(b.nextAction) * dir;
      }
    });
    return sorted;
  }, [kpiBook, kpi, stage, sortCol, sortDir, period]);

  const totalPages = Math.max(1, Math.ceil(rows.length / pageSize));
  const safePage = Math.min(page, totalPages - 1);
  const pageSlice = rows.slice(safePage * pageSize, safePage * pageSize + pageSize);

  // Share live filtered Customer Success view with the floating AI chat widget
  const kpiLabel =
    kpi === "healthy" ? "Healthy"
      : kpi === "attention" ? "Needs attention"
        : kpi === "risk" ? "At risk"
          : kpi === "paused" ? "Paused"
            : kpi === "churned" ? "Churned"
              : kpi === "expansion" ? "Expansion"
                : null;
  const ownerNameSel = owner !== "all" ? data.owners.find((o) => o.id === owner)?.name ?? owner : null;
  const badgeParts = [
    "Customer success",
    kpiLabel ? `${kpiLabel} (${rows.length})` : `${rows.length} accounts`,
    territory || null,
    cms || null,
  ].filter(Boolean);

  useRegisterChatContext({
    pathname: "/cs",
    pageTitle: "Customer success",
    badgeLabel: badgeParts.join(" · "),
    summary: `Viewing ${rows.length} of ${data.accounts.length} customer accounts (${view} view, date range: ${period}).`,
    activeFilters: {
      dateRange: period,
      owner: ownerNameSel,
      search: query.trim() || null,
      kpiTile: kpiLabel,
      territory: territory || null,
      firmSize: segment || null,
      subscription: plan || null,
      cms: cms || null,
      onboarding: onboard || null,
      renewalWithinDays: renewDays ? Number(renewDays) : null,
      expansionOnly: expandOnly || null,
    },
    visibleMetrics: {
      matchingAccounts: rows.length,
      totalInBook: kpiCounts.total,
      healthy: kpiCounts.healthy,
      needsAttention: kpiCounts.attention,
      atRisk: kpiCounts.risk,
      paused: kpiCounts.paused,
      churned: kpiCounts.churned,
      expansion: kpiCounts.expansion,
      visibleMrrUsd: Math.round(rows.filter((a) => !a.churned && !a.paused).reduce((s, a) => s + a.mrr, 0)),
    },
    topPriorities: priorities.map((a) => ({
      companyId: a.companyId,
      firm: a.firm,
      owner: a.ownerName,
      plan: a.planName,
      mrr: Math.round(a.mrr),
      healthBucket: a.healthBucket,
      healthScore: a.healthScore,
      renewalDays: a.renewalDays,
      daysSinceLastCase: a.daysSinceLastCase,
      priorityWhy: a.priorityWhy,
      nextAction: a.nextAction,
    })),
    visibleAccounts: rows.slice(0, 15).map((a) => ({
      companyId: a.companyId,
      firm: a.firm,
      owner: a.ownerName,
      plan: a.planName,
      mrr: Math.round(a.mrr),
      healthBucket: a.healthBucket,
      healthScore: a.healthScore,
      onboardingPct: a.onboardingPct,
      cycleCases: a.cycleCases,
      cycleAllowance: a.cycleAllowance,
      daysSinceLastCase: a.daysSinceLastCase,
      renewalDays: a.renewalDays,
      nextAction: a.nextAction,
      expansion: a.expansion,
    })),
  });

  const toggleSort = (col: SortCol) => {
    setPage(0);
    if (sortCol === col) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortCol(col);
      setSortDir(col === "firm" || col === "owner" || col === "stage" || col === "next" || col === "last" ? "asc" : "desc");
    }
  };

  const clearAllFilters = () => {
    setTerritory("");
    setSegment("");
    setPlan("");
    setCms("");
    setOnboard("");
    setStage("");
    setRenewDays("");
    setExpandOnly(false);
    setKpi("total");
    setPage(0);
  };

  const handleDone = async (a: CsAccount) => {
    setBusyId(a.companyId);
    try {
      if (a.openTask) {
        const res = await fetch("/api/writeback", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "complete_task", taskId: a.openTask.id }),
        });
        if (!res.ok) {
          const err = await res.json().catch(() => ({}));
          setToast(err.error ? `Could not complete task: ${err.error}` : "Marked done locally");
        } else {
          setToast(`Completed HubSpot task for ${a.firm}`);
        }
      } else {
        setToast(`Cleared ${a.firm} from today's priorities`);
      }
      setDoneIds((prev) => new Set(prev).add(a.companyId));
    } finally {
      setBusyId(null);
    }
  };

  const handleSnooze = (a: CsAccount) => {
    const until = Date.now() + 7 * 86_400_000;
    const next = { ...snoozed, [a.companyId]: until };
    setSnoozed(next);
    try { localStorage.setItem(SNOOZE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    setToast(`Snoozed ${a.firm} for 7 days`);
  };

  const toggleCol = (key: ColKey) => {
    if (key === "firm") return;
    setVisibleCols((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : ALL_COLS.map((c) => c.key).filter((k) => k === key || prev.includes(k)),
    );
  };

  const activeCols = ALL_COLS.filter((c) => visibleCols.includes(c.key));
  const periodLabel = PERIOD_OPTIONS.find((p) => p.id === period)?.label ?? "This month";

  const kpiItems: { id: KpiFilter; label: string; value: number; tone?: string; tip: string }[] = [
    { id: "total", label: "Total accounts", value: kpiCounts.total, tip: "Healthy, needs attention, at risk, paused, and churned add up to this count." },
    { id: "healthy", label: "Healthy", value: kpiCounts.healthy, tone: "text-emerald-600 dark:text-emerald-400", tip: "Accounts with a composite health score of 70 or above." },
    {
      id: "attention",
      label: "Needs attention",
      value: kpiCounts.attention,
      tone: "text-amber-600 dark:text-amber-400",
      tip: kpiCounts.unscored
        ? `Includes ${kpiCounts.unscored} account${kpiCounts.unscored === 1 ? "" : "s"} without enough inputs to score yet.`
        : "Accounts with health score 45–69 or insufficient data.",
    },
    { id: "risk", label: "At risk", value: kpiCounts.risk, tone: "text-red-600 dark:text-red-400", tip: "Accounts with health score below 45, past-due billing, or pending cancellation." },
    { id: "paused", label: "Paused", value: kpiCounts.paused, tone: "text-violet-600 dark:text-violet-400", tip: "Accounts whose Stripe subscription payment collection is paused." },
    { id: "churned", label: "Churned", value: kpiCounts.churned, tone: "text-red-600 dark:text-red-400", tip: "Removed or canceled subscriptions, or transactional firms with no case submitted in 90+ days." },
    { id: "expansion", label: "Expansion", value: kpiCounts.expansion, tone: "text-emerald-600 dark:text-emerald-400", tip: "Accounts exceeding or nearing plan allowance with volume headroom. Overlaps the health counts." },
  ];

  return (
    <div className="space-y-4">
      {/* Top control bar */}
      <div className="flex flex-wrap items-center gap-2.5">
        <h1 className="mr-2 text-2xl font-bold tracking-[-0.025em] text-zinc-950 dark:text-white">
          Customer Success
        </h1>

        {/* Search firms and contacts */}
        <div className="relative min-w-[220px] flex-1 max-w-sm">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
          <input
            type="text"
            value={query}
            onChange={(e) => { setQuery(e.target.value); setPage(0); }}
            placeholder="Search firms and contacts"
            aria-label="Search firms and contacts"
            className={clsx(inputCls, "h-8 pl-8 pr-7 py-1 text-xs")}
          />
          {query ? (
            <button
              type="button"
              onClick={() => { setQuery(""); setPage(0); }}
              className="absolute right-2 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200"
              aria-label="Clear search"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        {/* Controls right */}
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Account owner"
            value={owner}
            onChange={(e) => { setOwner(e.target.value); setPage(0); }}
            className={clsx(selectCls, "h-8")}
          >
            <option value="all">All owners</option>
            {data.owners.map((o) => (
              <option key={o.id} value={o.id}>{o.name}</option>
            ))}
          </select>

          <select
            aria-label="Date range"
            value={period}
            onChange={(e) => { setPeriod(e.target.value as CsPeriodId); setPage(0); }}
            className={clsx(selectCls, "h-8")}
          >
            {PERIOD_OPTIONS.map((p) => (
              <option key={p.id} value={p.id}>{p.label}</option>
            ))}
          </select>

          {/* Filters popover */}
          <div className="relative" ref={filterRef}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setFiltersOpen((o) => !o)}
              className={clsx("h-8 px-2.5", activeAdvancedCount > 0 && "border-blue-400 text-blue-700 dark:border-blue-500 dark:text-blue-300")}
            >
              <SlidersHorizontal className="h-3.5 w-3.5" />
              Filters
              {activeAdvancedCount > 0 ? (
                <span className="ml-0.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-blue-600 px-1 text-[10px] font-semibold text-white">
                  {activeAdvancedCount}
                </span>
              ) : null}
            </Button>

            {filtersOpen ? (
              <div className="absolute right-0 z-30 mt-1.5 w-72 rounded-xl border border-zinc-200 bg-white p-3 shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Filters</span>
                  {activeAdvancedCount > 0 ? (
                    <button type="button" onClick={clearAllFilters} className="text-xs text-blue-600 hover:underline dark:text-blue-400">
                      Clear all
                    </button>
                  ) : null}
                </div>
                <div className="space-y-2">
                  <select aria-label="Territory" value={territory} onChange={(e) => { setTerritory(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Territory</option>
                    {data.territories.map((t) => <option key={t} value={t}>{t}</option>)}
                  </select>

                  <select aria-label="Firm size" value={segment} onChange={(e) => { setSegment(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Firm size</option>
                    <option value="small">Small</option>
                    <option value="mid_size">Mid-size</option>
                    <option value="large">Large</option>
                    <option value="strategic">Strategic</option>
                  </select>

                  <select aria-label="Subscription" value={plan} onChange={(e) => { setPlan(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Subscription</option>
                    {data.planOptions.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                  </select>

                  <select aria-label="Case management software" value={cms} onChange={(e) => { setCms(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Case management software</option>
                    {data.cmsOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>

                  <select aria-label="Onboarding status" value={onboard} onChange={(e) => { setOnboard(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Onboarding status</option>
                    <option value="incomplete">Incomplete</option>
                    <option value="complete">Complete</option>
                  </select>

                  <select
                    aria-label="Customer health"
                    value={kpi === "total" || kpi === "expansion" ? "" : kpi}
                    onChange={(e) => { setKpi((e.target.value || "total") as KpiFilter); setPage(0); }}
                    className={clsx(selectCls, "w-full")}
                  >
                    <option value="">Customer health</option>
                    <option value="healthy">Healthy</option>
                    <option value="attention">Needs attention</option>
                    <option value="risk">At risk</option>
                    <option value="paused">Paused</option>
                    <option value="churned">Churned</option>
                  </select>

                  <select aria-label="Renewal date" value={renewDays} onChange={(e) => { setRenewDays(e.target.value); setPage(0); }} className={clsx(selectCls, "w-full")}>
                    <option value="">Renewal date</option>
                    <option value="7">Within 7 days</option>
                    <option value="14">Within 14 days</option>
                    <option value="30">Within 30 days</option>
                    <option value="90">Within 90 days</option>
                  </select>

                  <label className="flex items-center gap-2 pt-1 text-xs text-zinc-700 dark:text-zinc-300">
                    <input
                      type="checkbox"
                      checked={expandOnly}
                      onChange={(e) => { setExpandOnly(e.target.checked); setPage(0); }}
                      className="rounded border-zinc-300 text-blue-600 focus:ring-blue-600"
                    />
                    Has expansion potential
                  </label>
                </div>
              </div>
            ) : null}
          </div>

          {/* Table / Map / Cards view switch */}
          <Pills
            items={[
              { key: "table", label: "Table", active: view === "table", onClick: () => setView("table") },
              { key: "map", label: "Map", active: view === "map", onClick: () => setView("map") },
              { key: "cards", label: "Cards", active: view === "cards", onClick: () => setView("cards") },
            ]}
          />
        </div>
      </div>

      {/* 6 Interactive KPI tiles */}
      <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4 lg:grid-cols-7">
        {kpiItems.map((item) => {
          const active = kpi === item.id;
          return (
            <button
              key={item.id}
              type="button"
              title={item.tip}
              onClick={() => { setKpi(item.id); setPage(0); }}
              className={clsx(
                "rounded-xl border px-3.5 py-2.5 text-left transition",
                active
                  ? "border-blue-400 bg-blue-50/70 ring-1 ring-blue-400/40 dark:border-blue-500 dark:bg-blue-950/35"
                  : "border-zinc-200 bg-white hover:border-zinc-300 dark:border-zinc-800 dark:bg-zinc-900 dark:hover:border-zinc-700",
              )}
            >
              <div className="truncate text-xs text-zinc-500 dark:text-zinc-400">{item.label}</div>
              <div className={clsx("mt-1 text-2xl font-bold tabular-nums tracking-[-0.02em]", item.tone ?? "text-zinc-950 dark:text-white")}>
                {item.value}
              </div>
            </button>
          );
        })}
      </div>

      {/* Customer Success pipeline, in HubSpot's board order */}
      <Card>
        <div className="flex items-center justify-between px-4 pt-2.5 text-sm font-semibold text-zinc-950 dark:text-white">
          Customer Success pipeline
          {stage ? (
            <button type="button" onClick={() => { setStage(""); setPage(0); }} className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400">
              Show all stages
            </button>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-1.5 px-4 pb-3 pt-2">
          {stageCounts.map((s) => (
            <button
              key={s.id}
              type="button"
              aria-pressed={stage === s.id}
              onClick={() => { setStage(stage === s.id ? "" : s.id); setPage(0); }}
              className={clsx(
                "rounded-lg border px-2.5 py-1 text-xs transition",
                stage === s.id
                  ? "border-blue-400 bg-blue-50/70 text-blue-700 dark:border-blue-500 dark:bg-blue-950/35 dark:text-blue-300"
                  : "border-zinc-200 text-zinc-600 hover:border-zinc-300 dark:border-zinc-800 dark:text-zinc-400 dark:hover:border-zinc-700",
              )}
            >
              {s.label} <span className="ml-1 font-semibold tabular-nums text-zinc-950 dark:text-white">{s.count}</span>
            </button>
          ))}
        </div>
      </Card>

      {/* Collapsible Today's priorities */}
      <Card>
        <button
          type="button"
          onClick={() => setPrioritiesOpen((o) => !o)}
          className="flex w-full items-center justify-between px-4 py-2.5 text-left transition hover:bg-zinc-50/70 dark:hover:bg-zinc-800/40"
        >
          <span className="flex items-center gap-1.5 text-sm font-semibold text-zinc-950 dark:text-white">
            {prioritiesOpen ? <ChevronDown className="h-4 w-4 text-zinc-400" /> : <ChevronRight className="h-4 w-4 text-zinc-400" />}
            Today&apos;s priorities
          </span>
          <span className="text-xs font-medium text-zinc-500 tabular-nums">
            {priorities.length}{prioritiesOpen ? "" : " · hidden"}
          </span>
        </button>

        {prioritiesOpen ? (
          <div className="divide-y divide-zinc-100 border-t border-zinc-100 dark:divide-zinc-800/70 dark:border-zinc-800">
            {priorities.length === 0 ? (
              <div className="px-4 py-4 text-xs text-zinc-400">
                Nothing in this book needs urgent attention today.
              </div>
            ) : priorities.map((a) => (
              <div
                key={a.companyId}
                className="grid grid-cols-1 items-center gap-2 px-4 py-2.5 text-xs md:grid-cols-[minmax(160px,1.2fr)_minmax(150px,1.1fr)_minmax(200px,1.8fr)_70px_92px_auto]"
              >
                <Link
                  href={`/firms/${a.companyId}`}
                  className="truncate font-semibold text-zinc-950 hover:text-blue-600 hover:underline dark:text-white dark:hover:text-blue-400"
                >
                  {a.firm}
                </Link>
                <span className="truncate text-zinc-600 dark:text-zinc-300" title={a.priorityWhy}>
                  {a.priorityWhy}
                </span>
                <span className="truncate text-zinc-700 dark:text-zinc-300" title={a.nextAction}>
                  {a.nextAction}
                </span>
                <span className="truncate text-zinc-400">{a.ownerFirst}</span>
                <span className="truncate tabular-nums text-zinc-400">{fmtShortDate(a.nextActionDue)}</span>
                <div className="flex items-center justify-end gap-1.5">
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={busyId === a.companyId}
                    onClick={() => handleDone(a)}
                  >
                    Done
                  </Button>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={() => handleSnooze(a)}
                  >
                    Snooze
                  </Button>
                  <Link
                    href={`/firms/${a.companyId}`}
                    className="inline-flex items-center justify-center rounded-lg border border-zinc-300 bg-white px-2 py-1 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                  >
                    Open
                  </Link>
                </div>
              </div>
            ))}
          </div>
        ) : null}
      </Card>

      {/* Toolbar: account count + Columns + Page size */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
        <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-500">
          <span className="font-medium tabular-nums">
            {rows.length} {rows.length === 1 ? "account" : "accounts"}
          </span>
          {kpi !== "total" ? (
            <button
              type="button"
              onClick={() => { setKpi("total"); setPage(0); }}
              className="inline-flex items-center gap-1 rounded-full bg-blue-50 px-2 py-0.5 text-[11px] font-medium text-blue-700 hover:bg-blue-100 dark:bg-blue-950/60 dark:text-blue-300"
            >
              {kpiItems.find((k) => k.id === kpi)?.label}
              <X className="h-3 w-3" />
            </button>
          ) : null}
          {territory ? (
            <button
              type="button"
              onClick={() => { setTerritory(""); setPage(0); }}
              className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
            >
              {territory}
              <X className="h-3 w-3" />
            </button>
          ) : null}
          {cms ? (
            <button
              type="button"
              onClick={() => { setCms(""); setPage(0); }}
              className="inline-flex items-center gap-1 rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] text-zinc-700 hover:bg-zinc-200 dark:bg-zinc-800 dark:text-zinc-300"
            >
              CMS: {cms}
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </div>

        {view === "table" ? (
          <div className="flex items-center gap-2">
            <div className="relative" ref={colsRef}>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setColsOpen((o) => !o)}
              >
                <Columns3 className="h-3.5 w-3.5" />
                Columns
              </Button>
              {colsOpen ? (
                <div className="absolute right-0 z-30 mt-1.5 w-48 rounded-xl border border-zinc-200 bg-white p-2.5 shadow-lg dark:border-zinc-800 dark:bg-zinc-900">
                  <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-zinc-500">Columns</div>
                  <div className="space-y-1.5">
                    {ALL_COLS.map((c) => (
                      <label key={c.key} className="flex items-center gap-2 text-xs text-zinc-700 dark:text-zinc-300">
                        <input
                          type="checkbox"
                          checked={visibleCols.includes(c.key)}
                          disabled={c.key === "firm"}
                          onChange={() => toggleCol(c.key)}
                          className="rounded border-zinc-300 text-blue-600 focus:ring-blue-600"
                        />
                        {c.label}
                      </label>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>

            <select
              aria-label="Rows per page"
              value={pageSize}
              onChange={(e) => { setPageSize(Number(e.target.value) as 25 | 50 | 100); setPage(0); }}
              className={selectCls}
            >
              <option value={25}>25 rows</option>
              <option value={50}>50 rows</option>
              <option value={100}>100 rows</option>
            </select>
          </div>
        ) : null}
      </div>

      {/* Main Content: Table | Map | Cards */}
      {view === "table" ? (
        <Card>
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-zinc-200 text-xs text-zinc-500 dark:border-zinc-800 dark:text-zinc-400">
                  {activeCols.map((c) => (
                    <th
                      key={c.key}
                      className={clsx(
                        "whitespace-nowrap px-3.5 py-2.5 font-medium",
                        c.numeric ? "text-right" : "text-left",
                      )}
                    >
                      <button
                        type="button"
                        title={c.tip}
                        onClick={() => toggleSort(c.key)}
                        className="inline-flex items-center gap-1 hover:text-zinc-950 dark:hover:text-white"
                      >
                        <span>{c.label}</span>
                        {sortCol === c.key ? (
                          <span className="text-[10px] text-blue-600 dark:text-blue-400">
                            {sortDir === "asc" ? "↑" : "↓"}
                          </span>
                        ) : null}
                      </button>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 dark:divide-zinc-800/60">
                {pageSlice.length === 0 ? (
                  <tr>
                    <td colSpan={activeCols.length}>
                      <Empty>No accounts match these filters.</Empty>
                    </td>
                  </tr>
                ) : pageSlice.map((a) => {
                  const p = a.periods[period];
                  const periodAllow = a.monthlyAllowance != null ? Math.round(a.monthlyAllowance * p.months) : null;
                  const cyclePct = a.cycleAllowance ? (a.cycleCases / a.cycleAllowance) * 100 : 0;
                  const periodPct = periodAllow ? (p.cases / periodAllow) * 100 : 0;
                  const adopt = adoptionDenom(a);
                  const adoptPct = adopt.count && adopt.count > 0 ? Math.round((p.activeUsers / adopt.count) * 100) : null;
                  const wallet = walletFor(a, period);
                  const hm = HEALTH_META[a.healthBucket];
                  const milestoneTip = a.onboardingMilestones
                    .map((m) => `${m.done ? "✓" : "○"} ${m.label}`)
                    .join("\n");

                  const cellMap: Record<ColKey, React.ReactNode> = {
                    firm: (
                      <Link
                        href={`/firms/${a.companyId}`}
                        className="font-medium text-zinc-950 hover:text-blue-600 hover:underline dark:text-white dark:hover:text-blue-400"
                      >
                        {a.firm}
                      </Link>
                    ),
                    owner: <span className="text-xs text-zinc-600 dark:text-zinc-400">{a.ownerFirst}</span>,
                    stage: <span className="whitespace-nowrap text-xs text-zinc-700 dark:text-zinc-300">{a.csStage ? CS_STAGE_LABELS[a.csStage] ?? a.csStage : "—"}</span>,
                    health: (
                      <span className="inline-flex items-center gap-1.5 whitespace-nowrap" title={healthTooltip(a)}>
                        <Badge tone={hm.tone}>{hm.label}</Badge>
                        {a.healthScore != null && a.healthBucket !== "churned" ? (
                          <span className="text-xs tabular-nums text-zinc-400">{a.healthScore}</span>
                        ) : null}
                      </span>
                    ),
                    onboarding: (
                      <span className="inline-flex items-center justify-end gap-2 whitespace-nowrap text-xs tabular-nums" title={milestoneTip}>
                        <MiniBar pct={a.onboardingPct} />
                        <span className="w-8 text-right text-zinc-700 dark:text-zinc-300">{a.onboardingPct}%</span>
                      </span>
                    ),
                    usage: (
                      <div className="inline-flex flex-col items-end gap-0.5 text-[11px] tabular-nums">
                        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                          <span className="text-zinc-400">Cycle</span>
                          {a.cycleAllowance != null ? (
                            <>
                              <MiniBar pct={cyclePct} over={cyclePct > 100} className="w-10" />
                              <span className="w-10 text-right text-zinc-700 dark:text-zinc-300">
                                {a.cycleCases}/{a.cycleAllowance}
                              </span>
                            </>
                          ) : (
                            <span className="w-10 text-right text-zinc-500">{a.cycleCases}/—</span>
                          )}
                        </span>
                        <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                          <span className="text-zinc-400">{period === "this_month" ? "MTD" : period.toUpperCase()}</span>
                          {periodAllow != null ? (
                            <>
                              <MiniBar pct={periodPct} over={periodPct > 100} className="w-10" />
                              <span className="w-10 text-right text-zinc-700 dark:text-zinc-300">
                                {p.cases}/{periodAllow}
                              </span>
                            </>
                          ) : (
                            <span className="w-10 text-right text-zinc-500">{p.cases} cases</span>
                          )}
                        </span>
                      </div>
                    ),
                    adoption: (
                      <span
                        className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap text-xs tabular-nums"
                        title={
                          p.activeSubmitterEmails.length
                            ? `${p.activeUsers}/${adopt.count ?? "?"} (${adopt.label}) · Active submitters (${periodLabel}): ${p.activeSubmitterEmails.join(", ")}`
                            : `${p.activeUsers} active submitters out of ${adopt.count ?? "unknown"} ${adopt.label} in ${periodLabel}.`
                        }
                      >
                        <span className="text-zinc-700 dark:text-zinc-300">
                          {p.activeUsers}/{adopt.count ?? "—"}
                        </span>
                        {adoptPct != null ? <MiniBar pct={adoptPct} className="w-10" /> : null}
                      </span>
                    ),
                    wallet: (
                      <span className="whitespace-nowrap text-xs tabular-nums" title={wallet.tip}>
                        {wallet.rate == null ? (
                          <span className="text-zinc-400">Unknown</span>
                        ) : (
                          <span className="text-zinc-700 dark:text-zinc-300">{Math.round(wallet.rate * 100)}% est.</span>
                        )}
                      </span>
                    ),
                    last: (
                      <span className="whitespace-nowrap text-xs tabular-nums text-zinc-700 dark:text-zinc-300">
                        {a.daysSinceLastCase == null ? (
                          <span className="text-zinc-400">None</span>
                        ) : a.daysSinceLastCase === 0 ? (
                          "Today"
                        ) : (
                          `${a.daysSinceLastCase}d`
                        )}
                      </span>
                    ),
                    next: (
                      <span className="block max-w-xs truncate text-xs text-zinc-600 dark:text-zinc-300" title={a.nextAction}>
                        {a.nextAction}
                      </span>
                    ),
                  };

                  return (
                    <tr
                      key={a.companyId}
                      className="transition hover:bg-zinc-50/80 dark:hover:bg-zinc-800/40"
                    >
                      {activeCols.map((c) => (
                        <td
                          key={c.key}
                          className={clsx(
                            "px-3.5 py-2.5 align-middle",
                            c.numeric ? "text-right" : "text-left",
                          )}
                        >
                          {cellMap[c.key]}
                        </td>
                      ))}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination footer */}
          <div className="flex items-center justify-between border-t border-zinc-100 px-4 py-2.5 text-xs text-zinc-500 dark:border-zinc-800">
            <span className="tabular-nums">
              {rows.length === 0
                ? "0 of 0"
                : `${safePage * pageSize + 1}–${Math.min((safePage + 1) * pageSize, rows.length)} of ${rows.length}`}
            </span>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={safePage === 0}
                onClick={() => setPage((p) => Math.max(0, p - 1))}
              >
                Previous
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={safePage >= totalPages - 1}
                onClick={() => setPage((p) => Math.min(totalPages - 1, p + 1))}
              >
                Next
              </Button>
            </div>
          </div>
        </Card>
      ) : view === "map" ? (
        /* Interactive US Map + Customer Clusters + Field Visit Scheduler */
        <CsMapView accounts={rows} />
      ) : (
        /* Responsive Cards view */
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {pageSlice.length === 0 ? (
            <Card className="col-span-full"><Empty>No accounts match these filters.</Empty></Card>
          ) : pageSlice.map((a) => {
            const p = a.periods[period];
            const hm = HEALTH_META[a.healthBucket];
            const wallet = walletFor(a, period);
            return (
              <Card key={a.companyId} className="flex flex-col justify-between p-4">
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <Link href={`/firms/${a.companyId}`} className="font-semibold text-zinc-950 hover:text-blue-600 hover:underline dark:text-white dark:hover:text-blue-400">
                      {a.firm}
                    </Link>
                    <span className="inline-flex shrink-0 items-center gap-1">
                      <Badge tone={hm.tone}>{hm.label}</Badge>
                      {a.healthScore != null && a.healthBucket !== "churned" ? (
                        <span className="text-xs tabular-nums text-zinc-400">{a.healthScore}</span>
                      ) : null}
                    </span>
                  </div>
                  <div className="mt-1 text-xs text-zinc-500">
                    {[a.ownerFirst, a.planName, a.territory].filter(Boolean).join(" · ")}
                  </div>

                  <div className="mt-3 grid grid-cols-2 gap-2 border-t border-zinc-100 pt-3 text-xs dark:border-zinc-800">
                    <div>
                      <div className="text-[11px] text-zinc-400">Onboarding</div>
                      <div className="mt-0.5 flex items-center gap-1.5 font-medium tabular-nums">
                        <MiniBar pct={a.onboardingPct} className="w-12" />
                        {a.onboardingPct}%
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-400">Usage ({periodLabel})</div>
                      <div className="mt-0.5 font-medium tabular-nums">
                        {p.cases} {a.cycleAllowance != null ? `(cycle ${a.cycleCases}/${a.cycleAllowance})` : "cases"}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-400">Adoption</div>
                      <div className="mt-0.5 font-medium tabular-nums">{p.activeUsers}/{adoptionDenom(a).count ?? "—"}</div>
                    </div>
                    <div>
                      <div className="text-[11px] text-zinc-400">Share of wallet</div>
                      <div className="mt-0.5 font-medium tabular-nums">
                        {wallet.rate == null ? "Unknown" : `${Math.round(wallet.rate * 100)}% est.`}
                      </div>
                    </div>
                  </div>
                </div>

                <div className="mt-3 flex items-center justify-between gap-2 border-t border-zinc-100 pt-2.5 text-xs dark:border-zinc-800">
                  <span className="truncate text-zinc-600 dark:text-zinc-300" title={a.nextAction}>
                    {a.nextAction}
                  </span>
                  <span className="shrink-0 tabular-nums text-zinc-400">
                    {a.daysSinceLastCase == null ? "No cases" : a.daysSinceLastCase === 0 ? "Today" : `${a.daysSinceLastCase}d`}
                  </span>
                </div>
              </Card>
            );
          })}
        </div>
      )}

      {/* Subtle toast notification */}
      {toast ? (
        <div className="fixed bottom-4 right-4 z-50 rounded-lg border border-zinc-200 bg-zinc-900 px-3.5 py-2 text-xs font-medium text-white shadow-lg dark:border-zinc-700 dark:bg-zinc-800">
          {toast}
        </div>
      ) : null}
    </div>
  );
}
