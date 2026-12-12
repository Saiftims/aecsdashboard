-- Audit log for the additive HubSpot record reconciler (/api/cron/reconcile-contacts).
-- Records every contact created, missing field filled (e.g. phone from Stripe or
-- Calendly), and company association added across all org sources.
-- The reconciler NEVER deletes records and NEVER overwrites non-empty fields.

create table if not exists hubspot_reconcile_log (
  id bigserial primary key,
  created_at timestamptz not null default now(),
  action text not null,                 -- created_contact | enriched_contact | associated_company
  hubspot_contact_id text not null,
  source text not null,                 -- e.g. readai, calendly, quo_call, quo_sms, quo_contact, meta_leads, stripe, posthog, cases, hs_email
  key_type text not null,               -- email | phone
  key_value text not null,
  fields_written text[] not null default '{}',
  company_hubspot_id text,
  note text
);

create index if not exists idx_hubspot_reconcile_log_created on hubspot_reconcile_log (created_at desc);
create index if not exists idx_hubspot_reconcile_log_contact on hubspot_reconcile_log (hubspot_contact_id);

alter table hubspot_reconcile_log enable row level security;
drop policy if exists read_all_hubspot_reconcile_log on hubspot_reconcile_log;
create policy read_all_hubspot_reconcile_log on hubspot_reconcile_log
  for select to authenticated using (true);
