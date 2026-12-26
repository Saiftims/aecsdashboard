/** Which firms have actually paid, and since when.
 *
 * Closed Won means the firm has paid (owner, 2026-12-26): a live Stripe plan,
 * a successful Stripe payment, or a deal / company marked as billed outside
 * Stripe. A first case on its own no longer closes a deal.
 *
 * Pure apart from `loadPaidFirms`; tests pin the rule.
 */
import { selectAll } from "@/lib/supabase/server";

export const LIVE_PLAN_STATUSES = new Set(["active", "trialing", "past_due"]);

export interface PaidFirm {
  /** First payment, or the start of the plan when nothing has been charged. */
  since: string | null;
  why: string;
  livePlan: boolean;
}

export interface SubRow {
  subscription_id: string; company_hubspot_id: string | null; status: string | null;
  is_internal: boolean | null; is_paused: boolean | null; started_at: string | null; cancelled_at: string | null;
}
export interface PaymentRow {
  charge_id: string; company_hubspot_id: string | null; net_cents: number | null;
  refunded_cents: number | null; is_internal: boolean | null; created_at: string | null;
}
type Props = Record<string, unknown> | null | undefined;

const yes = (v: unknown) => ["true", "yes"].includes(String(v ?? "").trim().toLowerCase());

/** A flat plan typed on the HubSpot company (Chudacoff is invoiced this way). */
function hasOutsidePlan(p: Props, now: Date): boolean {
  if (!(Number(p?.sw_subscription_monthly_amount ?? 0) > 0)) return false;
  const end = String(p?.sw_subscription_end_date ?? "");
  return !end || Date.parse(end) > now.getTime();
}

export function paidFirms(i: {
  subs: SubRow[]; payments: PaymentRow[];
  companies: { hubspot_id: string; properties: Props }[];
  deals: { company_hubspot_id: string | null; properties: Props }[];
  now?: Date;
}): Map<string, PaidFirm> {
  const now = i.now ?? new Date();
  const out = new Map<string, PaidFirm>();
  const add = (id: string, f: PaidFirm) => {
    const cur = out.get(id);
    if (!cur) { out.set(id, f); return; }
    cur.livePlan = cur.livePlan || f.livePlan;
    if (f.since && (!cur.since || f.since < cur.since)) cur.since = f.since;
  };
  for (const p of i.payments) {
    // Gross: a refunded first month is still a firm that put its card down.
    const gross = (p.net_cents ?? 0) + (p.refunded_cents ?? 0);
    if (p.is_internal || !p.company_hubspot_id || gross <= 0) continue;
    add(p.company_hubspot_id, { since: p.created_at, why: "Stripe payment", livePlan: false });
  }
  for (const s of i.subs) {
    if (s.is_internal || !s.company_hubspot_id || !LIVE_PLAN_STATUSES.has(s.status ?? "")) continue;
    add(s.company_hubspot_id, { since: s.started_at, why: "live Stripe plan", livePlan: true });
  }
  for (const c of i.companies) {
    if (hasOutsidePlan(c.properties, now)) {
      add(c.hubspot_id, { since: null, why: "flat plan billed outside Stripe", livePlan: true });
    }
  }
  for (const d of i.deals) {
    if (d.company_hubspot_id && yes(d.properties?.sw_billed_outside_stripe)) {
      add(d.company_hubspot_id, { since: null, why: "marked as billed outside Stripe", livePlan: true });
    }
  }
  return out;
}

export async function loadPaidFirms(i: {
  companies: { hubspot_id: string; properties: Props }[];
  deals: { company_hubspot_id: string | null; properties: Props }[];
}): Promise<{ paid: Map<string, PaidFirm>; subs: SubRow[] }> {
  const [subs, payments] = await Promise.all([
    selectAll<SubRow>("stripe_subscriptions", "subscription_id, company_hubspot_id, status, is_internal, is_paused, started_at, cancelled_at", "subscription_id"),
    selectAll<PaymentRow>("stripe_payments", "charge_id, company_hubspot_id, net_cents, refunded_cents, is_internal, created_at", "charge_id"),
  ]);
  return { paid: paidFirms({ subs, payments, ...i }), subs };
}
