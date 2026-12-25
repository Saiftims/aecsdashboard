/** Cash, burn, runway and two very high level statements for the Executive page.
 *
 * Two sources, each used for the one thing it knows:
 *
 *  - REVENUE IS STRIPE, GROSS. Every charge in the month, refunds not deducted
 *    (owner, 2026-11-25: "use gross revenue figures from stripe before
 *    refunds") - the same figure as every other revenue number on the
 *    dashboard, see lib/revenue.ts. The bank cannot state revenue: Stripe pays
 *    out net of refunds and fees, days later, and until 2026-10-26 it did not
 *    pay into Mercury at all.
 *
 *  - CASH AND SPEND ARE MERCURY. The balance, and every payment that left the
 *    account, grouped by the category the transaction carries in Mercury.
 *
 * Net burn is spend less revenue, so it is the income statement's loss with
 * the sign turned round, and runway is cash divided by it. WHICH MONTH'S loss
 * is a setting: `burn_basis_month` names one month's column of the income
 * statement (owner, 2026-11-27: "use the november snapshot for burn and net
 * burn and runway") and the tiles read that column as it stands - to date if
 * the month is still running, nothing prorated. Left empty, the tiles fall
 * back to the average of the last three complete months.
 *
 * MONEY MOVED BETWEEN THE COMPANY'S OWN ACCOUNTS IS NEITHER. As of 2026-11-25,
 * $516k of the $548k that had ever arrived in Mercury was transferred in from
 * a Chase account; read as income it would show the company profitable in the
 * months it was funded. Transfers get their own line in the cash statement and stay
 * out of revenue, spend and burn.
 *
 * What this cannot see: money held in, or bills paid from, any other bank or
 * card. A card paid off from Mercury shows as one payment, not as what was
 * bought on it.
 *
 * META ADS HAVE THEIR OWN LINE, AND ARE NEVER COUNTED TWICE. Meta is billed to
 * a Chase card (owner, 2026-11-25) and Mercury has never paid Meta directly.
 * The line is what Meta itself reports (`meta_ad_spend_daily`) for the month
 * the ads ran. How it meets the bank depends on who paid the card:
 *
 *  - Before October 2026 the card was paid from somewhere Mercury cannot see,
 *    so the ads were missing from burn altogether. They are added on top
 *    (owner, 2026-11-25: "add it for those months").
 *  - From 2026-10-29 Mercury pays the card, so the ads are inside the card
 *    payments. The same dollars are taken OUT of the card line (owner,
 *    2026-11-25: "split the card payments and include a separate line for
 *    meta"), which is left as everything else bought on the card. Ads not yet
 *    covered by a card payment are carried to the next one, so nothing is
 *    counted twice and nothing is dropped.
 *
 * The bank cannot say which ads a given card payment covered - it sees one
 * lump - so the split within a month is an allocation, not a statement line.
 * Neither case touches the cash statement.
 *
 * A PAYMENT WITH NO CATEGORY IN MERCURY GETS ONE HERE where the ledger itself
 * says what it is - see CATEGORY_RULES (owner, 2026-11-25: "dig into
 * uncategorized and categorize it properly"). A category set in Mercury always
 * wins, and a payee no rule knows stays Uncategorized rather than being
 * guessed at.
 */
import {
  listAccounts, listTransactions, mercuryConfigured,
} from "@/lib/mercury/client";
import { loadRevenueFacts, monthIndexOf } from "@/lib/revenue";
import { selectAll } from "@/lib/supabase/server";

/** Spend with no category in Mercury that no rule below recognises either. */
export const UNCATEGORIZED = "Uncategorized";
/** Mercury's own category name, so rule-matched pay lands on the same line. */
export const PAYROLL = "Payroll";
export const CONTRACTORS = "Contractors & Consulting";
/** What Meta reports the ads cost, in the month they ran. */
export const META_ADS = "Meta ads";
/** Payments to the card Meta is billed to, less the ads carved out of them. */
export const CARD_OTHER = "Chase card, other purchases";

/** The month Mercury first paid the Chase card Meta is billed to (2026-10-29).
 * From here on the ads are inside the card payments. */
const CARD_PAID_FROM_MERCURY_SINCE = 2026 * 12 + 9;

/** A payment to that card: "CHASE CREDIT CRD; EPAY; ...". */
const isMetaCard = (t: Pick<BankTxn, "description">) =>
  /\bchase credit crd\b/i.test(t.description ?? "");

export interface BankTxn {
  /** Dollars; negative is money out. */
  amount: number;
  /** When the money moved. */
  at: string;
  /** Mercury's transaction kind. */
  kind: string | null;
  counterparty: string | null;
  description: string | null;
  /** The memo sent with the payment. */
  memo: string | null;
  /** The category set on the transaction in Mercury, if any. */
  category: string | null;
}

type Describable = Pick<BankTxn, "counterparty" | "description"> & { memo?: string | null };

/** What an uncategorized payment is, read off the ledger as of 2026-11-25.
 * First match wins. Each rule is here because the transactions say so, not
 * because the name sounds like it:
 *
 *  - Intuit's "PAYROLL" and "TAX" debits are the payroll run and the payroll
 *    tax it remits; the team had already filed half of them under Payroll.
 *  - "Final Pay Pay Period: 7/12/26-7/25/26" is a departing employee's pay.
 *  - Ahmad "Alex" Qoqazeh is the AE (see lib/sync/meta.ts), paid monthly.
 *  - Marwane Ait Si Ahmad: one of his three payments was filed under Payroll.
 *  - "Contractor:Consulting" is the memo Mercury carries on the Ontario Inc
 *    and Apricot Inc payments; the two without it are the same payees. */
const CATEGORY_RULES: { category: string; counterparty?: RegExp; description?: RegExp; memo?: RegExp }[] = [
  { category: PAYROLL, counterparty: /^intuit\b/i, description: /;\s*(payroll|tax)\s*;/i },
  { category: PAYROLL, memo: /\b(final pay|pay period)\b/i },
  { category: PAYROLL, counterparty: /\bqoqazeh\b/i },
  { category: PAYROLL, counterparty: /^marwane ait si ahmad\b/i },
  { category: CONTRACTORS, memo: /\bcontractor\s*:\s*consulting\b/i },
  { category: CONTRACTORS, counterparty: /^ontario inc\b/i },
  { category: CONTRACTORS, counterparty: /^apricot\b/i },
];

function ruleCategory(t: Describable): string | null {
  const hit = CATEGORY_RULES.find((r) =>
    (!r.counterparty || r.counterparty.test(t.counterparty ?? ""))
    && (!r.description || r.description.test(t.description ?? ""))
    && (!r.memo || r.memo.test(t.memo ?? "")));
  return hit?.category ?? null;
}

/** The expense line a payment belongs on: Mercury's category if the team set
 * one, else what the rules make of it, else Uncategorized. */
export function categoryOf(t: Describable & Pick<BankTxn, "category">): string {
  return t.category?.trim() || ruleCategory(t) || UNCATEGORIZED;
}

export type Flow = "transfer" | "stripe_payout" | "vendor_refund" | "other_receipt" | "expense";

/** Mercury's kinds for money moving between accounts the company owns: to or
 * from a linked account at another bank, between its Mercury accounts, or in
 * and out of Mercury Treasury. */
const TRANSFER_KINDS: ReadonlySet<string> = new Set([
  "externalTransfer", "internalTransfer", "treasuryTransfer",
]);

/** What a bank transaction is, for the statements.
 *
 * A receipt that is not a Stripe payout (a vendor's refund, a customer's wire,
 * an investor's) is reported in the cash statement only. It is not revenue,
 * because revenue is Stripe's to state, and it does not reduce burn, so a
 * funding wire can never make the company look as if it has stopped burning.
 *
 * The one exception is money a vendor sends BACK: it says "refund" and comes
 * from a payee the rules above know (Apricot's $7,840 "Silent Witness Refund",
 * 2026-10-02). That is spend undone, so it comes off that vendor's expense
 * line. Both conditions are needed - the word alone, from a stranger, stays a
 * receipt. */
export function flowOf(t: Pick<BankTxn, "amount" | "kind"> & Describable): Flow {
  if (TRANSFER_KINDS.has(t.kind ?? "")) return "transfer";
  // Either sign: a payout Stripe claws back nets against the ones it paid.
  if (/\bstripe\b/i.test(`${t.counterparty ?? ""} ${t.description ?? ""}`)) return "stripe_payout";
  if (t.amount <= 0) return "expense";
  return /\brefund/i.test(`${t.memo ?? ""} ${t.description ?? ""}`) && ruleCategory(t)
    ? "vendor_refund" : "other_receipt";
}

/** One payment on an income-statement line. */
export interface FinancePayment {
  /** ISO date of the payment. */
  at: string;
  /** Dollars as a cost: positive for a payment out, negative for a vendor refund. */
  amount: number;
  payee: string;
  memo: string | null;
  /** Where the line came from: the category set in Mercury, one of this
   * file's rules, nothing (Uncategorized), or a figure this file derived
   * (Meta's reported spend, the ads carved out of the card payments). */
  via: "mercury" | "rule" | "none" | "derived";
}

export interface FinanceMonth {
  /** year*12 + month, UTC - the same index lib/revenue.ts uses. */
  index: number;
  /** "Nov 2026" */
  label: string;
  /** The current month, still running. Never part of a burn average. */
  partial: boolean;
  /** Stripe charges, gross. Null when Stripe has never synced. */
  revenue: number | null;
  /** How much of `revenue` was later refunded. Shown, not deducted. */
  refunded: number | null;
  /** The month's cost, as a positive number: payments out of Mercury, less
   * vendor refunds, plus Meta ads that no card payment from Mercury covered. */
  expenses: number;
  byCategory: Record<string, number>;
  /** The payments behind each `byCategory` line, largest first, so a line
   * that moved can be explained from the page (owner, 2026-11-29: "why did
   * contractors and consulting go up? from october?"). The Meta line and
   * the ads carved out of the card line appear as synthetic entries, so each
   * list sums to its cell. */
  payments: Record<string, FinancePayment[]>;
  /** revenue - expenses. */
  netIncome: number | null;
  openingCash: number;
  stripePayouts: number;
  /** Money in that is not a Stripe payout, vendor refunds included. */
  otherReceipts: number;
  /** Every payment that left Mercury, gross, as a positive number. The cash
   * statement's figure; `expenses` is the income statement's. */
  paidOut: number;
  /** Net money moved in from (positive) or out to the company's other accounts. */
  transfers: number;
  closingCash: number;
}

export type BurnMethod = "normalized" | "snapshot" | "average";

/** One payee's contribution to the normalized monthly burn. */
export interface NormalizedLine {
  category: string;
  payee: string;
  /** Payments to the payee inside the window (refunds not counted). */
  payments: number;
  /** Dollars paid inside the window, refunds netted. */
  total: number;
  /** Days between payments, where a cadence was found. */
  cadenceDays: number | null;
  /** How `monthly` was derived - see `normalizeBurn`. */
  method: "weekly" | "biweekly" | "monthly" | "spread" | "actual" | "ads" | "card_other" | "excluded";
  /** The monthly rate this line contributes. */
  monthly: number;
  note: string;
}

export interface NormalizedBurn {
  /** The trailing window the rates are read from, ISO dates. */
  from: string;
  to: string;
  windowDays: number;
  lines: NormalizedLine[];
  byCategory: Record<string, number>;
  gross: number;
  /** Revenue run rate the net figure uses, and how it was read. */
  revenue: number | null;
  revenueNote: string;
  net: number | null;
}

export interface FinanceSummary {
  /** Dollars across every Mercury account, posted. */
  cash: number;
  accounts: { name: string; balance: number }[];
  /** Oldest first, ending with the current month. */
  months: FinanceMonth[];
  /** Expense categories across `months`, largest first, Uncategorized last. */
  categories: string[];
  /** Labels of the months the burn figures are read from: one month in
   * snapshot mode, up to three complete months when averaging, the window
   * when normalized. */
  burnBasis: string[];
  /** "normalized": every recurring payee converted to a monthly rate from
   * its own cadence over a trailing 13-week window, lumps spread (the
   * default; see `normalized`). "snapshot": one named month's column as it
   * stands (`burnBasisPartial` says whether it is still running). "average":
   * the last three complete months. */
  burnMode: BurnMethod;
  burnBasisPartial: boolean;
  /** Monthly spend on the chosen basis. Null with nothing to measure. */
  grossBurn: number | null;
  /** Monthly spend less revenue. Zero or below is not burning. */
  netBurn: number | null;
  /** The three-complete-month averages, for context beside the headline.
   * Null in average mode (they ARE the figures then) or with no complete month. */
  averageGrossBurn: number | null;
  averageNetBurn: number | null;
  /** The running month as it stands, for context beside the headline. */
  currentMonthGrossBurn: number | null;
  currentMonthNetBurn: number | null;
  /** The normalized working, whatever mode the tiles are in, so the page can
   * show how the rate was built. Null with no payment in the window. */
  normalized: NormalizedBurn | null;
  /** Cash divided by net burn. Null when not burning or not measurable. */
  runwayMonths: number | null;
  /** "Mar 2028": the month cash reaches zero at this rate. */
  cashOut: string | null;
  /** Who the transfers in came from, so the reader knows what "own accounts" means. */
  transferSources: string[];
  /** Spend in `months` that neither Mercury nor a rule here could categorize. */
  uncategorized: number;
  /** Spend in `months`, the denominator for `uncategorized`. */
  totalExpenses: number;
  /** Vendor refunds in `months`, already taken off the expense lines. */
  vendorRefunds: number;
}

export interface RevenueByMonth {
  /** False when Stripe has never synced: revenue is unknown, not zero. */
  ready: boolean;
  byMonth: Map<number, number>;
  refundedByMonth: Map<number, number>;
}

export interface AdSpendByMonth {
  /** False when Meta spend has never synced: unknown, not zero. */
  ready: boolean;
  byMonth: Map<number, number>;
}

const cents = (n: number) => Math.round(n * 100) / 100;

export function monthLabel(index: number): string {
  return new Date(Date.UTC(Math.floor(index / 12), index % 12, 1))
    .toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
}

const DAY_MS = 86_400_000;
const DAYS_PER_MONTH = 30.4375;
/** 13 weeks: exactly 6.5 biweekly runs on average, and one of anything
 * quarterly, so neither a third pay debit nor a tax remittance lands whole in
 * the figure. */
export const NORMALIZE_WINDOW_DAYS = 91;
/** Day of the month from which the non-normalized lines (contractors,
 * software, the card) read the RUNNING month's actuals rather than the last
 * complete month's: vendors bill on different days, so a half-month would
 * double some and miss others. */
export const ACTUAL_FROM_DAY = 24;

/** Intuit debits "PAYROLL" (net pay) and "TAX" (what it remits) under one
 * counterparty; they are different things and are rated separately. */
function payeeOf(t: Describable): string {
  const name = (t.counterparty ?? t.description ?? "Unknown payee").trim();
  if (/^intuit\b/i.test(name)) {
    if (/;\s*tax\s*;/i.test(t.description ?? "")) return "Intuit (payroll tax)";
    if (/;\s*payroll\s*;/i.test(t.description ?? "")) return "Intuit (payroll)";
  }
  return name;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/** Is this payee a tax remittance? Mercury's "Taxes" category, Intuit's
 * TAX debits, or a tax agency by name. Taxes and payroll are the only lines
 * the normalizer rates by cadence - everything else is the month's actual. */
function isTaxPayee(t: Describable & Pick<BankTxn, "category">): boolean {
  if (/\btax/i.test(t.category ?? "")) return true;
  const name = `${t.counterparty ?? ""} ${t.description ?? ""}`;
  return /\b(tax|irs|edd|franchise tax|us treasury|dept\.? of revenue|department of revenue)\b/i.test(name);
}

/** Payee name, lower-cased, starts with one of the excluded names. */
function isExcludedPayee(t: Describable, excluded: string[]): boolean {
  if (!excluded.length) return false;
  const name = payeeOf(t).toLowerCase();
  const cp = (t.counterparty ?? "").trim().toLowerCase();
  return excluded.some((x) => {
    const e = x.trim().toLowerCase();
    return e && (name.startsWith(e) || cp.startsWith(e));
  });
}

/** Monthly burn as a RUN RATE rather than whatever a calendar month caught
 * (owner, 2026-11-30: a November with three payroll debits and a tax
 * remittance read $58k against a $45k average - "need a more accurate burn
 * figure removing stuff like taxes and the pay periods so its normalized";
 * then "i only want it normalized to stuff like taxes and payroll periods
 * ... keep everything else like meta etc as actuals for the month").
 *
 * Two kinds of line:
 *
 *  PAYROLL AND TAXES are rated by their OWN cadence over the trailing 13
 *  weeks. Paid every week / fortnight / month (median gap 5-9 / 10-18 /
 *  19-45 days, two or more payments): average payment x 52/12, 26/12 or 1.
 *  This is what fixes payroll - a fortnightly run is 2.17 a month whether
 *  the calendar put two or three debits in the month. Anything without a
 *  cadence - one payment, an irregular one - is SPREAD over the window
 *  (total x 30.44 / 91): a quarterly tax paid once counts a third per month,
 *  real money not removed, just not booked to one month.
 *
 *  EVERYTHING ELSE - contractors, software, Meta - is the month's
 *  ACTUAL, not an average: the running month once it is `ACTUAL_FROM_DAY`
 *  days in (most monthly vendors have billed by then), else the last
 *  complete month. Meta, which spends daily, is the running month prorated
 *  to a full month from day 7 - the budget as it is now, so a change shows
 *  at once.
 *
 *  THE CHASE CARD Meta is billed to is smoothed over the trailing 13 weeks
 *  (owner, 2026-12-25: two billing cycles' payoffs landing in December made
 *  single-month card actuals jump from $6.7k in Nov to $33.5k in Dec). We
 *  take all Chase card payments in the window less the Meta ads that ran
 *  inside that same window and spread the non-Meta remainder to a monthly
 *  rate, so payment timing lumps smooth out while live Meta budget changes
 *  still show up on the Meta line immediately.
 *
 *  EXCLUDED payees (`excludedPayees`, Settings > Finance; Apricot since
 *  2026-11-30) are listed at $0 so the omission is visible, whatever they
 *  were paid. The income statement still shows them as they fell.
 *
 * Revenue for the net figure is the running month prorated to a full month
 * (ten days in or more), else the last complete month. */
function adSpendInWindow(
  byMonth: Map<number, number>,
  windowFrom: number,
  windowTo: number,
  nowIdx: number,
): number {
  const startIdx = monthIndexOf(new Date(windowFrom).toISOString());
  if (startIdx === null) return 0;
  let total = 0;
  for (let mi = startIdx; mi <= nowIdx; mi += 1) {
    const ads = byMonth.get(mi) ?? 0;
    if (ads <= 0) continue;
    const mStart = Date.UTC(Math.floor(mi / 12), mi % 12, 1);
    const mEnd = Date.UTC(Math.floor((mi + 1) / 12), (mi + 1) % 12, 1);
    if (mi === nowIdx) {
      // The running month's entry is already spend-to-date through `windowTo`.
      const frac = windowFrom <= mStart
        ? 1
        : Math.max(0, windowTo - windowFrom) / Math.max(1, windowTo - mStart);
      total += ads * frac;
    } else {
      const overlap = Math.max(0, Math.min(windowTo, mEnd) - Math.max(windowFrom, mStart));
      total += ads * (overlap / (mEnd - mStart));
    }
  }
  return total;
}

export function normalizeBurn({
  txns, revenue, adSpend, now, nowIdx, excludedPayees = [],
  cardPaidFromBankSince = CARD_PAID_FROM_MERCURY_SINCE,
}: {
  txns: BankTxn[]; revenue: RevenueByMonth; adSpend?: AdSpendByMonth; now: Date; nowIdx: number;
  excludedPayees?: string[];
  cardPaidFromBankSince?: number;
}): NormalizedBurn | null {
  const to = now.getTime();
  const from = to - NORMALIZE_WINDOW_DAYS * DAY_MS;
  const adsKnown = Boolean(adSpend?.ready);
  const dayOfMonth = now.getUTCDate();
  const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
  /** The month whose actuals the non-normalized lines are read from. */
  const actualIdx = dayOfMonth >= ACTUAL_FROM_DAY ? nowIdx : nowIdx - 1;

  type Group = {
    category: string; payee: string; card: boolean; excluded: boolean; normalized: boolean;
    costs: number[]; dates: number[]; byMonth: Map<number, { total: number; n: number }>;
  };
  const groups = new Map<string, Group>();
  for (const t of txns) {
    const ms = Date.parse(t.at);
    if (!(ms >= from && ms <= to) || !t.amount) continue;
    const flow = flowOf(t);
    if (flow !== "expense" && flow !== "vendor_refund") continue;
    const card = flow === "expense" && adsKnown && isMetaCard(t);
    const category = card ? CARD_OTHER : categoryOf(t);
    const payee = card ? "Chase card (Meta's card) payments" : payeeOf(t);
    const key = `${category}|${payee.toLowerCase()}`;
    const g = groups.get(key) ?? {
      category, payee, card,
      excluded: !card && isExcludedPayee(t, excludedPayees),
      normalized: !card && (category === PAYROLL || isTaxPayee(t)),
      costs: [] as number[], dates: [] as number[], byMonth: new Map<number, { total: number; n: number }>(),
    };
    groups.set(key, g);
    g.costs.push(-t.amount);
    if (t.amount < 0) g.dates.push(ms);
    const mi = monthIndexOf(t.at)!;
    const m = g.byMonth.get(mi) ?? { total: 0, n: 0 };
    m.total += -t.amount;
    if (t.amount < 0) m.n += 1;
    g.byMonth.set(mi, m);
  }
  if (!groups.size && !(adsKnown && (adSpend!.byMonth.get(nowIdx) ?? 0) > 0)) return null;

  const spread = (total: number) => total * DAYS_PER_MONTH / NORMALIZE_WINDOW_DAYS;
  const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
  type Rated = Pick<NormalizedLine, "method" | "monthly" | "cadenceDays" | "note" | "payments" | "total">;
  const byCadence = (g: Group): Rated => {
    const total = g.costs.reduce((s, x) => s + x, 0);
    const n = g.dates.length;
    const dates = [...g.dates].sort((a, b) => a - b);
    const gap = n >= 2 ? median(dates.slice(1).map((d, i) => (d - dates[i]) / DAY_MS)) : null;
    const perMonth = gap === null ? null
      : gap >= 5 && gap <= 9 ? { method: "weekly" as const, k: 52 / 12, word: "weekly" }
      : gap >= 10 && gap <= 18 ? { method: "biweekly" as const, k: 26 / 12, word: "every two weeks" }
      : gap >= 19 && gap <= 45 ? { method: "monthly" as const, k: 1, word: "monthly" }
      : null;
    if (perMonth && n >= 2) {
      const avg = total / n;
      return {
        method: perMonth.method, monthly: avg * perMonth.k, cadenceDays: Math.round(gap!), payments: n, total: cents(total),
        note: `${n} payments ${perMonth.word} (every ${Math.round(gap!)} days), avg ${money(avg)} x ${perMonth.k.toFixed(2)}`,
      };
    }
    return {
      method: "spread", monthly: spread(total), cadenceDays: gap === null ? null : Math.round(gap), payments: n, total: cents(total),
      note: n <= 1 ? "one payment in the window, spread over 13 weeks"
        : `${n} payments with no regular cadence, spread over 13 weeks`,
    };
  };
  const byActual = (g: Group): Rated | null => {
    const m = g.byMonth.get(actualIdx);
    if (!m || !m.total) return null;
    return {
      method: "actual", monthly: m.total, cadenceDays: null, payments: m.n, total: cents(m.total),
      note: actualIdx === nowIdx
        ? `${monthLabel(nowIdx)} actual, ${m.n} payment${m.n === 1 ? "" : "s"}${m.total !== g.costs.reduce((s, x) => s + x, 0) ? ` (${money(g.costs.reduce((s, x) => s + x, 0))} over the 13 weeks)` : ""}`
        : `${monthLabel(actualIdx)} actual, the last complete month (too early in ${monthLabel(nowIdx)})`,
    };
  };

  const lines: NormalizedLine[] = [];
  let cardWindowTotal = 0;
  let cardPayments = 0;
  let earliestCardMs = Infinity;
  for (const g of groups.values()) {
    const windowTotal = cents(g.costs.reduce((s, x) => s + x, 0));
    if (g.excluded) {
      lines.push({
        category: g.category, payee: g.payee, payments: g.dates.length, total: windowTotal, cadenceDays: null,
        method: "excluded", monthly: 0, note: `excluded from burn going forward (Settings > Finance); ${money(windowTotal)} paid in the window`,
      });
      continue;
    }
    if (g.card) {
      cardWindowTotal += g.costs.reduce((s, x) => s + x, 0);
      cardPayments += g.dates.length;
      for (const d of g.dates) if (d < earliestCardMs) earliestCardMs = d;
      continue;
    }
    const r = g.normalized ? byCadence(g) : byActual(g);
    if (!r) continue;
    lines.push({ category: g.category, payee: g.payee, ...r, monthly: cents(r.monthly) });
  }

  // Meta: the CURRENT month's spend, prorated to a full month - never an
  // average of past months (owner, 2026-11-30: "we did increase and expect
  // to keep it the same"; a trailing average lags every budget change). The
  // first week of a month is too short to prorate, so until day 7 the last
  // complete month stands in.
  let adsMonthly = 0;
  if (adsKnown) {
    const current = adSpend!.byMonth.get(nowIdx) ?? 0;
    const last = adSpend!.byMonth.get(nowIdx - 1) ?? 0;
    if (current > 0 && dayOfMonth >= 7) {
      adsMonthly = current / dayOfMonth * daysInMonth;
      lines.push({ category: META_ADS, payee: "Meta (spend reported by Meta Insights)", payments: 1, total: cents(current), cadenceDays: null, method: "ads", monthly: cents(adsMonthly), note: `${monthLabel(nowIdx)} to date (${money(current)} in ${dayOfMonth} days) prorated to ${daysInMonth} days - the current budget, not a past average` });
    } else if (last > 0) {
      adsMonthly = last;
      lines.push({ category: META_ADS, payee: "Meta (spend reported by Meta Insights)", payments: 1, total: cents(last), cadenceDays: null, method: "ads", monthly: cents(adsMonthly), note: `${monthLabel(nowIdx - 1)}, the last complete month (too early in ${monthLabel(nowIdx)} to prorate)` });
    }
  }
  if (cardWindowTotal > 0) {
    const cardStartMs = Date.UTC(
      Math.floor(cardPaidFromBankSince / 12),
      cardPaidFromBankSince % 12,
      1,
    );
    const cardFrom = earliestCardMs >= cardStartMs ? Math.max(from, cardStartMs) : from;
    const cardDays = Math.max(1, (to - cardFrom) / DAY_MS);
    const adsInCardWindow = adsKnown
      ? adSpendInWindow(adSpend!.byMonth, cardFrom, to, nowIdx)
      : 0;
    const otherTotal = Math.max(0, cardWindowTotal - adsInCardWindow);
    const other = otherTotal * DAYS_PER_MONTH / cardDays;
    lines.push({
      category: CARD_OTHER, payee: "Chase card, less the Meta ads it carries", payments: cardPayments,
      total: cents(cardWindowTotal), cadenceDays: null, method: "card_other", monthly: cents(other),
      note: `${cardPayments} card payment${cardPayments === 1 ? "" : "s"} of ${money(cardWindowTotal)} less ${money(adsInCardWindow)} of Meta ads over ${Math.round(cardDays)} days, spread to a monthly rate`,
    });
  }
  lines.sort((a, b) => b.monthly - a.monthly);

  const byCategory: Record<string, number> = {};
  for (const l of lines) byCategory[l.category] = cents((byCategory[l.category] ?? 0) + l.monthly);
  const gross = cents(lines.reduce((s, l) => s + l.monthly, 0));

  let rev: number | null = null;
  let revenueNote = "Stripe has not synced";
  if (revenue.ready) {
    const dayOfMonth = now.getUTCDate();
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const current = revenue.byMonth.get(nowIdx) ?? 0;
    if (dayOfMonth >= 10) {
      rev = cents(current / dayOfMonth * daysInMonth);
      revenueNote = `${monthLabel(nowIdx)} to date ($${Math.round(current).toLocaleString("en-US")} in ${dayOfMonth} days) prorated to ${daysInMonth} days`;
    } else {
      rev = cents(revenue.byMonth.get(nowIdx - 1) ?? 0);
      revenueNote = `${monthLabel(nowIdx - 1)}, the last complete month`;
    }
  }

  return {
    from: new Date(from).toISOString().slice(0, 10), to: now.toISOString().slice(0, 10),
    windowDays: NORMALIZE_WINDOW_DAYS, lines, byCategory, gross,
    revenue: rev, revenueNote, net: rev === null ? null : cents(gross - rev),
  };
}

/** The statements, from data already in hand. Pure: everything it needs is an
 * argument, so it is the part the tests exercise. */
export function buildFinance({
  accounts, txns, revenue, adSpend, cardPaidFromBankSince = CARD_PAID_FROM_MERCURY_SINCE,
  now = new Date(), months = 6, burnBasisMonth = "", burnMethod = "normalized", excludedPayees = [],
}: {
  accounts: { name: string; balance: number }[];
  txns: BankTxn[];
  revenue: RevenueByMonth;
  /** Meta's own spend figures, by the month the ads ran. */
  adSpend?: AdSpendByMonth;
  /** Month index from which the ads are inside Mercury's card payments. */
  cardPaidFromBankSince?: number;
  now?: Date;
  /** How many calendar months to show, the current one included. */
  months?: number;
  /** In snapshot mode, "YYYY-MM" whose column the burn tiles read. A month
   * outside the statement (too old, or in the future) falls back to the
   * average rather than reading a column that is not there. */
  burnBasisMonth?: string;
  /** How the burn tiles are read; see `FinanceSummary.burnMode`. Normalized
   * with nothing in the window falls back to the average. */
  burnMethod?: BurnMethod;
  /** Payees left out of the normalized burn (see `normalizeBurn`). */
  excludedPayees?: string[];
}): FinanceSummary {
  const cash = cents(accounts.reduce((s, a) => s + a.balance, 0));
  const nowIdx = monthIndexOf(now.toISOString())!;

  type Agg = {
    payouts: number; other: number; transfers: number;
    /** Payments out, gross. */
    paidOut: number;
    /** Vendor refunds in. */
    refunds: number;
    /** Paid to the card Meta is billed to; part of `paidOut`. */
    cardPaid: number;
    byCategory: Record<string, number>;
    payments: Record<string, FinancePayment[]>;
  };
  const blank = (): Agg => ({ payouts: 0, other: 0, transfers: 0, paidOut: 0, refunds: 0, cardPaid: 0, byCategory: {}, payments: {} });
  const agg = new Map<number, Agg>();
  /** Without Meta's figures there is nothing to split the card by. */
  const adsKnown = Boolean(adSpend?.ready);
  /** What Meta reports for the ads that ran in month `i`. */
  const adsIn = (i: number) => (adSpend?.ready ? adSpend.byMonth.get(i) ?? 0 : 0);
  const transferSources = new Set<string>();
  for (const t of txns) {
    const i = monthIndexOf(t.at);
    if (i === null || i > nowIdx || !t.amount) continue;
    const a = agg.get(i) ?? blank();
    agg.set(i, a);
    const flow = flowOf(t);
    if (flow === "transfer") {
      a.transfers += t.amount;
      if (t.amount > 0 && t.counterparty) transferSources.add(t.counterparty);
    } else if (flow === "stripe_payout") {
      a.payouts += t.amount;
    } else if (flow === "other_receipt") {
      a.other += t.amount;
    } else {
      // A payment adds to its category's line; a vendor's refund comes off it.
      // A payment to the Meta card goes on the card's own line, so the ads can
      // be taken out of it below.
      const card = flow === "expense" && adsKnown && isMetaCard(t);
      const category = card ? CARD_OTHER : categoryOf(t);
      if (flow === "vendor_refund") a.refunds += t.amount;
      else a.paidOut -= t.amount;
      if (card) a.cardPaid -= t.amount;
      a.byCategory[category] = (a.byCategory[category] ?? 0) - t.amount;
      (a.payments[category] ??= []).push({
        at: t.at,
        amount: cents(-t.amount),
        payee: t.counterparty ?? t.description ?? "Unknown payee",
        memo: t.memo ?? null,
        via: card ? "derived" : t.category?.trim() ? "mercury" : ruleCategory(t) ? "rule" : "none",
      });
    }
  }

  // Split the card payments: each month's ads go into a pool of ads billed to
  // the card and not yet paid for, and a card payment covers as much of the
  // pool as it can. What it covers moves from the card line to the Meta line
  // (which already shows it, in the month the ads ran). Walked over the whole
  // history, not just the months shown, so a carry-over is never lost.
  const carved = new Map<number, number>();
  let unpaidAds = 0;
  for (let i = cardPaidFromBankSince; adsKnown && i <= nowIdx; i += 1) {
    unpaidAds += adsIn(i);
    const cover = Math.min(unpaidAds, agg.get(i)?.cardPaid ?? 0);
    unpaidAds -= cover;
    if (cover > 0) carved.set(i, cover);
  }

  // Open on the first month in the window where something happened: a column
  // of dashes ahead of it says nothing. "Something" is a dollar or more moving
  // through the bank, any Stripe revenue, or ads paid for elsewhere - the
  // pennies a provider deposits and takes back to verify the account (Intuit,
  // June 2026) do not count.
  const quiet = (i: number) => {
    const a = agg.get(i);
    const moved = a
      ? Math.abs(a.payouts) + Math.abs(a.other) + Math.abs(a.transfers) + a.paidOut + a.refunds : 0;
    return moved < 1 && adsIn(i) < 1 && !(revenue.ready && (revenue.byMonth.get(i) ?? 0) > 0);
  };
  let start = nowIdx - months + 1;
  while (start < nowIdx && quiet(start)) start += 1;

  // Month-end balances are walked BACK from the balance Mercury reports today
  // rather than added up from zero, so the newest figure is always the bank's
  // own and any gap in the history lands in the oldest opening balance.
  const out: FinanceMonth[] = [];
  let closing = cash;
  for (let i = nowIdx; i >= start; i -= 1) {
    const a = agg.get(i) ?? blank();
    // Cash moves on what went through the bank, whatever line it is shown on.
    const opening = closing - (a.payouts + a.other + a.refunds + a.transfers - a.paidOut);
    // The ads are a cost of the month they ran. Where a card payment from
    // Mercury covered them, that much comes off the card line, so the month's
    // total only rises by ads the bank did not (or did not yet) pay for.
    const ads = adsIn(i);
    const cover = carved.get(i) ?? 0;
    const byCategory = { ...a.byCategory };
    const payments: Record<string, FinancePayment[]> = Object.fromEntries(
      Object.entries(a.payments).map(([k, v]) => [k, [...v].sort((x, y) => y.amount - x.amount)]));
    const monthStart = new Date(Date.UTC(Math.floor(i / 12), i % 12, 1)).toISOString();
    if (ads > 0) {
      byCategory[META_ADS] = ads;
      payments[META_ADS] = [{ at: monthStart, amount: cents(ads), payee: "Meta (spend reported by Meta Insights)", memo: null, via: "derived" }];
    }
    if (cover > 0) {
      byCategory[CARD_OTHER] = (byCategory[CARD_OTHER] ?? 0) - cover;
      (payments[CARD_OTHER] ??= []).push({
        at: monthStart, amount: cents(-cover), payee: "Less: Meta ads covered by these card payments",
        memo: "Shown on the Meta ads line instead", via: "derived",
      });
    }
    const expenses = a.paidOut - a.refunds + ads - cover;
    const rev = revenue.ready ? revenue.byMonth.get(i) ?? 0 : null;
    out.unshift({
      index: i,
      label: monthLabel(i),
      partial: i === nowIdx,
      revenue: rev === null ? null : cents(rev),
      refunded: revenue.ready ? cents(revenue.refundedByMonth.get(i) ?? 0) : null,
      expenses: cents(expenses),
      byCategory: Object.fromEntries(
        Object.entries(byCategory).map(([k, v]) => [k, cents(v)])),
      payments,
      netIncome: rev === null ? null : cents(rev - expenses),
      openingCash: cents(opening),
      stripePayouts: cents(a.payouts),
      otherReceipts: cents(a.other + a.refunds),
      paidOut: cents(a.paidOut),
      transfers: cents(a.transfers),
      closingCash: cents(closing),
    });
    closing = opening;
  }

  const categoryTotals = new Map<string, number>();
  for (const m of out) {
    for (const [k, v] of Object.entries(m.byCategory)) {
      categoryTotals.set(k, (categoryTotals.get(k) ?? 0) + v);
    }
  }
  const categories = [...categoryTotals.entries()]
    .sort((a, b) =>
      Number(a[0] === UNCATEGORIZED) - Number(b[0] === UNCATEGORIZED) || b[1] - a[1])
    .map(([k]) => k);

  // Burn is averaged over the last three COMPLETE months. The current month
  // is left out (a month three days old has barely spent anything), and so is
  // any month before the account's first payment (it was not operating yet).
  const complete = out.filter((m) => !m.partial);
  const firstSpend = complete.findIndex((m) => m.expenses > 0);
  const avgBasis = firstSpend < 0 ? [] : complete.slice(firstSpend).slice(-3);
  const mean = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / xs.length;
  const averageGrossBurn = avgBasis.length ? cents(mean(avgBasis.map((m) => m.expenses))) : null;
  const averageNetBurn = avgBasis.length && revenue.ready
    ? cents(mean(avgBasis.map((m) => m.expenses - (m.revenue ?? 0)))) : null;

  const current = out.at(-1);
  const normalized = normalizeBurn({
    txns, revenue, adSpend, now, nowIdx, excludedPayees, cardPaidFromBankSince,
  });

  // Snapshot: one month's column, read as it stands. The month has to be on
  // the statement; a key for a month that is not falls back to the average.
  const snapIdx = burnMethod === "snapshot" ? monthIndexOf(`${burnBasisMonth}-15T00:00:00Z`) : null;
  const snap = snapIdx === null ? undefined : out.find((m) => m.index === snapIdx);
  const norm = burnMethod === "normalized" ? normalized : null;
  const burnMode: BurnMethod = norm ? "normalized" : snap ? "snapshot" : "average";
  const basis = snap ? [snap.label] : avgBasis.map((m) => m.label);
  const grossBurn = norm ? norm.gross : snap ? snap.expenses : averageGrossBurn;
  const netBurn = norm ? norm.net
    : snap ? (revenue.ready && snap.netIncome !== null ? cents(-snap.netIncome) : null)
    : averageNetBurn;
  const runwayMonths = netBurn !== null && netBurn > 0 ? cash / netBurn : null;
  // Past ten years the date is noise.
  const cashOut = runwayMonths !== null && runwayMonths < 120
    ? new Date(now.getTime() + runwayMonths * 30.4375 * 86_400_000)
      .toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" })
    : null;

  return {
    cash,
    accounts,
    months: out,
    categories,
    burnBasis: norm ? [`${norm.from} to ${norm.to}`] : basis,
    burnMode,
    burnBasisPartial: Boolean(snap?.partial),
    grossBurn,
    netBurn,
    averageGrossBurn: burnMode === "average" ? null : averageGrossBurn,
    averageNetBurn: burnMode === "average" ? null : averageNetBurn,
    currentMonthGrossBurn: current ? current.expenses : null,
    currentMonthNetBurn: current && current.netIncome !== null ? cents(-current.netIncome) : null,
    normalized,
    runwayMonths,
    cashOut,
    transferSources: [...transferSources].sort(),
    uncategorized: cents(categoryTotals.get(UNCATEGORIZED) ?? 0),
    totalExpenses: cents(out.reduce((s, m) => s + m.expenses, 0)),
    vendorRefunds: cents(out.reduce((s, m) => s + (agg.get(m.index)?.refunds ?? 0), 0)),
  };
}

export type FinanceResult =
  | { status: "ok"; summary: FinanceSummary }
  /** No Mercury token configured: there is nothing to show. */
  | { status: "off" }
  /** Mercury did not answer. The rest of the page must still render. */
  | { status: "error"; message: string };

/** Meta's reported ad spend by month, from the daily rows /api/cron/meta-spend
 * keeps. Paged: a row a day passes PostgREST's 1,000-row cap in time. */
async function loadAdSpend(): Promise<AdSpendByMonth> {
  const days = await selectAll<{ day: string; spend_cents: number }>(
    "meta_ad_spend_daily", "day, spend_cents", "day");
  const byMonth = new Map<number, number>();
  for (const d of days) {
    const i = monthIndexOf(d.day);
    if (i !== null) byMonth.set(i, (byMonth.get(i) ?? 0) + d.spend_cents / 100);
  }
  return { ready: days.length > 0, byMonth };
}

/** Read Mercury live and Stripe revenue from the cache, and build the
 * statements. Never throws: a bank outage is reported, not propagated. */
export async function financeSummary(
  { now = new Date(), burnBasisMonth = "", burnMethod = "normalized", excludedPayees = [] }:
  { now?: Date; burnBasisMonth?: string; burnMethod?: BurnMethod; excludedPayees?: string[] } = {},
): Promise<FinanceResult> {
  if (!mercuryConfigured()) return { status: "off" };
  try {
    // Stripe or Meta failing is not a reason to hide the bank balance: that
    // figure then reads as unknown and the cash side still shows.
    const [accounts, facts, adSpend] = await Promise.all([
      listAccounts(),
      loadRevenueFacts().catch(() => null),
      loadAdSpend().catch(() => undefined),
    ]);
    const ledgers = await Promise.all(accounts.map((a) => listTransactions(a.id)));

    const txns: BankTxn[] = ledgers.flat()
      // Only `sent` has moved the balance; pending, failed and cancelled have not.
      .filter((t) => t.status === "sent" && (t.postedAt ?? t.createdAt))
      .map((t) => ({
        amount: t.amount ?? 0,
        at: (t.postedAt ?? t.createdAt)!,
        kind: t.kind ?? null,
        counterparty: t.counterpartyName ?? null,
        description: t.bankDescription ?? null,
        memo: t.externalMemo ?? null,
        category: t.categoryData?.name ?? null,
      }));

    const refundedByMonth = new Map<number, number>();
    for (const p of facts?.payments ?? []) {
      const i = monthIndexOf(p.at);
      if (i !== null && p.refunded) refundedByMonth.set(i, (refundedByMonth.get(i) ?? 0) + p.refunded);
    }

    return {
      status: "ok",
      summary: buildFinance({
        accounts: accounts.map((a) => ({
          name: a.name ?? a.kind ?? "Account", balance: a.currentBalance ?? 0,
        })),
        txns,
        revenue: {
          ready: Boolean(facts?.ready),
          byMonth: facts?.byMonth ?? new Map(),
          refundedByMonth,
        },
        adSpend,
        now,
        burnBasisMonth,
        burnMethod,
        excludedPayees,
      }),
    };
  } catch (e) {
    return { status: "error", message: e instanceof Error ? e.message : String(e) };
  }
}
