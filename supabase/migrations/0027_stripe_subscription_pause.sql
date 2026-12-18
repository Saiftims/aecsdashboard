-- Track Stripe subscription pauses (both status='paused' and active subscriptions
-- with pause_collection set in Stripe Dashboard).
alter table stripe_subscriptions
  add column if not exists is_paused boolean not null default false,
  add column if not exists pause_behavior text,
  add column if not exists pause_resumes_at timestamptz;
