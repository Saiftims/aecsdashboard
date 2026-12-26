-- One row per automatic stage move, so a recorded fact moves a deal ONCE and a
-- rep who then moves it by hand is never overruled. `baseline` rows are facts
-- that already held when automatic moves were switched on: recorded, not acted on.
create table if not exists stage_moves (
  key text primary key,
  subject text not null,
  pipeline text not null,
  deal_id text,
  company_hubspot_id text,
  from_stage text,
  to_stage text not null,
  why text not null,
  baseline boolean not null default false,
  created_at timestamptz not null default now(),
  applied_at timestamptz
);
create index if not exists idx_stage_moves_company on stage_moves (company_hubspot_id);
alter table stage_moves enable row level security;
drop policy if exists read_all_stage_moves on stage_moves;
create policy read_all_stage_moves on stage_moves for select to authenticated using (true);
