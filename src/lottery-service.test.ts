import { expect, test } from "bun:test";
import { LotteryService, rankingDisplayName } from "./lottery-service";
import type { Sub2ApiUser } from "./types";
import { loadConfig } from "./config";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { LotteryStore } from "./store";
import type { Sub2ApiClient } from "./sub2api-client";

function user(email: string, username: string): Sub2ApiUser {
  return {
    id: 1,
    email,
    username,
    role: "user",
    status: "active",
    balance: 0,
  };
}

test("user ranking exposes the complete email instead of a masked username", () => {
  expect(rankingDisplayName(user("xiaoyang@test.com", "xi*****@test.com"))).toBe("xiaoyang@test.com");
});

test("user ranking falls back to username only when email is absent", () => {
  expect(rankingDisplayName(user("", "lannmao"))).toBe("lannmao");
  expect(rankingDisplayName(user("", ""))).toBe("匿名用户");
});

test("active user totals and ranking include every eligible user beyond source and display limits", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.sourceLimit = 5;
  config.ranking.displayLimit = 20;
  const eligible = Array.from({ length: 105 }, (_, index) => ({
    user_id: index + 1, username: `user-${index}`, email: `user-${index}@test.com`,
    role: "user", status: "active", balance: 3, actual_cost: 2, requests: 4, tokens: 10, recharge_cny: 1,
  }));
  let queries = 0;
  const reads = { query: async (input: { parameters: unknown[] }) => {
    queries++;
    expect(input.parameters).toHaveLength(4);
    return { rows: [...eligible,
      { ...eligible[0], user_id: 1001, role: "admin", actual_cost: 999 },
      { ...eligible[0], user_id: 1002, status: "disabled", actual_cost: 999 },
      { ...eligible[0], user_id: 1003, username: "example-user", actual_cost: 999 },
    ], queryCompletedAt: "2026-10-18T11:00:00Z", cached: false };
  } };
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as unknown as Sub2ApiReadClient);
  const result = await service.ranking(new Date("2026-10-18T11:00:00Z"));
  expect(queries).toBe(1);
  expect(result.activeUsers).toBe(105);
  expect(result.pageSize).toBe(20);
  expect(result.rows).toHaveLength(105);
  expect(result.rows.at(-1)?.rank).toBe(105);
  expect(result.totals).toEqual({ actualCost: 210, requests: 420, tokens: 1050, balanceUsd: 315, rechargeCny: 105 });
  expect(result.startDate).toBe("2026-10-18");
});

test("configured internal test identities leave every user ranking aggregate by default", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.internalIdentities = [" test_user "];
  const reads = { query: async () => ({ rows: [
    { user_id: 1, username: "normal", email: "normal@example.test", role: "user", status: "active", balance: 2, actual_cost: 5, requests: 3, tokens: 30, recharge_cny: 4 },
    { user_id: 2, username: "TEST_USER", email: "test@example.test", role: "user", status: "active", balance: 90, actual_cost: 90, requests: 90, tokens: 900, recharge_cny: 90 },
  ] }) };
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as unknown as Sub2ApiReadClient);
  const filtered = await service.ranking(new Date("2026-10-18T11:00:00Z"));
  const all = await service.ranking(new Date("2026-10-18T11:00:00Z"), { excludeInternal: false });
  expect(filtered.activeUsers).toBe(1);
  expect(filtered.totals.actualCost).toBe(5);
  expect(filtered.rows.map((row) => row.rank)).toEqual([1]);
  expect(filtered.excludeInternal).toBe(true);
  expect(all.activeUsers).toBe(2);
  expect(all.totals.actualCost).toBe(95);
  expect(all.excludeInternal).toBe(false);
});

test("a failed older rate segment preserves the recent margin and today's snapshot", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.balanceUnitCny = 0.25;
  config.ranking.windowDays = 1;
  const calls: string[] = [];
  const rates = { observedCostRates: async (since: string) => {
    calls.push(since);
    if (calls.length > 1) throw new Error("older segment unavailable");
    return [{account_id: 1, at: since, rate_cny: 0.1}];
  }};
  const reads = {query: async ({parameters,kind}: {parameters:unknown[],kind:string}) => {
    expect(JSON.parse(String(parameters[2]))).toHaveLength(1);
    return {rows:kind === "users.daily-ranking" ? [{
      user_id:1,username:"regular",email:"regular@example.test",role:"user",status:"active",
      actual_cost:4,matched_billed:4,known_cost:0.4,usage_records:1,matched_records:1,
    }] : []};
  }};
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
  const result = await service.ranking(new Date("2026-10-18T11:00:00Z"), {trendDays:30});
  expect(calls).toHaveLength(2);
  if (!("trend" in result)) throw new Error("missing trend");
  expect(result.costError).toContain("保留近期");
  expect(result.trend?.points.at(-1)?.profitCny).toBeCloseTo(0.6);
});

test("older cost intervals end at a missing recent anchor", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  const starts: string[] = [];
  const rates = { observedCostRates: async (since: string) => {
    starts.push(since);
    return starts.length === 2 ? [{account_id:7, at:since, rate_cny:0.2}] : [];
  }};
  const reads = {query: async ({parameters}: {parameters:unknown[]}) => {
    expect(JSON.parse(String(parameters[2]))).toContainEqual({
      account_id:"7",at:starts[0],rate_cny:null,wallet_rate_cny:null,
    });
    return {rows:[]};
  }};
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
  await service.ranking(new Date("2026-10-18T11:00:00Z"), {trendDays:30});
});
