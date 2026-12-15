import { z } from "zod";
import { env } from "@/lib/env";

export const FirmSizeBand = z.enum(["small", "medium", "large", "unknown"]);
export type FirmSizeBand = z.infer<typeof FirmSizeBand>;

export const FirmIntelSchema = z.object({
  /** 1-2 sentence overview of who the firm is and whether they fit PI/MVA. */
  whoTheyAre: z.string().nullable().default(null),
  /** HQ city/state + additional office locations. */
  location: z.string().nullable().default(null),
  /** Type of practice (e.g. "Plaintiff Personal Injury (MVA, trucking)", "Insurance Defense"). */
  practiceType: z.string().nullable().default(null),
  /** Small (1-10 staff), Medium (11-50), Large (51+), or unknown. */
  sizeBand: FirmSizeBand.default("unknown"),
  /** Employee/attorney headcount & how size was inferred (team page, LinkedIn, HubSpot). */
  sizeDetail: z.string().nullable().default(null),
  /** Named case managers (or intake / pre-litigation managers) from CRM or web research. */
  caseManagers: z.array(z.string()).default([]),
});
export type FirmIntel = z.infer<typeof FirmIntelSchema>;

export interface FirmContactHint {
  name: string;
  title?: string | null;
  role?: string | null;
  email?: string | null;
}

export interface FirmIntelInput {
  firmName: string | null;
  firmDomain: string | null;
  firmLocation: string | null;
  firmEmployees: number | null;
  firmSegment: string | null;
  contacts: FirmContactHint[];
  extraContext?: string | null;
}

/** Map total headcount (attorneys + support staff) or HubSpot sw_firm_segment
 * onto the owner-confirmed Silent Witness bands:
 *   Small = 1-10, Medium = 11-50, Large = 51+. */
export function inferFirmSizeBand(
  employees: number | null | undefined,
  segment?: string | null,
): FirmSizeBand {
  if (typeof employees === "number" && Number.isFinite(employees) && employees > 0) {
    if (employees <= 10) return "small";
    if (employees <= 50) return "medium";
    return "large";
  }
  const seg = (segment ?? "").trim().toLowerCase();
  if (seg === "small") return "small";
  if (seg === "mid_size" || seg === "medium" || seg === "mid") return "medium";
  if (seg === "large" || seg === "strategic") return "large";
  return "unknown";
}

export function formatFirmSizeLabel(band: FirmSizeBand, detail?: string | null): string {
  const label =
    band === "small" ? "Small (1–10 staff)"
      : band === "medium" ? "Medium (11–50 staff)"
        : band === "large" ? "Large (51+ staff)"
          : "Unknown size";
  const d = (detail ?? "").trim();
  return d ? `${label} — ${d}` : label;
}

const CASE_MANAGER_RE = /\b(case\s*manag|pre[-\s]?lit(igation)?\s*(manag|coord|lead|dir|spec)|intake\s*(manag|dir|coord|lead|spec)|litigation\s*(manag|coord)|paralegal|legal\s*assistant)/i;

/** Pull likely case managers / intake ops staff from CRM contacts & Read.ai attendees. */
export function extractCaseManagersFromContacts(contacts: FirmContactHint[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const c of contacts) {
    const name = (c.name ?? "").trim();
    if (!name) continue;
    const title = (c.title ?? "").trim();
    const role = (c.role ?? "").trim();
    const isCm =
      CASE_MANAGER_RE.test(title) ||
      CASE_MANAGER_RE.test(role) ||
      role.toLowerCase() === "case_manager";
    if (!isCm) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const label = title || (role ? role.replace(/_/g, " ") : "Case Manager");
    out.push(`${name} (${label})`);
  }
  return out.slice(0, 8);
}

/** Deterministic fallback when Claude/web search is unavailable. */
export function fallbackFirmIntel(input: FirmIntelInput): FirmIntel {
  const band = inferFirmSizeBand(input.firmEmployees, input.firmSegment);
  const sizeDetail =
    input.firmEmployees && input.firmEmployees > 0
      ? `~${input.firmEmployees} employees (HubSpot)`
      : input.firmSegment
        ? `HubSpot segment: ${input.firmSegment}`
        : null;
  const cms = extractCaseManagersFromContacts(input.contacts);
  return {
    whoTheyAre: input.firmName
      ? `${input.firmName}${input.firmDomain ? ` (${input.firmDomain})` : ""}`
      : null,
    location: input.firmLocation || null,
    practiceType: null,
    sizeBand: band,
    sizeDetail,
    caseManagers: cms,
  };
}

function escSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** Render the compact Slack mrkdwn Firm Intel section used in call prep & call notes DMs. */
export function formatFirmIntelSlackMrkdwn(intel: FirmIntel): string {
  const lines: string[] = [];
  if (intel.whoTheyAre) lines.push(`• *Who:* ${escSlack(intel.whoTheyAre)}`);
  lines.push(`• *Based in:* ${intel.location ? escSlack(intel.location) : "_Not confirmed_"}`);
  lines.push(`• *Practice:* ${intel.practiceType ? escSlack(intel.practiceType) : "_Not confirmed_"}`);
  lines.push(`• *Size:* ${escSlack(formatFirmSizeLabel(intel.sizeBand, intel.sizeDetail))}`);
  lines.push(
    intel.caseManagers.length
      ? `• *Case managers:* ${intel.caseManagers.map((c) => escSlack(c)).join(", ")}`
      : "• *Case managers:* _None listed publicly or in CRM — ask who runs case management / intake_",
  );
  return `*Firm intel*\n${lines.join("\n")}`;
}

const RESEARCH_SYSTEM_PROMPT = `You research law firms (and other organizations) for Silent Witness sales and CS reps using live web search plus any CRM facts provided.

Answer with ONE JSON object and nothing else:
{
  "whoTheyAre": string | null,       // 1-2 crisp sentences: who the firm is, positioning/reputation, and whether they are actually a PI law firm or something else
  "location": string | null,         // HQ city & state plus other offices if multi-office (e.g. "Pasadena, CA (also Los Angeles & San Bernardino)")
  "practiceType": string | null,     // Specific practice focus (e.g. "Plaintiff Personal Injury — MVA, trucking, catastrophic injury", "Insurance Defense", "Financial Services — not a PI firm")
  "sizeBand": "small" | "medium" | "large" | "unknown", // Total headcount (attorneys + support staff): small = 1-10, medium = 11-50, large = 51+
  "sizeDetail": string | null,       // Concise headcount & basis (e.g. "~18 staff: 6 attorneys + ~12 support per team page / LinkedIn")
  "caseManagers": string[]           // Named case managers (or intake / pre-litigation managers / lead paralegals if they handle case management) found in CRM contacts or the firm's website/LinkedIn, formatted "Full Name (Title)". Empty array if none are publicly listed or in CRM — NEVER invent names.
}

Rules:
- Use web_search to check the firm's own website (About / Team / Staff / Attorneys pages), LinkedIn, and legal directories.
- Infer firm size from total employee count (attorneys + staff). If only attorney count is visible, note it and estimate total staff conservatively (e.g. 2 attorneys + small staff -> small; 8 attorneys + support -> medium; 25+ attorneys -> large).
- Never invent people or offices. If a detail cannot be verified, return null or [].`;

function parseFirmIntelJson(text: string): FirmIntel {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("firm intel reply contained no JSON object");
  const parsed = JSON.parse(body.slice(start, end + 1));
  return FirmIntelSchema.parse(parsed);
}

/** Run live Claude + web_search firm research (used by Read.ai post-call DMs).
 * Falls back cleanly to CRM-derived intel if Claude or web search fails. */
export async function researchFirmIntel(input: FirmIntelInput): Promise<FirmIntel> {
  const fb = fallbackFirmIntel(input);
  const key = env.anthropicApiKey();
  if (!key || (!input.firmName && !input.firmDomain)) return fb;

  const contactLines = input.contacts
    .slice(0, 20)
    .map((c) => `  - ${c.name}${c.title ? ` | title: ${c.title}` : ""}${c.role ? ` | role: ${c.role}` : ""}${c.email ? ` <${c.email}>` : ""}`);

  const userMsg = [
    `Firm name: ${input.firmName ?? "Unknown"}`,
    `Website / domain: ${input.firmDomain ?? "Unknown"}`,
    `HubSpot location: ${input.firmLocation ?? "Unknown"}`,
    `HubSpot employees: ${input.firmEmployees ?? "Unknown"}`,
    `HubSpot segment: ${input.firmSegment ?? "Unknown"}`,
    contactLines.length ? `Known CRM / call contacts:\n${contactLines.join("\n")}` : "Known CRM contacts: none",
    input.extraContext ? `Call context: ${input.extraContext}` : null,
    "\nSearch the web for this firm's website, team/staff page, and LinkedIn to verify who they are, where they are based, their practice type, their inferred size (small 1-10 / medium 11-50 / large 51+ via employee count), and any named Case Managers (or intake/pre-lit managers).",
  ].filter(Boolean).join("\n");

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: env.anthropicModel(),
        max_tokens: 8000,
        output_config: { effort: "low" },
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 4 }],
        system: RESEARCH_SYSTEM_PROMPT,
        messages: [{ role: "user", content: userMsg }],
      }),
      signal: AbortSignal.timeout(45_000),
    });
    if (!res.ok) return fb;
    const data = (await res.json()) as { content?: { type: string; text?: string }[] };
    const text = (data.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    const parsed = parseFirmIntelJson(text);
    // Merge CRM-discovered case managers if Claude missed any
    const mergedCms = [...parsed.caseManagers];
    const seen = new Set(mergedCms.map((s) => s.toLowerCase()));
    for (const cm of fb.caseManagers) {
      if (!seen.has(cm.toLowerCase())) {
        seen.add(cm.toLowerCase());
        mergedCms.push(cm);
      }
    }
    return {
      ...parsed,
      location: parsed.location ?? fb.location,
      sizeBand: parsed.sizeBand !== "unknown" ? parsed.sizeBand : fb.sizeBand,
      sizeDetail: parsed.sizeDetail ?? fb.sizeDetail,
      caseManagers: mergedCms.slice(0, 8),
    };
  } catch (e) {
    console.error("firm-intel research error:", e instanceof Error ? e.message : e);
    return fb;
  }
}
