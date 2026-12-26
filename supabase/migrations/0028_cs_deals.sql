-- Customer Success pipeline deals (HubSpot pipeline 3998848195), one per firm.
-- Kept OUT of `deals` on purpose: every funnel, "revenue won", MQL and owner
-- report reads `deals` whole and none of them filters by pipeline, so a CS deal
-- there would count as a lead or a win. A separate table keeps every existing
-- and future reader of `deals` sales-only without each having to remember.
create table if not exists cs_deals (
  hubspot_id text primary key,
  name text,
  stage text,
  stage_label text,
  owner_id text,
  company_hubspot_id text references companies (hubspot_id),
  primary_contact_id text,
  properties jsonb not null default '{}'::jsonb,
  hs_created_at timestamptz,
  hs_updated_at timestamptz,
  updated_at timestamptz not null default now()
);

create index if not exists idx_cs_deals_company on cs_deals (company_hubspot_id);
create index if not exists idx_cs_deals_stage on cs_deals (stage);

alter table cs_deals enable row level security;
drop policy if exists read_all_cs_deals on cs_deals;
create policy read_all_cs_deals on cs_deals for select to authenticated using (true);
