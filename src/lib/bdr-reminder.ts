/** BDR call reminder DM via the Silent Witness Slack bot.
 *
 * Collects recent leads (last `hours`, default 24h) plus any uncalled
 * FlyTech-qualified Meta leads from the sheet over the past `flytechDays`
 * (default 4d, covering gaps when the Meta token is down), checks Quo call/SMS
 * history so Alex sees who still has 0 dials, and formats a prioritized Slack
 * Block Kit DM putting Meta / FlyTech leads first. */
import { env } from "@/lib/env";
import { hsRequest, type HsObject } from "@/lib/hubspot/client";
import { SALES_PIPELINE_ID, SALES_STAGE_LABELS } from "@/lib/hubspot/stages";
import { loadMetaSheetRows } from "@/lib/meta-leads";
import {
  lookupSlackUserByEmail,
  openDmChannel,
  postBotMessages,
  type SlackBlock,
  type SlackMessagePayload,
} from "@/lib/slack/client";
import { selectAll, supabaseService } from "@/lib/supabase/server";

export interface BdrLeadItem {
  priority: "flytech_meta" | "meta_other" | "other_24h";
  name: string;
  firm: string | null;
  email: string | null;
  phone: string | null;
  arrivedAt: string;
  source: string;
  dealId: string | null;
  contactId: string | null;
  stageLabel: string | null;
  calledCount: number;
  lastCallAt: string | null;
  smsCount: number;
  note?: string;
}

const normDigits = (phone: string | null | undefined): string => {
  const d = (phone ?? "").replace(/\D+/g, "");
  return d.length >= 10 ? d.slice(-10) : "";
};

const fmtPt = (iso: string): string => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }) + " PT";
};

function leadLine(l: BdrLeadItem, portalId: string): string {
  const link = l.dealId
    ? `<https://app-eu1.hubspot.com/contacts/${portalId}/record/0-3/${l.dealId}|${l.name}>`
    : l.contactId
      ? `<https://app-eu1.hubspot.com/contacts/${portalId}/record/0-1/${l.contactId}|${l.name}>`
      : l.name;
  const firm = l.firm && l.firm.toLowerCase() !== l.name.toLowerCase() ? ` — *${l.firm}*` : "";
  const contact = [l.phone ? `\`${l.phone}\`` : null, l.email].filter(Boolean).join(" · ");
  const callBadge =
    l.calledCount === 0
      ? ":red_circle: *0 calls yet*"
      : `:telephone_receiver: ${l.calledCount} call${l.calledCount === 1 ? "" : "s"} (last ${fmtPt(l.lastCallAt!)})`;
  const extras = [
    l.stageLabel ? l.stageLabel : null,
    l.smsCount > 0 ? `${l.smsCount} SMS` : null,
    l.note ?? null,
  ].filter(Boolean).join(" · ");
  return `• *${link}*${firm}\n  ${contact || "no phone/email"} · ${l.source} · ${fmtPt(l.arrivedAt)}\n  ${callBadge}${extras ? ` · ${extras}` : ""}`;
}

export function formatBdrReminderDm(args: {
  repFirstName: string;
  hours: number;
  leads: BdrLeadItem[];
  portalId: string;
}): SlackMessagePayload {
  const flytech = args.leads.filter((l) => l.priority === "flytech_meta");
  const metaOther = args.leads.filter((l) => l.priority === "meta_other");
  const other24h = args.leads.filter((l) => l.priority === "other_24h");

  const blocks: SlackBlock[] = [
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `Hey ${args.repFirstName} :wave: — make sure to call these leads that came in over the last *${args.hours} hours*, prioritizing the ones that came in via *Meta through FlyTech* first.`,
      },
    },
  ];

  if (flytech.length) {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:fire: *Priority 1 — Meta via FlyTech (${flytech.length})*\n_(Last ${args.hours}h + recent uncalled FlyTech sheet MQLs while the Meta API key is being refreshed)_`,
      },
    });
    for (const l of flytech) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: leadLine(l, args.portalId) } });
    }
  }

  if (metaOther.length) {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:loudspeaker: *Priority 2 — Other Meta Ad Form Leads (last ${args.hours}h, ${metaOther.length})*`,
      },
    });
    for (const l of metaOther) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: leadLine(l, args.portalId) } });
    }
  }

  if (other24h.length) {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `:clipboard: *Other New Leads (last ${args.hours}h, ${other24h.length})*`,
      },
    });
    for (const l of other24h) {
      blocks.push({ type: "section", text: { type: "mrkdwn", text: leadLine(l, args.portalId) } });
    }
  }

  if (!args.leads.length) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `No uncalled leads found in the last ${args.hours} hours.` },
    });
  }

  blocks.push({
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: "Note: Meta MQL Slack pings are running off the FlyTech sheet until the Meta API key is rotated. Reply here anytime if you want a full dossier on any of these firms.",
      },
    ],
  });

  return {
    text: `Hey ${args.repFirstName} — make sure to call these ${args.leads.length} leads from the last ${args.hours} hours (prioritizing Meta via FlyTech first).`,
    blocks,
  };
}

const OBVIOUS_JUNK_RE = /\b(donny b trump|crazy town|retired|u\.s\. navy|us navy)\b/i;

export async function collectBdrReminderLeads(opts: {
  hours?: number;
  flytechLookbackDays?: number;
} = {}): Promise<BdrLeadItem[]> {
  const hours = opts.hours ?? 24;
  const flytechDays = opts.flytechLookbackDays ?? 4;
  const nowMs = Date.now();
  const since24hMs = nowMs - hours * 3_600_000;
  const sinceFlytechMs = nowMs - flytechDays * 86_400_000;
  const sb = supabaseService();

  const [sheet, hsContactsRes, hsDealsRes] = await Promise.all([
    loadMetaSheetRows({ noStore: true }),
    hsRequest<{ results: HsObject[] }>("POST", "/crm/v3/objects/contacts/search", {
      filterGroups: [{ filters: [{ propertyName: "createdate", operator: "GTE", value: String(since24hMs) }] }],
      sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
      properties: [
        "firstname", "lastname", "email", "phone", "company", "createdate",
        "hs_analytics_source", "first_conversion_event_name", "sw_lead_source",
      ],
      limit: 50,
    }).catch(() => ({ results: [] as HsObject[] })),
    hsRequest<{ results: HsObject[] }>("POST", "/crm/v3/objects/deals/search", {
      filterGroups: [{ filters: [
        { propertyName: "createdate", operator: "GTE", value: String(since24hMs) },
        { propertyName: "pipeline", operator: "EQ", value: SALES_PIPELINE_ID },
      ] }],
      sorts: [{ propertyName: "createdate", direction: "DESCENDING" }],
      properties: ["dealname", "dealstage", "createdate", "hubspot_owner_id", "sw_lead_source", "sw_meta_ad"],
      limit: 50,
    }).catch(() => ({ results: [] as HsObject[] })),
  ]);

  const seenEmails = new Set<string>();
  const items: BdrLeadItem[] = [];

  // Map cached contacts & deals by email so every sheet lead links straight to HubSpot.
  const [cachedContacts, cachedDeals] = await Promise.all([
    selectAll<{ hubspot_id: string; email: string | null; properties: Record<string, unknown> | null }>(
      "contacts", "hubspot_id, email, properties",
    ),
    selectAll<{ hubspot_id: string; name: string | null; stage: string | null; stage_label: string | null; primary_contact_id: string | null; hs_created_at: string | null }>(
      "deals", "hubspot_id, name, stage, stage_label, primary_contact_id, hs_created_at",
    ),
  ]);
  const contactByEmail = new Map<string, string>();
  const contactById = new Map<string, { email: string | null; phone: string | null }>();
  for (const c of cachedContacts) {
    const email = c.email?.trim().toLowerCase() ?? null;
    const phone = String(c.properties?.phone ?? "").trim() || null;
    contactById.set(c.hubspot_id, { email, phone });
    if (email) contactByEmail.set(email, c.hubspot_id);
  }
  cachedDeals.sort((a, b) => (b.hs_created_at ?? "").localeCompare(a.hs_created_at ?? ""));
  const dealByContact = new Map<string, { id: string; stageLabel: string | null }>();
  const contactByDeal = new Map<string, string>();
  for (const d of cachedDeals) {
    if (d.primary_contact_id) contactByDeal.set(d.hubspot_id, d.primary_contact_id);
    if (!d.primary_contact_id || dealByContact.has(d.primary_contact_id)) continue;
    dealByContact.set(d.primary_contact_id, {
      id: d.hubspot_id,
      stageLabel: d.stage_label ?? (d.stage ? SALES_STAGE_LABELS[d.stage] ?? d.stage : null),
    });
  }

  // Booking tab lookup so we flag anyone who already booked a demo.
  const bookedEmails = new Set(
    (sheet ?? []).filter((r) => r.tab === "booking" && r.email).map((r) => r.email.toLowerCase()),
  );

  // 1. FlyTech sheet Meta Form leads (last 24h + uncalled recent FlyTech leads since token outage)
  const formRows = (sheet ?? [])
    .filter((r) => r.tab === "form" && r.at && Date.parse(r.at) >= sinceFlytechMs)
    .sort((a, b) => Date.parse(b.at!) - Date.parse(a.at!));

  for (const r of formRows) {
    const email = (r.email ?? "").trim().toLowerCase();
    if (!email || seenEmails.has(email)) continue;
    seenEmails.add(email);
    const cid = contactByEmail.get(email) ?? null;
    const deal = cid ? dealByContact.get(cid) ?? null : null;
    items.push({
      priority: "flytech_meta",
      name: r.name || email,
      firm: r.company || null,
      email,
      phone: r.phone || null,
      arrivedAt: r.at!,
      source: `Meta via FlyTech${r.firmType ? ` (${r.firmType})` : ""}`,
      dealId: deal?.id ?? null,
      contactId: cid,
      stageLabel: deal?.stageLabel ?? null,
      calledCount: 0,
      lastCallAt: null,
      smsCount: 0,
      note: bookedEmails.has(email) ? "booked demo on Calendly — confirm / prep call" : undefined,
    });
  }

  // 2. Other Meta Lead Ads contacts in HubSpot from the last `hours`
  for (const c of hsContactsRes.results ?? []) {
    const p = c.properties ?? {};
    const conv = String(p.first_conversion_event_name ?? "");
    const src = String(p.hs_analytics_source ?? "");
    if (!/facebook lead ads/i.test(conv) && src !== "PAID_SOCIAL") continue;
    const email = String(p.email ?? "").trim().toLowerCase();
    if (email && seenEmails.has(email)) continue;
    const name = `${p.firstname ?? ""} ${p.lastname ?? ""}`.trim() || email || "Unknown";
    const firm = String(p.company ?? "").trim() || null;
    if (OBVIOUS_JUNK_RE.test(`${name} ${firm ?? ""}`)) continue;
    if (email) seenEmails.add(email);
    const deal = dealByContact.get(c.id) ?? null;
    items.push({
      priority: "meta_other",
      name,
      firm,
      email: email || null,
      phone: String(p.phone ?? "").trim() || null,
      arrivedAt: String(p.createdate ?? new Date().toISOString()),
      source: "Meta Lead Ad (not on FlyTech sheet yet)",
      dealId: deal?.id ?? null,
      contactId: c.id,
      stageLabel: deal?.stageLabel ?? null,
      calledCount: 0,
      lastCallAt: null,
      smsCount: 0,
    });
  }

  // 3. Other new HubSpot deals in the last `hours` (Outreach / inbound)
  for (const d of hsDealsRes.results ?? []) {
    const p = d.properties ?? {};
    const stage = String(p.dealstage ?? "");
    const dealName = String(p.dealname ?? "").trim();
    if (!dealName) continue;
    // Skip if already listed via email/deal
    if (items.some((i) => i.dealId === d.id)) continue;
    const cid = contactByDeal.get(d.id) ?? null;
    const cInfo = cid ? contactById.get(cid) : undefined;
    items.push({
      priority: "other_24h",
      name: dealName,
      firm: null,
      email: cInfo?.email ?? null,
      phone: cInfo?.phone ?? null,
      arrivedAt: String(p.createdate ?? new Date().toISOString()),
      source: String(p.sw_lead_source ?? "").trim() || "HubSpot new deal (24h)",
      dealId: d.id,
      contactId: cid,
      stageLabel: SALES_STAGE_LABELS[stage] ?? stage,
      calledCount: 0,
      lastCallAt: null,
      smsCount: 0,
    });
  }

  // Hydrate Quo call & SMS counts for every lead with a phone number
  const digits = [...new Set(items.map((i) => normDigits(i.phone)).filter(Boolean))];
  if (digits.length) {
    const sinceQuo = new Date(nowMs - 14 * 86_400_000).toISOString();
    const [{ data: qCalls }, { data: qMsgs }] = await Promise.all([
      sb.from("quo_calls")
        .select("participant, created_at, direction")
        .gte("created_at", sinceQuo)
        .order("created_at", { ascending: false })
        .limit(3000),
      sb.from("quo_messages")
        .select("participant, created_at, direction")
        .gte("created_at", sinceQuo)
        .order("created_at", { ascending: false })
        .limit(3000),
    ]);
    const callsByPhone = new Map<string, string[]>();
    for (const c of (qCalls ?? []) as { participant: string | null; created_at: string }[]) {
      const k = normDigits(c.participant);
      if (!k) continue;
      callsByPhone.set(k, [...(callsByPhone.get(k) ?? []), c.created_at]);
    }
    const smsByPhone = new Map<string, number>();
    for (const m of (qMsgs ?? []) as { participant: string | null }[]) {
      const k = normDigits(m.participant);
      if (!k) continue;
      smsByPhone.set(k, (smsByPhone.get(k) ?? 0) + 1);
    }
    for (const item of items) {
      const k = normDigits(item.phone);
      if (!k) continue;
      const calls = callsByPhone.get(k) ?? [];
      item.calledCount = calls.length;
      item.lastCallAt = calls[0] ?? null;
      item.smsCount = smsByPhone.get(k) ?? 0;
    }
  }

  // Keep all last-24h leads plus any uncalled FlyTech leads from the outage window
  return items.filter((item) => {
    const ageMs = nowMs - Date.parse(item.arrivedAt);
    if (ageMs <= hours * 3_600_000) return true;
    return item.priority === "flytech_meta" && item.calledCount === 0;
  });
}

export async function sendBdrReminder(opts: {
  recipientEmail?: string;
  hours?: number;
  flytechLookbackDays?: number;
  dryRun?: boolean;
} = {}) {
  const recipientEmail = (opts.recipientEmail ?? "alex@silentwitness.ai").trim().toLowerCase();
  const hours = opts.hours ?? 24;
  const leads = await collectBdrReminderLeads({
    hours,
    flytechLookbackDays: opts.flytechLookbackDays ?? 4,
  });
  const portalId = env.hubspotPortalId();
  const firstName = recipientEmail.startsWith("alex@") ? "Alex" : recipientEmail.split("@")[0];
  const payload = formatBdrReminderDm({ repFirstName: firstName, hours, leads, portalId });

  if (opts.dryRun) {
    return { ok: true, dryRun: true, recipientEmail, leadCount: leads.length, leads, payload };
  }

  const user = await lookupSlackUserByEmail(recipientEmail);
  if (!user) throw new Error(`Slack user not found for ${recipientEmail}`);
  const dmChannel = await openDmChannel(user.id);
  const posted = await postBotMessages(dmChannel, [payload]);
  return {
    ok: true,
    dryRun: false,
    recipientEmail,
    slackUserId: user.id,
    slackUserName: user.name,
    dmChannel,
    leadCount: leads.length,
    sent: posted.sent,
    ts: posted.ts,
    leads,
  };
}
