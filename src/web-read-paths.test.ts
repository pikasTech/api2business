import { expect,test } from "bun:test";
import { SQL } from "bun";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig } from "./config";
import { LotteryService } from "./lottery-service";
import { OperationsService } from "./operations-service";
import { OperationsStore } from "./operations-store";
import { UpstreamManagementService } from "./upstream-management";

test("one daily snapshot includes private self costs while retaining only eligible customers in today's list", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.windowDays = 1;
  config.ranking.internalIdentities = ["admin","test_user"];
  config.lottery.eligibility.excludedRoles = [];
  const usage = (date:string, user_id:number, username:string, role:string, known_cost:number) => ({
    date, user_id, username, email:username+"@example.test", role, status:"active", actual_cost:10,
    balance:3, recharge_cny:8, requests:1, usage_records:1, matched_records:1, matched_billed:10, known_cost,
  });
  const calls:string[] = [];
  const reads = {query:async (input:{sql:string; kind:string; parameters:string[]}) => {
    calls.push(input.kind);
    expect(input.parameters[5]).toBe("Asia/Shanghai");
    expect(input.sql).toContain("FROM days d CROSS JOIN LATERAL");
    expect(input.sql).toContain("(d.local_day+1)::timestamp AT TIME ZONE $6");
    return {rows:[
      usage("2026-03-08",1,"admin","admin",5),
      usage("2026-03-08",2,"test_user","user",2),
      usage("2026-03-08",3,"customer","user",1),
      usage("2026-03-08",4,"other","admin",20),
      usage("2026-03-07",5,"past","user",0.5),
    ], queryCompletedAt:"2026-03-08T13:00:00Z", cached:false};
  }};
  const service = new LotteryService(config,{} as never,{} as never,reads as never,{observedCostRates:async()=>[]});
  for (const excludeInternal of [true,false]) {
    const data = await service.ranking(new Date("2026-03-08T13:00:00Z"),{trendDays:7,excludeInternal});
    expect(data.databaseQueries).toBe(1);
    expect(data.activeUsers).toBe(excludeInternal?1:2);
    expect(data.totals.rechargeCny).toBe(excludeInternal?8:16);
    expect(data.trend?.points.at(-1)).toMatchObject({selfCostCny:7,selfRecords:2,revenueCny:2.5,profitCny:1.5});
    expect(data.trend?.points.at(-2)).toMatchObject({selfCostCny:0,profitCny:2});
    expect(JSON.stringify(data)).not.toContain("admin@example.test");
  }
  expect(calls).toEqual(["users.daily-ranking","users.daily-ranking"]);
});

test("parallel quota views join the persisted lookup before starting a history build", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  let reads=0, builds=0, writes=0;
  const store = {
    async getSnapshot() { reads++; return null; },
    async getUpstreamQuotaSamples() { builds++; return []; },
    async completeSnapshot() { writes++; },
  };
  const ops = new OperationsService(config,store as never,{} as never);
  const responses = await Promise.all([ops.upstreamQuotaSummary(),ops.upstreamQuotaSummary()]);
  expect(responses[0]).toEqual(responses[1]);
  await ops.upstreamQuotaSummary();
  expect([reads,builds,writes]).toEqual([1,1,1]);
});

test("usage can start before provider rates arrive and a failed rate read is visible", async () => {
  const config = loadConfig("config/api2business.example.yaml");
  let started=false;
  const service = new UpstreamManagementService(config,{
    query:async()=>{started=true;return {rows:[{account_id:7,actual_div_sale_usd:6}]}},
  } as never);
  const rates=Promise.withResolvers<Map<number,number|null>>();
  const pending=service.quotaMonitorUsage([7],rates.promise);
  expect(started).toBeTrue();
  rates.resolve(new Map([[7,0.5]]));
  expect(await pending).toMatchObject({rows:[{accountId:7,apiAmountUsd:3}]});
  await expect(service.quotaMonitorUsage([7],Promise.reject(Error("rates unavailable")))).rejects.toThrow("rates unavailable");
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("billing rate projection and audit paging preserve exact result semantics in PostgreSQL", async () => {
  const url=process.env.API2BUSINESS_DATABASE_URL;
  if(!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [false,true]) {
    const store = new OperationsStore(url, () => new SQL(url,{prepare,max:1}));
    try {
      await store["sql"].unsafe(`
        CREATE TEMP TABLE api2business_upstream_usage_cache(account_id bigint, result jsonb, last_success_result jsonb);
        INSERT INTO api2business_upstream_usage_cache VALUES
          (7,'{"billingMultiplier":{"value":5}}','{"billingMultiplier":{"value":"0.4"}}'),
          (8,'{"billingMultiplier":{"value":5}}','{}'),
          (9,'{"billingMultiplier":{"value":2}}',NULL),
          (10,'{"billingMultiplier":{"value":-1}}',NULL),
          (11,'{"billingMultiplier":{"value":1}}','null');
        CREATE TEMP TABLE api2business_operation_audit AS SELECT i AS id,'read' AS action,'ok' AS status,
          'test' AS operator,'{}'::jsonb AS input_summary,'{}'::jsonb AS result_summary,
          now() - (i/3)*interval '1 second' AS created_at FROM generate_series(1,100) i;
        CREATE INDEX ON api2business_operation_audit(created_at DESC);
      `);
      expect(await store.getUpstreamBillingRates([])).toEqual(new Map([[7,0.4],[8,null],[9,2],[10,null],[11,1]]));
      expect(await store.getUpstreamBillingRates([7,8,2])).toEqual(new Map([[7,0.4],[8,null],[2,null]]));
      const first=await store.audits(10,0), second=await store.audits(10,10);
      expect(first[0].total_count).toBe(100);
      expect(second[0].total_count).toBe(100);
      expect(new Set([...first,...second].map(row=>row.id)).size).toBe(20);
      expect(await store.audits(10,100)).toHaveLength(0);
    } finally { await store.close(); }
  }
});

test("ledger pagination can read the manual remainder while a payment summary is still pending", async () => {
  const root=mkdtempSync(join(tmpdir(),"web-ledger-"));
  try {
    const config=loadConfig("config/api2business.example.yaml");
    config.operations.ledgerYamlPath=join(root,"ledger.yaml");
    config.operations.accountImportLedgerPath=join(root,"imports.jsonl");
    config.operations.upstreamRechargeLedgerPath=join(root,"recharges.jsonl");
    writeFileSync(config.operations.ledgerYamlPath,JSON.stringify({profit:{
      periodRevenues:[{period:"2026-03",amountCny:1}],
      periodCosts:[{period:"2026-03",amountCny:4}],
    }}));
    const pages:number[][]=[];
    let summaries=0;
    const store={
      async listCashPage(limit:number,offset:number) {
        pages.push([limit,offset]);
        return [{id:"manual-"+offset}];
      },
      async cashSummary() {summaries++;return {total_count:3,income_cny:12,expense_cny:2}},
    };
    const service=new OperationsService(config,store as never,{} as never);
    const payments=Promise.withResolvers<{completedOrders:number;revenueCny:number}>();
    Object.assign(service,{alipay:()=>payments.promise});
    const mixed=service.ledger("2026-03",2,2);
    expect(pages).toEqual([[1,0]]);
    expect(summaries).toBe(1);
    payments.resolve({completedOrders:3,revenueCny:20});
    const data=await mixed;
    expect(data.records).toEqual([expect.objectContaining({direction:"expense"}),{id:"manual-0"}]);
    expect(data.summary).toEqual({incomeCny:33,expenseCny:6,grossProfitCny:27});
    expect(data.pagination).toMatchObject({total:6,totalPages:3});
    await service.ledger("2026-03",1,2);
    await service.ledger("2026-03",3,2);
    expect(pages).toEqual([[1,0],[2,1]]);
  } finally {rmSync(root,{recursive:true})}
});
