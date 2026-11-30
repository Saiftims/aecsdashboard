-- Connected Read.ai accounts are now POLLED for new calls every 10 minutes
-- (pollConnected in lib/sync/readai-backfill.ts), so opening the connect
-- link is all a rep has to do - no webhook to add in Read.ai. `last_poll_at`
-- is the last time an account's newest meetings were read successfully; the
-- /health trap `readai_account_unread` goes red when it stops moving (a
-- revoked or expired refresh token would otherwise fail silently).
alter table readai_accounts add column if not exists last_poll_at timestamptz;
-- Start the clock now for accounts already connected, so the trap does not
-- fire in the minutes before the first poll runs.
update readai_accounts set last_poll_at = now() where last_poll_at is null;
