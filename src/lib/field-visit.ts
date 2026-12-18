/** Field-Visit Dossier Research, Email Renderer & HubSpot Task Logger.
 *
 * When Nick (or any rep) selects a cluster of firms on the /cs US Map and
 * schedules a field visit with stop-by times, this module:
 *   1. Hydrates complete CRM history per firm (HubSpot company, contacts,
 *      deals, notes, open tasks, live HubSpot emails, Read.ai meetings &
 *      summaries/objections/next steps, Stripe subscriptions/renewals, cases,
 *      and Quo calls/SMS).
 *   2. Uses Claude (`claude-sonnet-5-5`) with Anthropic `web_search_20250305`
 *      to fill any gaps missing from HubSpot:
 *        - Firm description (who they are, practice focus, size)
 *        - Verified street address & suite
 *        - Hours of operation
 *        - Firm owners / managing partners
 *        - Lead Case Manager / Lead Operations / Pre-Lit / Intake Manager
 *        - Other staff at the firm
 *        - Tailored in-person visit talking points
 *   3. Renders a clean, mobile-friendly HTML + plain-text briefing email
 *      with Google Maps links (per stop + multi-stop driving route) and sends
 *      it via Resend (`RESEND_API_KEY`). */
import { z } from "zod";
import { env } from "@/lib/env";
import { ASSOC, hsAssociationsBatch, hsCreateObject, hsRequest, type HsObject } from "@/lib/hubspot/client";
import { normEmail, normPhone } from "@/lib/reconcile-contacts";
import { selectAll, supabaseService } from "@/lib/supabase/server";
import { googleMapsRouteUrl, googleMapsSearchUrl } from "@/lib/us-geo";

const DASHBOARD_BASE = "https://gtm-dashboard-fawn.vercel.app";
const DEFAULT_FROM = "Silent Witness <dashboard@silentwitness.ai>";

export interface ScheduledVisitStopInput {
  companyId: string;
  stopTime: string;
  note?: string;
}

export const FieldVisitPersonSchema = z.object({
  name: z.string(),
  role: z.string().nullable().default(null),
  contact: z.string().nullable().default(null),
  note: z.string().nullable().default(null),
});
export type FieldVisitPerson = z.infer<typeof FieldVisitPersonSchema>;

export const FieldVisitLlmSchema = z.object({
  firmDescription: z.string().nullable().default(null),
  practiceFocus: z.string().nullable().default(null),
  firmSizeSummary: z.string().nullable().default(null),
  verifiedAddress: z.string().nullable().default(null),
  hoursOfOperation: z.string().nullable().default(null),
  officePhone: z.string().nullable().default(null),
  arrivalAndParkingNotes: z.string().nullable().default(null),
  previousContextSummary: z.string().nullable().default(null),
  firmOwnersAndPartners: z.array(FieldVisitPersonSchema).default([]),
  leadCaseManagerAndOps: z.array(FieldVisitPersonSchema).default([]),
  otherStaff: z.array(FieldVisitPersonSchema).default([]),
  visitTalkingPoints: z.array(z.string()).default([]),
});
export type FieldVisitLlm = z.infer<typeof FieldVisitLlmSchema>;

export interface FieldVisitBrief {
  companyId: string;
  firmName: string;
  domain: string | null;
  stopTime: string;
  repNote: string | null;
  planSummary: string;
  healthSummary: string;
  casesSummary: string;
  renewalSummary: string | null;
  cms: string | null;
  verifiedAddress: string | null;
  googleMapsUrl: string | null;
  hoursOfOperation: string;
  officePhone: string | null;
  arrivalAndParkingNotes: string | null;
  firmDescription: string;
  practiceFocus: string | null;
  firmSizeSummary: string | null;
  previousContextSummary: string;
  accountContacts: FieldVisitPerson[];
  firmOwnersAndPartners: FieldVisitPerson[];
  leadCaseManagerAndOps: FieldVisitPerson[];
  otherStaff: FieldVisitPerson[];
  lastMeetings: { date: string | null; title: string | null; summary: string | null; nextStep: string | null; priceConcerns: string | null; reportUrl: string | null }[];
  recentNotes: { date: string | null; kind: string; summary: string }[];
  openTasks: { due: string | null; title: string }[];
  visitTalkingPoints: string[];
  dashboardUrl: string;
  hubspotUrl: string;
  usedWebSearch: boolean;
}

function stripHtml(raw: string | null | undefined): string {
  return (raw ?? "")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#39;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export function formatStopTime(raw: string): string {
  const s = (raw ?? "").trim();
  if (!s) return "TBD";
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return s;
  let hh = Number(m[1]);
  const mm = m[2];
  const ampm = hh >= 12 ? "PM" : "AM";
  if (hh === 0) hh = 12;
  else if (hh > 12) hh -= 12;
  return `${hh}:${mm} ${ampm}`;
}

export function formatVisitDateLabel(isoDate: string): string {
  const m = isoDate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return isoDate;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12));
  return d.toLocaleDateString("en-US", {
    weekday: "long",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function parseLlmJson(text: string): FieldVisitLlm {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("field-visit research returned no JSON");
  return FieldVisitLlmSchema.parse(JSON.parse(body.slice(start, end + 1)));
}

const FIELD_VISIT_SYSTEM_PROMPT = `You prepare concise, high-signal IN-PERSON FIELD VISIT dossiers for Silent Witness Customer Success & Field Reps visiting personal injury law firms.

Use BOTH the HubSpot/Read.ai/Stripe/Quo CRM data provided AND live web_search (the firm's website About/Team/Staff/Attorneys/Contact pages, Google business hours, LinkedIn) to fill every gap missing from HubSpot.

Return ONE valid JSON object and nothing else:
{
  "firmDescription": string | null,        // 2-3 crisp sentences describing who the firm is, their specialty/positioning, and reputation
  "practiceFocus": string | null,          // e.g. "Plaintiff Personal Injury — auto accidents, trucking, catastrophic injury"
  "firmSizeSummary": string | null,        // e.g. "Medium (~18 staff: 5 attorneys + support staff)"
  "verifiedAddress": string | null,        // Full verified street address + suite/floor + city, state, ZIP
  "hoursOfOperation": string | null,       // Verified office hours (e.g. "Mon–Fri 8:30 AM – 5:00 PM; Closed Sat–Sun"). Return null if genuinely unverified — NEVER guess.
  "officePhone": string | null,            // Main reception / office phone number
  "arrivalAndParkingNotes": string | null, // Suite/floor, building name, or parking/reception hints if found publicly; else null
  "previousContextSummary": string | null, // 2-4 crisp sentences summarizing our actual Silent Witness history with them: current plan/usage, last meetings/notes/emails, open issues or objections, renewal urgency
  "firmOwnersAndPartners": [               // Managing partners, founding partners, owners of the firm (merged from CRM + website/LinkedIn)
    { "name": "Full Name", "role": "Managing Partner / Founder", "contact": "email or phone if known", "note": "short relevant note" }
  ],
  "leadCaseManagerAndOps": [               // Lead Case Manager, Pre-Litigation Manager, Intake Manager, Director of Operations, Office Manager, Lead Paralegal (merged from CRM + website/LinkedIn). Empty array if none found — NEVER invent names.
    { "name": "Full Name", "role": "Lead Case Manager / Director of Operations", "contact": "email or phone if known", "note": "short relevant note" }
  ],
  "otherStaff": [                          // Other attorneys, case managers, paralegals, legal assistants at this office (up to 8; never invent names)
    { "name": "Full Name", "role": "Title", "contact": null, "note": null }
  ],
  "visitTalkingPoints": [                  // 3-5 concrete, specific talking points / goals for this exact drop-in visit
    "..."
  ]
}

Rules:
- ALWAYS run web_search to verify the firm's hours of operation, firm description, owners/partners, Lead Case Manager / Operations Lead, and other staff whenever any of those are missing or incomplete in HubSpot.
- NEVER invent staff names, hours, or CRM facts. If hours of operation or Lead Case Manager are not publicly listed, return null / [] so the rep knows to ask at reception.
- Keep descriptions tight and immediately scannable on a phone between office visits.`;

interface RawCo {
  hubspot_id: string;
  name: string | null;
  domain: string | null;
  firm_segment: string | null;
  signed_up_at: string | null;
  first_case_at: string | null;
  last_case_at: string | null;
  cases_lifetime: number | null;
  cases_30d: number | null;
  health_category: string | null;
  account_health: string | null;
  risk_flags: string[] | null;
  next_cs_action: string | null;
  properties: Record<string, string | null> | null;
}

interface RawCt {
  hubspot_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  owner_id: string | null;
  properties: Record<string, string | null> | null;
}

interface RawSub {
  plan_name: string | null;
  status: string | null;
  billed_cents: number | null;
  amount_cents: number | null;
  current_period_end: string | null;
  cancel_at_period_end: boolean | null;
}

interface RawCase {
  case_id: string;
  case_name: string | null;
  submitted_date: string | null;
  case_status: string | null;
  issue_flag: boolean | null;
  expert_review_offered: boolean | null;
  expert_review_completed: boolean | null;
}

interface RawAct {
  kind: string;
  subject: string | null;
  body: string | null;
  outcome: string | null;
  activity_type: string | null;
  occurred_at: string | null;
  due_at: string | null;
  completed: boolean | null;
}

interface RawReadAi {
  title: string | null;
  started_at: string | null;
  report_url: string | null;
  participants: { name?: string | null; email?: string | null }[] | null;
  extracted: Record<string, unknown> | null;
  raw: { summary?: string; action_items?: { text?: string }[]; key_questions?: { text?: string }[] } | null;
  hubspot_company_id: string | null;
  hubspot_contact_ids: string[] | null;
}

/** Gather full CRM history + live Claude web research for ONE firm on a field visit. */
export async function buildFieldVisitBrief(
  stop: ScheduledVisitStopInput,
  visitDate: string,
  generalNotes?: string,
): Promise<FieldVisitBrief> {
  const sb = supabaseService();
  const companyId = stop.companyId.trim();
  const portalId = env.hubspotPortalId();

  const [coRes, ctRes, dealsRes, subsRes, casesRes, actsRes, readaiRes] = await Promise.all([
    sb.from("companies")
      .select("hubspot_id, name, domain, firm_segment, signed_up_at, first_case_at, last_case_at, cases_lifetime, cases_30d, health_category, account_health, risk_flags, next_cs_action, properties")
      .eq("hubspot_id", companyId)
      .maybeSingle(),
    sb.from("contacts")
      .select("hubspot_id, email, first_name, last_name, owner_id, properties")
      .eq("company_hubspot_id", companyId)
      .limit(35),
    sb.from("deals")
      .select("hubspot_id, name, stage_label, properties")
      .eq("company_hubspot_id", companyId)
      .order("hs_updated_at", { ascending: false })
      .limit(10),
    sb.from("stripe_subscriptions")
      .select("plan_name, status, billed_cents, amount_cents, current_period_end, cancel_at_period_end")
      .eq("company_hubspot_id", companyId),
    sb.from("cases")
      .select("case_id, case_name, submitted_date, case_status, issue_flag, expert_review_offered, expert_review_completed")
      .eq("company_hubspot_id", companyId)
      .order("submitted_date", { ascending: false })
      .limit(15),
    sb.from("activities")
      .select("kind, subject, body, outcome, activity_type, occurred_at, due_at, completed")
      .eq("company_hubspot_id", companyId)
      .order("occurred_at", { ascending: false })
      .limit(45),
    sb.from("readai_meetings")
      .select("title, started_at, report_url, participants, extracted, raw, hubspot_company_id, hubspot_contact_ids")
      .neq("status", "skipped")
      .order("started_at", { ascending: false })
      .limit(200),
  ]);

  const company = coRes.data as RawCo | null;
  if (!company) {
    throw new Error(`Company ${companyId} not found in dashboard cache`);
  }

  const contacts = (ctRes.data ?? []) as RawCt[];
  const subs = (subsRes.data ?? []) as RawSub[];
  const cases = (casesRes.data ?? []) as RawCase[];
  const acts = (actsRes.data ?? []) as RawAct[];
  const contactIds = contacts.map((c) => c.hubspot_id);
  const emails = [...new Set(contacts.map((c) => normEmail(c.email)).filter(Boolean))];
  const phones = [...new Set(contacts.flatMap((c) => [normPhone(c.properties?.phone), normPhone(c.properties?.mobilephone)]).filter(Boolean))];
  const e164Phones = phones.map((p) => (p.startsWith("+") ? p : `+${p}`));

  // Live HubSpot emails + Quo SMS/calls (best-effort)
  const [quoSmsRes, hsEmailSnippets] = await Promise.all([
    e164Phones.length
      ? sb.from("quo_messages")
          .select("direction, body, created_at")
          .in("participant", e164Phones)
          .order("created_at", { ascending: false })
          .limit(10)
      : Promise.resolve({ data: [] }),
    (async () => {
      try {
        const ids = new Set<string>();
        const [a, b] = await Promise.all([
          hsAssociationsBatch("companies", "emails", [companyId]),
          contactIds.length ? hsAssociationsBatch("contacts", "emails", contactIds.slice(0, 10)) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
        ]);
        for (const m of [a.map, b.map]) for (const arr of m.values()) for (const id of arr.slice(-8)) ids.add(id);
        const idList = [...ids].slice(0, 10);
        if (!idList.length) return [];
        const r = await hsRequest<{ results?: HsObject[] }>("POST", "/crm/v3/objects/emails/batch/read", {
          properties: ["hs_timestamp", "hs_email_subject", "hs_email_direction", "hs_email_text", "hs_email_html"],
          inputs: idList.map((id) => ({ id })),
        });
        return (r.results ?? [])
          .map((obj) => {
            const pr = obj.properties ?? {};
            const ts = pr.hs_timestamp ? (/^\d+$/.test(pr.hs_timestamp) ? Number(pr.hs_timestamp) : Date.parse(pr.hs_timestamp)) : 0;
            const dir = (pr.hs_email_direction ?? "").toUpperCase().includes("INCOMING") ? "inbound" : "outbound";
            const txt = (pr.hs_email_text ?? "").trim() || stripHtml(pr.hs_email_html);
            return {
              ts: Number.isFinite(ts) ? ts : 0,
              date: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "unknown",
              direction: dir,
              subject: (pr.hs_email_subject ?? "").trim() || "(no subject)",
              snippet: txt.replace(/\s+/g, " ").slice(0, 220),
            };
          })
          .sort((x, y) => y.ts - x.ts)
          .slice(0, 6);
      } catch {
        return [];
      }
    })(),
  ]);

  const props = company.properties ?? {};
  const firmName = (company.name ?? company.domain ?? companyId).trim();
  const fullHsAddress = [
    (props.address ?? "").trim(),
    [(props.city ?? "").trim(), (props.state ?? "").trim()].filter(Boolean).join(", "),
    (props.zip ?? "").trim(),
  ].filter(Boolean).join(" ").trim() || null;

  const liveSub = subs.find((s) => s.status === "active" || s.status === "trialing" || s.status === "past_due") ?? null;
  const mrr = liveSub ? Math.round(((liveSub.billed_cents ?? liveSub.amount_cents ?? 0) / 100)) : 0;
  const planSummary = liveSub
    ? `${liveSub.plan_name ?? "Subscription"} · $${mrr}/mo (${liveSub.status}${liveSub.cancel_at_period_end ? ", pending cancel" : ""})`
    : "Transactional / Pay-per-case";
  const renewalSummary = liveSub?.current_period_end
    ? `Renews ${liveSub.current_period_end.slice(0, 10)}`
    : null;

  const casesLifetime = Math.max(company.cases_lifetime ?? 0, cases.length);
  const cases30d = company.cases_30d ?? 0;
  const lastCaseDate = company.last_case_at?.slice(0, 10) ?? cases[0]?.submitted_date?.slice(0, 10) ?? null;
  const casesSummary = `${cases30d} cases in last 30d · ${casesLifetime} lifetime${lastCaseDate ? ` · last case ${lastCaseDate}` : " · no cases submitted yet"}`;
  const healthSummary = company.account_health || company.health_category || "Active";

  // Match Read.ai meetings
  const cidSet = new Set(contactIds);
  const emailSet = new Set(emails);
  const matchedReadAi = ((readaiRes.data ?? []) as RawReadAi[])
    .filter((r) =>
      r.hubspot_company_id === companyId ||
      (r.hubspot_contact_ids ?? []).some((id) => cidSet.has(id)) ||
      (r.participants ?? []).some((p) => emailSet.has(normEmail(p.email))),
    )
    .slice(0, 5);

  const lastMeetings = matchedReadAi.map((r) => ({
    date: r.started_at?.slice(0, 10) ?? null,
    title: r.title,
    summary: (r.extracted?.summary as string | undefined) ?? r.raw?.summary ?? null,
    nextStep: (r.extracted?.next_step as string | undefined) ?? null,
    priceConcerns: (r.extracted?.price_concerns as string | undefined) ?? null,
    reportUrl: r.report_url,
  }));

  const openTasks = acts
    .filter((a) => a.kind === "task" && !a.completed && a.outcome !== "COMPLETED")
    .slice(0, 6)
    .map((t) => ({
      due: (t.due_at ?? t.occurred_at)?.slice(0, 10) ?? null,
      title: t.subject || stripHtml(t.body).slice(0, 120) || "Open task",
    }));

  const recentNotes = acts
    .filter((a) => a.kind !== "task")
    .slice(0, 8)
    .map((a) => ({
      date: a.occurred_at?.slice(0, 10) ?? null,
      kind: a.activity_type || a.kind,
      summary: [a.subject, stripHtml(a.body).slice(0, 220)].filter(Boolean).join(" — "),
    }))
    .filter((n) => n.summary);

  const accountContacts: FieldVisitPerson[] = contacts.map((c) => {
    const name = [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || c.email || "Contact";
    const title = (c.properties?.jobtitle ?? "").trim();
    const roleTag = (c.properties?.sw_contact_role ?? "").replace(/_/g, " ").trim();
    const champ = (c.properties?.sw_champion_status ?? "").trim();
    const role = [title, roleTag && roleTag !== title ? roleTag : null, champ === "active" ? "Active champion" : null]
      .filter(Boolean)
      .join(" · ") || null;
    const contact = [c.email, c.properties?.phone || c.properties?.mobilephone].filter(Boolean).join(" · ") || null;
    return { name, role, contact, note: null };
  });

  // Heuristic CRM fallback extraction
  const OWNER_RE = /\b(owner|founder|founding|managing\s*partner|senior\s*partner|partner|principal|president|ceo)\b/i;
  const OPS_CM_RE = /\b(case\s*manag|pre[-\s]?lit|intake\s*(manag|dir|lead|coord)|operations|office\s*manag|firm\s*admin|director|lead\s*paralegal)\b/i;
  const fallbackOwners = accountContacts.filter((c) => OWNER_RE.test(c.role ?? ""));
  const fallbackOpsCm = accountContacts.filter((c) => OPS_CM_RE.test(c.role ?? ""));
  const fallbackOther = accountContacts.filter(
    (c) => !fallbackOwners.includes(c) && !fallbackOpsCm.includes(c),
  );

  let llm: FieldVisitLlm | null = null;
  let usedWebSearch = false;
  const apiKey = env.anthropicApiKey();
  if (apiKey) {
    const crmPrompt = [
      `Planned field visit date: ${visitDate} | Scheduled stop-by time: ${formatStopTime(stop.stopTime)}`,
      stop.note ? `Rep visit note for this stop: ${stop.note}` : null,
      generalNotes ? `General trip notes: ${generalNotes}` : null,
      `\n--- HUBSPOT & CRM DATA ---`,
      `Firm: ${firmName}`,
      `Website/Domain: ${company.domain ?? "Unknown"}`,
      `HubSpot Street Address: ${fullHsAddress ?? "Missing"}`,
      `HubSpot Main Phone: ${props.phone ?? "Missing"}`,
      `HubSpot Employees: ${props.numberofemployees ?? "Unknown"} | Segment: ${company.firm_segment ?? "Unknown"}`,
      `CMS: ${props.sw_case_management_system ?? "Unknown"} | Est Monthly MVA Volume: ${props.sw_estimated_monthly_case_volume ?? props.sw_case_volume_tier ?? "Unknown"}`,
      `Intake Setup: handled_by=${props.sw_intake_handled_by ?? "unknown"}, tools=${props.sw_intake_tools ?? "unknown"}, notes=${props.sw_intake_notes ?? "none"}`,
      `Plan & Billing: ${planSummary}${renewalSummary ? ` (${renewalSummary})` : ""}`,
      `Case Activity: ${casesSummary}`,
      `Recent Cases: ${cases.slice(0, 5).map((k) => `${k.submitted_date?.slice(0, 10) ?? "?"} ${k.case_name ?? k.case_id} (${k.case_status ?? "open"}${k.issue_flag ? ", ISSUE" : ""})`).join("; ") || "None"}`,
      `Health & Flags: ${healthSummary} | risk_flags=${(company.risk_flags ?? []).join(", ") || "none"} | next_cs_action=${company.next_cs_action ?? "none"}`,
      `Contacts on Account in HubSpot (${accountContacts.length}):\n${accountContacts.map((c) => `  - ${c.name}${c.role ? ` (${c.role})` : ""}${c.contact ? ` — ${c.contact}` : ""}`).join("\n") || "  - None"}`,
      `Recent Read.ai Meetings (${lastMeetings.length}):\n${lastMeetings.map((m) => `  - ${m.date ?? "?"} ${m.title ?? "Call"}: ${m.summary ?? "no summary"}${m.priceConcerns ? ` | Price concerns: ${m.priceConcerns}` : ""}${m.nextStep ? ` | Next step: ${m.nextStep}` : ""}`).join("\n") || "  - None"}`,
      `Recent HubSpot Emails (${hsEmailSnippets.length}):\n${hsEmailSnippets.map((e) => `  - ${e.date} [${e.direction}] ${e.subject}: ${e.snippet}`).join("\n") || "  - None"}`,
      `Recent HubSpot Notes & Touches (${recentNotes.length}):\n${recentNotes.slice(0, 6).map((n) => `  - ${n.date ?? "?"} [${n.kind}] ${n.summary}`).join("\n") || "  - None"}`,
      `Recent Quo SMS (${(quoSmsRes.data ?? []).length}):\n${((quoSmsRes.data ?? []) as { direction: string | null; body: string | null; created_at: string | null }[]).slice(0, 5).map((s) => `  - ${s.created_at?.slice(0, 10) ?? "?"} [${s.direction ?? "sms"}] ${(s.body ?? "").slice(0, 160)}`).join("\n") || "  - None"}`,
      `Open Tasks:\n${openTasks.map((t) => `  - due ${t.due ?? "none"}: ${t.title}`).join("\n") || "  - None"}`,
      `Deals: ${((dealsRes.data ?? []) as { name: string | null; stage_label: string | null }[]).map((d) => `${d.name} (${d.stage_label})`).join("; ") || "None"}`,
      `\nUse web_search to look up this firm's official website, team/staff/attorneys page, Google listing/hours of operation, and LinkedIn so you fill in: firm description, hours of operation, office phone, verified street address, owners/managing partners, lead case manager / operations lead, other office staff, and specific talking points for this drop-in visit.`,
    ].filter(Boolean).join("\n");

    try {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: env.anthropicModel(),
          max_tokens: 9000,
          output_config: { effort: "low" },
          tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 5 }],
          system: FIELD_VISIT_SYSTEM_PROMPT,
          messages: [{ role: "user", content: crmPrompt }],
        }),
        signal: AbortSignal.timeout(65_000),
      });
      if (res.ok) {
        const data = (await res.json()) as { content?: { type: string; text?: string; name?: string }[] };
        const blocks = data.content ?? [];
        usedWebSearch = blocks.some((b) => b.type === "server_tool_use" && b.name === "web_search");
        const text = blocks.filter((b) => b.type === "text").map((b) => b.text ?? "").join("");
        llm = parseLlmJson(text);
      }
    } catch (e) {
      console.error(`field-visit LLM research failed for ${firmName}:`, e instanceof Error ? e.message : e);
    }
  }

  const verifiedAddress = llm?.verifiedAddress || fullHsAddress;
  const fallbackPrevContext = [
    `${planSummary}.`,
    `${casesSummary}.`,
    lastMeetings[0]?.summary ? `Last recorded meeting (${lastMeetings[0].date ?? "recent"}): ${lastMeetings[0].summary}` : null,
    openTasks[0] ? `Open task: ${openTasks[0].title}.` : null,
  ].filter(Boolean).join(" ");

  const fallbackTalkingPoints = [
    cases30d === 0
      ? "Check in on why no cases were submitted in the last 30 days and walk through an active MVA file together."
      : "Review recent case turnaround and verify the team is getting full value from biomechanics & injury causation outputs.",
    renewalSummary ? `Confirm renewal readiness (${renewalSummary}) and ensure any remaining cycle cases are used.` : "Explore moving recurring case volume onto a monthly plan.",
    "Meet the Lead Case Manager / Operations Lead directly to ensure case managers know how to upload crash photos & records quickly.",
  ];

  return {
    companyId,
    firmName,
    domain: company.domain,
    stopTime: formatStopTime(stop.stopTime),
    repNote: stop.note?.trim() || null,
    planSummary,
    healthSummary,
    casesSummary,
    renewalSummary,
    cms: (props.sw_case_management_system ?? "").trim() || null,
    verifiedAddress,
    googleMapsUrl: googleMapsSearchUrl(verifiedAddress, firmName),
    hoursOfOperation: llm?.hoursOfOperation || "Not publicly listed — call reception ahead to confirm",
    officePhone: llm?.officePhone || (props.phone ?? "").trim() || null,
    arrivalAndParkingNotes: llm?.arrivalAndParkingNotes || null,
    firmDescription: llm?.firmDescription || `${firmName}${company.domain ? ` (${company.domain})` : ""} — personal injury firm in HubSpot.`,
    practiceFocus: llm?.practiceFocus || null,
    firmSizeSummary: llm?.firmSizeSummary || (props.numberofemployees ? `~${props.numberofemployees} staff (HubSpot)` : company.firm_segment),
    previousContextSummary: llm?.previousContextSummary || fallbackPrevContext,
    accountContacts,
    firmOwnersAndPartners: llm?.firmOwnersAndPartners?.length ? llm.firmOwnersAndPartners : fallbackOwners,
    leadCaseManagerAndOps: llm?.leadCaseManagerAndOps?.length ? llm.leadCaseManagerAndOps : fallbackOpsCm,
    otherStaff: llm?.otherStaff?.length ? llm.otherStaff : fallbackOther.slice(0, 6),
    lastMeetings,
    recentNotes: recentNotes.slice(0, 5),
    openTasks,
    visitTalkingPoints: llm?.visitTalkingPoints?.length ? llm.visitTalkingPoints : fallbackTalkingPoints,
    dashboardUrl: `${DASHBOARD_BASE}/firms/${companyId}`,
    hubspotUrl: `https://app.hubspot.com/contacts/${portalId}/record/0-2/${companyId}`,
    usedWebSearch,
  };
}

function escHtml(s: string | null | undefined): string {
  return (s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderPeopleListHtml(people: FieldVisitPerson[], emptyText: string): string {
  if (!people.length) {
    return `<p style="margin:4px 0 0;color:#71717a;font-size:13px;font-style:italic;">${escHtml(emptyText)}</p>`;
  }
  return `<ul style="margin:6px 0 0;padding-left:18px;font-size:13px;color:#27272a;line-height:1.5;">${people
    .map((p) => {
      const parts = [
        `<strong>${escHtml(p.name)}</strong>`,
        p.role ? ` — ${escHtml(p.role)}` : "",
        p.contact ? ` <span style="color:#52525b;">(${escHtml(p.contact)})</span>` : "",
        p.note ? `<br/><span style="color:#52525b;font-size:12px;">${escHtml(p.note)}</span>` : "",
      ].join("");
      return `<li style="margin-bottom:4px;">${parts}</li>`;
    })
    .join("")}</ul>`;
}

function renderPeopleListText(people: FieldVisitPerson[], emptyText: string): string {
  if (!people.length) return `  - ${emptyText}`;
  return people
    .map((p) => `  - ${p.name}${p.role ? ` (${p.role})` : ""}${p.contact ? ` | ${p.contact}` : ""}${p.note ? ` — ${p.note}` : ""}`)
    .join("\n");
}

/** Render the complete HTML + plain-text Field Visit Briefing email. */
export function renderFieldVisitEmail(args: {
  visitDate: string;
  recipientName?: string | null;
  scheduledByName?: string | null;
  generalNotes?: string | null;
  briefs: FieldVisitBrief[];
}): { subject: string; html: string; text: string; routeUrl: string | null } {
  const dateLabel = formatVisitDateLabel(args.visitDate);
  const count = args.briefs.length;
  const firstFirm = args.briefs[0]?.firmName ?? "Customer Accounts";
  const subject =
    count === 1
      ? `Field Visit Brief · ${args.visitDate} · ${firstFirm}`
      : `Field Visit Brief · ${args.visitDate} · ${count} Firms (${firstFirm} + ${count - 1} more)`;

  const routeUrl = googleMapsRouteUrl(
    args.briefs.map((b) => b.verifiedAddress ?? "").filter(Boolean),
  );

  const summaryRowsHtml = args.briefs
    .map((b, idx) => {
      const askFor =
        b.leadCaseManagerAndOps[0]?.name ||
        b.accountContacts[0]?.name ||
        b.firmOwnersAndPartners[0]?.name ||
        "Front desk / Office Manager";
      return `
        <tr>
          <td style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-weight:600;white-space:nowrap;color:#18181b;">${idx + 1}. ${escHtml(b.stopTime)}</td>
          <td style="padding:8px 10px;border-bottom:1px solid #e4e4e7;">
            <a href="#stop-${idx + 1}" style="color:#1d4ed8;font-weight:600;text-decoration:none;">${escHtml(b.firmName)}</a>
            <div style="font-size:11px;color:#71717a;">${escHtml(b.planSummary)}</div>
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:12px;color:#3f3f46;">
            ${b.googleMapsUrl ? `<a href="${escHtml(b.googleMapsUrl)}" style="color:#2563eb;text-decoration:underline;">${escHtml(b.verifiedAddress || "Open in Maps")}</a>` : escHtml(b.verifiedAddress || "Address not on file")}
            <div style="font-size:11px;color:#71717a;margin-top:2px;">Hours: ${escHtml(b.hoursOfOperation)}</div>
          </td>
          <td style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:12px;color:#27272a;">${escHtml(askFor)}</td>
        </tr>`;
    })
    .join("");

  const cardsHtml = args.briefs
    .map((b, idx) => {
      const meetingsHtml = b.lastMeetings.length
        ? `<ul style="margin:6px 0 0;padding-left:18px;font-size:13px;color:#27272a;line-height:1.5;">${b.lastMeetings
            .slice(0, 3)
            .map(
              (m) => `<li style="margin-bottom:6px;"><strong>${escHtml(m.date ?? "Recent")} — ${escHtml(m.title ?? "Recorded call")}</strong>${
                m.reportUrl ? ` (<a href="${escHtml(m.reportUrl)}" style="color:#2563eb;">Read.ai</a>)` : ""
              }${m.summary ? `<br/>${escHtml(m.summary)}` : ""}${
                m.priceConcerns ? `<br/><span style="color:#b45309;"><strong>Price concern:</strong> ${escHtml(m.priceConcerns)}</span>` : ""
              }${m.nextStep ? `<br/><span style="color:#1d4ed8;"><strong>Next step:</strong> ${escHtml(m.nextStep)}</span>` : ""}</li>`,
            )
            .join("")}</ul>`
        : `<p style="margin:4px 0 0;color:#71717a;font-size:13px;font-style:italic;">No Read.ai calls recorded on file.</p>`;

      const notesHtml = b.recentNotes.length
        ? `<ul style="margin:6px 0 0;padding-left:18px;font-size:12px;color:#3f3f46;line-height:1.5;">${b.recentNotes
            .slice(0, 4)
            .map((n) => `<li style="margin-bottom:3px;"><strong>${escHtml(n.date ?? "")} [${escHtml(n.kind)}]</strong> ${escHtml(n.summary)}</li>`)
            .join("")}</ul>`
        : "";

      const pointsHtml = `<ul style="margin:6px 0 0;padding-left:18px;font-size:13px;color:#18181b;line-height:1.55;">${b.visitTalkingPoints
        .map((pt) => `<li style="margin-bottom:4px;">${escHtml(pt)}</li>`)
        .join("")}</ul>`;

      return `
        <div id="stop-${idx + 1}" style="margin-top:22px;border:1px solid #e4e4e7;border-radius:12px;overflow:hidden;background:#ffffff;">
          <div style="background:#18181b;color:#ffffff;padding:14px 18px;">
            <div style="font-size:11px;text-transform:uppercase;letter-spacing:0.06em;color:#a1a1aa;">Stop ${idx + 1} · ${escHtml(b.stopTime)}</div>
            <div style="font-size:18px;font-weight:700;margin-top:2px;">${escHtml(b.firmName)}</div>
            <div style="font-size:12px;color:#d4d4d8;margin-top:4px;">
              ${escHtml(b.planSummary)} &nbsp;·&nbsp; ${escHtml(b.casesSummary)}${b.renewalSummary ? ` &nbsp;·&nbsp; ${escHtml(b.renewalSummary)}` : ""}
            </div>
          </div>

          <div style="padding:16px 18px;">
            ${b.repNote ? `<div style="margin-bottom:14px;padding:10px 12px;border-radius:8px;background:#eff6ff;border:1px solid #bfdbfe;font-size:13px;color:#1e3a8a;"><strong>Visit note:</strong> ${escHtml(b.repNote)}</div>` : ""}

            <table style="width:100%;border-collapse:collapse;margin-bottom:14px;font-size:13px;background:#fafafa;border:1px solid #f4f4f5;border-radius:8px;">
              <tr>
                <td style="padding:8px 12px;width:140px;color:#71717a;font-weight:600;vertical-align:top;">Address</td>
                <td style="padding:8px 12px;color:#18181b;">
                  ${escHtml(b.verifiedAddress || "Not on file")}
                  ${b.googleMapsUrl ? ` &nbsp;<a href="${escHtml(b.googleMapsUrl)}" style="color:#2563eb;font-weight:600;">Open in Google Maps →</a>` : ""}
                </td>
              </tr>
              <tr>
                <td style="padding:8px 12px;color:#71717a;font-weight:600;vertical-align:top;border-top:1px solid #f4f4f5;">Hours of operation</td>
                <td style="padding:8px 12px;color:#18181b;border-top:1px solid #f4f4f5;">${escHtml(b.hoursOfOperation)}</td>
              </tr>
              ${b.officePhone ? `<tr><td style="padding:8px 12px;color:#71717a;font-weight:600;vertical-align:top;border-top:1px solid #f4f4f5;">Office phone</td><td style="padding:8px 12px;color:#18181b;border-top:1px solid #f4f4f5;">${escHtml(b.officePhone)}</td></tr>` : ""}
              ${b.cms ? `<tr><td style="padding:8px 12px;color:#71717a;font-weight:600;vertical-align:top;border-top:1px solid #f4f4f5;">Case software</td><td style="padding:8px 12px;color:#18181b;border-top:1px solid #f4f4f5;">${escHtml(b.cms)}</td></tr>` : ""}
              ${b.arrivalAndParkingNotes ? `<tr><td style="padding:8px 12px;color:#71717a;font-weight:600;vertical-align:top;border-top:1px solid #f4f4f5;">Arrival / parking</td><td style="padding:8px 12px;color:#18181b;border-top:1px solid #f4f4f5;">${escHtml(b.arrivalAndParkingNotes)}</td></tr>` : ""}
            </table>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Who the firm is</div>
              <p style="margin:5px 0 0;font-size:13px;color:#27272a;line-height:1.55;">${escHtml(b.firmDescription)}</p>
              ${(b.practiceFocus || b.firmSizeSummary) ? `<p style="margin:4px 0 0;font-size:12px;color:#52525b;">${[b.practiceFocus ? `<strong>Practice:</strong> ${escHtml(b.practiceFocus)}` : null, b.firmSizeSummary ? `<strong>Size:</strong> ${escHtml(b.firmSizeSummary)}` : null].filter(Boolean).join(" &nbsp;·&nbsp; ")}</p>` : ""}
            </div>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Previous context &amp; account history</div>
              <p style="margin:5px 0 0;font-size:13px;color:#27272a;line-height:1.55;">${escHtml(b.previousContextSummary)}</p>
              ${meetingsHtml}
              ${notesHtml}
            </div>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Who is on the Silent Witness account (HubSpot)</div>
              ${renderPeopleListHtml(b.accountContacts, "No HubSpot contacts currently linked to this firm.")}
            </div>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Firm owners &amp; managing partners</div>
              ${renderPeopleListHtml(b.firmOwnersAndPartners, "Not listed publicly or in HubSpot — confirm managing partner at front desk.")}
            </div>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Lead Case Manager &amp; Operations Lead</div>
              ${renderPeopleListHtml(b.leadCaseManagerAndOps, "Not listed publicly or in HubSpot — ask reception for the Lead Case Manager or Office Manager.")}
            </div>

            <div style="margin-bottom:14px;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#52525b;">Other staff at the firm</div>
              ${renderPeopleListHtml(b.otherStaff, "No additional staff listed publicly.")}
            </div>

            <div style="margin-bottom:14px;padding:12px 14px;border-radius:8px;background:#f0fdf4;border:1px solid #bbf7d0;">
              <div style="font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;color:#166534;">Recommended visit talking points</div>
              ${pointsHtml}
            </div>

            <div style="padding-top:10px;border-top:1px solid #f4f4f5;font-size:12px;">
              <a href="${escHtml(b.dashboardUrl)}" style="color:#2563eb;font-weight:600;text-decoration:none;">Open in GTM Dashboard →</a>
              &nbsp;&nbsp;·&nbsp;&nbsp;
              <a href="${escHtml(b.hubspotUrl)}" style="color:#2563eb;font-weight:600;text-decoration:none;">Open in HubSpot →</a>
            </div>
          </div>
        </div>`;
    })
    .join("");

  const html = `<!doctype html>
<html>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Inter,Roboto,sans-serif;color:#18181b;">
  <div style="max-width:720px;margin:0 auto;padding:24px 16px;">
    <div style="background:#ffffff;border:1px solid #e4e4e7;border-radius:14px;padding:20px 22px;">
      <div style="font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;color:#2563eb;">Silent Witness · Field Visit Dossier</div>
      <h1 style="margin:6px 0 4px;font-size:22px;line-height:1.25;color:#09090b;">${escHtml(dateLabel)}</h1>
      <p style="margin:0;font-size:13px;color:#52525b;">
        ${count} scheduled firm stop${count === 1 ? "" : "s"}${args.scheduledByName ? ` · Scheduled by ${escHtml(args.scheduledByName)}` : ""}
      </p>
      ${args.generalNotes ? `<div style="margin-top:12px;padding:10px 12px;border-radius:8px;background:#fafafa;border:1px solid #e4e4e7;font-size:13px;color:#27272a;"><strong>Trip notes:</strong> ${escHtml(args.generalNotes)}</div>` : ""}
      ${routeUrl && count > 1 ? `<div style="margin-top:14px;"><a href="${escHtml(routeUrl)}" style="display:inline-block;background:#2563eb;color:#ffffff;font-size:13px;font-weight:600;text-decoration:none;padding:9px 15px;border-radius:8px;">Open Full ${count}-Stop Route in Google Maps →</a></div>` : ""}

      <table style="width:100%;border-collapse:collapse;margin-top:18px;font-size:13px;">
        <thead>
          <tr style="background:#fafafa;text-align:left;">
            <th style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:11px;text-transform:uppercase;color:#71717a;">Time</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:11px;text-transform:uppercase;color:#71717a;">Firm</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:11px;text-transform:uppercase;color:#71717a;">Address &amp; Hours</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e4e4e7;font-size:11px;text-transform:uppercase;color:#71717a;">Ask for</th>
          </tr>
        </thead>
        <tbody>
          ${summaryRowsHtml}
        </tbody>
      </table>
    </div>

    ${cardsHtml}

    <p style="margin:20px 0 0;text-align:center;font-size:11px;color:#71717a;">
      Generated live from HubSpot, Read.ai, Stripe, Quo &amp; web research by Silent Witness GTM Dashboard.
    </p>
  </div>
</body>
</html>`;

  const text = [
    `SILENT WITNESS FIELD VISIT BRIEF — ${dateLabel}`,
    `${count} stop(s)${args.generalNotes ? ` | Notes: ${args.generalNotes}` : ""}`,
    routeUrl && count > 1 ? `Full Google Maps Route: ${routeUrl}` : null,
    "",
    ...args.briefs.flatMap((b, idx) => [
      `============================================================`,
      `STOP ${idx + 1}: ${b.stopTime} — ${b.firmName}`,
      `Plan: ${b.planSummary} | Cases: ${b.casesSummary}${b.renewalSummary ? ` | ${b.renewalSummary}` : ""}`,
      b.repNote ? `Visit Note: ${b.repNote}` : null,
      `Address: ${b.verifiedAddress || "Not on file"}${b.googleMapsUrl ? ` (${b.googleMapsUrl})` : ""}`,
      `Hours: ${b.hoursOfOperation}`,
      b.officePhone ? `Phone: ${b.officePhone}` : null,
      `Who They Are: ${b.firmDescription}`,
      `Previous Context: ${b.previousContextSummary}`,
      `Account Contacts:\n${renderPeopleListText(b.accountContacts, "None on file")}`,
      `Owners & Partners:\n${renderPeopleListText(b.firmOwnersAndPartners, "Not listed")}`,
      `Lead Case Manager / Ops:\n${renderPeopleListText(b.leadCaseManagerAndOps, "Not listed")}`,
      `Other Staff:\n${renderPeopleListText(b.otherStaff, "None listed")}`,
      `Talking Points:\n${b.visitTalkingPoints.map((pt) => `  - ${pt}`).join("\n")}`,
      `Dashboard: ${b.dashboardUrl}`,
      `HubSpot: ${b.hubspotUrl}`,
      "",
    ]),
  ].filter((x) => x !== null).join("\n");

  return { subject, html, text, routeUrl };
}

/** Send the rendered briefing email through Resend. */
export async function sendFieldVisitEmail(args: {
  to: string;
  cc?: string[];
  subject: string;
  html: string;
  text: string;
}): Promise<{ ok: true; emailId: string } | { ok: false; error: string }> {
  const apiKey = env.resendApiKey();
  if (!apiKey) {
    return { ok: false, error: "RESEND_API_KEY is not configured in this environment." };
  }
  const payload: Record<string, unknown> = {
    from: DEFAULT_FROM,
    to: [args.to],
    subject: args.subject,
    html: args.html,
    text: args.text,
  };
  const cleanCc = (args.cc ?? []).map((e) => e.trim()).filter((e) => e && e.toLowerCase() !== args.to.toLowerCase());
  if (cleanCc.length) payload.cc = cleanCc;

  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  const body = (await res.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!res.ok || !body.id) {
    return { ok: false, error: body.message || body.name || `Resend returned ${res.status}` };
  }
  return { ok: true, emailId: body.id };
}

/** Best-effort: log a HubSpot task on each scheduled company so the visit is tracked in CRM. */
export async function logFieldVisitHubSpotTasks(args: {
  visitDate: string;
  ownerId?: string | null;
  briefs: FieldVisitBrief[];
}): Promise<number> {
  let created = 0;
  for (const b of args.briefs) {
    try {
      const dueMs = Date.parse(`${args.visitDate}T17:00:00Z`);
      const props: Record<string, string> = {
        hs_timestamp: String(Number.isFinite(dueMs) ? dueMs : Date.now()),
        hs_task_subject: `Field visit (${b.stopTime}) — ${b.firmName}`,
        hs_task_body: [
          `Scheduled in-person drop-in on ${args.visitDate} at ${b.stopTime}.`,
          b.repNote ? `Notes: ${b.repNote}` : null,
          b.verifiedAddress ? `Address: ${b.verifiedAddress}` : null,
          `Hours: ${b.hoursOfOperation}`,
        ].filter(Boolean).join("\n"),
        hs_task_status: "NOT_STARTED",
        hs_task_priority: "MEDIUM",
        hs_task_type: "TODO",
      };
      if (args.ownerId) props.hubspot_owner_id = args.ownerId;
      const r = await hsCreateObject("tasks", props, [
        { toId: b.companyId, associationTypeId: ASSOC.taskToCompany },
      ]);
      if (r.ok) created += 1;
    } catch {
      // non-fatal
    }
  }
  return created;
}

/** Run field-visit briefs in bounded concurrency (3 at a time) so multi-firm clusters stay fast. */
export async function buildFieldVisitBriefs(
  stops: ScheduledVisitStopInput[],
  visitDate: string,
  generalNotes?: string,
): Promise<FieldVisitBrief[]> {
  const results: FieldVisitBrief[] = new Array(stops.length);
  const concurrency = 3;
  let cursor = 0;
  const worker = async () => {
    while (cursor < stops.length) {
      const idx = cursor++;
      results[idx] = await buildFieldVisitBrief(stops[idx], visitDate, generalNotes);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, stops.length) }, () => worker()));
  return results;
}
