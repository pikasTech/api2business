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
    expect(input.parameters).toHaveLength(6);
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
  if (!("economics" in all)) throw new Error("missing sales margin");
  expect(all.economics?.revenueCny).toBe(1.25);
  expect(all.rows.at(-1)).toMatchObject({selfUse:true,economics:{revenueCny:null,profitCny:null}});
});

test("a failed older rate segment preserves the recent margin and today's snapshot", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.balanceUnitCny = 0.25;
  config.ranking.windowDays = 1;
  const calls: string[] = [];
  const rates = { observedCostRates: async (since: string) => {
    calls.push(since);
    if (calls.length > 1) throw new Error("older segment unavailable token=PRIVATE");
    return [{account_id: 1, at: since, rate_cny: 0.1}];
  }};
  const reads = {query: async ({parameters,kind}: {parameters:unknown[],kind:string}) => {
    expect(JSON.parse(String(parameters[2]))).toHaveLength(1);
    return {rows:kind === "users.daily-ranking" ? [{
      date:"2026-10-18",user_id:1,username:"regular",email:"regular@example.test",role:"user",status:"active",
      actual_cost:4,matched_billed:4,known_cost:0.4,usage_records:1,matched_records:1,
    }] : []};
  }};
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
  const result = await service.ranking(new Date("2026-10-18T11:00:00Z"), {trendDays:30});
  expect(calls).toHaveLength(2);
  if (!("trend" in result)) throw new Error("missing trend");
  expect(result.costError).toContain("保留近期");
  expect(result.costError).toContain(calls[1]!);
  expect(result.costError).toContain("older segment unavailable");
  expect(result.costError).not.toContain("PRIVATE");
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

test("older wallets cannot suppress same-day estimates or duplicate a midnight boundary", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.timezone = "Asia/Shanghai";
  config.ranking.windowDays = 1;
  const recent = "2026-12-11T16:00:00.000Z";
  const first = {wallet_key:"https://wallet", rate_cny:0.1, detected:true};
  const rates = {observedCostRates: async (since: string) => since === recent ? [
    {...first, account_id:7, at:"2026-12-11T17:00:00Z"},
    {...first, account_id:8, at:"2026-12-18T02:00:00Z"},
  ] : [7,8].map(account_id => ({account_id, at:since, wallet_key:"https://old", wallet_rate_cny:0.3}))};
  for (const trendDays of [7,30] as const) {
    const reads = {query: async ({parameters}: {parameters:unknown[]}) => {
      const events = JSON.parse(String(parameters[2])) as {account_id:number|string; at:string; day_rate?:number}[];
      const boundary = (id:number) => events.filter(e => Number(e.account_id) === id && e.at === recent);
      expect(boundary(7)).toHaveLength(1);
      expect(boundary(7)[0]?.day_rate).toBe(0.1);
      expect(boundary(8)).toHaveLength(trendDays === 7 ? 0 : 1);
      if (trendDays === 30) expect(boundary(8)[0]).toMatchObject({rate_cny:null,wallet_rate_cny:null});
      expect(events.filter(e => e.account_id === 8 && e.day_rate)).toEqual([
        expect.objectContaining({at:"2026-12-17T16:00:00.000Z",day_rate:0.1}),
      ]);
      return {rows:[]};
    }};
    const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
    await service.ranking(new Date("2026-12-18T12:21:00Z"), {trendDays});
  }
});

test("relay estimates replace wallet rates once across the ranking and the entire trend", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.timezone = "Asia/Shanghai";
  config.ranking.accountCostCnyPerApiUsd = {"1554":0.7,"1557":0.7};
  const rates = {observedCostRates: async (at: string) => [
    {account_id:1557, at, wallet_rate_cny:1},
    {account_id:"1554", at, rate_cny:14},
    {account_id:42, at, rate_cny:0.3},
  ]};
  for (const trendDays of [7,30] as const) {
    const seen: string[] = [];
    const reads = {query: async ({parameters,kind}: {parameters:unknown[],kind:string}) => {
      seen.push(kind);
      const events = JSON.parse(String(parameters[2])) as Array<{account_id:string|number; at:string; rate_cny:number; wallet_rate_cny?:number|null;cost_source?:string}>;
      const at = trendDays === 7 ? "2026-12-11T16:00:00.000Z" : "2026-11-18T16:00:00.000Z";
      for (const id of ["1554","1557"]) {
        expect(events.filter(e=>String(e.account_id)===id)).toEqual([
          {account_id:id,at,rate_cny:0.7,wallet_rate_cny:null,cost_source:"contract"},
        ]);
      }
      expect(events).toContainEqual({account_id:42,at,rate_cny:0.3});
      return {rows:[]};
    }};
    const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
    await service.ranking(new Date("2026-12-18T12:21:00Z"), {trendDays});
    expect(seen).toEqual(["users.daily-ranking"]);
  }
});

test("automatic refresh reads one local day, retains self costs and gaps, and recomputes yesterday after midnight", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.timezone = "Asia/Shanghai";
  config.ranking.windowDays = 1;
  const starts: string[] = [];
  const rates = {observedCostRates: async (start: string) => { starts.push(start); return []; }};
  const windows: string[] = [];
  const reads = {query: async ({kind, parameters}: {kind:string; parameters:string[]}) => {
    expect(kind).toBe("users.daily-ranking");
    windows.push(parameters[0]!);
    return {rows:[]};
  }};
  const service = new LotteryService(config, {} as LotteryStore, {} as Sub2ApiClient, reads as never, rates as never);
  const now = new Date("2026-12-18T15:59:00Z");
  const {trend} = await service.ranking(now, {trendDays:30});
  if (!trend) throw new Error("missing full trend");
  expect(starts).toHaveLength(5);
  Object.assign(trend.points[0]!, {selfCostCny:5, probeCostCny:2, missingRecords:1});
  starts.length = 0;
  const fresh = await service.ranking(now, {trendDays:30,history:trend});
  expect(windows.at(-1)).toBe("2026-12-17T16:00:00.000Z");
  expect(starts).toEqual(["2026-12-11T16:00:00.000Z"]);
  expect(fresh.trend?.points).toHaveLength(30);
  expect(fresh.trend?.points[0]).toMatchObject({selfCostCny:5, probeCostCny:2, missingRecords:1});
  starts.length = 0;
  const rolled = await service.ranking(new Date("2026-12-18T16:00:00Z"), {trendDays:30,history:trend});
  expect(starts).toEqual(["2026-12-12T16:00:00.000Z"]);
  expect(rolled.trend?.points).toHaveLength(30);
  expect(rolled.trend?.startDate).toBe("2026-11-20");
  expect(rolled.trend?.endDate).toBe("2026-12-19");
  expect(windows.at(-1)).toBe("2026-12-17T16:00:00.000Z");
  starts.length = 0;
  config.ranking.wechatPricing = {entries:[{id:1,userId:2,units:440,cny:100}],recurring:[]};
  const revised = await service.ranking(now, {trendDays:30, history:trend});
  expect(starts).toHaveLength(5);
  expect(revised.trend?.reviewVersion).not.toBe(trend.reviewVersion);
  delete config.ranking.wechatPricing;
  starts.length = 0;
  Reflect.deleteProperty(trend.points[5]!, "iqTestCostCny");
  await service.ranking(now, {trendDays:30, history:trend});
  expect(starts).toHaveLength(5);
  starts.length = 0;
  trend.points[5]!.iqTestCostCny = 0;
  Reflect.deleteProperty(trend.points[5]!, "resetCny");
  await service.ranking(now, {trendDays:30, history:trend});
  expect(starts).toHaveLength(5);
  starts.length = 0;
  trend.points[5]!.resetCny = 0;
  trend.points[5]!.date = "2026-01-01";
  await service.ranking(new Date("2026-12-18T16:00:00Z"), {trendDays:30,history:trend});
  expect(starts).toHaveLength(5);
  expect(windows.at(-1)).toBe("2026-11-19T16:00:00.000Z");
});

test("the draw view reads eligibility and results once without calculating a user ranking", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  let reads=0, lists=0, rankings=0;
  const store = {
    reconcileGrants() { return { remainingDraws: 2, nextGrantAt: "test" }; },
    listRecords() { lists++; return [{id:"id",winnerDisplayName:"A",privateField:"hidden"}]; },
  } as unknown as LotteryStore;
  const upstream = {
    async getUsageRanking() { rankings++; return { ranking: [] }; },
    async listUsers() {
      reads++;
      return [{...user("eligible@example.com","eligible"),last_active_at:new Date(Date.now()-60000).toISOString()}];
    },
  } as unknown as Sub2ApiClient;
  const lottery = new LotteryService(config, store, upstream);
  const state = await lottery.publicState(true);
  expect(state).toMatchObject({ remainingDraws:2,eligibleUserCount:1 });
  expect(state).not.toHaveProperty("ranking");
  expect(JSON.stringify(state)).not.toContain("privateField");
  expect([reads,lists,rankings]).toEqual([1,1,0]);
  const full = await lottery.publicState();
  expect(full).toHaveProperty("ranking");
  expect([lists,rankings]).toEqual([2,1]);
});

test("draw screen counts only active candidates in one bounded read without returning identities", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.lottery.eligibility.excludedIdentities = ["staff"];
  config.lottery.eligibility.identityFields = ["emailLocalPart"];
  config.lottery.eligibility.excludedRoles = ["admin"];
  let queries = 0;
  const reads = {query: async ({sql,parameters,cacheMode}: {sql:string,parameters:string[],cacheMode:string}) => {
    queries++;
    expect(cacheMode).toBe("bypass-cache");
    expect(sql).toContain("deleted_at IS NULL");
    expect(sql).toContain("last_active_at >= $1::timestamptz AND last_active_at <= $2::timestamptz");
    expect(Date.parse(parameters[1]!) - Date.parse(parameters[0]!)).toBe(config.lottery.eligibility.activeWithinHours*3600000);
    const candidate = user("candidate@example.com","candidate");
    return {rows:[candidate,{...candidate,role:"admin"},{...candidate,email:"Staff@sample"},{...candidate,status:"inactive"}]};
  }};
  const store = {reconcileGrants:()=>({remainingDraws:1}),listRecords:()=>[]};
  const svc = new LotteryService(config, store as never, {} as never, reads as never);
  const state = await svc.publicState(true);
  expect(queries).toBe(1);
  expect(state.eligibleUserCount).toBe(1);
  expect(JSON.stringify(state)).not.toContain("candidate");
});

test("reset-only customers affect margin without inflating users, requests, balances or recharges",async()=>{
  const config=loadConfig("config/api2business.example.yaml");
  config.ranking.windowDays=1;
  config.ranking.timezone="UTC";
  config.ranking.balanceUnitCny=0.25;
  config.ranking.internalIdentities=["internal"];
  const row={date:"2026-10-18",user_id:1,username:"customer",role:"user",status:"active",balance:24,
    recharge_cny:8,reset_records:1,reset_cny:3,reset_units:12};
  const reads={query:async()=>({rows:[row,{...row,user_id:2,username:"internal"},{...row,user_id:3,role:"admin"},
    {...row,user_id:4,username:"active",actual_cost:20,requests:1,usage_records:1,matched_records:1,matched_billed:20,known_cost:1}]})};
  const service=new LotteryService(config,{} as LotteryStore,{} as Sub2ApiClient,reads as unknown as Sub2ApiReadClient);
  const result=await service.ranking(new Date("2026-10-18T11:00Z"),{trendDays:7});
  expect(result.activeUsers).toBe(1);
  expect(result.totals).toMatchObject({actualCost:20,requests:1,balanceUsd:24,rechargeCny:8});
  expect(result.rows[0]).toMatchObject({rank:1,economics:{resetCny:3,revenueCny:2,profitCny:1}});
  expect(result.trend?.points.at(-1)).toMatchObject({resetCny:6,resetRecords:2,revenueCny:-1,profitCny:-2,margin:null});
});
