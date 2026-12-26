/** HubSpot -> Supabase cache sync (idempotent upserts keyed by HubSpot id).
 * Incremental via the search API (hs_lastmodifieddate); full for backfills. */
import {
  HubSpotError, hsListAll, hsListModifiedSince, hsListOwners, hsRequest,
  type HsObject,
} from "@/lib/hubspot/client";
import { CS_PIPELINE_ID, CS_STAGE_LABELS, SALES_STAGE_LABELS, isSalesPipeline } from "@/lib/hubspot/stages";
import {
  HS_COMMUNICATION_CHANNELS, callOutcome, channelFromText, placedByHubSpot,
} from "@/lib/activity-channels";
import { env } from "@/lib/env";
import { must, selectAll, supabaseService } from "@/lib/supabase/server";

/** Interview/hiring candidates and staff that a connected HubSpot integration
 * keeps re-creating as deals (they default into "Demo Scheduled" and flood the
 * pipeline). Self-heal: never ingest them, and delete them from HubSpot on
 * sight so they can't return regardless of the upstream integration.
 *
 * Keep in sync with `config.BLOCKED_DEAL_NAMES` in the Python agent - both
 * sides delete independently, and a name missing here still reaches the cache
 * even when the agent removes it from HubSpot. */
const BLOCKED_DEAL_NAME = /laura\s*saint\s*clair|nathan\s*nale|chris\s*sanz/i;

const COMPANY_PROPS = [
  "name", "domain", "hubspot_owner_id",
  "sw_internal_firm_id", "sw_customer_status", "sw_cs_owner_id", "sw_ae_owner_id",
  "sw_estimated_monthly_case_volume", "sw_case_volume_tier",
  "sw_total_caseload", "sw_caseload_notes",
  // Size segment + headcount. Without these the cache can never see a segment
  // a rep changes in HubSpot, so the dashboard would keep serving the stale
  // firm_segment column forever.
  "sw_firm_segment", "numberofemployees",
  // The human-set monthly case target. Must be cached: the rollup treats it as
  // the one true override and derives from the segment when it is absent.
  "sw_monthly_case_target",
  "sw_subscription_monthly_amount", "sw_subscription_end_date",
  "sw_active_champion", "sw_onboarding_status",
  "sw_expansion_potential", "sw_at_risk_reason", "sw_health_override",
  "address", "city", "state", "zip", "country",
  "linkedin_company_page", "facebook_company_page", "sw_instagram_url",
];

const CONTACT_PROPS = [
  "email", "firstname", "lastname", "phone", "company", "jobtitle",
  "lifecyclestage", "hubspot_owner_id", "hs_analytics_source",
  "hs_analytics_source_data_1", "createdate",
  "sw_contact_role", "sw_lead_source", "sw_lead_source_detail",
  "sw_original_campaign", "sw_meta_campaign", "sw_meta_adset", "sw_meta_ad",
  "sw_mql_date", "sw_first_contact_date",
  "sw_last_meaningful_contact_date", "sw_qualification_status",
  "sw_primary_objection", "sw_next_step", "sw_next_step_date",
  "sw_champion_status",
  "hs_linkedin_url", "sw_facebook_url", "sw_instagram_url",
];

const DEAL_PROPS = [
  "dealname", "dealstage", "pipeline", "amount", "hubspot_owner_id",
  "createdate", "closedate", "hs_lastmodifieddate",
  "sw_lead_source", "sw_meta_campaign", "sw_meta_adset", "sw_meta_ad",
  "sw_first_response_hours", "sw_qualification_status",
  "sw_demo_date", "sw_demo_completed", "sw_demo_outcome", "sw_demo_booked_by", "sw_demo_booked_at",
  "sw_estimated_monthly_case_volume",
  "sw_case_volume_tier",
  "sw_first_case_identified", "sw_first_case_target_date", "sw_first_case_committed",
  "sw_closed_lost_reason", "sw_primary_objection", "sw_competitor",
  "sw_handoff_completed", "sw_handoff_accepted_by_cs", "sw_next_step",
  "sw_next_step_date", "sw_activation_stage", "sw_onboarding_date",
  "sw_onboarding_completed", "sw_first_case_identified_date",
  "sw_first_case_submitted_date", "sw_first_case_delivered_date",
  "sw_activation_date", "sw_second_case_date", "sw_last_case_date",
  "sw_cases_last_30_days", "sw_cases_lifetime", "sw_usage_status",
  "sw_health_score", "sw_at_risk_reason", "sw_reactivation_status",
  "sw_handoff_summary", "sw_demo_recording_url",
  // Commercial status and onboarding, tracked apart from the stage (2026-12-26).
  "sw_plan_discussed", "sw_plan_chosen", "sw_account_invited_date",
  "sw_payment_link_sent_date", "sw_payment_received_date", "sw_agreement_executed_date",
  "sw_onboarding_appointment", "sw_onboarding_outcome", "sw_billed_outside_stripe",
  // When the deal entered its CURRENT stage. The per-stage-id variants
  // (hs_v2_date_entered_<stageId>) do not exist on this portal; this generic
  // one does, and dates hand-moved Demo Completed deals for demo stamping.
  "hs_v2_date_entered_current_stage",
];

const ENGAGEMENTS: Record<string, string[]> = {
  calls: ["hs_timestamp", "hs_call_title", "hs_call_body", "hs_call_direction",
          "hs_call_disposition", "hubspot_owner_id",
          // Where the record came from, so a call dialled through HubSpot can
          // be told from Quo's copy of a Quo call (see placedByHubSpot). The
          // detail is the connected app's name, kept for checking the cache.
          "hs_object_source", "hs_object_source_detail_1", "hs_call_source",
          "hs_call_to_number", "hs_call_from_number"],
  meetings: ["hs_timestamp", "hs_meeting_title", "hs_meeting_body",
             "hs_meeting_outcome", "hs_meeting_start_time", "hubspot_owner_id"],
  notes: ["hs_timestamp", "hs_note_body", "hubspot_owner_id"],
  tasks: ["hs_timestamp", "hs_task_subject", "hs_task_body", "hs_task_status",
          "hs_task_type", "hubspot_owner_id", "hs_lastmodifieddate",
          "hs_task_completion_date"],
  // Requires the private app to have email scopes (sales-email-read,
  // crm.objects.emails.read, crm.schemas.emails.read). Until granted, this
  // fetch 403s and is skipped gracefully - everything else still syncs.
  emails: ["hs_timestamp", "hs_email_subject", "hs_email_direction",
           "hs_email_status", "hubspot_owner_id"],
  // SMS / WhatsApp / LinkedIn messages that arrive through a connected HubSpot
  // channel. The portal has none today (so this returns nothing), but wiring it
  // now means such touches classify themselves the day one is connected.
  communications: ["hs_timestamp", "hs_communication_body",
                   "hs_communication_channel_type", "hs_communication_logged_from",
                   "hubspot_owner_id"],
};

function assocIds(o: HsObject, kind: string): string[] {
  return (o.associations?.[kind]?.results ?? []).map((r) => r.id);
}

/** A HubSpot date property as something Postgres accepts for timestamptz:
 * the ISO string, or null. HubSpot sends "" for a cleared date. */
function ts(v: string | null | undefined): string | null {
  return v && !Number.isNaN(Date.parse(v)) ? v : null;
}

/** Whether an object's association list for `kind` is actually known.
 *
 * A full sync gets associations inline and HubSpot simply omits the key when an
 * object has none, so absence means "none". An incremental sync fills them in
 * afterwards and leaves the key off only when that lookup FAILED, so absence
 * means "unknown" - and writing null then would erase a live link. Callers omit
 * the column in that case so the cached value survives.
 */
function makeAssocKnown(mode: "full" | "incremental", sinceMs?: number) {
  const inline = mode === "full" || !sinceMs;
  return (o: HsObject, kind: string) => inline || o.associations?.[kind] !== undefined;
}

/** Parse structured markers from activity bodies written by the app's quick
 * logger, e.g. "[type:call][outcome:connected]". */
function parseMarker(body: string | null, key: string): string | null {
  if (!body) return null;
  const m = body.match(new RegExp(`\\[${key}:([a-z0-9_ -]+)\\]`, "i"));
  return m ? m[1].trim() : null;
}

/** On full syncs, remove cache rows that no longer exist in HubSpot (records
 * deleted in the CRM must disappear from the dashboard too).
 *
 * Reads the cached ids and deletes the missing ones in small batches rather
 * than sending one `NOT IN (<every live id>)` filter: that filter travels in
 * the request URL, and with thousands of ids it is too long to be accepted -
 * a failure the old version only logged, so the purge never ran and nobody
 * knew. Throws on a failed batch. Returns how many rows went. */
async function purgeStale(
  sb: ReturnType<typeof supabaseService>,
  table: string,
  keepIds: string[],
): Promise<number> {
  if (!keepIds.length) return 0;
  const keep = new Set(keepIds);
  const cached = await selectAll<{ hubspot_id: string }>(table, "hubspot_id");
  const gone = cached.map((r) => r.hubspot_id).filter((id) => !keep.has(id));
  const BATCH = 200;
  for (let i = 0; i < gone.length; i += BATCH) {
    await must(
      `purgeStale ${table} batch ${i / BATCH + 1}/${Math.ceil(gone.length / BATCH)}`,
      sb.from(table).delete().in("hubspot_id", gone.slice(i, i + BATCH)),
    );
  }
  return gone.length;
}

/** Incremental syncs only see records that still exist, so a deal deleted in
 * HubSpot stayed in the cache and kept counting as a new MQL. The Calendly
 * integration's bare re-created deals are deleted by the agent within hours,
 * and 40 of those (Furmanski / Castillo, 7-8 Oct 2026) read as Meta form fills
 * until purged. Recent deals are re-checked by id on every run; the whole
 * table is still only reconciled on a full sync. */
async function purgeDeletedRecentDeals(
  sb: ReturnType<typeof supabaseService>, table: "deals" | "cs_deals", days = 14,
) {
  const since = new Date(Date.now() - days * 86_400_000).toISOString();
  const { data } = await must(
    `purgeDeletedRecentDeals read ${table}`,
    sb.from(table).select("hubspot_id").gte("hs_created_at", since),
  );
  if (!data?.length) return 0;
  const ids = data.map((d) => d.hubspot_id as string);
  const alive = new Set<string>();
  for (let i = 0; i < ids.length; i += 100) {
    const res = await hsRequest<{ results?: { id: string }[] }>(
      "POST", "/crm/v3/objects/deals/batch/read",
      { inputs: ids.slice(i, i + 100).map((id) => ({ id })), properties: ["dealname"] },
    );
    for (const r of res.results ?? []) alive.add(r.id);
  }
  const gone = ids.filter((id) => !alive.has(id));
  if (!gone.length) return 0;
  await must(`purgeDeletedRecentDeals delete ${table}`, sb.from(table).delete().in("hubspot_id", gone));
  return gone.length;
}

export async function syncHubSpot(mode: "full" | "incremental", sinceMs?: number) {
  const sb = supabaseService();
  const stats: Record<string, number> = {};
  const fetchedIds: Record<string, string[]> = {};

  // Associations must be requested in BOTH modes. The search API used for
  // incremental syncs cannot return them, so they are batch-filled afterwards;
  // without that, an incremental sync would upsert every touched row with a null
  // company/contact link and erase associations that are still in HubSpot.
  const fetchObjects = async (object: string, props: string[], assoc?: string[]) =>
    mode === "full" || !sinceMs
      ? hsListAll(object, props, assoc)
      : hsListModifiedSince(object, props, sinceMs, assoc);
  const assocKnown = makeAssocKnown(mode, sinceMs);

  // ---- owners (small list; keeps per-rep reporting able to name people) ----
  let owners: Awaited<ReturnType<typeof hsListOwners>> = [];
  try {
    owners = await hsListOwners();
    stats.owners = owners.length;
  } catch (e) {
    // A roster READ hiccup must not fail the whole sync; a failed write below
    // does, like every other cache write.
    console.error("owner sync:", e instanceof Error ? e.message : e);
  }
  if (owners.length) {
    await must("crm_owners upsert", sb.from("crm_owners").upsert(owners, { onConflict: "owner_id" }));
  }

  // Every cache write below goes through `must`. Before that these upserts
  // were bare `await`s and supabase-js resolves a failed statement instead of
  // rejecting it, so `?full=1` reported success while persisting nothing - the
  // documented "full sync does not persist upserts" bug. A failed write now
  // throws, the run is recorded as an error and the route answers 500.

  // ---- companies ----
  const companies = await fetchObjects("companies", COMPANY_PROPS);
  stats.companies = companies.length;
  fetchedIds.companies = companies.map((c) => c.id);
  if (companies.length) {
    await must("companies upsert", sb.from("companies").upsert(
      companies.map((c) => ({
        hubspot_id: c.id,
        name: c.properties.name,
        domain: c.properties.domain,
        properties: c.properties,
        sw_account_id: c.properties.sw_internal_firm_id || null,
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "hubspot_id" },
    ));
  }

  // ---- contacts (associations to companies come from the company prop set by
  // HubSpot's domain auto-association; we fetch v4 assoc only in full mode) ----
  const contacts = await fetchObjects("contacts", CONTACT_PROPS, ["companies"]);
  stats.contacts = contacts.length;
  fetchedIds.contacts = contacts.map((c) => c.id);
  if (contacts.length) {
    await must("contacts upsert", sb.from("contacts").upsert(
      contacts.map((c) => ({
        hubspot_id: c.id,
        email: c.properties.email,
        first_name: c.properties.firstname,
        last_name: c.properties.lastname,
        ...(assocKnown(c, "companies")
          ? { company_hubspot_id: assocIds(c, "companies")[0] ?? null } : {}),
        owner_id: c.properties.hubspot_owner_id,
        lifecycle_stage: c.properties.lifecyclestage,
        properties: c.properties,
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "hubspot_id" },
    ));
  }

  // ---- deals ----
  const allDeals = await fetchObjects("deals", DEAL_PROPS, ["companies", "contacts"]);
  // Self-heal: drop blocked interview deals and delete them from HubSpot so the
  // upstream integration can't keep resurrecting them into the pipeline.
  const blockedDeals = allDeals.filter((d) => BLOCKED_DEAL_NAME.test(d.properties.dealname ?? ""));
  const liveDeals = allDeals.filter((d) => !BLOCKED_DEAL_NAME.test(d.properties.dealname ?? ""));
  // Sales deals go to `deals`, Customer Success deals to `cs_deals` (see
  // migration 0028). A deal in any other pipeline is cached in neither.
  const deals = liveDeals.filter((d) => isSalesPipeline(d.properties.pipeline));
  const csDeals = liveDeals.filter((d) => d.properties.pipeline === CS_PIPELINE_ID);
  if (env.hubspotWritesEnabled()) {
    for (const d of blockedDeals) {
      await hsRequest("DELETE", `/crm/v3/objects/deals/${d.id}`).catch(() => undefined);
    }
  }
  if (blockedDeals.length) stats.blockedDealsPurged = blockedDeals.length;
  stats.deals = deals.length;
  fetchedIds.deals = deals.map((d) => d.id);
  if (deals.length) {
    await must("deals upsert", sb.from("deals").upsert(
      deals.map((d) => ({
        hubspot_id: d.id,
        name: d.properties.dealname,
        pipeline: d.properties.pipeline,
        stage: d.properties.dealstage,
        stage_label: SALES_STAGE_LABELS[d.properties.dealstage ?? ""] ?? d.properties.dealstage,
        activation_stage: d.properties.sw_activation_stage || null,
        is_activation: Boolean(d.properties.sw_activation_stage),
        owner_id: d.properties.hubspot_owner_id,
        amount: d.properties.amount ? Number(d.properties.amount) : null,
        ...(assocKnown(d, "companies")
          ? { company_hubspot_id: assocIds(d, "companies")[0] ?? null } : {}),
        ...(assocKnown(d, "contacts")
          ? { primary_contact_id: assocIds(d, "contacts")[0] ?? null } : {}),
        properties: d.properties,
        // HubSpot returns "" (not null) for a date a rep has cleared, and
        // Postgres rejects "" for timestamptz. One cleared close date failed
        // every deals upsert for 38 h from 2026-11-05 22:59 and froze the
        // whole HubSpot cache. Never pass an empty string to a timestamp.
        hs_created_at: ts(d.properties.createdate),
        hs_updated_at: ts(d.properties.hs_lastmodifieddate),
        closed_at: ts(d.properties.closedate),
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "hubspot_id" },
    ));
  }

  // ---- customer success deals (their own table) ----
  stats.csDeals = csDeals.length;
  fetchedIds.cs_deals = csDeals.map((d) => d.id);
  if (csDeals.length) {
    await must("cs_deals upsert", sb.from("cs_deals").upsert(
      csDeals.map((d) => ({
        hubspot_id: d.id,
        name: d.properties.dealname,
        stage: d.properties.dealstage,
        stage_label: CS_STAGE_LABELS[d.properties.dealstage ?? ""] ?? d.properties.dealstage,
        owner_id: d.properties.hubspot_owner_id,
        ...(assocKnown(d, "companies")
          ? { company_hubspot_id: assocIds(d, "companies")[0] ?? null } : {}),
        ...(assocKnown(d, "contacts")
          ? { primary_contact_id: assocIds(d, "contacts")[0] ?? null } : {}),
        properties: d.properties,
        hs_created_at: ts(d.properties.createdate),
        hs_updated_at: ts(d.properties.hs_lastmodifieddate),
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "hubspot_id" },
    ));
  }
  // A deal dragged from one pipeline to the other must leave the old table, or
  // it would count in both until the next full sync.
  const notSales = liveDeals.filter((d) => !isSalesPipeline(d.properties.pipeline)).map((d) => d.id);
  const notCs = deals.map((d) => d.id);
  for (let i = 0; i < notSales.length; i += 200) {
    await must("deals pipeline-move delete", sb.from("deals").delete().in("hubspot_id", notSales.slice(i, i + 200)));
  }
  for (let i = 0; i < notCs.length; i += 200) {
    await must("cs_deals pipeline-move delete", sb.from("cs_deals").delete().in("hubspot_id", notCs.slice(i, i + 200)));
  }

  // ---- engagements (always full: volumes are small; search API not available
  // for all engagement types on all tiers) ----
  const activityIds: string[] = [];
  let engagementScopeMissing = false;
  for (const [kind, props] of Object.entries(ENGAGEMENTS)) {
    let rows;
    try {
      rows = await hsListAll(kind, props, ["contacts", "deals", "companies"]);
    } catch (e) {
      // Missing scope (e.g. emails before the private app is upgraded) must
      // not fail the whole sync - skip the kind and continue.
      if (e instanceof HubSpotError && e.status === 403) {
        stats[`${kind}_skipped_no_scope`] = 1;
        engagementScopeMissing = true;
        continue;
      }
      throw e;
    }
    stats[kind] = rows.length;
    // How many calls read as dialled through HubSpot. Zero while a rep is
    // using the dialer means the source properties are not what
    // placedByHubSpot expects, and those dials are still being dropped.
    if (kind === "calls") {
      stats.callsPlacedByHubSpot = rows.filter((r) => placedByHubSpot(r.properties)).length;
    }
    activityIds.push(...rows.map((r) => r.id));
    if (!rows.length) continue;
    await must(`activities upsert (${kind})`, sb.from("activities").upsert(
      rows.map((a) => {
        const body =
          a.properties.hs_call_body ?? a.properties.hs_meeting_body ??
          a.properties.hs_note_body ?? a.properties.hs_task_body ??
          a.properties.hs_communication_body ?? null;
        const subject =
          a.properties.hs_call_title ?? a.properties.hs_meeting_title ??
          a.properties.hs_task_subject ?? a.properties.hs_email_subject ?? null;
        return {
          hubspot_id: a.id,
          kind: kind.slice(0, -1), // call/meeting/note/task/communication
          owner_id: a.properties.hubspot_owner_id,
          subject,
          body,
          outcome:
            parseMarker(body, "outcome") ??
            callOutcome(a.properties.hs_call_disposition) ??
            a.properties.hs_meeting_outcome ??
            a.properties.hs_email_direction ??
            null,
          // The dashboard's own logger writes a [type:...] marker. Failing
          // that: a connected channel names itself, a custom HubSpot activity
          // type is honoured if the portal ever defines one, and finally a rep
          // logging straight into HubSpot can just open the note with the
          // channel ("LinkedIn: ...", "Texted - ...").
          activity_type:
            parseMarker(body, "type") ??
            HS_COMMUNICATION_CHANNELS[
              a.properties.hs_communication_channel_type ?? ""] ??
            (a.properties.hs_activity_type || null) ??
            channelFromText(subject) ??
            channelFromText(body),
          contact_hubspot_id: assocIds(a, "contacts")[0] ?? null,
          deal_hubspot_id: assocIds(a, "deals")[0] ?? null,
          company_hubspot_id: assocIds(a, "companies")[0] ?? null,
          occurred_at: ts(a.properties.hs_timestamp),
          due_at: kind === "tasks" ? ts(a.properties.hs_timestamp) : null,
          completed:
            kind === "tasks" ? a.properties.hs_task_status === "COMPLETED" : null,
          properties: a.properties,
          updated_at: new Date().toISOString(),
        };
      }),
      { onConflict: "hubspot_id" },
    ));
  }

  // Engagements are always fetched in full, so stale ones can always be purged
  // (unless a kind was skipped for missing scope - then the id list is partial);
  // core objects only on full mode (incremental fetches are partial by design).
  // A purge failure throws: the upserts above are already committed, so the
  // run is marked error and retried, and the error names the table and batch.
  if (!engagementScopeMissing) stats.activitiesPurged = await purgeStale(sb, "activities", activityIds);
  if (mode === "full") {
    stats.dealsPurged = await purgeStale(sb, "deals", fetchedIds.deals ?? []);
    stats.csDealsPurged = await purgeStale(sb, "cs_deals", fetchedIds.cs_deals ?? []);
    stats.contactsPurged = await purgeStale(sb, "contacts", fetchedIds.contacts ?? []);
    stats.companiesPurged = await purgeStale(sb, "companies", fetchedIds.companies ?? []);
  } else {
    stats.deletedDealsPurged = await purgeDeletedRecentDeals(sb, "deals");
    stats.deletedCsDealsPurged = await purgeDeletedRecentDeals(sb, "cs_deals");
  }

  return stats;
}
