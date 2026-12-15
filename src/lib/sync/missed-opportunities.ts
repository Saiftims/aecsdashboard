import { isOutreach } from "@/lib/activity-channels";
import { formatDayLabel } from "@/lib/call-prep";
import { env } from "@/lib/env";
import { hsRequest, type HsObject } from "@/lib/hubspot/client";
import {
  detectMissedOpportunities,
  formatDailyMissedOpportunitiesDm,
  groupMissedByRep,
  MISSED_OPPS_DEFAULT_RECIPIENTS,
  parseQuoSmsDirection,
  shouldRunMissedOpportunities,
  type MissedCompany,
  type MissedContact,
  type MissedDeal,
  type MissedEmail,
  type MissedOpportunitiesReport,
  type MissedOpportunityCategory,
  type MissedOwner,
  type MissedReadAiCall,
  type MissedSms,
  type MissedTask,
  type MissedTouch,
} from "@/lib/missed-opportunities";
import {
  lookupSlackUserByEmail,
  openDmChannel,
  postBotMessages,
  type SlackMessagePayload,
} from "@/lib/slack/client";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";

const DASHBOARD_BASE = "https://gtm-dashboard-fawn.vercel.app";
const SETTING_KEY = "missed_opps_last_sent_day";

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

function parseMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const s = raw.trim();
  if (!s) return null;
  const n = /^\d+$/.test(s) ? Number(s) : Date.parse(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Pull the last 14 days of live HubSpot emails (inbound + outbound, up to 500)
 * so we can accurately detect real unanswered prospect emails without relying
 * on stale caches. */
async function fetchRecentHubSpotEmails(nowMs: number, daysBack = 14): Promise<MissedEmail[]> {
  if (!env.hubspotToken()) return [];
  const sinceMs = String(nowMs - daysBack * 86_400_000);
  const props = [
    "hs_timestamp",
    "hs_email_direction",
    "hs_email_from_email",
    "hs_email_to_email",
    "hs_email_cc_email",
    "hs_email_subject",
    "hs_email_text",
    "hs_email_html",
    "hubspot_owner_id",
  ];
  const out: MissedEmail[] = [];
  let after: string | undefined;

  for (let page = 0; page < 5; page++) {
    try {
      const res = await hsRequest<{ results?: HsObject[]; paging?: { next?: { after?: string } } }>(
        "POST",
        "/crm/v3/objects/emails/search",
        {
          limit: 100,
          properties: props,
          filterGroups: [{ filters: [{ propertyName: "hs_timestamp", operator: "GTE", value: sinceMs }] }],
          sorts: [{ propertyName: "hs_timestamp", direction: "DESCENDING" }],
          ...(after ? { after } : {}),
        },
      );
      for (const obj of res.results ?? []) {
        const p = obj.properties ?? {};
        const ts = parseMs(p.hs_timestamp);
        if (!ts) continue;
        const dirRaw = (p.hs_email_direction ?? "").toUpperCase();
        const direction: "inbound" | "outbound" = dirRaw.includes("INCOMING") ? "inbound" : "outbound";
        const fromEmail = (p.hs_email_from_email ?? "").trim().toLowerCase() || null;
        const toRaw = [p.hs_email_to_email, p.hs_email_cc_email].filter(Boolean).join(";");
        const toEmails = toRaw
          .split(/[;,\s]+/)
          .map((e) => e.trim().toLowerCase())
          .filter((e) => e.includes("@"));
        const text = (p.hs_email_text ?? "").trim() || stripHtml(p.hs_email_html);
        out.push({
          id: obj.id,
          ts,
          direction,
          fromEmail,
          toEmails,
          subject: (p.hs_email_subject ?? "").trim() || null,
          snippet: text.replace(/\s+/g, " ").trim().slice(0, 240),
          ownerId: (p.hubspot_owner_id ?? "").trim() || null,
        });
      }
      after = res.paging?.next?.after;
      if (!after) break;
    } catch (e) {
      console.error("missed-opportunities live emails search:", e instanceof Error ? e.message : e);
      break;
    }
  }
  return out;
}

export interface CollectMissedOptions {
  now?: Date;
  scheduledEntityKeys?: Set<string>;
}

export async function collectMissedOpportunities(
  opts: CollectMissedOptions = {},
): Promise<MissedOpportunitiesReport> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const sb = supabaseService();
  const since60dIso = new Date(nowMs - 60 * 86_400_000).toISOString();
  const since21dIso = new Date(nowMs - 21 * 86_400_000).toISOString();

  type OwnerDb = { owner_id: string; email: string | null; first_name: string | null; last_name: string | null };
  type CoDb = { hubspot_id: string; name: string | null; domain: string | null };
  type CtDb = { hubspot_id: string; email: string | null; first_name: string | null; last_name: string | null; company_hubspot_id: string | null; owner_id: string | null; properties: Record<string, string | null> | null };
  type DealDb = { hubspot_id: string; name: string | null; stage: string | null; stage_label: string | null; owner_id: string | null; company_hubspot_id: string | null; primary_contact_id: string | null; hs_created_at: string | null; hs_updated_at: string | null; properties: Record<string, string | null> | null };
  type ActDb = { hubspot_id: string; kind: string; owner_id: string | null; subject: string | null; outcome: string | null; activity_type: string | null; contact_hubspot_id: string | null; deal_hubspot_id: string | null; company_hubspot_id: string | null; occurred_at: string | null; due_at: string | null; completed: boolean | null };
  type QuoCallDb = { direction: string | null; participant: string | null; created_at: string | null };
  type QuoMsgDb = { message_id: string; direction: string | null; body: string | null; participant: string | null; created_at: string | null };
  type ReadAiDb = { session_id: string; title: string | null; started_at: string | null; status: string; participants: { email?: string | null }[] | null; extracted: Record<string, unknown> | null; hubspot_company_id: string | null; hubspot_deal_id: string | null; hubspot_contact_ids: string[] | null };

  const [
    ownersRes,
    companies,
    contacts,
    deals,
    recentActsRes,
    openTasksRes,
    quoCallsRes,
    quoMsgsRes,
    readaiRes,
    liveEmails,
  ] = await Promise.all([
    sb.from("crm_owners").select("owner_id, email, first_name, last_name"),
    selectAll<CoDb>("companies", "hubspot_id, name, domain", "hubspot_id"),
    selectAll<CtDb>("contacts", "hubspot_id, email, first_name, last_name, company_hubspot_id, owner_id, properties", "hubspot_id"),
    selectAll<DealDb>("deals", "hubspot_id, name, stage, stage_label, owner_id, company_hubspot_id, primary_contact_id, hs_created_at, hs_updated_at, properties", "hubspot_id"),
    sb.from("activities")
      .select("hubspot_id, kind, owner_id, subject, outcome, activity_type, contact_hubspot_id, deal_hubspot_id, company_hubspot_id, occurred_at, due_at, completed")
      .neq("kind", "task")
      .gte("occurred_at", since60dIso)
      .order("occurred_at", { ascending: false })
      .limit(4000),
    sb.from("activities")
      .select("hubspot_id, kind, owner_id, subject, outcome, activity_type, contact_hubspot_id, deal_hubspot_id, company_hubspot_id, occurred_at, due_at, completed")
      .eq("kind", "task")
      .eq("completed", false)
      .limit(1000),
    sb.from("quo_calls")
      .select("direction, participant, created_at")
      .gte("created_at", since60dIso)
      .order("created_at", { ascending: false })
      .limit(4000),
    sb.from("quo_messages")
      .select("message_id, direction, body, participant, created_at")
      .gte("created_at", since21dIso)
      .order("created_at", { ascending: false })
      .limit(3000),
    sb.from("readai_meetings")
      .select("session_id, title, started_at, status, participants, extracted, hubspot_company_id, hubspot_deal_id, hubspot_contact_ids")
      .neq("status", "skipped")
      .gte("started_at", since21dIso)
      .order("started_at", { ascending: false })
      .limit(200),
    fetchRecentHubSpotEmails(nowMs, 14),
  ]);

  const owners: MissedOwner[] = ((ownersRes.data ?? []) as OwnerDb[]).map((o) => {
    const nm = [o.first_name, o.last_name].filter(Boolean).join(" ").trim();
    return {
      ownerId: o.owner_id,
      email: o.email ? o.email.trim().toLowerCase() : null,
      name: nm || o.email || o.owner_id,
    };
  });

  const missedCompanies: MissedCompany[] = companies.map((c) => ({
    id: c.hubspot_id,
    name: c.name,
    domain: c.domain,
  }));

  const missedContacts: MissedContact[] = contacts.map((c) => {
    const p = c.properties ?? {};
    const additionalEmails = (p.hs_additional_emails ?? "")
      .split(/[;,\s]+/)
      .map((e) => e.trim().toLowerCase())
      .filter((e) => e.includes("@"));
    const phones = [p.phone, p.mobilephone]
      .map((s) => (s ?? "").trim())
      .filter(Boolean);
    return {
      id: c.hubspot_id,
      name: [c.first_name, c.last_name].filter(Boolean).join(" ").trim() || null,
      email: c.email ? c.email.trim().toLowerCase() : null,
      additionalEmails,
      phones,
      companyId: c.company_hubspot_id,
      ownerId: c.owner_id,
    };
  });

  const missedDeals: MissedDeal[] = deals.map((d) => {
    const p = d.properties ?? {};
    return {
      id: d.hubspot_id,
      name: d.name,
      stage: d.stage,
      stageLabel: d.stage_label,
      ownerId: d.owner_id,
      companyId: d.company_hubspot_id,
      primaryContactId: d.primary_contact_id,
      createdAtMs: parseMs(p.createdate) ?? parseMs(d.hs_created_at),
      updatedAtMs: parseMs(d.hs_updated_at),
      demoDateMs: parseMs(p.sw_demo_date),
      demoOutcome: (p.sw_demo_outcome ?? "").trim().toLowerCase() || null,
    };
  });

  const touches: MissedTouch[] = [];
  for (const a of (recentActsRes.data ?? []) as ActDb[]) {
    if (!isOutreach(a.kind, a.activity_type)) continue;
    const ts = parseMs(a.occurred_at);
    if (!ts || ts > nowMs) continue;
    // Ignore no-show meetings as touches
    if (a.kind === "meeting" && (a.outcome ?? "").toUpperCase() === "NO_SHOW") continue;
    // Ignore unowned HubSpot emails/notes (automated sequences / agent notes)
    if (!a.owner_id && (a.kind === "email" || a.kind === "note")) continue;
    touches.push({
      ts,
      channel: a.activity_type || a.kind,
      contactId: a.contact_hubspot_id,
      dealId: a.deal_hubspot_id,
      companyId: a.company_hubspot_id,
    });
  }
  for (const q of (quoCallsRes.data ?? []) as QuoCallDb[]) {
    const ts = parseMs(q.created_at);
    if (!ts || !q.participant) continue;
    touches.push({
      ts,
      channel: `quo_call_${q.direction ?? "outbound"}`,
      contactId: null,
      dealId: null,
      companyId: null,
      phone: q.participant,
    });
  }

  const sms: MissedSms[] = ((quoMsgsRes.data ?? []) as QuoMsgDb[])
    .map((m) => {
      const ts = parseMs(m.created_at);
      if (!ts || !m.participant) return null;
      return {
        id: m.message_id,
        ts,
        direction: parseQuoSmsDirection(m.direction),
        phone: m.participant,
        body: (m.body ?? "").replace(/\s+/g, " ").trim(),
      };
    })
    .filter((x): x is MissedSms => Boolean(x));

  const openTasks: MissedTask[] = ((openTasksRes.data ?? []) as ActDb[])
    .map((t) => {
      const dueAtMs = parseMs(t.due_at);
      if (!dueAtMs) return null;
      return {
        id: t.hubspot_id,
        subject: (t.subject ?? "Follow-up task").trim(),
        dueAtMs,
        ownerId: t.owner_id,
        contactId: t.contact_hubspot_id,
        dealId: t.deal_hubspot_id,
        companyId: t.company_hubspot_id,
      };
    })
    .filter((x): x is MissedTask => Boolean(x));

  const readaiCalls: MissedReadAiCall[] = ((readaiRes.data ?? []) as ReadAiDb[])
    .map((r) => {
      const ts = parseMs(r.started_at);
      if (!ts) return null;
      const ex = (r.extracted ?? {}) as Record<string, unknown>;
      const internalEmail = (r.participants ?? [])
        .map((p) => (p.email ?? "").trim().toLowerCase())
        .find((e) => e.endsWith("@silentwitness.ai")) ?? null;
      return {
        sessionId: r.session_id,
        ts,
        title: r.title,
        firmName: typeof ex.firm_name === "string" ? ex.firm_name : null,
        nextStep: typeof ex.next_step === "string" && ex.next_step.trim() ? ex.next_step.trim() : null,
        priceConcerns: typeof ex.price_concerns === "string" && ex.price_concerns.trim() ? ex.price_concerns.trim() : null,
        companyId: r.hubspot_company_id,
        dealId: r.hubspot_deal_id,
        contactIds: r.hubspot_contact_ids ?? [],
        ownerEmail: internalEmail,
      };
    })
    .filter((x): x is MissedReadAiCall => Boolean(x));

  return detectMissedOpportunities({
    nowMs,
    portalId: env.hubspotPortalId(),
    dashboardBase: DASHBOARD_BASE,
    owners,
    companies: missedCompanies,
    contacts: missedContacts,
    deals: missedDeals,
    emails: liveEmails,
    sms,
    touches,
    openTasks,
    readaiCalls,
    scheduledEntityKeys: opts.scheduledEntityKeys,
  });
}

// ---------------------------------------------------------------------------
// Daily 7:00 AM PT direct-message runner for Alex & Chris
// ---------------------------------------------------------------------------
export interface DailyMissedDmOptions {
  dryRun?: boolean;
  force?: boolean;
  /** Override recipients (defaults to Alex & Chris). */
  recipients?: string[];
}

export interface DailyMissedDmResult {
  skipped?: string;
  day: string;
  dryRun: boolean;
  totalTeamFlagged: number;
  counts: Record<MissedOpportunityCategory, number>;
  delivery: {
    botConfigured: boolean;
    dms: {
      rep: string;
      email: string;
      flagged: number;
      sent: boolean;
      note?: string;
    }[];
  };
  preview?: {
    repDms: {
      email: string;
      name: string;
      flagged: number;
      counts: Record<MissedOpportunityCategory, number>;
      topItems: {
        category: MissedOpportunityCategory;
        firmOrName: string;
        contactName: string | null;
        waitingLabel: string;
        summary: string;
        recommendedAction: string;
        hubspotUrl: string | null;
      }[];
      messages: SlackMessagePayload[];
    }[];
  };
}

export async function runDailyMissedOpportunitiesDm(
  opts: DailyMissedDmOptions = {},
): Promise<DailyMissedDmResult> {
  const sb = supabaseService();
  const now = new Date();
  const dryRun = Boolean(opts.dryRun);
  const force = Boolean(opts.force);

  const { data: settingRow } = await sb.from("settings").select("value").eq("key", SETTING_KEY).maybeSingle();
  const lastSentDay = typeof settingRow?.value === "string" ? settingRow.value : null;

  const decision = shouldRunMissedOpportunities(now, lastSentDay);
  const day = decision.day;

  if (!dryRun && !force && !decision.run) {
    return {
      skipped: decision.reason,
      day,
      dryRun,
      totalTeamFlagged: 0,
      counts: { unanswered_email: 0, no_show_unfollowed: 0, cold_lead: 0, needs_attention: 0 },
      delivery: { botConfigured: Boolean(env.slackBotToken()), dms: [] },
    };
  }

  const recipientEmails = (opts.recipients && opts.recipients.length
    ? opts.recipients
    : [...MISSED_OPPS_DEFAULT_RECIPIENTS]
  )
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));

  const [report, ownersRes] = await Promise.all([
    collectMissedOpportunities({ now }),
    sb.from("crm_owners").select("owner_id, email, first_name, last_name"),
  ]);

  const ownerNameByEmail = new Map<string, string>();
  for (const o of (ownersRes.data ?? []) as { email: string | null; first_name: string | null; last_name: string | null }[]) {
    const em = (o.email ?? "").trim().toLowerCase();
    if (!em) continue;
    const nm = [o.first_name, o.last_name].filter(Boolean).join(" ").trim();
    if (nm) ownerNameByEmail.set(em, nm);
  }

  const byRep = groupMissedByRep(report);
  const dayLabel = formatDayLabel(day);
  const botConfigured = Boolean(env.slackBotToken());

  const targets = recipientEmails.map((email) => {
    const items = byRep.get(email) ?? [];
    const fallbackName = email.split("@")[0];
    const name = ownerNameByEmail.get(email) ?? (fallbackName.charAt(0).toUpperCase() + fallbackName.slice(1));
    const counts: Record<MissedOpportunityCategory, number> = {
      unanswered_email: 0,
      no_show_unfollowed: 0,
      cold_lead: 0,
      needs_attention: 0,
    };
    for (const it of items) counts[it.category]++;
    return {
      email,
      name,
      items,
      counts,
      messages: formatDailyMissedOpportunitiesDm(dayLabel, name, items),
    };
  });

  const delivery: DailyMissedDmResult["delivery"] = { botConfigured, dms: [] };

  if (!dryRun) {
    for (const t of targets) {
      if (!botConfigured) {
        delivery.dms.push({ rep: t.name, email: t.email, flagged: t.items.length, sent: false, note: "SLACK_BOT_TOKEN not set" });
        continue;
      }
      try {
        const user = await lookupSlackUserByEmail(t.email);
        if (!user) {
          delivery.dms.push({ rep: t.name, email: t.email, flagged: t.items.length, sent: false, note: "Slack user not found for email" });
          continue;
        }
        const dmChannel = await openDmChannel(user.id);
        await postBotMessages(dmChannel, t.messages);
        delivery.dms.push({ rep: t.name, email: t.email, flagged: t.items.length, sent: true });
      } catch (e) {
        delivery.dms.push({
          rep: t.name,
          email: t.email,
          flagged: t.items.length,
          sent: false,
          note: e instanceof Error ? e.message : String(e),
        });
      }
    }

    if (delivery.dms.some((d) => d.sent) && !opts.recipients?.length) {
      await must("settings missed_opps_last_sent_day", sb.from("settings").upsert(
        { key: SETTING_KEY, value: day, updated_at: now.toISOString() },
        { onConflict: "key" },
      ));
    }
  }

  return {
    day,
    dryRun,
    totalTeamFlagged: report.total,
    counts: report.counts,
    delivery,
    ...(dryRun
      ? {
        preview: {
          repDms: targets.map((t) => ({
            email: t.email,
            name: t.name,
            flagged: t.items.length,
            counts: t.counts,
            topItems: t.items.slice(0, 12).map((i) => ({
              category: i.category,
              firmOrName: i.firmOrName,
              contactName: i.contactName,
              waitingLabel: i.waitingLabel,
              summary: i.summary,
              recommendedAction: i.recommendedAction,
              hubspotUrl: i.hubspotUrl,
            })),
            messages: t.messages,
          })),
        },
      }
      : {}),
  };
}
