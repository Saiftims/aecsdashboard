import { describe, expect, it } from "vitest";
import { paidFirms, type PaymentRow, type SubRow } from "@/lib/paid-firms";

const sub = (o: Partial<SubRow>): SubRow => ({ subscription_id: "s", company_hubspot_id: "1", status: "active", is_internal: false, is_paused: false, started_at: "2026-11-01T00:00:00Z", cancelled_at: null, ...o });
const pay = (o: Partial<PaymentRow>): PaymentRow => ({ charge_id: "c", company_hubspot_id: "1", net_cents: 30000, refunded_cents: 0, is_internal: false, created_at: "2026-10-01T00:00:00Z", ...o });
const run = (o: Partial<Parameters<typeof paidFirms>[0]>) =>
  paidFirms({ subs: [], payments: [], companies: [], deals: [], now: new Date("2026-12-26T00:00:00Z"), ...o });

describe("paidFirms", () => {
  it("counts a payment, a refunded first month and a live plan", () => {
    expect(run({ payments: [pay({})] }).get("1")?.livePlan).toBe(false);
    expect(run({ payments: [pay({ net_cents: 0, refunded_cents: 30000 })] }).has("1")).toBe(true);
    expect(run({ subs: [sub({})] }).get("1")?.livePlan).toBe(true);
  });
  it("ignores failed charges, internal payers and dead plans", () => {
    expect(run({ payments: [pay({ net_cents: 0 }), pay({ is_internal: true })] }).size).toBe(0);
    expect(run({ subs: [sub({ status: "canceled" }), sub({ status: "incomplete_expired" }), sub({ is_internal: true })] }).size).toBe(0);
  });
  it("dates the firm from the earliest of the payment and the plan", () => {
    expect(run({ payments: [pay({})], subs: [sub({})] }).get("1")).toMatchObject({ since: "2026-10-01T00:00:00Z", livePlan: true });
  });
  it("accepts firms billed outside Stripe until the plan ends", () => {
    const co = (p: Record<string, unknown>) => run({ companies: [{ hubspot_id: "1", properties: p }] }).has("1");
    expect(co({ sw_subscription_monthly_amount: "500" })).toBe(true);
    expect(co({ sw_subscription_monthly_amount: "500", sw_subscription_end_date: "2026-06-01" })).toBe(false);
    expect(co({})).toBe(false);
    expect(run({ deals: [{ company_hubspot_id: "1", properties: { sw_billed_outside_stripe: "yes" } }] }).has("1")).toBe(true);
    expect(run({ deals: [{ company_hubspot_id: "1", properties: { sw_billed_outside_stripe: "no" } }] }).size).toBe(0);
  });
});
