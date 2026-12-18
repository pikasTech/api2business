import { expect, test } from "bun:test";
import { collectUserRanking, userRankingQuery } from "./user-ranking-database";

test("loads usage, balance and today's recharge through one queued query", async () => {
  let request: Record<string, unknown> = {};
  const reads = {
    query: async (input: Record<string, unknown>) => {
      request = input;
      return { rows: [], queueDurationMs: 0, queryDurationMs: 1, totalDurationMs: 1,
        queryStartedAt: "2026-08-02T00:00:00Z", queryCompletedAt: "2026-08-02T00:00:01Z",
        deduplicated: false, cached: false };
    },
    status: () => ({}),
  };
  await collectUserRanking(reads as never, "2026-08-01T16:00:00Z", "2026-08-02T16:00:00Z", "2026-08-01T16:00:00Z");
  expect(request?.kind).toBe("users.daily-ranking");
  expect(request?.parameters).toHaveLength(4);
  expect(userRankingQuery).not.toMatch(/\bLIMIT\b/u);
  expect(userRankingQuery).toContain("u.balance");
  expect(userRankingQuery).toContain("SUM(o.pay_amount)");
  expect(userRankingQuery).toContain("LOWER(COALESCE(u.role, '')) <> 'admin'");
});

import { usageAmounts, usageMargin } from "./usage-margin";

test("margin values actual debit once and divides aggregate profit by aggregate revenue", () => {
  const a = usageAmounts({actual_cost:4, matched_billed:4, known_cost:1.2, usage_records:1, matched_records:1});
  const b = usageAmounts({actual_cost:12, matched_billed:12, known_cost:0.8, usage_records:2, matched_records:2});
  expect(usageMargin([a],0.25).profitCny).toBeCloseTo(-0.2);
  expect(usageMargin([a,b],0.25)).toMatchObject({revenueCny:4,costCny:2,profitCny:2,margin:0.5});
  expect(usageMargin([a],undefined).profitCny).toBeNull();
  expect(usageMargin([],0.25).margin).toBeNull();
  const gap = usageAmounts({actual_cost:8,usage_records:1,matched_records:0});
  expect(usageMargin([b,gap],0.25)).toMatchObject({revenueCny:5,knownCostCny:0.8,matchedRevenueCny:3,
    matchedProfitCny:2.2,missingRecords:1,pooledRecords:1});
  const pool = usageMargin([b,gap],0.25);
  expect(pool.costCny).toBeCloseTo(0.8 * 20 / 12);
  expect(usageMargin([gap],0.25,pool.matchedRate).costCny).toBeCloseTo(0.8 * 8 / 12);
  expect(usageMargin([gap],0.25).profitCny).toBeNull();
  const partial = {...b, billed:15, records:3};
  expect(usageMargin([a,partial],0.25).costCny).toBeCloseTo(2.2);
  expect(usageMargin([partial],0.25).profitCny).toBeCloseTo(2.75);
  expect(usageMargin([gap],0.25).knownCostCny).toBeNull();
});
