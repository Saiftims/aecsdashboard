/** Automatic LLM enrichment of missing firm headcount (`numberofemployees`)
 * for Customer Success accounts.
 *
 * Runs bounded (`limit = 3` per hourly cases sync) so any newly added CS firm
 * without a headcount in HubSpot gets researched via Claude (`claude-sonnet-5-5`)
 * with `web_search_20250305` and written back to HubSpot + Supabase.
 * That keeps the `/cs` Adoption denominator ("total staff at firm") populated
 * automatically without manual backfills. */
import { env } from "@/lib/env";
import { hsUpdateProperties } from "@/lib/hubspot/client";
import { SALES_STAGES } from "@/lib/hubspot/stages";
import { selectAll, supabaseService } from "@/lib/supabase/server";

interface CoRow {
  hubspot_id: string;
  name: string | null;
  domain: string | null;
  firm_segment: string | null;
  signed_up_at: string | null;
  properties: Record<string, unknown> | null;
}

function segmentFromHeadcount(employees: number): "small" | "mid_size" | "large" {
  if (employees <= 10) return "small";
  if (employees <= 50) return "mid_size";
  return "large";
}

async function researchFirmStaffCount(firm: {
  name: string;
  domain: string | null;
  city: string | null;
  state: string | null;
}): Promise<number | null> {
  const apiKey = env.anthropicApiKey();
  if (!apiKey) return null;

  const domHint =
    firm.domain && !firm.domain.toLowerCase().includes("silentwitness")
      ? firm.domain
      : "(ignore domain; identify from firm name and location)";
  const prompt = `Estimate the TOTAL staff headcount of the U.S. law firm "${firm.name}".
Location: ${[firm.city, firm.state].filter(Boolean).join(", ") || "Unknown"}
Website/domain: ${domHint}

Use web search: check the firm's own website (Team / Attorneys / About page), LinkedIn company page, and legal directories (Avvo, Justia, Martindale, state bar).
Return the TOTAL headcount: attorneys PLUS support staff (paralegals, case managers, intake, legal assistants, admin). Solo practitioners with 1-2 assistants are ~2-3; a solo working alone is 1.

Return ONLY valid JSON: {"employees": <positive integer or null>, "source": "<short note>"}`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: env.anthropicModel(),
      max_tokens: 3000,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }],
      messages: [{ role: "user", content: prompt }],
    }),
  });
  if (!res.ok) return null;
  const data = (await res.json()) as { content?: { type: string; text?: string }[] };
  const text = (data.content ?? [])
    .filter((b) => b.type === "text" && b.text)
    .map((b) => b.text!)
    .join("\n");
  const m = text.match(/\{[^{}]*"employees"[^{}]*\}/);
  if (!m) return null;
  try {
    const obj = JSON.parse(m[0]) as { employees?: unknown };
    const n = Number(obj.employees);
    return Number.isFinite(n) && n >= 1 && n <= 20000 ? Math.round(n) : null;
  } catch {
    return null;
  }
}

export async function enrichMissingCsStaffCounts(limit = 3): Promise<{ checked: number; updated: number }> {
  if (!env.anthropicApiKey()) return { checked: 0, updated: 0 };
  const sb = supabaseService();

  const [companies, cases, deals, subs] = await Promise.all([
    selectAll<CoRow>("companies", "hubspot_id, name, domain, firm_segment, signed_up_at, properties", "hubspot_id"),
    selectAll<{ company_hubspot_id: string | null }>("cases", "company_hubspot_id", "sw_id"),
    selectAll<{ company_hubspot_id: string | null; stage: string | null; activation_stage: string | null }>(
      "deals",
      "company_hubspot_id, stage, activation_stage",
      "hubspot_id",
    ),
    selectAll<{ company_hubspot_id: string | null; status: string | null; is_internal: boolean | null }>(
      "stripe_subscriptions",
      "company_hubspot_id, status, is_internal",
      "subscription_id",
    ),
  ]);

  const customerIds = new Set<string>();
  for (const c of cases) if (c.company_hubspot_id) customerIds.add(c.company_hubspot_id);
  for (const c of companies) if (c.signed_up_at) customerIds.add(c.hubspot_id);
  for (const d of deals) {
    if (d.company_hubspot_id && (d.stage === SALES_STAGES.closedWon || d.activation_stage)) {
      customerIds.add(d.company_hubspot_id);
    }
  }
  for (const s of subs) {
    if (s.company_hubspot_id && !s.is_internal && (s.status === "active" || s.status === "trialing" || s.status === "past_due" || s.status === "canceled")) {
      customerIds.add(s.company_hubspot_id);
    }
  }

  const missing = companies.filter((c) => {
    if (!customerIds.has(c.hubspot_id)) return false;
    const p = c.properties ?? {};
    const emp = Number(p.numberofemployees ?? p.number_of_employees);
    return !(Number.isFinite(emp) && emp > 0);
  }).slice(0, limit);

  let updated = 0;
  for (const c of missing) {
    const p = { ...(c.properties ?? {}) };
    const emp = await researchFirmStaffCount({
      name: c.name ?? c.domain ?? c.hubspot_id,
      domain: c.domain,
      city: typeof p.city === "string" ? p.city : null,
      state: typeof p.state === "string" ? p.state : null,
    });
    if (!emp) continue;

    const seg = segmentFromHeadcount(emp);
    const hsPatch: Record<string, string> = { numberofemployees: String(emp) };
    if (!c.firm_segment && !p.sw_firm_segment) hsPatch.sw_firm_segment = seg;
    await hsUpdateProperties("companies", c.hubspot_id, hsPatch);

    p.numberofemployees = String(emp);
    const sbPatch: Record<string, unknown> = { properties: p };
    if (!c.firm_segment) {
      sbPatch.firm_segment = seg;
      p.sw_firm_segment = seg;
    }
    const { error } = await sb.from("companies").update(sbPatch).eq("hubspot_id", c.hubspot_id);
    if (!error) updated += 1;
  }

  return { checked: missing.length, updated };
}
