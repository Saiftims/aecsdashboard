-- Apollo delivers a revealed phone number ONLY to a webhook, never in the API
-- response that asked for it (people/bulk_match with reveal_phone_number).
-- /api/webhooks/apollo stores each delivery here, one row per Apollo person
-- id, so the pull script on the owner's machine can read the numbers back
-- (owner, 2026-12-08: personal-injury owners and partners for the in-house
-- Meta audience). `phone_numbers` is Apollo's own array (raw_number,
-- sanitized_number, type_cd, status_cd, confidence_cd ...). A delivery whose
-- shape is not recognised is kept whole under a `raw:` id rather than
-- dropped, because the number was paid for.
create table if not exists apollo_phone_reveals (
  person_id text primary key,
  status text,
  phone_numbers jsonb not null default '[]'::jsonb,
  payload jsonb,
  received_at timestamptz not null default now()
);

-- Personal phone numbers: no policy, so only the service role reads them.
alter table apollo_phone_reveals enable row level security;
