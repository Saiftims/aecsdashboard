import { describe, expect, it } from "vitest";
import { isPostHogBusy } from "../src/lib/cases/posthog-busy";

describe("isPostHogBusy", () => {
  it("treats PostHog's 500 'temporary problem' as their trouble (the 10 Dec 2026 alert)", () => {
    expect(isPostHogBusy('PostHog query -> 500: {"type":"server_error","code":"network_error","detail":"The database had a temporary problem while it ran this query. Wait a few minutes, then run the query again."}')).toBe(true);
  });

  it("treats capacity, timeout, gateway and rate-limit answers as busy", () => {
    expect(isPostHogBusy('PostHog query -> 503: {"code":"clickhouse_at_capacity"}')).toBe(true);
    expect(isPostHogBusy("PostHog query -> 504: max execution time exceeded")).toBe(true);
    expect(isPostHogBusy("PostHog query -> 502: <html>Bad Gateway</html>")).toBe(true);
    expect(isPostHogBusy("PostHog query -> 429: too many requests")).toBe(true);
  });

  it("does not excuse a bad query, a bad key or an error that is not PostHog's", () => {
    expect(isPostHogBusy('PostHog query -> 400: {"type":"validation_error","detail":"Unknown field"}')).toBe(false);
    expect(isPostHogBusy("PostHog query -> 401: invalid API key")).toBe(false);
    expect(isPostHogBusy("cases probe state read: connection refused")).toBe(false);
    expect(isPostHogBusy("companies signup update 436269507790: <html>502 Bad Gateway</html>")).toBe(false);
  });
});
