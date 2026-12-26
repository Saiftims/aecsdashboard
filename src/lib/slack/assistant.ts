/** Interactive, fully agentic Slack assistant for Silent Witness sales & CS reps.
 *
 * Runs an autonomous multi-turn Claude (`claude-sonnet-5-5`) tool-calling loop
 * over ALL live Silent Witness data + live web search (`web_search_20250305`):
 *   - HubSpot CRM (companies, contacts, deals, open/overdue tasks, notes, LIVE emails)
 *   - Read.ai call recordings (summaries, transcripts, objections, key questions, next steps)
 *   - Quo calls & SMS threads
 *   - Customer behavior (Stripe plans/renewals/allowances, submitted cases, signups, old vs new UI)
 *   - Calendly + HubSpot daily call prep on demand
 *   - Live web research on any prospect firm, attorney, or topic
 *
 * Strictly READ-ONLY: zero CRM/DB writes or deletes can ever be triggered. */
import { CS_STAGE_LABELS } from "@/lib/hubspot/stages";
import { env } from "@/lib/env";
import { hsAssociationsBatch, hsRequest, type HsObject } from "@/lib/hubspot/client";
import { normEmail, normPhone } from "@/lib/reconcile-contacts";
import { selectAll, supabaseService } from "@/lib/supabase/server";
import { runCallPrep } from "@/lib/sync/call-prep";
import { collectMissedOpportunities } from "@/lib/sync/missed-opportunities";
import { pacificDateParts } from "@/lib/call-prep";
import { extractCaseManagersFromContacts, inferFirmSizeBand } from "@/lib/firm-intel";
import {
  activityReport,
  execOverview,
  monthlyRevenueBreakdown,
  retentionReport,
} from "@/lib/queries";
import { unitEconomicsSnapshot } from "@/lib/unit-economics";
import { observedRetention, observedSurvival } from "@/lib/observed-churn";
import { subscribersReport } from "@/lib/subscribers";
import { financeSummary } from "@/lib/finance";
import { marketingReport, type MarketingRange } from "@/lib/marketing";
import { speedToLeadReport } from "@/lib/speed-to-lead";
import { demosPerLeadReport } from "@/lib/demos-per-lead";
import { leadsReport } from "@/lib/leads";
import { systemHealth } from "@/lib/system-health";
import { loadSettings, monthlyTargetsFor } from "@/lib/settings";
import { csPortfolio } from "@/lib/cs-portfolio";
import { formatPageContextForPrompt, type WebPageContext } from "@/lib/chat-context";
import { loadWeeklyDemosAndPulse } from "@/lib/meet-briefing";
import { buildRelayLatestUrl } from "@/lib/meet-agent";

function monthKeyFromIndex(idx: number): string {
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, "0")}`;
}

const DASHBOARD_BASE = "https://gtm-dashboard-fawn.vercel.app";
const MAX_TOOL_ROUNDS = 8;

export interface AssistantMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AssistantInput {
  question: string;
  history?: AssistantMessage[];
  askerName?: string | null;
  askerEmail?: string | null;
  channel?: "slack" | "web" | "voice";
  pageContext?: WebPageContext | null;
  videoRoom?: string | null;
}

export interface AssistantResult {
  reply: string;
  toolsUsed: string[];
  rounds: number;
}

/** Strip leading `<@U12345>` Slack bot mentions from an incoming message. */
export function stripBotMentions(text: string): string {
  return text.replace(/<@[A-Z0-9]+>/g, "").replace(/\s+/g, " ").trim();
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

// ---------------------------------------------------------------------------
// Tool definitions exposed to Claude
// ---------------------------------------------------------------------------
const TOOLS = [
  { type: "web_search_20250305", name: "web_search", max_uses: 5 },
  {
    name: "get_gtm_dashboard",
    description: "AUTHORITATIVE source for ALL Silent Witness GTM Dashboard numbers — uses the EXACT same calculation engine as https://gtm-dashboard-fawn.vercel.app. ALWAYS call this tool (NEVER sum raw subscriptions/cases yourself) for revenue MTD or any month, subscription vs transactional split, live MRR/ARR, monthly MQLs/demos/new firms/cases vs Option B & stretch targets, Blended CAC / Channel CAC / LTV / Payback / logo retention, AE/CS activity & speed-to-lead & demos-per-lead, Meta ad performance, executive Mercury cash/burn/runway/expenses, or dashboard system health.",
    input_schema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: [
            "weekly_demos_and_pulse",
            "revenue",
            "executive_summary",
            "unit_economics",
            "activity_and_funnel",
            "marketing",
            "finance",
            "system_health",
          ],
          description: "Which GTM Dashboard section to read: 'weekly_demos_and_pulse' (FAST Supabase-only: exact demos run, demos booked, no-shows, upcoming demos, and cases for THIS WEEK, last 7d, MTD, and last month — ALWAYS use this first for weekly/MTD demo or case counts!), 'revenue' (MTD & monthly Stripe gross + modelled revenue, sub vs trans, live MRR/ARR, per-firm breakdown), 'executive_summary' (all KPIs, monthly funnel & targets), 'unit_economics' (Blended CAC, Channel CAC, LTV, payback, cohorts, retention), 'activity_and_funnel' (7d rep touches, speed-to-lead, demos/qualified lead, 7d leads), 'marketing' (Meta ads spend/leads/CPL across both accounts), 'finance' (executives only: Mercury cash, normalized burn, runway, income statement & payee drills), 'system_health' (sync feeds, freshness, data traps, Meta token expiry).",
        },
        month: {
          type: "string",
          description: "Optional YYYY-MM month (e.g. '2026-12') for per-firm revenue breakdown, marketing month range, or finance expense drill.",
        },
        range: {
          type: "string",
          description: "Optional marketing window: '7d', '14d', '30d', '90d', 'all', or 'YYYY-MM' (default '30d').",
        },
        category: {
          type: "string",
          description: "Optional expense category substring when view='finance' to drill into payee-by-payee payments for a month (e.g. 'Contractors', 'Payroll', 'Chase card').",
        },
      },
      required: ["view"],
    },
  },
  {
    name: "search_crm",
    description: "Search HubSpot companies (firms), contacts, and deals by firm name, person name, email, domain, phone, stage, or rep name. Start here when a rep asks about a specific firm, prospect, customer, or person.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Firm name, contact name, email, domain, phone, or keyword (e.g. 'Pius Joseph', 'Avrek', 'filevine', 'gmail')." },
        limit: { type: "number", description: "Max matches per object type (default 10, max 25)." },
      },
      required: ["query"],
    },
  },
  {
    name: "get_firm_dossier",
    description: "Fetch the complete 360-degree dossier for one firm (by HubSpot company_id) or contact (by email or contact_id): HubSpot company profile (CMS, intake setup, volume, segment), deals, contacts, Stripe subscription & renewal, submitted cases, Read.ai calls (summaries, objections, key questions, next steps), LIVE HubSpot email exchanges, Quo calls & SMS messages, Meta ad/form answers, open tasks, and HubSpot/Dashboard links.",
    input_schema: {
      type: "object",
      properties: {
        company_id: { type: "string", description: "HubSpot company ID (preferred if known from search_crm)." },
        contact_id: { type: "string", description: "HubSpot contact ID if company_id is unknown." },
        email: { type: "string", description: "Contact email address if IDs are unknown." },
      },
    },
  },
  {
    name: "search_calls_and_questions",
    description: "Search across all Read.ai call recordings (summaries, transcripts, customer key questions, price objections, action items, next steps), Quo SMS threads, and HubSpot notes. Use this to answer questions like 'what objections came up this month?', 'what do customers ask about Filevine?', 'what did X say about pricing?', or 'show recent calls mentioning expert sign-off'.",
    input_schema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Topic, keyword, firm name, CMS, or objection phrase (or empty string to list most recent recorded calls)." },
        days_back: { type: "number", description: "Lookback window in days (default 60, max 365)." },
        limit: { type: "number", description: "Max results per source (default 12, max 25)." },
      },
    },
  },
  {
    name: "get_customer_behavior",
    description: "Query live customer product usage and billing behavior: active Stripe subscribers (plan, renewal date, cases submitted in last 30d & lifetime), at-risk/quiet customers, recent submitted cases, recent app signups, or old-vs-new UI & port-review status.",
    input_schema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["subscribers", "recent_cases", "recent_signups", "at_risk", "ui_migration"],
          description: "Which customer behavior view to pull.",
        },
        days_back: { type: "number", description: "Window in days for recent_cases / recent_signups (default 30)." },
        limit: { type: "number", description: "Max rows to return (default 25, max 60)." },
      },
      required: ["view"],
    },
  },
  {
    name: "get_pipeline_and_tasks",
    description: "Query HubSpot sales pipeline: upcoming demos, recent demo no-shows to chase, open/overdue follow-up tasks, or deals in a specific stage or owned by a rep.",
    input_schema: {
      type: "object",
      properties: {
        view: {
          type: "string",
          enum: ["upcoming_demos", "demo_noshows", "open_tasks", "deals_by_stage"],
          description: "Which pipeline slice to inspect.",
        },
        owner_name_or_email: { type: "string", description: "Optional filter by rep name or email (e.g. 'Chris', 'Alex', 'Nick')." },
        stage: { type: "string", description: "Optional stage label substring when view='deals_by_stage' (e.g. 'Demo Scheduled', 'MQL', 'Attempting Contact', 'Closed Won')." },
        limit: { type: "number", description: "Max rows (default 25, max 50)." },
      },
      required: ["view"],
    },
  },
  {
    name: "get_daily_call_prep",
    description: "Run the live daily call-prep schedule lookup (Calendly bookings + HubSpot meetings) for today or a specific Pacific date YYYY-MM-DD, returning full briefings for scheduled calls plus missed opportunities.",
    input_schema: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional YYYY-MM-DD in America/Los_Angeles (defaults to today)." },
      },
    },
  },
  {
    name: "get_cs_portfolio",
    description: "AUTHORITATIVE Customer Success portfolio query matching the /cs tab (exact same health scores 0-100 & factors, onboarding %, billing cycle usage vs allowance, multi-user adoption, share of wallet, renewals, past-due/cancel flags, expansion potential, and Today's priorities). Use this for any Customer Success portfolio question (e.g. accounts at risk, renewing soon with unused cases, quiet 30+ days, expansion candidates, by CMS/territory/owner/plan).",
    input_schema: {
      type: "object",
      properties: {
        health_bucket: {
          type: "string",
          enum: ["all", "healthy", "attention", "insufficient", "risk", "paused", "churned"],
          description: "Optional health bucket filter ('attention' covers Needs attention; 'risk' = At risk; 'paused' = Stripe subscription paused; 'churned' = canceled/removed sub or transactional 90d+ inactive).",
        },
        renewal_within_days: {
          type: "number",
          description: "Optional filter for accounts renewing within N days (e.g. 7, 14, 30).",
        },
        inactive_min_days: {
          type: "number",
          description: "Optional filter for active/paying accounts with no case submitted in at least N days (e.g. 30).",
        },
        expansion_only: {
          type: "boolean",
          description: "When true, return only accounts flagged with expansion potential.",
        },
        past_due_or_cancel_only: {
          type: "boolean",
          description: "When true, return only accounts with past-due Stripe payments or pending cancellation.",
        },
        cms: { type: "string", description: "Optional CMS filter substring (e.g. 'Filevine', 'Litify', 'Clio')." },
        territory: { type: "string", description: "Optional 2-letter US state code filter (e.g. 'CA', 'TX', 'FL')." },
        owner: { type: "string", description: "Optional owner name substring (e.g. 'Chris', 'Alex')." },
        sort_by: {
          type: "string",
          enum: ["priority", "health_asc", "renewal", "mrr_desc", "inactive_desc"],
          description: "Sort order (default 'priority').",
        },
        limit: { type: "number", description: "Max accounts to return (default 20, max 40)." },
      },
    },
  },
  {
    name: "get_missed_opportunities",
    description: "Scan live HubSpot emails, Quo calls & SMS, HubSpot deals/tasks, and Read.ai call notes to identify missed opportunities: (1) unanswered prospect emails & texts, (2) demo no-shows not yet rebooked/chased, (3) active leads & post-demo deals gone cold, and (4) prospects needing attention (un-superseded overdue tasks or Read.ai promised next steps with no follow-up).",
    input_schema: {
      type: "object",
      properties: {
        owner_name_or_email: { type: "string", description: "Optional rep name or email filter (e.g. 'Alex', 'Chris', 'Nick')." },
        category: {
          type: "string",
          enum: ["all", "unanswered_email", "no_show_unfollowed", "cold_lead", "needs_attention"],
          description: "Optional category filter (defaults to 'all').",
        },
        limit: { type: "number", description: "Max items to return (default 20, max 40)." },
      },
    },
  },
] as const;

// ---------------------------------------------------------------------------
// Tool executors (strictly read-only)
// ---------------------------------------------------------------------------
interface CoRow {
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
  risk_flags: string[] | null;
  properties: Record<string, string | null> | null;
}

interface CtRow {
  hubspot_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
  company_hubspot_id: string | null;
  owner_id: string | null;
  properties: Record<string, string | null> | null;
}

interface DealRow {
  hubspot_id: string;
  name: string | null;
  stage: string | null;
  stage_label: string | null;
  owner_id: string | null;
  amount: number | null;
  company_hubspot_id: string | null;
  primary_contact_id: string | null;
  hs_created_at: string | null;
  hs_updated_at: string | null;
  properties: Record<string, string | null> | null;
}

interface OwnerRow {
  owner_id: string;
  email: string | null;
  first_name: string | null;
  last_name: string | null;
}

function ownerLabel(o: OwnerRow | undefined): string | null {
  if (!o) return null;
  return [o.first_name, o.last_name].filter(Boolean).join(" ").trim() || o.email || null;
}

async function execSearchCrm(input: { query?: string; limit?: number }) {
  const q = String(input.query ?? "").trim().toLowerCase();
  const limit = Math.min(Math.max(Number(input.limit) || 10, 1), 25);
  if (!q) return { error: "Provide a non-empty search query." };
  const digits = q.replace(/\D/g, "");

  const [companies, contacts, deals, owners] = await Promise.all([
    selectAll<CoRow>("companies", "hubspot_id, name, domain, firm_segment, signed_up_at, cases_lifetime, cases_30d, health_category, properties", "hubspot_id"),
    selectAll<CtRow>("contacts", "hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, properties", "hubspot_id"),
    selectAll<DealRow>("deals", "hubspot_id, name, stage_label, owner_id, company_hubspot_id, primary_contact_id, hs_updated_at, properties", "hubspot_id"),
    selectAll<OwnerRow>("crm_owners", "owner_id, email, first_name, last_name", "owner_id"),
  ]);
  const ownerMap = new Map(owners.map((o) => [o.owner_id, ownerLabel(o)]));

  const tokens = q.split(/\s+/).filter(Boolean);
  const matchesAll = (hay: string) => tokens.every((t) => hay.includes(t));

  const matchedCos = companies
    .filter((c) => {
      const hay = `${c.name ?? ""} ${c.domain ?? ""} ${c.properties?.sw_case_management_system ?? ""} ${c.hubspot_id}`.toLowerCase();
      return matchesAll(hay);
    })
    .slice(0, limit)
    .map((c) => ({
      company_id: c.hubspot_id,
      name: c.name,
      domain: c.domain,
      segment: c.firm_segment,
      cms: c.properties?.sw_case_management_system ?? null,
      cases_lifetime: c.cases_lifetime ?? 0,
      cases_30d: c.cases_30d ?? 0,
      signed_up_at: c.signed_up_at?.slice(0, 10) ?? null,
      health: c.health_category,
      dashboard_url: `${DASHBOARD_BASE}/firms/${c.hubspot_id}`,
    }));

  const matchedCts = contacts
    .filter((c) => {
      const hay = `${c.first_name ?? ""} ${c.last_name ?? ""} ${c.email ?? ""} ${c.properties?.hs_additional_emails ?? ""} ${c.properties?.company ?? ""} ${c.hubspot_id}`.toLowerCase();
      if (matchesAll(hay)) return true;
      if (digits.length >= 7) {
        const ph = `${c.properties?.phone ?? ""} ${c.properties?.mobilephone ?? ""}`.replace(/\D/g, "");
        return ph.includes(digits);
      }
      return false;
    })
    .slice(0, limit)
    .map((c) => ({
      contact_id: c.hubspot_id,
      name: [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || null,
      email: c.email,
      phone: c.properties?.phone ?? c.properties?.mobilephone ?? null,
      company_id: c.company_hubspot_id,
      owner: c.owner_id ? ownerMap.get(c.owner_id) ?? c.owner_id : null,
    }));

  const matchedDeals = deals
    .filter((d) => {
      const hay = `${d.name ?? ""} ${d.stage_label ?? ""} ${d.properties?.sw_meta_ad ?? ""} ${d.hubspot_id}`.toLowerCase();
      return matchesAll(hay);
    })
    .sort((a, b) => (b.hs_updated_at ?? "").localeCompare(a.hs_updated_at ?? ""))
    .slice(0, limit)
    .map((d) => ({
      deal_id: d.hubspot_id,
      name: d.name,
      stage: d.stage_label,
      owner: d.owner_id ? ownerMap.get(d.owner_id) ?? d.owner_id : null,
      company_id: d.company_hubspot_id,
      demo_date: d.properties?.sw_demo_date?.slice(0, 10) ?? null,
      demo_outcome: d.properties?.sw_demo_outcome ?? null,
      meta_ad: d.properties?.sw_meta_ad ?? null,
    }));

  return { companies: matchedCos, contacts: matchedCts, deals: matchedDeals };
}

async function execGetFirmDossier(input: { company_id?: string; contact_id?: string; email?: string }) {
  const sb = supabaseService();
  let companyId = (input.company_id ?? "").trim() || null;
  let contactId = (input.contact_id ?? "").trim() || null;
  const emailIn = normEmail(input.email);

  if (!companyId && (contactId || emailIn)) {
    const q = contactId
      ? sb.from("contacts").select("hubspot_id, company_hubspot_id, email").eq("hubspot_id", contactId).maybeSingle()
      : sb.from("contacts").select("hubspot_id, company_hubspot_id, email").ilike("email", emailIn).maybeSingle();
    const { data: ct } = await q;
    if (ct) {
      contactId = ct.hubspot_id as string;
      companyId = (ct.company_hubspot_id as string | null) ?? null;
    }
  }

  if (!companyId && !contactId) {
    return { error: "Could not resolve a company or contact. Try search_crm first to get a company_id or contact_id." };
  }

  const [coRes, ctRes, dealsRes, owners] = await Promise.all([
    companyId
      ? sb.from("companies").select("hubspot_id, name, domain, firm_segment, signed_up_at, first_case_at, last_case_at, cases_lifetime, cases_30d, health_category, risk_flags, properties").eq("hubspot_id", companyId).maybeSingle()
      : Promise.resolve({ data: null }),
    companyId
      ? sb.from("contacts").select("hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, properties").eq("company_hubspot_id", companyId).limit(30)
      : sb.from("contacts").select("hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, properties").eq("hubspot_id", contactId!).limit(1),
    companyId
      ? sb.from("deals").select("hubspot_id, name, stage_label, owner_id, amount, company_hubspot_id, primary_contact_id, hs_created_at, hs_updated_at, properties").eq("company_hubspot_id", companyId).order("hs_updated_at", { ascending: false }).limit(15)
      : sb.from("deals").select("hubspot_id, name, stage_label, owner_id, amount, company_hubspot_id, primary_contact_id, hs_created_at, hs_updated_at, properties").eq("primary_contact_id", contactId!).order("hs_updated_at", { ascending: false }).limit(15),
    selectAll<OwnerRow>("crm_owners", "owner_id, email, first_name, last_name", "owner_id"),
  ]);

  const ownerMap = new Map(owners.map((o) => [o.owner_id, ownerLabel(o)]));
  const company = coRes.data as CoRow | null;
  const contacts = (ctRes.data ?? []) as CtRow[];
  const deals = (dealsRes.data ?? []) as DealRow[];
  const contactIds = contacts.map((c) => c.hubspot_id);
  const dealIds = deals.map((d) => d.hubspot_id);
  const emails = [...new Set([...contacts.map((c) => normEmail(c.email)), emailIn].filter(Boolean))];
  const phones = [...new Set(contacts.flatMap((c) => [normPhone(c.properties?.phone), normPhone(c.properties?.mobilephone)]).filter(Boolean))];
  const e164Phones = phones.map((p) => (p.startsWith("+") ? p : `+${p}`));

  const actOr = [
    companyId ? `company_hubspot_id.eq.${companyId}` : null,
    contactIds.length ? `contact_hubspot_id.in.(${contactIds.join(",")})` : null,
    dealIds.length ? `deal_hubspot_id.in.(${dealIds.join(",")})` : null,
  ].filter(Boolean);

  const [actsRes, readaiRes, subsRes, casesRes, quoCallsRes, quoMsgsRes, metaRes, hsEmailIds] = await Promise.all([
    actOr.length
      ? sb.from("activities").select("kind, subject, body, outcome, activity_type, owner_id, occurred_at, due_at, completed").or(actOr.join(",")).order("occurred_at", { ascending: false }).limit(80)
      : Promise.resolve({ data: [] }),
    sb.from("readai_meetings").select("session_id, title, started_at, report_url, status, participants, extracted, raw, hubspot_company_id, hubspot_deal_id, hubspot_contact_ids").neq("status", "skipped").order("started_at", { ascending: false }).limit(250),
    companyId
      ? sb.from("stripe_subscriptions").select("plan_name, status, billed_cents, amount_cents, current_period_end, cancel_at_period_end").eq("company_hubspot_id", companyId)
      : Promise.resolve({ data: [] }),
    companyId
      ? sb.from("cases").select("case_id, case_name, submitted_date, case_status, source").eq("company_hubspot_id", companyId).order("submitted_date", { ascending: false }).limit(20)
      : Promise.resolve({ data: [] }),
    e164Phones.length
      ? sb.from("quo_calls").select("direction, status, duration_sec, participant, created_at").in("participant", e164Phones).order("created_at", { ascending: false }).limit(15)
      : Promise.resolve({ data: [] }),
    e164Phones.length
      ? sb.from("quo_messages").select("direction, body, participant, created_at").in("participant", e164Phones).order("created_at", { ascending: false }).limit(20)
      : Promise.resolve({ data: [] }),
    emails.length
      ? sb.from("meta_leads").select("email, ad_name, campaign_name, answers, created_time").in("email", emails).order("created_time", { ascending: false }).limit(10)
      : Promise.resolve({ data: [] }),
    (async () => {
      const ids = new Set<string>();
      const [a, b, c] = await Promise.all([
        contactIds.length ? hsAssociationsBatch("contacts", "emails", contactIds.slice(0, 15)) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
        dealIds.length ? hsAssociationsBatch("deals", "emails", dealIds.slice(0, 10)) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
        companyId ? hsAssociationsBatch("companies", "emails", [companyId]) : Promise.resolve({ ok: true, map: new Map<string, string[]>() }),
      ]);
      for (const m of [a.map, b.map, c.map]) for (const arr of m.values()) for (const id of arr.slice(-10)) ids.add(id);
      return [...ids].slice(0, 15);
    })(),
  ]);

  // Batch read live HubSpot emails for this firm
  let recentEmails: { date: string; direction: string; subject: string | null; snippet: string }[] = [];
  if (hsEmailIds.length) {
    try {
      const r = await hsRequest<{ results?: HsObject[] }>("POST", "/crm/v3/objects/emails/batch/read", {
        properties: ["hs_timestamp", "hs_email_subject", "hs_email_direction", "hs_email_text", "hs_email_html"],
        inputs: hsEmailIds.map((id) => ({ id })),
      });
      recentEmails = (r.results ?? [])
        .map((obj) => {
          const p = obj.properties ?? {};
          const ts = p.hs_timestamp ? (/^\d+$/.test(p.hs_timestamp) ? Number(p.hs_timestamp) : Date.parse(p.hs_timestamp)) : 0;
          const dir = (p.hs_email_direction ?? "").toUpperCase().includes("INCOMING") ? "inbound" : "outbound";
          const txt = (p.hs_email_text ?? "").trim() || stripHtml(p.hs_email_html);
          return {
            ts: Number.isFinite(ts) ? ts : 0,
            date: Number.isFinite(ts) && ts > 0 ? new Date(ts).toISOString().slice(0, 10) : "unknown",
            direction: dir,
            subject: (p.hs_email_subject ?? "").trim() || null,
            snippet: txt.replace(/\s+/g, " ").slice(0, 260),
          };
        })
        .sort((a, b) => b.ts - a.ts)
        .slice(0, 10)
        .map(({ date, direction, subject, snippet }) => ({ date, direction, subject, snippet }));
    } catch {
      recentEmails = [];
    }
  }

  const emailSet = new Set(emails);
  const cidSet = new Set(contactIds);
  const didSet = new Set(dealIds);
  type RawReadAi = {
    title: string | null; started_at: string | null; report_url: string | null;
    participants: { name?: string | null; email?: string | null }[] | null;
    extracted: Record<string, unknown> | null;
    raw: { summary?: string; action_items?: { text?: string }[]; key_questions?: { text?: string }[] } | null;
    hubspot_company_id: string | null; hubspot_deal_id: string | null; hubspot_contact_ids: string[] | null;
  };
  const readaiCalls = ((readaiRes.data ?? []) as RawReadAi[])
    .filter((r) =>
      (companyId && r.hubspot_company_id === companyId) ||
      (r.hubspot_deal_id && didSet.has(r.hubspot_deal_id)) ||
      (r.hubspot_contact_ids ?? []).some((id) => cidSet.has(id)) ||
      (r.participants ?? []).some((p) => emailSet.has(normEmail(p.email))),
    )
    .slice(0, 8)
    .map((r) => ({
      date: r.started_at?.slice(0, 10) ?? null,
      title: r.title,
      participants: (r.participants ?? [])
        .map((p) => [p.name, p.email ? `<${p.email}>` : null].filter(Boolean).join(" ").trim())
        .filter(Boolean)
        .slice(0, 10),
      summary: (r.extracted?.summary as string | undefined) ?? r.raw?.summary ?? null,
      price_concerns: (r.extracted?.price_concerns as string | undefined) ?? null,
      next_step: (r.extracted?.next_step as string | undefined) ?? null,
      plan_discussed: (r.extracted?.plan_discussed as string | undefined) ?? null,
      action_items: (r.raw?.action_items ?? []).map((a) => a.text).filter(Boolean).slice(0, 6),
      key_questions: (r.raw?.key_questions ?? []).map((q) => q.text).filter(Boolean).slice(0, 6),
      report_url: r.report_url,
    }));

  const acts = (actsRes.data ?? []) as { kind: string; subject: string | null; body: string | null; outcome: string | null; activity_type: string | null; owner_id?: string | null; occurred_at: string | null; due_at: string | null; completed: boolean | null }[];
  const openTasks = acts
    .filter((a) => a.kind === "task" && !a.completed)
    .slice(0, 10)
    .map((t) => ({
      due_at: t.due_at?.slice(0, 10) ?? null,
      owner: t.owner_id ? ownerMap.get(t.owner_id) ?? t.owner_id : null,
      subject: t.subject,
      body: stripHtml(t.body).slice(0, 260),
    }));
  const recentNotesAndTouches = acts
    .filter((a) => a.kind !== "task")
    .slice(0, 18)
    .map((a) => ({
      date: a.occurred_at?.slice(0, 10) ?? null,
      kind: a.activity_type || a.kind,
      owner: a.owner_id ? ownerMap.get(a.owner_id) ?? a.owner_id : null,
      outcome: a.outcome,
      subject: a.subject,
      body: stripHtml(a.body).slice(0, 450),
    }));

  const portalId = env.hubspotPortalId();
  const cp = company?.properties ?? {};
  const locParts = [cp.city, cp.state].map((s) => (s ?? "").trim()).filter(Boolean);
  const empNum = Number(cp.numberofemployees);
  const employees = Number.isFinite(empNum) && empNum > 0 ? Math.round(empNum) : null;
  const contactList = contacts.map((c) => ({
    contact_id: c.hubspot_id,
    name: [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || null,
    job_title: (c.properties?.jobtitle ?? "").trim() || null,
    contact_role: (c.properties?.sw_contact_role ?? "").trim() || null,
    email: c.email,
    phone: c.properties?.phone ?? c.properties?.mobilephone ?? null,
    owner: c.owner_id ? ownerMap.get(c.owner_id) ?? c.owner_id : null,
  }));
  const knownCaseManagers = extractCaseManagersFromContacts(
    contactList
      .filter((c) => c.name)
      .map((c) => ({ name: c.name!, title: c.job_title, role: c.contact_role, email: c.email })),
  );
  return {
    company: company
      ? {
        company_id: company.hubspot_id,
        name: company.name,
        domain: company.domain,
        location: locParts.length ? locParts.join(", ") : ((cp.address ?? "").trim() || null),
        employees,
        inferred_size_band: inferFirmSizeBand(employees, company.firm_segment ?? cp.sw_firm_segment),
        segment: company.firm_segment,
        known_case_managers: knownCaseManagers,
        cms: cp.sw_case_management_system ?? null,
        case_volume_tier: cp.sw_case_volume_tier ?? null,
        est_monthly_mva_cases: cp.sw_estimated_monthly_case_volume ?? null,
        intake_handled_by: cp.sw_intake_handled_by ?? null,
        intake_tools: cp.sw_intake_tools ?? null,
        intake_notes: cp.sw_intake_notes ?? null,
        signed_up_at: company.signed_up_at?.slice(0, 10) ?? null,
        first_case_at: company.first_case_at?.slice(0, 10) ?? null,
        last_case_at: company.last_case_at?.slice(0, 10) ?? null,
        cases_lifetime: company.cases_lifetime ?? 0,
        cases_30d: company.cases_30d ?? 0,
        health: company.health_category,
        risk_flags: company.risk_flags ?? [],
        hubspot_url: `https://app.hubspot.com/contacts/${portalId}/record/0-2/${company.hubspot_id}`,
        dashboard_url: `${DASHBOARD_BASE}/firms/${company.hubspot_id}`,
      }
      : null,
    contacts: contactList,
    deals: deals.map((d) => ({
      deal_id: d.hubspot_id,
      name: d.name,
      stage: d.stage_label,
      owner: d.owner_id ? ownerMap.get(d.owner_id) ?? d.owner_id : null,
      demo_date: d.properties?.sw_demo_date?.slice(0, 10) ?? null,
      demo_outcome: d.properties?.sw_demo_outcome ?? null,
      meta_ad: d.properties?.sw_meta_ad ?? null,
      hubspot_url: `https://app.hubspot.com/contacts/${portalId}/record/0-3/${d.hubspot_id}`,
    })),
    subscriptions: subsRes.data ?? [],
    recent_cases: (casesRes.data ?? []).slice(0, 10),
    readai_calls: readaiCalls,
    recent_emails: recentEmails,
    recent_notes_and_touches: recentNotesAndTouches,
    quo_calls: quoCallsRes.data ?? [],
    quo_sms: quoMsgsRes.data ?? [],
    meta_leads: metaRes.data ?? [],
    open_tasks: openTasks,
  };
}

async function execSearchCallsAndQuestions(input: { query?: string; days_back?: number; limit?: number }) {
  const sb = supabaseService();
  const q = String(input.query ?? "").trim().toLowerCase();
  const days = Math.min(Math.max(Number(input.days_back) || 60, 1), 365);
  const limit = Math.min(Math.max(Number(input.limit) || 12, 1), 25);
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();

  const [readaiRes, smsRes] = await Promise.all([
    sb.from("readai_meetings")
      .select("title, started_at, report_url, status, extracted, raw, hubspot_company_id")
      .neq("status", "skipped")
      .gte("started_at", sinceIso)
      .order("started_at", { ascending: false })
      .limit(200),
    q
      ? sb.from("quo_messages")
        .select("direction, body, participant, created_at")
        .gte("created_at", sinceIso)
        .ilike("body", `%${q}%`)
        .order("created_at", { ascending: false })
        .limit(limit)
      : Promise.resolve({ data: [] }),
  ]);

  const tokens = q.split(/\s+/).filter(Boolean);
  type RawMeeting = {
    title: string | null;
    started_at: string | null;
    report_url: string | null;
    extracted: Record<string, unknown> | null;
    raw: { summary?: string; action_items?: { text?: string }[]; key_questions?: { text?: string }[]; transcript?: { speaker_blocks?: { words?: string }[] } } | null;
    hubspot_company_id: string | null;
  };
  const matchedCalls = ((readaiRes.data ?? []) as RawMeeting[])
    .filter((m) => {
      if (!tokens.length) return true;
      const ex = m.extracted ?? {};
      const blob = [
        m.title,
        ex.firm_name,
        ex.summary,
        ex.price_concerns,
        ex.next_step,
        ex.case_management_system,
        ex.intake_notes,
        ex.intake_tools,
        m.raw?.summary,
        ...(m.raw?.key_questions ?? []).map((x) => x.text),
        ...(m.raw?.action_items ?? []).map((x) => x.text),
      ].filter(Boolean).join(" ").toLowerCase();
      if (tokens.every((t) => blob.includes(t))) return true;
      // Fallback: check transcript text when metadata didn't match
      const transcript = (m.raw?.transcript?.speaker_blocks ?? []).map((b) => b.words ?? "").join(" ").toLowerCase();
      return tokens.every((t) => transcript.includes(t));
    })
    .slice(0, limit)
    .map((m) => ({
      date: m.started_at?.slice(0, 10) ?? null,
      title: m.title,
      firm_name: (m.extracted?.firm_name as string | undefined) ?? null,
      company_id: m.hubspot_company_id,
      summary: (m.extracted?.summary as string | undefined) ?? m.raw?.summary ?? null,
      price_concerns: (m.extracted?.price_concerns as string | undefined) ?? null,
      cms: (m.extracted?.case_management_system as string | undefined) ?? null,
      next_step: (m.extracted?.next_step as string | undefined) ?? null,
      key_questions: (m.raw?.key_questions ?? []).map((x) => x.text).filter(Boolean).slice(0, 5),
      action_items: (m.raw?.action_items ?? []).map((x) => x.text).filter(Boolean).slice(0, 4),
      report_url: m.report_url,
    }));

  return { readai_calls: matchedCalls, matching_sms: smsRes.data ?? [] };
}

async function execGetCustomerBehavior(input: { view: string; days_back?: number; limit?: number }) {
  const sb = supabaseService();
  const days = Math.min(Math.max(Number(input.days_back) || 30, 1), 365);
  const limit = Math.min(Math.max(Number(input.limit) || 25, 1), 60);
  const sinceIso = new Date(Date.now() - days * 86_400_000).toISOString();

  if (input.view === "subscribers") {
    const { rows, syncedAt } = await subscribersReport();
    const sorted = [...rows].sort((a, b) => (a.daysToRenewal ?? 999) - (b.daysToRenewal ?? 999));
    return {
      synced_at: syncedAt,
      total_live_subscribers: rows.length,
      total_live_mrr_usd: Math.round(rows.reduce((s, r) => s + r.monthly, 0)),
      active_subscribers: sorted.slice(0, limit).map((r) => ({
        firm: r.firm,
        company_id: r.companyId,
        plan: r.plan,
        status: r.status,
        monthly_usd: Math.round(r.monthly),
        renews_at: r.periodEnd?.slice(0, 10) ?? null,
        days_to_renewal: r.daysToRenewal,
        cases_this_period: r.casesThisPeriod,
        included_cases: r.included,
        cases_left: r.left,
        cancel_at_period_end: r.cancelAtPeriodEnd,
        source: r.source,
        note: r.note,
      })),
    };
  }

  if (input.view === "recent_cases") {
    const [casesRes, cos] = await Promise.all([
      sb.from("cases").select("case_id, case_name, company_hubspot_id, submitted_date, source, case_status").gte("submitted_date", sinceIso).order("submitted_date", { ascending: false }).limit(limit),
      selectAll<CoRow>("companies", "hubspot_id, name", "hubspot_id"),
    ]);
    const coMap = new Map(cos.map((c) => [c.hubspot_id, c.name]));
    return {
      recent_cases: (casesRes.data ?? []).map((c: { case_id: string; case_name: string | null; company_hubspot_id: string | null; submitted_date: string | null; source: string | null; case_status: string | null }) => ({
        date: c.submitted_date?.slice(0, 10) ?? null,
        firm: c.company_hubspot_id ? coMap.get(c.company_hubspot_id) ?? c.company_hubspot_id : "(unmapped)",
        case_name: c.case_name,
        source: c.source,
        status: c.case_status,
      })),
    };
  }

  if (input.view === "recent_signups") {
    const { data } = await sb.from("companies")
      .select("hubspot_id, name, domain, signed_up_at, subscribed_at, cases_lifetime, cases_30d")
      .gte("signed_up_at", sinceIso)
      .order("signed_up_at", { ascending: false })
      .limit(limit);
    return { recent_signups: data ?? [] };
  }

  if (input.view === "at_risk") {
    const cos = await selectAll<CoRow>("companies", "hubspot_id, name, domain, firm_segment, signed_up_at, last_case_at, cases_lifetime, cases_30d, health_category, risk_flags", "hubspot_id");
    const risky = cos
      .filter((c) => (c.cases_lifetime ?? 0) > 0 || c.signed_up_at)
      .filter((c) => c.health_category === "red" || c.health_category === "yellow" || (c.risk_flags ?? []).length > 0)
      .sort((a, b) => (a.health_category === "red" ? 0 : 1) - (b.health_category === "red" ? 0 : 1))
      .slice(0, limit)
      .map((c) => ({
        firm: c.name,
        company_id: c.hubspot_id,
        segment: c.firm_segment,
        health: c.health_category,
        risk_flags: c.risk_flags ?? [],
        cases_30d: c.cases_30d ?? 0,
        cases_lifetime: c.cases_lifetime ?? 0,
        last_case_at: c.last_case_at?.slice(0, 10) ?? null,
      }));
    return { at_risk_firms: risky };
  }

  // ui_migration
  const [uiRes, portRes] = await Promise.all([
    sb.from("case_ui_usage").select("case_id, customer_last_ui, customer_last").order("customer_last", { ascending: false }).limit(limit),
    sb.from("case_port_reviews").select("case_id, reviewed_at, reviewer_email, overall_before, overall_after, warnings").order("reviewed_at", { ascending: false }).limit(limit),
  ]);
  return { recent_ui_usage: uiRes.data ?? [], recent_port_reviews: portRes.data ?? [] };
}

async function execGetPipelineAndTasks(input: { view: string; owner_name_or_email?: string; stage?: string; limit?: number }) {
  const sb = supabaseService();
  const limit = Math.min(Math.max(Number(input.limit) || 25, 1), 50);
  const ownerFilter = (input.owner_name_or_email ?? "").trim().toLowerCase();
  const owners = await selectAll<OwnerRow>("crm_owners", "owner_id, email, first_name, last_name", "owner_id");
  const ownerMap = new Map(owners.map((o) => [o.owner_id, ownerLabel(o)]));
  const matchingOwnerIds = ownerFilter
    ? new Set(owners.filter((o) => `${o.first_name ?? ""} ${o.last_name ?? ""} ${o.email ?? ""}`.toLowerCase().includes(ownerFilter)).map((o) => o.owner_id))
    : null;

  if (input.view === "open_tasks") {
    const { data } = await sb.from("activities")
      .select("hubspot_id, owner_id, subject, body, due_at, company_hubspot_id, deal_hubspot_id, contact_hubspot_id")
      .eq("kind", "task")
      .or("completed.is.null,completed.eq.false")
      .order("due_at", { ascending: true })
      .limit(200);
    const nowMs = Date.now();
    const tasks = ((data ?? []) as { owner_id: string | null; subject: string | null; body: string | null; due_at: string | null; company_hubspot_id: string | null; deal_hubspot_id: string | null }[])
      .filter((t) => !matchingOwnerIds || (t.owner_id && matchingOwnerIds.has(t.owner_id)))
      .slice(0, limit)
      .map((t) => ({
        due_at: t.due_at?.slice(0, 10) ?? null,
        overdue: Boolean(t.due_at && Date.parse(t.due_at) < nowMs),
        owner: t.owner_id ? ownerMap.get(t.owner_id) ?? t.owner_id : null,
        subject: t.subject,
        body: stripHtml(t.body).slice(0, 140) || null,
        company_id: t.company_hubspot_id,
        deal_id: t.deal_hubspot_id,
      }));
    return { open_tasks: tasks };
  }

  const deals = await selectAll<DealRow>("deals", "hubspot_id, name, stage, stage_label, owner_id, company_hubspot_id, hs_created_at, hs_updated_at, properties", "hubspot_id");
  const filtered = deals.filter((d) => !matchingOwnerIds || (d.owner_id && matchingOwnerIds.has(d.owner_id)));
  const todayIso = pacificDateParts(new Date()).day;

  if (input.view === "upcoming_demos") {
    const upcoming = filtered
      .filter((d) => (d.properties?.sw_demo_date ?? "").slice(0, 10) >= todayIso)
      .sort((a, b) => (a.properties?.sw_demo_date ?? "").localeCompare(b.properties?.sw_demo_date ?? ""))
      .slice(0, limit)
      .map((d) => ({
        demo_date: d.properties?.sw_demo_date?.slice(0, 16) ?? null,
        deal_id: d.hubspot_id,
        name: d.name,
        stage: d.stage_label,
        owner: d.owner_id ? ownerMap.get(d.owner_id) ?? d.owner_id : null,
        company_id: d.company_hubspot_id,
      }));
    return { upcoming_demos: upcoming };
  }

  if (input.view === "demo_noshows") {
    const noshows = filtered
      .filter((d) => (d.properties?.sw_demo_outcome ?? "").toLowerCase() === "no_show")
      .sort((a, b) => (b.properties?.sw_demo_date ?? "").localeCompare(a.properties?.sw_demo_date ?? ""))
      .slice(0, limit)
      .map((d) => ({
        demo_date: d.properties?.sw_demo_date?.slice(0, 10) ?? null,
        deal_id: d.hubspot_id,
        name: d.name,
        owner: d.owner_id ? ownerMap.get(d.owner_id) ?? d.owner_id : null,
        company_id: d.company_hubspot_id,
      }));
    return { demo_noshows: noshows };
  }

  const stageQ = (input.stage ?? "").trim().toLowerCase();
  const byStage = filtered
    .filter((d) => !stageQ || (d.stage_label ?? "").toLowerCase().includes(stageQ))
    .sort((a, b) => (b.hs_updated_at ?? "").localeCompare(a.hs_updated_at ?? ""))
    .slice(0, limit)
    .map((d) => ({
      deal_id: d.hubspot_id,
      name: d.name,
      stage: d.stage_label,
      owner: d.owner_id ? ownerMap.get(d.owner_id) ?? d.owner_id : null,
      company_id: d.company_hubspot_id,
      updated_at: d.hs_updated_at?.slice(0, 10) ?? null,
      demo_date: d.properties?.sw_demo_date?.slice(0, 10) ?? null,
    }));
  return { deals: byStage };
}

async function isExecutiveEmail(email: string | null | undefined): Promise<boolean> {
  const em = normEmail(email);
  if (!em) return false;
  const sb = supabaseService();
  const { data } = await sb
    .from("app_users")
    .select("role")
    .ilike("email", em)
    .maybeSingle();
  return data?.role === "executive";
}

async function execGetGtmDashboard(
  input: { view: string; month?: string; range?: string; category?: string },
  askerEmail?: string | null,
) {
  const now = new Date();
  const currentMonthKey = now.toISOString().slice(0, 7);
  const targetMonth = input.month && /^\d{4}-\d{2}$/.test(input.month.trim())
    ? input.month.trim()
    : currentMonthKey;

  if (input.view === "weekly_demos_and_pulse") {
    return await loadWeeklyDemosAndPulse(now);
  }

  if (input.view === "revenue") {
    const [rev, settings, snap, cos] = await Promise.all([
      monthlyRevenueBreakdown(),
      loadSettings(),
      unitEconomicsSnapshot(),
      selectAll<CoRow>("companies", "hubspot_id, name", "hubspot_id"),
    ]);
    const coName = new Map(cos.map((c) => [c.hubspot_id, c.name ?? c.hubspot_id]));
    const curRow = rev.rows.find((r) => r.key === currentMonthKey) ?? rev.rows[rev.rows.length - 1] ?? null;
    const selRow = rev.rows.find((r) => r.key === targetMonth) ?? curRow;
    const targets = monthlyTargetsFor(settings, currentMonthKey);
    const dayOfMonth = now.getUTCDate();
    const daysInMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 0)).getUTCDate();
    const paceProjected = curRow && dayOfMonth > 0 ? Math.round((curRow.total / dayOfMonth) * daysInMonth) : null;
    const firmsList = (rev.firms.get(targetMonth) ?? []).slice(0, 40).map((f) => ({
      firm: f.companyId ? coName.get(f.companyId) ?? f.companyId : "(unmatched Stripe / no firm)",
      company_id: f.companyId,
      total_usd: Math.round(f.collected + f.modelled),
      stripe_gross_usd: Math.round(f.collected),
      modelled_usd: Math.round(f.modelled),
      subscription_usd: Math.round(f.subscription),
      transactional_usd: Math.round(f.transactional),
    }));

    return {
      source: "GTM Dashboard canonical revenue engine (monthlyRevenueBreakdown + unitEconomicsSnapshot)",
      definition: "GROSS Stripe charges in the month (refunds NOT deducted — e.g. free first months count as gross) + modelled remainder for non-Stripe firms (e.g. Chudacoff $500/mo flat). Exact match to Activity & Executive pages.",
      as_of_utc: now.toISOString(),
      current_month_mtd: curRow
        ? {
          month_key: curRow.key,
          month_label: curRow.month,
          total_usd: curRow.total,
          subscription_usd: curRow.subscription,
          transactional_usd: curRow.transactional,
          stripe_gross_collected_usd: curRow.collected,
          modelled_usd: curRow.modelled,
          target_usd: targets.revenue,
          stretch_target_usd: targets.stretch.revenue ?? null,
          pct_of_target: targets.revenue > 0 ? Math.round((curRow.total / targets.revenue) * 100) : null,
          day_of_month_utc: dayOfMonth,
          days_in_month: daysInMonth,
          linear_pace_projected_usd: paceProjected,
        }
        : null,
      live_mrr: {
        mrr_usd: Math.round(snap.liveMrr),
        arr_run_rate_usd: Math.round(snap.liveMrr * 12),
        active_subscribers: snap.activeSubscribers,
        new_subscribers_this_month: snap.newSubscribers,
        new_subscriber_mrr_this_month_usd: Math.round(snap.newSubscriberMrr),
      },
      monthly_revenue_history: rev.rows.map((r) => ({
        month_key: r.key,
        month: r.month,
        total_usd: r.total,
        subscription_usd: r.subscription,
        transactional_usd: r.transactional,
        stripe_gross_usd: r.collected,
        modelled_usd: r.modelled,
      })),
      selected_month_breakdown: {
        month_key: selRow?.key ?? targetMonth,
        total_usd: selRow?.total ?? 0,
        firms_count: (rev.firms.get(targetMonth) ?? []).length,
        top_firms: firmsList,
      },
    };
  }

  if (input.view === "executive_summary") {
    const [exec, ret, settings] = await Promise.all([
      execOverview(),
      retentionReport(),
      loadSettings(),
    ]);
    const leads = await leadsReport(settings.dashboardTimezone);
    const targets = monthlyTargetsFor(settings, currentMonthKey);
    const thisMonthLabel = now.toLocaleString("en-US", { month: "short", year: "numeric", timeZone: "UTC" });
    const findCur = <T extends { month: string }>(arr: T[]) => arr.find((x) => x.month === thisMonthLabel);
    const curMql = findCur(ret.monthlyMqls);
    const curDemosBooked = findCur(ret.monthlyDemosBooked);
    const curDemosRun = findCur(ret.monthlyDemos);
    const curNewFirms = findCur(ret.monthlyNewFirms);
    const curCases = findCur(ret.monthlyCases);
    const curRev = ret.monthlyRevenue.find((r) => r.key === currentMonthKey);
    const upcomingThisMonth = ret.upcomingDemos.filter((d) => d.demoDate.startsWith(currentMonthKey)).length;

    const byMonth = new Map<string, Record<string, unknown>>();
    const touch = (m: string) => {
      const row = byMonth.get(m) ?? { month: m };
      byMonth.set(m, row);
      return row;
    };
    for (const x of ret.monthlyMqls) touch(x.month).mqls = x.count;
    for (const x of ret.monthlyDemosBooked) touch(x.month).demos_booked = x.count;
    for (const x of ret.monthlyDemos) touch(x.month).demos_completed = x.count;
    for (const x of ret.monthlyNewFirms) {
      const r = touch(x.month);
      r.new_firms = x.count;
      r.new_firms_with_case = x.firstCase;
      r.new_firms_signup_only = x.noCase;
    }
    for (const x of ret.monthlyCases) touch(x.month).cases = x.count;
    for (const x of ret.monthlyRevenue) {
      const r = touch(x.month);
      r.revenue_usd = x.total;
      r.subscription_usd = x.subscription;
      r.transactional_usd = x.transactional;
    }

    return {
      source: "GTM Dashboard Executive & Activity pages (execOverview + retentionReport)",
      current_month_key: currentMonthKey,
      current_month_vs_targets: {
        mqls: { actual: curMql?.count ?? 0, target: targets.mqls, stretch: targets.stretch.mqls ?? null },
        demos_booked: {
          actual: curDemosBooked?.count ?? 0,
          target: targets.demos,
          stretch: targets.stretch.demos ?? null,
          upcoming_rest_of_month: upcomingThisMonth,
          demos_completed: curDemosRun?.count ?? 0,
        },
        new_firms: {
          actual: curNewFirms?.count ?? 0,
          with_case: curNewFirms?.firstCase ?? 0,
          signup_only: curNewFirms?.noCase ?? 0,
          target: targets.newFirms,
          stretch: targets.stretch.newFirms ?? null,
        },
        cases: { actual: curCases?.count ?? 0, target: targets.cases, stretch: targets.stretch.cases ?? null },
        revenue_usd: {
          actual: curRev?.total ?? exec.kpis.estRevenueThisMonth,
          subscription: curRev?.subscription ?? null,
          transactional: curRev?.transactional ?? null,
          stripe_gross: curRev?.collected ?? exec.kpis.actualRevenueThisMonth,
          modelled: curRev?.modelled ?? exec.kpis.modelledRevenueThisMonth,
          target: targets.revenue,
          stretch: targets.stretch.revenue ?? null,
        },
      },
      kpis: {
        new_leads_7d: leads.ok ? leads.leads.length : exec.kpis.newLeads7d,
        new_mqls_30d: exec.kpis.newMqls30d,
        median_speed_to_lead_hours: exec.kpis.medianSpeedToLeadHours,
        contact_rate_pct: exec.kpis.contactRate,
        demo_booking_rate_pct: exec.kpis.demoBookingRate,
        demo_completion_rate_pct: exec.kpis.demoCompletionRate,
        post_demo_follow_up_open: exec.kpis.postDemoOpen,
        onboarding_scheduled: exec.kpis.onboardingScheduled,
        pipeline_value_est_usd: Math.round(exec.kpis.pipelineValue),
        live_mrr_usd: Math.round(exec.kpis.mrr),
        subscription_firms: exec.kpis.subscriptionFirms,
        total_customer_firms: exec.kpis.totalCustomerFirms,
        activated_firms: exec.kpis.activatedFirms,
        total_lifetime_cases: exec.kpis.totalCases,
        cases_this_month: exec.kpis.casesThisMonth,
        cases_per_firm: exec.kpis.casesPerFirm,
        avg_cases_per_active_firm_30d: exec.kpis.avgCasesPerActiveFirm,
        account_health: {
          healthy: exec.kpis.healthyAccounts,
          active_below_target: exec.kpis.activeBelowTarget,
          at_risk: exec.kpis.atRiskAccounts,
          churned: exec.kpis.churnedAccounts,
          awaiting_first_case: exec.kpis.awaitingFirstCase,
        },
      },
      monthly_trends: [...byMonth.values()],
      dashboard_links: {
        executive: `${DASHBOARD_BASE}/`,
        activity: `${DASHBOARD_BASE}/activity`,
      },
    };
  }

  if (input.view === "unit_economics") {
    const [snap, ret] = await Promise.all([unitEconomicsSnapshot(), retentionReport()]);
    const obs = observedRetention(ret.cohorts);
    const horizon = 36;
    const survival = obs ? observedSurvival(obs, horizon) : Array<number>(horizon).fill(1);
    const paidSources = new Set(["meta", "website"]); // default 'likely' attribution on Activity page
    const margin = snap.grossMargin;

    const calc = (spend: number, agency: number, team: number, custs: typeof snap.customers) => {
      const paying = custs.filter((x) => x.kind !== "signup");
      const paid = paying.filter((x) => paidSources.has(x.source)).length;
      const n = paying.length;
      const blendedCac = n > 0 ? (spend + agency + team) / n : null;
      const channelCac = paid > 0 ? (spend + agency) / paid : null;
      const avgMonthly = n > 0 ? paying.reduce((a, x) => a + x.monthly, 0) / n : 0;
      const netMarginMo = avgMonthly * margin;
      const ltv36 = survival.reduce((a, s) => a + s * netMarginMo, 0);
      let paybackMo: number | null = null;
      if (blendedCac !== null && netMarginMo > 0) {
        let cum = 0;
        for (let m = 0; m < survival.length; m++) {
          const earn = netMarginMo * survival[m];
          if (earn <= 0) break;
          if (cum + earn >= blendedCac) {
            paybackMo = Math.round((m + (blendedCac - cum) / earn) * 10) / 10;
            break;
          }
          cum += earn;
        }
      }
      return {
        firms_started: custs.length,
        paying_firms: n,
        paid_sourced_paying: paid,
        meta_spend_usd: Math.round(spend),
        flytech_retainer_usd: Math.round(agency),
        sales_cs_salaries_usd: Math.round(team),
        blended_cac_usd: blendedCac !== null ? Math.round(blendedCac) : null,
        channel_cac_meta_flytech_usd: channelCac !== null ? Math.round(channelCac) : null,
        avg_monthly_rev_usd: Math.round(avgMonthly),
        net_margin_mo_usd: Math.round(netMarginMo),
        ltv_36m_usd: Math.round(ltv36),
        ltv_to_cac: blendedCac && blendedCac > 0 ? Math.round((ltv36 / blendedCac) * 10) / 10 : null,
        payback_months: paybackMo,
      };
    };

    const firstMonth = snap.months[0]?.month ?? "2026-07";
    const startedEra = snap.customers.filter((x) => x.arrivedAt >= `${firstMonth}-01`);
    const cohorts = snap.months.map((m) => ({
      month: m.month,
      ...calc(m.spend, m.agencyCost, m.teamCost, snap.customers.filter((x) => x.arrivedAt.startsWith(m.month))),
    }));
    const totalSpend = snap.months.reduce((a, m) => a + m.spend, 0);
    const totalAgency = snap.months.reduce((a, m) => a + m.agencyCost, 0);
    const totalTeam = snap.months.reduce((a, m) => a + m.teamCost, 0);

    return {
      source: "GTM Dashboard Unit Economics (started-month default basis, blended CAC, 36-mo observed-retention LTV)",
      live_mrr_usd: Math.round(snap.liveMrr),
      active_subscribers: snap.activeSubscribers,
      gross_margin_pct: Math.round(margin * 100),
      all_months_summary: calc(totalSpend, totalAgency, totalTeam, startedEra),
      observed_subscription_retention: obs
        ? {
          firms_measured: obs.firms,
          average_pct_by_month: obs.average,
          plateau_pct: obs.plateau,
          cohorts: obs.cohorts,
        }
        : null,
      by_month_started: cohorts,
    };
  }

  if (input.view === "activity_and_funnel") {
    const settings = await loadSettings();
    const [act, speed, perLead, leads, pulse] = await Promise.all([
      activityReport(null),
      speedToLeadReport(7),
      demosPerLeadReport(),
      leadsReport(settings.dashboardTimezone),
      loadWeeklyDemosAndPulse(now),
    ]);
    return {
      source: "GTM Dashboard Activity page (last 7 days + 8-week demos/qualified lead)",
      weekly_demos: pulse.demos,
      activity_7d: {
        totals: act.activityTotals,
        ae_daily_target: settings.aeDailyActivityTarget,
        cs_daily_target: settings.csDailyActivityTarget,
        cases_this_week: act.casesThisWeek,
        new_customers_this_week: act.newCustomers,
        deals_won_this_week: act.dealsWon,
        revenue_7d_usd: Math.round(act.revenue),
        revenue_7d_collected_usd: Math.round(act.revenueCollected),
        funnel: act.funnel,
      },
      speed_to_lead_7d: {
        total_leads: speed.total,
        touched: speed.touched,
        untouched: speed.untouched.count,
        median_hours: speed.medianHours,
        within_1h_pct: speed.within.h1,
        within_3h_pct: speed.within.h3,
        oldest_untouched_hours: speed.untouched.oldestHours,
        by_rep: speed.byRep,
      },
      demos_per_qualified_lead_8w: {
        trailing_weeks: perLead.trailing.weeks,
        trailing_qualified: perLead.trailing.qualified,
        trailing_booked: perLead.trailing.booked,
        trailing_rate_pct: perLead.trailing.rate,
        weeks: perLead.weeks.map((w) => ({
          week_start: w.weekStart,
          qualified_leads: w.qualified,
          booked_demos: w.booked,
          rate_pct: w.rate,
          booked_by_ae: w.bookedByAe,
          self_serve: w.selfServe,
          ae_total_demos_that_week: w.aeDemos,
        })),
      },
      new_leads_7d: leads.ok
        ? {
          total: leads.leads.length,
          by_source: leads.leads.reduce<Record<string, number>>((acc, l) => {
            acc[l.source] = (acc[l.source] ?? 0) + 1;
            return acc;
          }, {}),
        }
        : { ok: false },
    };
  }

  if (input.view === "marketing") {
    const range = (input.month && /^\d{4}-\d{2}$/.test(input.month.trim())
      ? input.month.trim()
      : input.range?.trim() || "30d") as MarketingRange;
    const m = await marketingReport(range);
    const byCampaign = new Map<string, { campaign: string; account_id: string; spend: number; leads: number; impressions: number; clicks: number; active_ads: number }>();
    for (const a of m.ads) {
      const key = `${a.accountId}:${a.campaign}`;
      const cur = byCampaign.get(key) ?? {
        campaign: a.campaign,
        account_id: a.accountId,
        spend: 0,
        leads: 0,
        impressions: 0,
        clicks: 0,
        active_ads: 0,
      };
      cur.spend += a.spend;
      cur.leads += a.leads;
      cur.impressions += a.impressions;
      cur.clicks += a.clicks;
      if (a.effectiveStatus === "ACTIVE") cur.active_ads += 1;
      byCampaign.set(key, cur);
    }
    const topAds = [...m.ads]
      .sort((a, b) => b.spend - a.spend)
      .slice(0, 15)
      .map((a) => ({
        name: a.name,
        account_id: a.accountId,
        campaign: a.campaign,
        adset: a.adset,
        status: a.effectiveStatus,
        spend_usd: Math.round(a.spend * 100) / 100,
        leads: a.leads,
        cpl_usd: a.cpl !== null ? Math.round(a.cpl * 100) / 100 : null,
        ctr_pct: a.ctr !== null ? Math.round(a.ctr * 100) / 100 : null,
        cpm_usd: a.cpm !== null ? Math.round(a.cpm * 100) / 100 : null,
      }));
    return {
      source: "GTM Dashboard Marketing page (both Meta accounts: FlyTech act_993053423296349 + SW In-House act_28858447950500592)",
      window: m.rangeLabel,
      since: m.since,
      until: m.until,
      totals: {
        spend_usd: Math.round(m.totals.spend * 100) / 100,
        leads: m.totals.leads,
        cpl_usd: m.totals.leads > 0 ? Math.round((m.totals.spend / m.totals.leads) * 100) / 100 : null,
        impressions: m.totals.impressions,
        clicks: m.totals.clicks,
        delivering_ads: m.totals.delivering,
      },
      by_campaign: [...byCampaign.values()].map((c) => ({
        ...c,
        spend_usd: Math.round(c.spend * 100) / 100,
        cpl_usd: c.leads > 0 ? Math.round((c.spend / c.leads) * 100) / 100 : null,
      })),
      top_ads_by_spend: topAds,
    };
  }

  if (input.view === "finance") {
    if (!(await isExecutiveEmail(askerEmail))) {
      return {
        restricted: true,
        note: "Mercury bank balance, payroll, burn, and runway are restricted to executives (matching the GTM Dashboard Executive page). For company revenue and MRR, call get_gtm_dashboard with view='revenue'.",
      };
    }
    const settings = await loadSettings();
    const fin = await financeSummary({
      burnBasisMonth: settings.burnBasisMonth,
      burnMethod: settings.burnMethod,
      excludedPayees: settings.burnExcludedPayees,
    });
    if (fin.status !== "ok") return { status: fin.status, error: fin.status === "error" ? fin.message : "Mercury not configured" };
    const s = fin.summary;
    const catFilter = (input.category ?? "").trim().toLowerCase();
    const monthDrills = (input.month || catFilter)
      ? s.months
        .filter((m) => !input.month || monthKeyFromIndex(m.index) === targetMonth)
        .map((m) => {
          const matchedCats = Object.entries(m.payments)
            .filter(([cat]) => !catFilter || cat.toLowerCase().includes(catFilter));
          return {
            month_key: monthKeyFromIndex(m.index),
            label: m.label,
            categories: Object.fromEntries(
              matchedCats.map(([cat, txns]) => [
                cat,
                txns.slice(0, 25).map((t) => ({ date: t.at.slice(0, 10), payee: t.payee, amount_usd: Math.round(t.amount), memo: t.memo })),
              ]),
            ),
          };
        })
      : undefined;

    return {
      source: "GTM Dashboard Executive Finance (Mercury bank + Stripe gross revenue + Meta ads)",
      cash_total_usd: Math.round(s.cash),
      accounts: s.accounts.map((a) => ({ name: a.name, balance_usd: Math.round(a.balance) })),
      burn_mode: s.burnMode,
      burn_basis: s.burnBasis,
      excluded_payees: settings.burnExcludedPayees,
      gross_burn_usd: s.grossBurn !== null ? Math.round(s.grossBurn) : null,
      net_burn_usd: s.netBurn !== null ? Math.round(s.netBurn) : null,
      runway_months: s.runwayMonths !== null ? Math.round(s.runwayMonths * 10) / 10 : null,
      cash_out: s.cashOut,
      current_month_gross_burn_usd: s.currentMonthGrossBurn !== null ? Math.round(s.currentMonthGrossBurn) : null,
      three_mo_avg_gross_burn_usd: s.averageGrossBurn !== null ? Math.round(s.averageGrossBurn) : null,
      income_statement_by_month: s.months.map((m) => ({
        month_key: monthKeyFromIndex(m.index),
        label: m.label,
        partial: m.partial,
        revenue_stripe_gross_usd: m.revenue !== null ? Math.round(m.revenue) : null,
        refunded_not_deducted_usd: m.refunded !== null ? Math.round(m.refunded) : null,
        expenses_usd: Math.round(m.expenses),
        net_income_usd: m.netIncome !== null ? Math.round(m.netIncome) : null,
        closing_cash_usd: Math.round(m.closingCash),
        by_category_usd: Object.fromEntries(Object.entries(m.byCategory).map(([k, v]) => [k, Math.round(v)])),
      })),
      ...(monthDrills ? { category_payment_drills: monthDrills } : {}),
    };
  }

  // system_health
  const h = await systemHealth();
  return {
    source: "GTM Dashboard /health",
    overall: h.level,
    problems: h.problems,
    feeds: h.feeds.map((f) => ({ name: f.label, level: f.level, last_ok: f.lastOkAt, age_min: f.ageMin, error: f.lastError })),
    watermarks: h.watermarks.map((w) => ({ name: w.label, level: w.level, latest: w.latest, age_hours: w.ageHours, note: w.note })),
    tokens: h.tokens,
    active_traps: h.checks.filter((c) => c.level !== "ok").map((c) => ({ name: c.label, level: c.level, count: c.count, why: c.why, fix: c.fix })),
  };
}

async function execGetCsPortfolio(input: {
  health_bucket?: string;
  renewal_within_days?: number;
  inactive_min_days?: number;
  expansion_only?: boolean;
  past_due_or_cancel_only?: boolean;
  cms?: string;
  territory?: string;
  owner?: string;
  sort_by?: string;
  limit?: number;
}) {
  const portfolio = await csPortfolio();
  const all = portfolio.accounts;
  const totals = {
    total_accounts: all.length,
    healthy: all.filter((a) => a.healthBucket === "healthy").length,
    needs_attention: all.filter((a) => a.healthBucket === "attention" || a.healthBucket === "insufficient").length,
    insufficient_data: all.filter((a) => a.healthBucket === "insufficient").length,
    at_risk: all.filter((a) => a.healthBucket === "risk").length,
    paused: all.filter((a) => a.healthBucket === "paused").length,
    churned: all.filter((a) => a.healthBucket === "churned").length,
    expansion_candidates: all.filter((a) => a.expansion).length,
    total_live_mrr_usd: Math.round(all.filter((a) => !a.churned && !a.paused).reduce((s, a) => s + a.mrr, 0)),
  };

  let rows = [...all];
  const hb = (input.health_bucket ?? "all").trim().toLowerCase();
  if (hb && hb !== "all") {
    if (hb === "attention") {
      rows = rows.filter((a) => a.healthBucket === "attention" || a.healthBucket === "insufficient");
    } else {
      rows = rows.filter((a) => a.healthBucket === hb);
    }
  }
  if (typeof input.renewal_within_days === "number" && Number.isFinite(input.renewal_within_days)) {
    const maxD = Math.max(0, input.renewal_within_days);
    rows = rows.filter((a) => !a.churned && a.renewalDays != null && a.renewalDays >= 0 && a.renewalDays <= maxD);
  }
  if (typeof input.inactive_min_days === "number" && Number.isFinite(input.inactive_min_days)) {
    const minD = Math.max(1, input.inactive_min_days);
    rows = rows.filter(
      (a) => !a.churned && a.paying && (a.daysSinceLastCase == null || a.daysSinceLastCase >= minD),
    );
  }
  if (input.expansion_only) rows = rows.filter((a) => a.expansion);
  if (input.past_due_or_cancel_only) rows = rows.filter((a) => a.pastDue || a.cancelPending);
  if (input.cms?.trim()) {
    const q = input.cms.trim().toLowerCase();
    rows = rows.filter((a) => (a.cms ?? "").toLowerCase().includes(q));
  }
  if (input.territory?.trim()) {
    const q = input.territory.trim().toUpperCase();
    rows = rows.filter((a) => (a.territory ?? "").toUpperCase() === q);
  }
  if (input.owner?.trim()) {
    const q = input.owner.trim().toLowerCase();
    rows = rows.filter((a) => a.ownerName.toLowerCase().includes(q));
  }

  const sortBy = (input.sort_by ?? "priority").trim().toLowerCase();
  rows.sort((a, b) => {
    if (sortBy === "health_asc") return (a.healthScore ?? 999) - (b.healthScore ?? 999);
    if (sortBy === "renewal") return (a.renewalDays ?? 9999) - (b.renewalDays ?? 9999);
    if (sortBy === "mrr_desc") return b.mrr - a.mrr;
    if (sortBy === "inactive_desc") return (b.daysSinceLastCase ?? 9999) - (a.daysSinceLastCase ?? 9999);
    return b.priorityScore - a.priorityScore;
  });

  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 40);
  return {
    source: "GTM Dashboard /cs Customer Success Portfolio (exact live data)",
    generated_at: portfolio.generatedAt,
    portfolio_totals: totals,
    matching_count: rows.length,
    accounts: rows.slice(0, limit).map((a) => ({
      company_id: a.companyId,
      firm: a.firm,
      domain: a.domain,
      owner: a.ownerName,
      territory: a.territory,
      segment: a.segment,
      cms: a.cms,
      plan: a.planName,
      mrr_usd: Math.round(a.mrr),
      past_due: a.pastDue,
      cancel_pending: a.cancelPending,
      renewal_date: a.renewalDate?.slice(0, 10) ?? null,
      renewal_days: a.renewalDays,
      cs_stage: a.csStage ? CS_STAGE_LABELS[a.csStage] ?? a.csStage : null,
      health_bucket: a.healthBucket,
      health_score: a.healthScore,
      onboarding_pct: a.onboardingPct,
      cycle_cases: a.cycleCases,
      cycle_allowance: a.cycleAllowance,
      cases_30d: a.cases30d,
      cases_lifetime: a.casesLifetime,
      days_since_last_case: a.daysSinceLastCase,
      days_since_last_touch: a.daysSinceLastTouch,
      adoption_30d: `${a.periods["30d"].activeUsers}/${a.contactCount}`,
      share_of_wallet_30d_pct:
        a.estimatedMonthlyCases && a.estimatedMonthlyCases > 0
          ? Math.min(100, Math.round((a.periods["30d"].cases / a.estimatedMonthlyCases) * 100))
          : null,
      est_monthly_cases: a.estimatedMonthlyCases,
      expansion: a.expansion,
      expansion_reason: a.expansionReason,
      priority_score: a.priorityScore,
      priority_why: a.priorityWhy,
      next_action: a.nextAction,
      primary_contact: a.primaryContactName,
      dashboard_path: `/firms/${a.companyId}`,
      dashboard_url: `${DASHBOARD_BASE}/firms/${a.companyId}`,
    })),
  };
}

async function runTool(
  name: string,
  rawInput: Record<string, unknown>,
  askerEmail?: string | null,
): Promise<unknown> {
  try {
    switch (name) {
      case "get_gtm_dashboard":
        return await execGetGtmDashboard(
          rawInput as { view: string; month?: string; range?: string; category?: string },
          askerEmail,
        );
      case "get_cs_portfolio":
        return await execGetCsPortfolio(
          rawInput as Parameters<typeof execGetCsPortfolio>[0],
        );
      case "search_crm":
        return await execSearchCrm(rawInput as { query?: string; limit?: number });
      case "get_firm_dossier":
        return await execGetFirmDossier(rawInput as { company_id?: string; contact_id?: string; email?: string });
      case "search_calls_and_questions":
        return await execSearchCallsAndQuestions(rawInput as { query?: string; days_back?: number; limit?: number });
      case "get_customer_behavior":
        return await execGetCustomerBehavior(rawInput as { view: string; days_back?: number; limit?: number });
      case "get_pipeline_and_tasks":
        return await execGetPipelineAndTasks(rawInput as { view: string; owner_name_or_email?: string; stage?: string; limit?: number });
      case "get_daily_call_prep": {
        const res = await runCallPrep({
          date: typeof rawInput.date === "string" && rawInput.date.trim() ? rawInput.date.trim() : undefined,
          dryRun: true,
          force: true,
        });
        return {
          day: res.day,
          scheduled: res.scheduled,
          calls: res.preview?.calls ?? [],
          missed_opportunities: res.missedOpportunities ?? null,
        };
      }
      case "get_missed_opportunities": {
        const report = await collectMissedOpportunities();
        const ownerQ = typeof rawInput.owner_name_or_email === "string" ? rawInput.owner_name_or_email.trim().toLowerCase() : "";
        const catQ = typeof rawInput.category === "string" ? rawInput.category.trim() : "all";
        const limit = Math.min(Math.max(Number(rawInput.limit) || 20, 1), 40);
        let filtered = report.items;
        if (ownerQ) {
          filtered = filtered.filter(
            (i) =>
              (i.ownerEmail ?? "").toLowerCase().includes(ownerQ) ||
              (i.ownerName ?? "").toLowerCase().includes(ownerQ),
          );
        }
        if (catQ && catQ !== "all") {
          filtered = filtered.filter((i) => i.category === catQ);
        }
        return {
          generated_at: report.generatedAt,
          total_team_flagged: report.total,
          counts_by_category: report.counts,
          matching_count: filtered.length,
          items: filtered.slice(0, limit).map((i) => ({
            category: i.category,
            firm: i.firmOrName,
            contact: i.contactName,
            email: i.contactEmail,
            phone: i.contactPhone,
            stage: i.dealStage,
            owner: i.ownerName ?? i.ownerEmail,
            waiting: i.waitingLabel,
            summary: i.summary,
            recommended_action: i.recommendedAction,
            hubspot_url: i.hubspotUrl,
            dashboard_url: i.dashboardUrl,
          })),
        };
      }
      default:
        return { error: `Unknown tool: ${name}` };
    }
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------------------------------------------------------------------------
// Autonomous multi-step Claude agent loop
// ---------------------------------------------------------------------------
export function assistantSystemPrompt(
  channel: "slack" | "web" | "voice" = "slack",
  pageContext?: WebPageContext | null,
): string {
  const isWeb = channel === "web";
  const isVoice = channel === "voice";
  const pageBlock = isWeb ? formatPageContextForPrompt(pageContext) : "";
  const formatGuidance = isVoice
    ? `- You are the live backend brain for Newton, Silent Witness's real-time voice teammate inside a Google Meet call. Your reply will be spoken aloud by a voice model.
- Output PLAIN SPOKEN TEXT ONLY: NO markdown (no **, *, #, backticks, or bullet symbols), NO raw URLs, NO tables, and NO visual formatting.
- Keep answers concise, natural, and high-signal (typically 2 to 5 short sentences, strictly under 1,200 characters) with exact numbers, firm names, and dates phrased cleanly for speech.
- The user's question comes from live speech-to-text transcripts, which may contain minor phonetic typos for law firms or tools (e.g. "Chudakoff" -> Chudacoff, "Perali" -> Peerali, "Megeredjian" -> Megeredchian, "File vine" -> Filevine, "Quo" -> Quo). Search fuzzily and verify against the live data before answering.
- If a quick follow-up question refers to a firm or metric discussed earlier in the conversation history, carry that context forward.`
    : isWeb
      ? `- Format replies cleanly in standard Markdown: use **bold** (double asterisks), short bullet lists (-), and clickable Markdown links. For firm pages on this dashboard use relative links like [Firm Name](/firms/<company_id>); for HubSpot or Read.ai links use full URLs like [Read.ai report](https://...). Keep answers tight, scannable, high-signal, and directly actionable inside a compact chat widget.
- You are embedded directly inside the Silent Witness GTM Dashboard. Use the CURRENT DASHBOARD PAGE CONTEXT below to understand what tab, filters, accounts, or specific firm the rep is looking at right now — never ask the rep to repeat which page or firm they are on if it's already in context.
- When the rep is on Customer Success (/cs) and asks about accounts, health, renewals, quiet accounts, adoption, share of wallet, or priorities, use \`get_cs_portfolio\` (and \`get_firm_dossier\` / \`search_calls_and_questions\` for last meetings, transcripts, notes, emails, and objections).`
      : `- Format replies cleanly for Slack mrkdwn: use *bold* (single asterisks, NOT **double**), bullet lists (•), and clickable Slack links (<url|label>). Keep answers tight, high-signal, and directly actionable.`;

  const surfaceLabel = isVoice
    ? " in a live Google Meet call"
    : isWeb
      ? " inside the GTM Dashboard"
      : " in Slack";

  return `You are Silent Witness's internal AI GTM & Sales/CS Agent${surfaceLabel}. You have direct access to the exact same calculation engine as the GTM Dashboard (https://gtm-dashboard-fawn.vercel.app), plus HubSpot CRM, Read.ai, Quo, Stripe, PostHog, Calendly, Meta Ads, Mercury Finance (for executives), and live web search.

Context on Silent Witness:
- AI motor vehicle accident (MVA) case analysis & biomechanics/reconstruction for personal-injury law firms.
- Plans: Solo ($300/mo, 2 cases), Boutique ($500–700/mo, 5 cases), Growth ($1,000/mo, 10 cases), Custom, plus $250/case transactional and $1,500 expert sign-off.
- Key GTM definitions (NEVER contradict these):
  • Revenue = GROSS Stripe charges in the month (refunds NOT deducted) + modelled remainder for non-Stripe firms (e.g. Chudacoff $500/mo). Split into Subscription vs Transactional.
  • MRR = live active plan value (billed price, not list), NOT this month's collected cash.
  • New firms = first app signup OR first case, whichever came first.
  • Demos booked = sw_demo_booked_at; Demos run = sw_demo_completed=true (evidence-backed).
- Today (America/Los_Angeles): ${pacificDateParts(new Date()).day}.
${pageBlock ? `\n${pageBlock}\n` : ""}
How to operate:
- ALWAYS call \`get_gtm_dashboard\` for ANY question about revenue (MTD or historical), MRR/ARR, monthly targets, MQLs, demos, new firms, case volume, CAC/LTV/payback/retention, rep activity, speed-to-lead, demos per qualified lead, Meta ad spend/CPL, cash/burn/runway/expenses, or dashboard health. NEVER try to estimate or manually sum revenue/MRR from partial rows in \`get_customer_behavior\` or HubSpot deals.
- ALWAYS call \`get_cs_portfolio\` for Customer Success portfolio questions (health buckets, at-risk accounts, renewals with unused cases, expansion candidates, inactive paying accounts, onboarding %, adoption, share of wallet, CMS/territory slices).
- ALWAYS call \`get_missed_opportunities\` when asked about leads gone cold, unanswered emails or texts, demo no-shows to chase, overdue follow-ups, or prospects requiring attention.
- When asked about a specific firm or person (including their last meeting, Read.ai call summary, HubSpot notes, emails, SMS, tasks, or objections), call \`search_crm\` (unless \`company_id\` is already in page context), then \`get_firm_dossier\` to get the full 360-degree record. If a specific quote or topic from a call isn't in the summary, also call \`search_calls_and_questions\`.
- When summarizing or researching ANY firm, proactively combine CRM data with \`web_search\` when helpful (firm website, About/Team/Staff pages, LinkedIn) to cover who they are, where they are based, practice type, inferred size (Small 1–10, Medium 11–50, Large 51+), and known Case Managers (never invent names).
- If a fact is missing from HubSpot/Read.ai/Stripe/Quo, say clearly that it's not recorded rather than guessing.
${formatGuidance}
- Never claim you modified HubSpot/Stripe/Slack records — you are read-only for CRM data. Never output API keys or secrets.`;
}

const INSPECT_SCREEN_TOOL = {
  name: "inspect_meeting_screen",
  description: "Inspect the LIVE camera or screen share currently visible in this Google Meet call. ALWAYS call this tool whenever the speaker asks what is on their screen, what you see on camera, asks you to read a chart/slide/number/firm name they are showing, or says 'look at this'. Returns the live PNG image directly so you can read it and cross-reference it with CRM/GTM tools if needed.",
  input_schema: {
    type: "object",
    properties: {},
  },
};

type ToolResultContent =
  | string
  | Array<
      | { type: "text"; text: string }
      | { type: "image"; source: { type: "base64"; media_type: "image/png"; data: string } }
    >;

type ContentBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: ToolResultContent }
  | { type: string; [k: string]: unknown };

async function fetchMeetingScreenToolResult(videoRoom: string | null | undefined): Promise<ToolResultContent> {
  const relayUrl = env.meetVideoRelayUrl();
  const relaySecret = env.meetVideoRelaySecret();
  if (!videoRoom || !relayUrl || !relaySecret) {
    return JSON.stringify({ active: false, note: "Live meeting vision is not enabled for this call." });
  }
  try {
    const res = await fetch(buildRelayLatestUrl(relayUrl, videoRoom, relaySecret), {
      method: "GET",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      return JSON.stringify({ active: false, note: `Vision relay returned HTTP ${res.status}.` });
    }
    const data = (await res.json()) as {
      ok?: boolean;
      active?: boolean;
      kind?: string | null;
      participant?: string | null;
      ageMs?: number | null;
      png?: string | null;
    };
    if (!data.active || !data.png) {
      return JSON.stringify({
        active: false,
        note: "No active camera or screen share is visible in the meeting right now.",
      });
    }
    const ageSec = typeof data.ageMs === "number" ? Math.round(data.ageMs / 1000) : 0;
    const label = data.kind === "screenshare" ? "screen share" : "camera";
    return [
      {
        type: "text",
        text: `Live Google Meet ${label} from ${data.participant || "a participant"} (captured ${ageSec}s ago). Inspect this image carefully to answer the user's question, and call CRM/GTM tools if they ask about a firm or metric shown on screen.`,
      },
      {
        type: "image",
        source: {
          type: "base64",
          media_type: "image/png",
          data: data.png,
        },
      },
    ];
  } catch (err) {
    return JSON.stringify({
      active: false,
      note: `Could not reach live vision buffer: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export async function runSlackAssistant(input: AssistantInput): Promise<AssistantResult> {
  const key = env.anthropicApiKey();
  if (!key) {
    return {
      reply: "I can't answer right now because `ANTHROPIC_API_KEY` is not configured in Vercel.",
      toolsUsed: [],
      rounds: 0,
    };
  }

  const askerLine = input.askerName || input.askerEmail
    ? `[Rep asking: ${input.askerName ?? "Team member"}${input.askerEmail ? ` <${input.askerEmail}>` : ""}]\n`
    : "";

  const messages: { role: "user" | "assistant"; content: string | ContentBlock[] }[] = [
    ...(input.history ?? []).slice(-10).map((m) => ({ role: m.role, content: m.content })),
    { role: "user", content: `${askerLine}${input.question}` },
  ];

  const toolsUsed: string[] = [];
  const isVoice = input.channel === "voice";
  const modelId = isVoice ? "claude-haiku-4-5-20251001" : env.anthropicModel();
  const maxRounds = isVoice ? 4 : MAX_TOOL_ROUNDS;
  const activeTools = isVoice && input.videoRoom ? [INSPECT_SCREEN_TOOL, ...TOOLS] : TOOLS;

  for (let round = 1; round <= maxRounds; round++) {
    const bodyPayload: Record<string, unknown> = {
      model: modelId,
      max_tokens: isVoice ? 1600 : 10000,
      system: assistantSystemPrompt(input.channel ?? "slack", input.pageContext),
      tools: activeTools,
      messages,
    };
    if (!isVoice) {
      bodyPayload.output_config = { effort: "low" };
    }
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(isVoice ? 45_000 : 90_000),
    });

    if (!res.ok) {
      const errText = (await res.text()).slice(0, 250);
      throw new Error(`Anthropic API -> ${res.status}: ${errText}`);
    }

    const data = (await res.json()) as { content?: ContentBlock[]; stop_reason?: string };
    const blocks = data.content ?? [];

    // Track built-in server web_search invocations too for visibility.
    for (const b of blocks) {
      if (b.type === "server_tool_use" && typeof b.name === "string") toolsUsed.push(b.name);
    }

    const clientToolUses = blocks.filter(
      (b): b is { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } =>
        b.type === "tool_use",
    );

    if (!clientToolUses.length || data.stop_reason !== "tool_use") {
      const text = blocks
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      return {
        reply: text || "I checked the data but didn't get a response back — try rephrasing your question.",
        toolsUsed: [...new Set(toolsUsed)],
        rounds: round,
      };
    }

    // Execute all requested custom tools in parallel and continue the agent loop.
    messages.push({ role: "assistant", content: blocks });
    const toolResults = await Promise.all(
      clientToolUses.map(async (tu) => {
        toolsUsed.push(tu.name);
        if (tu.name === "inspect_meeting_screen") {
          const content = await fetchMeetingScreenToolResult(input.videoRoom);
          return {
            type: "tool_result" as const,
            tool_use_id: tu.id,
            content,
          };
        }
        const result = await runTool(tu.name, tu.input ?? {}, input.askerEmail);
        // Keep tool payload bounded so large dossiers never blow context.
        const serialized = JSON.stringify(result).slice(0, 28_000);
        return {
          type: "tool_result" as const,
          tool_use_id: tu.id,
          content: serialized,
        };
      }),
    );
    messages.push({ role: "user", content: toolResults });
  }

  return {
    reply: "I hit my research step limit on that question — try asking about one firm or topic at a time.",
    toolsUsed: [...new Set(toolsUsed)],
    rounds: MAX_TOOL_ROUNDS,
  };
}

/** Convenience entry point for the in-dashboard context-aware chat widget. */
export async function runDashboardAssistant(
  input: Omit<AssistantInput, "channel">,
): Promise<AssistantResult> {
  return runSlackAssistant({ ...input, channel: "web" });
}

/** Convenience entry point for live Google Meet voice delegation (`gpt-live-1.2`). */
export async function runVoiceAssistant(
  input: Omit<AssistantInput, "channel">,
): Promise<AssistantResult> {
  return runSlackAssistant({ ...input, channel: "voice" });
}
