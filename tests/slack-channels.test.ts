import { describe, expect, it } from "vitest";
import { announcedByMetaSync } from "@/lib/slack/channels";

describe("announcedByMetaSync", () => {
  it("counts a new lead or a promotion the Meta sync posted", () => {
    expect(announcedByMetaSync(['created deal "A" in New MQL for Alex · Slack posted'])).toBe(true);
    expect(announcedByMetaSync(["repeat: already had deal · Slack posted · qualified (x) - moved to MQL, Slack posted"])).toBe(true);
  });
  it("does not count a failed post, a repeat or a deal Meta never saw", () => {
    expect(announcedByMetaSync(['created deal "A" in New MQL for Alex · Slack NOT posted'])).toBe(false);
    expect(announcedByMetaSync(["repeat: already had deal · Slack posted"])).toBe(false);
    expect(announcedByMetaSync([null])).toBe(false);
    expect(announcedByMetaSync([])).toBe(false);
  });
});
