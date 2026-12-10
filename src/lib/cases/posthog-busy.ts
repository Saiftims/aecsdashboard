/** Is this error PostHog's own trouble - transient on their side - rather
 * than ours?
 *
 * True for a rate limit (429) and for ANY 5xx from the query endpoint:
 * 503 `clickhouse_at_capacity`, 504 execution-time limit, 502 from the
 * gateway, and 500 `server_error` / `network_error` ("The database had a
 * temporary problem while it ran this query. Wait a few minutes"). The 500
 * was missing until 2026-12-10: three such minutes in a row (11:10-11:12
 * UTC) were recorded as real failures and posted "Sync failed twice in a
 * row" to Slack, which is exactly what the busy-minute rule exists to stop.
 * A bad query is a 4xx, so a bug of ours still fails loudly on the first hit. */
export function isPostHogBusy(error: string): boolean {
  return /PostHog query -> (429|5\d\d)\b/.test(error)
    || /clickhouse_at_capacity|max execution time|too busy right now/i.test(error);
}
