/** Applies the moves `lib/stage-moves.ts` plans. Every 15 minutes.
 *
 * Writes nothing while the `auto_stage_moves` setting is off, and refuses to
 * write until a baseline exists: `?baseline=1` records everything that already
 * holds, so switching on moves no old deal in bulk. `?dryRun=1` lists.
 * `?csBackfill=1` opens the CS deals for existing customers, switch on or off
 * (owner's approval first). Existing deals are otherwise moved by the one-off migration.
 */
import { loadCsSessions, type CsSession } from "@/lib/cs-sessions";
import { hsCreateObject, hsUpdateProperties, ASSOC } from "@/lib/hubspot/client";
import { guardStageMove } from "@/lib/hubspot/stage-history";
import { CS_PIPELINE_ID, CS_STAGE_LABELS, SALES_STAGE_LABELS, SALES_STAGES } from "@/lib/hubspot/stages";
import { LIVE_PLAN_STATUSES, loadPaidFirms } from "@/lib/paid-firms";
import { loadSettings } from "@/lib/settings";
import { planFirm, planOnboarding, type MoveFirm, type MoveSalesDeal, type StageMove } from "@/lib/stage-moves";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";

const CHRIS = "36148171";
const NICK = "42491520";
const BASELINE_KEY = "baseline";
/** More than this in one run means something is wrong upstream, not that forty
 * firms paid in fifteen minutes. */
const MAX_PER_RUN = 25;

type Props = Record<string, unknown> | null;
interface DealRow { hubspot_id: string; name: string | null; stage: string | null; company_hubspot_id: string | null; primary_contact_id: string | null; hs_created_at: string | null; properties: Props }
interface CompanyRow { hubspot_id: string; name: string | null; properties: Props }
interface CsRow { hubspot_id: string; stage: string | null; company_hubspot_id: string | null; hs_created_at: string | null }

const str = (p: Props, k: string) => { const v = p?.[k]; return v === null || v === undefined || v === "" ? null : String(v); };

export async function planStageMoves(now = new Date()) {
  const [companies, deals, cases, csDeals, sessions] = await Promise.all([
    selectAll<CompanyRow>("companies", "hubspot_id, name, properties"),
    selectAll<DealRow>("deals", "hubspot_id, name, stage, company_hubspot_id, primary_contact_id, hs_created_at, properties"),
    selectAll<{ sw_id: string; company_hubspot_id: string | null; submitted_date: string | null }>("cases", "sw_id, company_hubspot_id, submitted_date", "sw_id"),
    selectAll<CsRow>("cs_deals", "hubspot_id, stage, company_hubspot_id, hs_created_at"),
    loadCsSessions(),
  ]);
  const { paid, subs } = await loadPaidFirms({ companies, deals });

  const toDeal = (d: DealRow): MoveSalesDeal => ({
    id: d.hubspot_id, name: d.name, stage: d.stage, companyId: d.company_hubspot_id,
    contactId: d.primary_contact_id, createdAt: d.hs_created_at,
    onboardingDate: str(d.properties, "sw_onboarding_date"), onboardingOutcome: str(d.properties, "sw_onboarding_outcome"),
  });
  const salesBy = new Map<string, MoveSalesDeal[]>();
  const loose: MoveSalesDeal[] = [];
  for (const d of deals) {
    if (!d.company_hubspot_id) { loose.push(toDeal(d)); continue; }
    salesBy.set(d.company_hubspot_id, [...(salesBy.get(d.company_hubspot_id) ?? []), toDeal(d)]);
  }
  const caseSpan = new Map<string, { first: string; last: string }>();
  for (const c of cases) {
    if (!c.company_hubspot_id || !c.submitted_date) continue;
    const s = caseSpan.get(c.company_hubspot_id);
    if (!s) caseSpan.set(c.company_hubspot_id, { first: c.submitted_date, last: c.submitted_date });
    else { if (c.submitted_date < s.first) s.first = c.submitted_date; if (c.submitted_date > s.last) s.last = c.submitted_date; }
  }
  const csBy = new Map<string, CsRow>();
  for (const d of [...csDeals].sort((a, b) => String(a.hs_created_at ?? "").localeCompare(String(b.hs_created_at ?? "")))) {
    if (d.company_hubspot_id) csBy.set(d.company_hubspot_id, d);
  }

  const sessionsBy = new Map<string, CsSession[]>();
  for (const s of sessions) if (s.companyId) sessionsBy.set(s.companyId, [...(sessionsBy.get(s.companyId) ?? []), s]);

  const today = now.toISOString().slice(0, 10);
  const moves: StageMove[] = loose.flatMap((d) => planOnboarding(d, today));
  for (const c of companies) {
    const own = subs.filter((s) => s.company_hubspot_id === c.hubspot_id && !s.is_internal);
    const live = own.filter((s) => LIVE_PLAN_STATUSES.has(s.status ?? ""));
    const dead = own.filter((s) => s.status === "canceled").map((s) => s.cancelled_at).filter((x): x is string => !!x).sort();
    const cs = csBy.get(c.hubspot_id);
    const span = caseSpan.get(c.hubspot_id);
    const f: MoveFirm = {
      id: c.hubspot_id, name: c.name, paid: paid.get(c.hubspot_id) ?? null,
      pausedSubId: live.length && live.every((s) => s.is_paused) ? live[0].subscription_id : null,
      cancelledAt: live.length ? null : dead[dead.length - 1] ?? null,
      firstCaseAt: span?.first ?? null, lastCaseAt: span?.last ?? null,
      sales: salesBy.get(c.hubspot_id) ?? [], cs: cs ? { id: cs.hubspot_id, stage: cs.stage } : null,
      sessions: sessionsBy.get(c.hubspot_id) ?? [],
    };
    moves.push(...planFirm(f, now));
  }
  return { moves, companies, salesBy };
}

export async function syncStageMoves(opts: { dryRun?: boolean; baseline?: boolean; csBackfill?: boolean } = {}) {
  const sb = supabaseService();
  const now = new Date();
  const { moves, companies, salesBy } = await planStageMoves(now);
  const log = await selectAll<{ key: string; baseline: boolean }>("stage_moves", "key, baseline", "key");
  const done = new Map(log.map((r) => [r.key, r.baseline]));
  const label = (m: StageMove, s: string | null) => (s ? (m.pipeline === "cs" ? CS_STAGE_LABELS : SALES_STAGE_LABELS)[s] ?? s : null);
  const row = (m: StageMove, baseline: boolean) => ({
    key: m.key, subject: m.subject, pipeline: m.pipeline as string, deal_id: m.dealId, company_hubspot_id: m.companyId,
    from_stage: m.from, to_stage: m.to, why: m.why, baseline,
  });

  if (opts.baseline && !opts.dryRun) {
    const fresh = moves.filter((m) => !done.has(m.key)).map((m) => row(m, true));
    fresh.push({ key: BASELINE_KEY, subject: BASELINE_KEY, pipeline: "none", deal_id: null, company_hubspot_id: null, from_stage: null, to_stage: "-", why: "automatic moves start after this", baseline: true });
    await must("stage_moves baseline", sb.from("stage_moves").upsert(fresh, { onConflict: "key", ignoreDuplicates: true }));
    return { baselined: fresh.length - 1 };
  }

  const due = moves.filter((m) => opts.csBackfill
    ? m.key.endsWith(":cs_open") && done.get(m.key) !== false
    : !done.has(m.key));
  if (opts.dryRun) {
    return { due: due.length, moves: due.map((m) => ({ ...m, fromLabel: label(m, m.from), toLabel: label(m, m.to) })) };
  }
  const on = (await loadSettings()).autoStageMoves;
  // The CS backfill is a one-off the owner approves by itself, so it runs with
  // the switch off; it opens CS deals only and never touches an existing deal.
  if (!on && !opts.csBackfill) return { switchedOff: true, due: due.length };
  if (!opts.csBackfill && !done.has(BASELINE_KEY)) throw new Error("automatic stage moves are on but no baseline has been recorded - run ?baseline=1 first");
  if (!opts.csBackfill && due.length > MAX_PER_RUN) throw new Error(`${due.length} automatic stage moves due at once (limit ${MAX_PER_RUN}) - nothing moved, check the dry run`);

  const companyBy = new Map(companies.map((c) => [c.hubspot_id, c]));
  const stats = { due: due.length, moved: 0, created: 0, leftByHand: 0, notNow: 0, failed: 0 };
  const errors: string[] = [];
  for (const m of due) {
    if (m.dealId) {
      const guard = await guardStageMove(m.dealId, { expected: m.from, factAt: m.factAt, factProperty: m.factProperty });
      if (guard === "hand") {
        // Final: the key is recorded so this fact never comes back for it.
        stats.leftByHand += 1;
        await must("stage_moves left by hand", sb.from("stage_moves").upsert(
          { ...row(m, false), why: `${m.why} - not moved, a person set this stage` }, { onConflict: "key", ignoreDuplicates: true }));
        continue;
      }
      if (guard !== "ok") { stats.notNow += 1; continue; }
    }
    // Claim the key first: two overlapping runs must not open two CS deals.
    if (opts.csBackfill && done.get(m.key) === true) {
      const { data } = await must("stage_moves claim", sb.from("stage_moves").update({ ...row(m, false) }).eq("key", m.key).eq("baseline", true).select("key"));
      if (!data?.length) continue;
    } else {
      const { error } = await sb.from("stage_moves").insert(row(m, false));
      if (error) { if (error.code === "23505") continue; throw new Error(`stage_moves claim: ${error.message}`); }
    }
    const res = m.dealId ? await moveDeal(m, now) : await openCsDeal(m, companyBy.get(m.companyId ?? "") ?? null, salesBy.get(m.companyId ?? "") ?? [], now);
    if (!res.ok) {
      stats.failed += 1; errors.push(`${m.key}: ${res.error}`);
      await must("stage_moves release", sb.from("stage_moves").delete().eq("key", m.key));
      continue;
    }
    if (m.dealId) stats.moved += 1; else stats.created += 1;
    await must("stage_moves applied", sb.from("stage_moves").update({ applied_at: new Date().toISOString(), deal_id: res.id ?? m.dealId }).eq("key", m.key));
  }
  if (errors.length) throw new Error(`${errors.length} stage moves failed: ${errors.slice(0, 3).join("; ")}`);
  return stats;
}

async function moveDeal(m: StageMove, now: Date) {
  const sb = supabaseService();
  const id = m.dealId!;
  const won = m.to === SALES_STAGES.closedWon;
  const closed = m.closeDate ?? now.toISOString();
  const res = await hsUpdateProperties("deals", id, {
    dealstage: m.to, ...(won ? { closedate: closed, sw_payment_received_date: closed.slice(0, 10) } : {}),
  });
  if (!res.ok) return { ok: false as const, error: res.error ?? res.skipped };
  const cs = m.pipeline === "cs";
  await must(`stage move cache ${id}`, sb.from(cs ? "cs_deals" : "deals").update({
    stage: m.to, stage_label: (cs ? CS_STAGE_LABELS : SALES_STAGE_LABELS)[m.to] ?? m.to,
    ...(won ? { closed_at: closed } : {}),
  }).eq("hubspot_id", id));
  return { ok: true as const, id };
}

/** One CS deal per firm. Carries no amount: the money is on the sales deal. */
async function openCsDeal(m: StageMove, company: CompanyRow | null, sales: MoveSalesDeal[], now: Date) {
  if (!company) return { ok: false as const, error: "no company" };
  const owner = str(company.properties, "hubspot_owner_id") === NICK ? NICK : CHRIS;
  const contact = (sales.find((d) => d.stage === SALES_STAGES.closedWon) ?? sales[0])?.contactId ?? sales.find((d) => d.contactId)?.contactId ?? null;
  const name = `${company.name ?? "Unknown firm"} - Customer Success`;
  const res = await hsCreateObject("deals", {
    dealname: name, pipeline: CS_PIPELINE_ID, dealstage: m.to, hubspot_owner_id: owner,
  }, [
    { toId: company.hubspot_id, associationTypeId: ASSOC.dealToCompany },
    ...(contact ? [{ toId: contact, associationTypeId: ASSOC.dealToContact }] : []),
  ]);
  if (!res.ok || !res.id) return { ok: false as const, error: res.error ?? res.skipped ?? "no id" };
  await must(`cs_deals insert ${res.id}`, supabaseService().from("cs_deals").upsert({
    hubspot_id: res.id, name, stage: m.to, stage_label: CS_STAGE_LABELS[m.to] ?? m.to, owner_id: owner,
    company_hubspot_id: company.hubspot_id, primary_contact_id: contact, hs_created_at: now.toISOString(),
  }, { onConflict: "hubspot_id" }));
  return { ok: true as const, id: res.id };
}
