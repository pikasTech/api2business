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
  expect(request?.parameters).toHaveLength(6);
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
  const unpriced=usageAmounts({reset_records:1,reset_units:4,reset_cny:null});
  expect(usageMargin([b,unpriced],0.25)).toMatchObject({resetCny:null,revenueCny:null,profitCny:null,margin:null,costCny:0.8});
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

import { SQL } from "bun";
import { collectUserUsageTrend } from "./user-usage-trend";
import type { Sub2ApiReadRequest, Sub2ApiReadClient } from "./sub2api-read-executor";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("recharge cash and earned revenue respect posting times, gifts, user binding and real order payments", async()=>{
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE api_keys(id bigint, name text);
      CREATE TEMP TABLE groups(id bigint, name text);
      CREATE TEMP TABLE users(id bigint PRIMARY KEY,username text,email text,role text,status text,balance numeric,deleted_at timestamptz);
      CREATE TEMP TABLE redeem_codes(id bigint, used_by bigint,status text,type text,used_at timestamptz,code text,value numeric,notes text);
      CREATE TEMP TABLE payment_orders(user_id bigint,status text,recharge_code text,pay_amount numeric,paid_at timestamptz,completed_at timestamptz,created_at timestamptz);
      CREATE TEMP TABLE usage_logs(account_id bigint,created_at timestamptz,model text,actual_cost numeric,
        rate_multiplier numeric,input_tokens int,output_tokens int,cache_read_tokens int,cache_creation_tokens int,
        total_cost numeric, output_cost numeric,user_id bigint, request_id text,id serial,api_key_id bigint,group_id bigint);
      INSERT INTO users VALUES (1,'a','a@example.org','user','active',1,null),(2,'b','b@example.org','user','active',1,null);
      INSERT INTO payment_orders VALUES (1,'COMPLETED','paid',100,'2026-03-01T04:00Z',null,null);
      INSERT INTO redeem_codes VALUES
        (1,1,'used','admin_balance','2026-03-01T01:00Z','wx',440,null),
        (2,1,'used','admin_balance','2026-03-01T03:00Z','gift',60,'服务异常补偿'),
        (3,1,'used','admin_balance','2026-03-01T04:00Z','paid',500,null),
        (4,2,'used','admin_balance','2026-03-01T01:00Z','other',440,null),
        (5,2,'used','admin_balance','2026-03-01T02:00Z','extra',900,null),
        (6,2,'used','admin_balance','2026-03-01T02:00Z','free',10,null),
        (7,1,'used','balance','2026-03-01T05:00Z','return',100,'HWPOD 重置卡'),
        (8,1,'used','balance','2026-03-01T05:00Z','unknown',200,null);
      INSERT INTO usage_logs(account_id,created_at,model,actual_cost,rate_multiplier,input_tokens,output_tokens,user_id)
        SELECT 9,'2026-03-01T00:00Z'::timestamptz + h*interval '1 hour','m',v,0.8,1,1,uid
        FROM (VALUES (0,4,1),(1,44,1),(3,50,1),(4,50,1),(5,11,1),(2,135,2)) t(h,v,uid);`);
    const reads={query:async(q:Sub2ApiReadRequest)=>({rows:await db.unsafe(q.sql,q.parameters)})} as unknown as Sub2ApiReadClient;
    const start="2026-03-01T00:00:00Z",end="2026-03-02T00:00:00Z";
    const rates=[{account_id:9,at:start,rate_cny:0.08,cost_source:"detected"}];
    const pricing={entries:[{id:1,userId:1,units:440,cny:100},{id:4,userId:1,units:440,cny:0},
      {id:5,userId:2,units:901,cny:0},{id:6,userId:2,units:10,cny:0}],
      recurring:[{afterId:4,userId:2,units:900,cny:200}]};
    for (const timezone of ["UTC",undefined]) {
      const query=await collectUserRanking(reads,start,end,start,"manual",rates,[],timezone,true,pricing,0.25);
      const rows=query.rows.filter(r=>!r.is_detail);
      expect(rows).toHaveLength(2);
      expect(Number(rows[0].wechat_cny)).toBe(100);
      expect(Number(rows[0].recharge_cny)).toBe(100);
      expect(Number(rows[1].wechat_cny)).toBe(310);
      expect(rows[1].wechat_estimated).toBe(2);
      const result=usageMargin(rows.map(usageAmounts),0.25);
      expect(result.records).toBe(6);
      expect(result).toMatchObject({resetCny:20,resetUnits:100,resetRecords:1,resetFallbackRecords:0});
      expect(result.revenueCny).toBeCloseTo(44.2);
      expect(result.matchedRevenueCny).toBeCloseTo(64.2);
      expect(result.detectedRevenueCny).toBeCloseTo(64.2);
      expect(result.costCny).toBeCloseTo(29.4);
      const trend=await collectUserUsageTrend(reads,new Date(start),"UTC",1,()=>false,rates,0.25,()=>false,[],timezone?query:undefined,true,pricing);
      expect(trend.points[0]?.profitCny).toBeCloseTo(14.8);
      expect(trend.routes?.[0]?.revenueCny).toBeCloseTo(64.2);
      expect(trend.resets).toEqual([{creditId:"7",date:"2026-03-01",units:100,unitCny:0.2,fallback:false}]);
    }
    await db.unsafe(`
      INSERT INTO users VALUES (3,'c','c@example.org','user','active',1,null);
      INSERT INTO payment_orders VALUES (1,'COMPLETED','order',10,'2026-03-02T03:00Z',null,null);
      INSERT INTO redeem_codes VALUES
        (9,1,'used','balance','2026-03-01T16:00Z','partial',2.125,'HWPOD 重置卡'),
        (10,1,'used','balance','2026-03-01T16:00Z','other-card',2.125,'HWPOD 重置卡'),
        (11,3,'used','balance','2026-03-01T17:00Z','no-funding',4,'HWPOD 重置卡'),
        (12,1,'used','balance','2026-03-02T03:00Z','order',100,'HWPOD 重置卡'),
        (13,1,'used','balance','2026-03-02T03:00Z','after-order',11,'HWPOD 重置卡'),
        (14,1,'unused','balance','2026-03-02T04:00Z','unused',100,'HWPOD 重置卡'),
        (15,1,'used','balance','2026-03-02T04:00Z','negative',-1,'HWPOD 重置卡'),
        (16,1,'used','balance','2026-03-02T16:00Z','tomorrow',100,'HWPOD 重置卡');`);
    const zone="Asia/Shanghai", since="2026-03-01T16:00Z", until="2026-03-02T16:00Z";
    const daily=await collectUserRanking(reads,since,until,since,"manual",rates,[],zone,true,pricing,0.25);
    for(const shared of [daily,undefined]) {
      const t=await collectUserUsageTrend(reads,new Date(since),zone,1,()=>false,rates,0.25,()=>false,[],shared,true,pricing);
      expect(t.points[0]).toMatchObject({date:"2026-03-02",records:0,requests:0,tokens:0,actualCost:0,
        resetRecords:4,resetFallbackRecords:1,resetUnits:19.25,costCny:0,margin:null});
      expect(t.points[0]?.resetCny).toBeCloseTo(0.85+1+2.1,8);
      expect(t.points[0]?.profitCny).toBeCloseTo(-3.95,8);
      expect(t.resets).toHaveLength(4);
      expect(t.routes).toEqual([]);
    }
    const multi=await collectUserRanking(reads,start,until,start,"manual",rates,[],undefined,false,pricing,0.25);
    expect(usageMargin(multi.rows.map(usageAmounts),0.25)).toMatchObject({records:6,resetRecords:5,resetUnits:119.25});
  } finally {await db.close();}
});
