import { describe, expect, it } from "vitest";
import { SALES_STAGES as S } from "@/lib/hubspot/stages";
import { judgeStageMove, type StageEntry } from "@/lib/stage-guard";

const by = (who: "person" | "app" | "merge", stage: string, at: string): StageEntry => ({
  stage, at, source: who === "person" ? "CRM_UI" : who === "merge" ? "MERGE_OBJECTS" : "INTEGRATION",
  userId: who === "person" ? "36480771" : null,
});

describe("a stage a person set", () => {
  it("is never pulled out of Demo Completed (Robert Rooth, 24 Dec)", () => {
    const history = [by("app", S.demoScheduled, "2026-12-20T10:00:00Z"), by("person", S.demoCompleted, "2026-12-23T17:22:00Z")];
    expect(judgeStageMove({ history, expected: S.demoCompleted, factAt: null })).toBe("hand");
  });

  it("does not protect a stage the automation set", () => {
    const history = [by("person", S.demoScheduled, "2026-12-20T10:00:00Z"), by("app", S.demoCompleted, "2026-12-23T17:22:00Z")];
    expect(judgeStageMove({ history, expected: S.demoCompleted, factAt: null })).toBe("ok");
  });

  it("is protected when a script put it back where the person had it", () => {
    const history = [
      by("person", S.demoCompleted, "2026-12-23T17:22:00Z"), by("app", S.demoScheduled, "2026-12-24T17:16:00Z"),
      by("app", S.demoCompleted, "2026-12-26T20:00:00Z"),
    ];
    expect(judgeStageMove({ history, expected: S.demoCompleted, factAt: null })).toBe("hand");
  });

  it("wins over a fact older than the move, not over a newer one", () => {
    const history = [by("person", S.connected, "2026-12-21T10:00:00Z")];
    expect(judgeStageMove({ history, expected: S.connected, factAt: "2026-12-20T17:00:00Z" })).toBe("hand");
    expect(judgeStageMove({ history, expected: S.connected, factAt: "2026-12-22T17:00:00Z" })).toBe("ok");
  });

  it("still counts after another app moved the deal again", () => {
    const history = [by("person", S.connected, "2026-12-21T22:44:00Z"), by("app", S.noShowAfterDemo, "2026-12-21T23:01:00Z")];
    expect(judgeStageMove({ history, expected: S.noShowAfterDemo, factAt: "2026-12-20T17:00:00Z" })).toBe("hand");
  });

  it("counts when it was made on the dashboard, which HubSpot logs as the app", () => {
    const history = [by("app", S.demoCompleted, "2026-12-23T17:22:01Z")];
    const i = { history, expected: S.demoCompleted, factAt: null };
    expect(judgeStageMove({ ...i, dashboard: [{ stage: S.demoCompleted, at: "2026-12-23T17:22:02Z" }] })).toBe("hand");
    expect(judgeStageMove({ ...i, dashboard: [{ stage: S.connected, at: "2026-12-23T17:22:02Z" }] })).toBe("ok");
    expect(judgeStageMove({ ...i, dashboard: [{ stage: S.demoCompleted, at: "2026-12-22T17:22:02Z" }] })).toBe("ok");
  });

  it("counts when two deals were merged", () => {
    expect(judgeStageMove({ history: [by("merge", S.demoCompleted, "2026-12-23T10:00:00Z")], expected: S.demoCompleted, factAt: null })).toBe("hand");
  });
});

describe("what the guard cannot confirm is not moved", () => {
  it("the deal has moved since our copy was taken", () => {
    const history = [by("app", S.demoScheduled, "2026-12-20T10:00:00Z"), by("person", S.postDemo, "2026-12-23T10:00:00Z")];
    expect(judgeStageMove({ history, expected: S.demoScheduled, factAt: "2026-12-24T10:00:00Z" })).toBe("stale");
  });
  it("no history came back", () => {
    expect(judgeStageMove({ history: [], expected: S.demoScheduled, factAt: null })).toBe("unreadable");
  });
  it("reads history in any order", () => {
    const history = [by("person", S.demoCompleted, "2026-12-23T17:22:00Z"), by("app", S.demoScheduled, "2026-12-20T10:00:00Z")];
    expect(judgeStageMove({ history, expected: S.demoCompleted, factAt: null })).toBe("hand");
  });
});
