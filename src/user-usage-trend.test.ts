import { expect, test } from "bun:test";
import { collectUserUsageTrend } from "./user-usage-trend";

test("user trend fills local calendar days and applies the same precise identity exclusion", async () => {
  let request: Record<string, unknown> = {};
  const reads = {
    query: async (input: Record<string, unknown>) => {
      request = input;
      return {
        rows: [
          { date: "2026-11-25", id: 1, username: "ordinary", email: "ordinary@example.test", role: "user", status: "active", actual_cost: "2.5", matched_billed: 2, known_cost: 0.6, matched_records: 1, requests: 2, tokens: 20 },
          { date: "2026-11-25", id: 2, username: "test_user", email: "internal@example.test", role: "user", status: "active", actual_cost: "90", requests: 90, tokens: 900 },
          { date: "2026-12-01", id: 3, username: "ordinary2", email: "test_user@local.test", role: "user", status: "active", actual_cost: "1", requests: 1, tokens: 10 },
        ], queryCompletedAt: "2026-12-01T01:00:00Z", cached: false,
      };
    },
  };
  const result = await collectUserUsageTrend(
    reads as never, new Date("2026-12-01T00:00:00Z"), "Asia/Shanghai", 7,
    (user) => user.username.trim().toLowerCase() === "test_user" || user.email.split("@", 1)[0].trim().toLowerCase() === "test_user", [], 0.25,
  );
  expect(request.kind).toBe("users.usage-trend");
  expect(request.parameters).toEqual(["2026-11-24T16:00:00.000Z", "2026-12-01T16:00:00.000Z", "[]", "Asia/Shanghai", "[]", JSON.stringify({entries:[],recurring:[],unit:0.25})]);
  expect(result.points).toHaveLength(7);
  expect(result.points[0]).toMatchObject({ date: "2026-11-25", actualCost: 2.5, profitCny: -0.125, missingRecords: 1, requests: 2, tokens: 20 });
  expect(result.points.slice(1, -1).every((point) => point.actualCost === 0 && point.requests === 0 && point.tokens === 0)).toBe(true);
  expect(result.points.at(-1)).toMatchObject({ date: "2026-12-01", actualCost: 0, profitCny: 0, requests: 0, tokens: 0 });
});

test("user trend creates a complete 30-day local-date window", async () => {
  const result = await collectUserUsageTrend({ query: async () => ({ rows: [], cached: true }) } as never,
    new Date("2026-03-01T00:30:00Z"), "Asia/Shanghai", 30, () => false);
  expect(result.points).toHaveLength(30);
  expect(result.startDate).toBe("2026-01-31");
  expect(result.endDate).toBe("2026-03-01");
});

test("self procurement is isolated from sales, including selected admin and unpriced days", async () => {
  const base = {date:"2026-12-01",role:"user",status:"active",usage_records:1,matched_records:1,requests:1,actual_cost:20,matched_billed:20,known_cost:2};
  const reads = {query: async (q: {parameters:unknown[]}) => {
    expect(q.parameters[4]).toBe("[71,72]");
    return {rows:[{...base,id:1,role:"admin"}, {...base,id:2}, {...base,id:3,role:"admin"},
      {...base,id:4,known_cost:1}, {...base,id:1,date:"2026-11-30",matched_records:0,matched_billed:0,known_cost:null}]};
  }};
  const trend = await collectUserUsageTrend(reads as never, new Date("2026-12-01T01:00:00Z"),"Asia/Shanghai",7,
    user=>user.role==="admin",[],0.25,user=>[1,2].includes(user.id),[71,72]);
  expect(trend.points.at(-1)).toMatchObject({selfCostCny:4,selfRecords:2,revenueCny:5,profitCny:4});
  expect(trend.points.at(-2)).toMatchObject({selfCostCny:null,selfMissingRecords:1});
  expect(trend.points[0]?.selfCostCny).toBe(0);
});

test("probe gaps never borrow ordinary internal or customer prices and preserve unknown totals", async () => {
  const row = {date:"2026-12-01", usage_records:1, actual_cost:20, matched_records:1, matched_billed:20, known_cost:2};
  const rows = [{...row,id:1}, {...row,id:2}, {...row,id:3,is_probe:true,matched_records:0,matched_billed:0,known_cost:0}];
  const get = () => collectUserUsageTrend({query:async()=>({rows})} as never, new Date("2026-12-01T12:00:00Z"),
    "Asia/Shanghai",7,()=>false,[],0.25,user=>user.id===2);
  const trend = await get();
  expect(trend.points.at(-1)).toMatchObject({selfCostCny:2,selfRecords:1,selfMissingRecords:0,
    probeRecords:1,probeCostCny:null,probeMissingRecords:1,profitCny:null,margin:null});
  expect(trend.points[0]).toMatchObject({selfCostCny:0,probeCostCny:0,probeRecords:0});
  rows.push({...row,id:4,is_probe:true,known_cost:3});
  expect((await get()).points.at(-1)).toMatchObject({selfCostCny:2,probeCostCny:6,
    probeKnownCostCny:3,probeEstimatedCostCny:3,probeMissingRecords:1,profitCny:-3,margin:-0.6});
});

test("a probe-only day has a loss, no margin rate, and no personal use", async () => {
  const rows = [{date:"2026-12-01",is_probe:true,is_iq:true,actual_cost:8,usage_records:2,
    matched_records:2,matched_billed:8,known_cost:1.75}];
  const trend = await collectUserUsageTrend({query:async()=>({rows})} as never,
    new Date("2026-12-01T12:00:00Z"),"Asia/Shanghai",7,()=>false,[],0.25);
  expect(trend.points.at(-1)).toMatchObject({records:0,revenueCny:0,costCny:0,selfCostCny:0,
    probeRecords:2,probeCostCny:1.75,iqTestCostCny:1.75,iqTestRecords:2,profitCny:-1.75,margin:null});
});

test("IQ Test uses the same monitor denominator as total probes when rates are missing", async () => {
  const base = {date:"2026-12-01",is_probe:true,usage_records:1,actual_cost:10,matched_records:1,matched_billed:10};
  const rows = [{...base,id:1,known_cost:1},{...base,id:2,known_cost:8},
    {...base,id:1,is_iq:true,matched_records:0,matched_billed:0}];
  const trend = await collectUserUsageTrend({query:async()=>({rows})} as never,
    new Date("2026-12-01T12:00:00Z"),"Asia/Shanghai",7,()=>false,[],0.25);
  expect(trend.points.at(-1)).toMatchObject({probeCostCny:10,probeMissingRecords:1,iqTestCostCny:1,
    iqTestMissingRecords:1,complete:false,profitCny:-10});
});
