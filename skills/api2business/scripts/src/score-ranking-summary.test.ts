import { expect, test } from "bun:test";
import { summarizeScoreRanking } from "./score-ranking-summary";

test("score ranking summary keeps patrol counts and bounded account samples", () => {
  const summary = summarizeScoreRanking({
    target: "l1",
    canonicalUrl: "https://api2business.hwpod.com",
    transport: "http",
    ok: true,
    mode: "scores",
    refreshedAt: "2026-11-30T12:40:00Z",
    recentCallLimit: 100,
    accountCount: 8,
    collection: { databaseQueries: 1, queryDurationMs: 20 },
    accounts: [
      { accountId: 1, accountName: "high", grade: "A", score: 95, assessment: "preferred", schedulable: true, currentlyAvailable: true, priority: 100 },
      { accountId: 2, accountName: "low", grade: "E", score: 20, assessment: "poor", schedulable: true, currentlyAvailable: false, priority: 300 },
      { accountId: 3, grade: "insufficient", score: null, assessment: "insufficient-evidence", schedulable: false },
    ],
  });

  expect(summary).toMatchObject({
    refreshedAt: "2026-11-30T12:40:00Z",
    accountCount: 3,
    gradeCounts: { A: 1, E: 1, insufficient: 1 },
    schedulableCount: 2,
    currentlyAvailableCount: 1,
    scoreStats: { scoredCount: 2, average: 57.5, minimum: 20, maximum: 95 },
    collection: { databaseQueries: 1, queryDurationMs: 20 },
  });
  expect(summary.highestScores).toEqual([
    expect.objectContaining({ accountId: 1, score: 95 }),
    expect.objectContaining({ accountId: 2, score: 20 }),
  ]);
  expect(summary.lowestScores).toEqual([
    expect.objectContaining({ accountId: 2, score: 20 }),
    expect.objectContaining({ accountId: 1, score: 95 }),
  ]);
});

test("score ranking summary omits the full accounts payload", () => {
  const summary = summarizeScoreRanking({ ok: true, accounts: Array.from({ length: 40 }, (_, index) => ({ accountId: index + 1, score: index })) });
  expect(JSON.stringify(summary)).not.toContain('"accounts"');
  expect((summary.highestScores as unknown[]).length).toBe(5);
  expect((summary.lowestScores as unknown[]).length).toBe(5);
});
