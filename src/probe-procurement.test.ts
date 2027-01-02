import { salesRates } from "./sales-rates";
import { probeCostSql,probeRequestCostSql } from "./observability-probe-costs";
import { expect, test } from "bun:test";
import { SQL } from "bun";
import { loadConfig } from "./config";
import { LotteryService } from "./lottery-service";
import { MONITOR_EMAIL } from "./probe-identity";
import type { Sub2ApiReadRequest } from "./sub2api-read-executor";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("managed probes reduce report margin once, including IQ Test, outside personal use", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const config = loadConfig("config/api2business.example.yaml");
  config.ranking.timezone = "UTC";
  config.ranking.internalIdentities = ["staff", "monitor-user"];
  config.ranking.accountCostCnyPerApiUsd = {"8": 0.5};
  config.ranking.relayApiKeyIds = [99];
  const at = "2026-02-01T00:00:00Z", wallet = "https://review.example";
  config.operations.upstreamManagement.quotaMonitor.walletReviews = [
    {wallet, accountId:7, since:"2026-02-01T00:00:00.000Z", models:["foo"],
      price:{input:2,output:8,cacheRead:0.6}, extras:[]},
  ];
  const rates = {observedCostRates: async () => [
    {account_id:7, at, wallet_key:wallet, rate_cny:1},
    {account_id:7, at:"2026-02-01T02:00:00Z", wallet_key:wallet, rate_cny:2},
    {account_id:9, at, wallet_rate_cny:0.25},
  ]};
  for (const prepare of [false, true]) {
    const db = new SQL(url,{prepare,max:1});
    try {
      await db.unsafe(`
        CREATE TEMP TABLE accounts(id bigint,name text,platform text,type text,credentials jsonb,deleted_at timestamptz);
        CREATE TEMP TABLE api_keys(id bigint, name text);
        CREATE TEMP TABLE groups(id bigint, name text);
        CREATE TEMP TABLE users(id bigint PRIMARY KEY,username text,email text,role text,status text,balance numeric,deleted_at timestamptz);
        CREATE TEMP TABLE redeem_codes(used_by bigint,status text,type text,used_at timestamptz,code text,value numeric,id serial,notes text);
        CREATE TEMP TABLE payment_orders(user_id bigint,status text,provider_key text,payment_type text,recharge_code text,pay_amount numeric,paid_at timestamptz,completed_at timestamptz,created_at timestamptz);
        CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,requested_model text,model text,actual_cost numeric,
          rate_multiplier numeric,input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int,
          total_cost numeric, output_cost numeric,user_id bigint, request_id text,id serial,api_key_id bigint,group_id bigint);
        INSERT INTO users VALUES
          (1,'user','customer@example.org','user','active',1,null),
          (2,'monitor-user','${MONITOR_EMAIL}','user','active',100,null),
          (3,'old','api2business-probe-7@sub2api.platform-infra.local','user','disabled',0,null),
          (4,'staff','staff@example.org','user','active',1,null);
        INSERT INTO api_keys VALUES (10,'api2business-probe-7'),(11,'api2business-probe-pelican'),(99,'relay');
        INSERT INTO groups VALUES (20,'api2business-probe-7'),(21,'business');
        INSERT INTO redeem_codes VALUES (2,'used','admin_balance','2026-02-01T02:01:00Z','abc',50);
        INSERT INTO usage_logs(account_id,created_at,model,actual_cost,rate_multiplier,input_tokens,output_tokens,
          cache_read_tokens,cache_creation_tokens,total_cost,output_cost,user_id,api_key_id,group_id)
        SELECT account,'2026-02-01T00:00:00Z'::timestamptz + h * interval '1 hour','foo',4,4,1000000,0,0,0,1,0,uid,keyid,gid
        FROM (VALUES (7,1,2,10,20),(7,2,2,11,21),(8,1,3,null,20),(9,2,2,null,21),
          (7,1,2,99,20),(7,1,1,10,21),(8,1,1,null,21),(8,1,4,null,21)) x(account,h,uid,keyid,gid)`);
      const args=[at,"2026-02-02T00:00:00Z",JSON.stringify(salesRates(await rates.observedCostRates(),config,at)),"UTC","[99]"];
      const daily=(await db.unsafe(probeCostSql,args))[0].facts.probeCosts;
      const fixed=await db.unsafe(probeRequestCostSql,args);
      for (const rows of [daily,fixed]) {
        expect(rows.reduce((n:number,r:any)=>n+r.historical_cost_cny,0)).toBe(7.5);
        expect(rows.reduce((n:number,r:any)=>n+r.wallet_rate_records,0)).toBe(1);
      }
      expect(fixed.filter((r:any)=>r.is_iq)).toMatchObject([{historical_cost_cny:4}]);
      const reads = {query:async (q:Sub2ApiReadRequest) => ({rows:await db.unsafe(q.sql,q.parameters)})};
      const service = new LotteryService(config,{} as never,{} as never,reads as never,rates as never);
      for (const windowDays of [1,2]) for (const details of [true,false]) {
        config.ranking.windowDays = windowDays;
        const data = await service.ranking(new Date("2026-02-01T03:00:00Z"), {trendDays:7,excludeInternal:false,details});
        expect(data.activeUsers).toBe(2);
        expect(data.totals).toMatchObject({actualCost:8,rechargeCny:0,balanceUsd:2});
        expect(data.trend?.points.at(-1)).toMatchObject({
          probeRecords:4,probeCostCny:7.5,probeMissingRecords:0,probePriceAdjustmentCny:3,probeWalletRateRecords:1,
          iqTestRecords:1,iqTestCostCny:4,iqTestMissingRecords:0,
          selfRecords:1,selfCostCny:0.5,records:1,revenueCny:1,costCny:0.5,profitCny:-7,margin:-7,
        });
        expect(data.economics).toMatchObject({probeCostCny:7.5,iqTestCostCny:4,profitCny:-7,margin:-7});
        expect(data.rows).toContainEqual(expect.objectContaining({selfUse:false, economics:expect.objectContaining({profitCny:0.5})}));
        if (details) expect(data.trend?.routes).toMatchObject([{accountId:8,records:1,profitCny:0.5}]);
      }
    } finally { await db.close(); }
  }
});
