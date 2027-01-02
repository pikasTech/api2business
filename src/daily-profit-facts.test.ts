import { expect, test } from "bun:test";
import { DateTime } from "luxon";
import { collectDailyProfitFacts, dailyProfitFactsQuery, parseCompletedProfitDay } from "./daily-profit-facts";

test("reconstructs opening and closing positive balances in one uncached query", async () => {
  let captured: Record<string, unknown> | null = null;
  const result = await collectDailyProfitFacts({
    ranking:{balanceUnitCny:0.25},
    monitor: { timezone: "Asia/Shanghai" },
    operations: { accountImportLedgerPath: "/tmp/api2business-test-missing-import-costs.jsonl" },
  } as never, {
    query: async (input: Record<string, unknown>) => {
      captured = input;
      return {
        rows: [{
          opening_users: 3, opening_positive_users: 2, opening_signed_balance: "90", opening_redeemable_balance: "100", opening_negative_balance: "-10",
          closing_users: 4, closing_positive_users: 3, closing_signed_balance: "130", closing_redeemable_balance: "145", closing_negative_balance: "-15",
          usage_events: 8, redeem_events: 2, affiliate_events: 1, promo_events: 0, refund_events: 1, rollback_failed_events: 0,
          completed_orders: 3, revenue_cny: "60", adjustments:3,estimated_adjustments:1,missing_cash:0,free_units:10,wechat_cash:100,credited:"410",reversed:"-10",
        }],
        cached: false, deduplicated: false, queueDurationMs: 2, queryDurationMs: 4,
        queryStartedAt: "2026-07-30T00:00:00Z", queryCompletedAt: "2026-07-30T00:00:01Z",
      };
    },
  } as never, "2026-07-29");

  expect(captured).toMatchObject({ kind: "profit.daily-facts", cacheMode: "bypass-cache", priority: "manual" });
  expect(result).toMatchObject({
    mode: "daily-profit-facts-postgresql",
    wechat:{adjustments:3,missing:0,knownCny:100,estimatedAdjustments:1,freeUnits:10,revenueCny:100,credited:410,reversed:-10},
    alipay: { completedOrders: 3, revenueCny: 60 },
    accountImportCosts: { currency: "CNY", entryCount: 0, totalCostCny: 0 },
    liability: { opening: { redeemableBalanceUsd: 100 }, closing: { redeemableBalanceUsd: 145 }, redeemableChangeUsd: 45 },
    replay: { complete: true, rollbackFailedEvents: 0 },
    databaseQueries: 1,
  });
});

test("clamps the current natural day to an intraday as-of window", () => {
  const now = DateTime.fromISO("2026-07-29T12:00:00+08:00");
  const window = parseCompletedProfitDay("2026-07-29", "Asia/Shanghai", now.toMillis());
  expect(window.complete).toBe(false);
  expect(window.endUtc).toBe(now.toUTC().toISO()!);
  expect(window.endLocal).toBe("2026-07-29T12:00:00.000+08:00");
});

test("rejects a future natural day", () => {
  expect(() => parseCompletedProfitDay("2026-07-30", "Asia/Shanghai", DateTime.fromISO("2026-07-29T12:00:00+08:00").toMillis()))
    .toThrow("--day cannot be in the future");
});

test("query replays persisted balance mutations per user before positive aggregation", () => {
  expect(dailyProfitFactsQuery).toContain("u.balance::numeric - COALESCE(e.delta_after_start, 0)");
  expect(dailyProfitFactsQuery).toContain("SUM(GREATEST(opening_balance, 0))");
  expect(dailyProfitFactsQuery).toContain("SUM(GREATEST(closing_balance, 0))");
  expect(dailyProfitFactsQuery).toContain("FROM usage_logs");
  expect(dailyProfitFactsQuery).toContain("COALESCE(billing_type, 0) = 0");
  expect(dailyProfitFactsQuery).toContain("FROM redeem_codes");
  expect(dailyProfitFactsQuery).toContain("FROM user_affiliate_ledger");
  expect(dailyProfitFactsQuery).toContain("FROM promo_code_usages");
  expect(dailyProfitFactsQuery).toContain("REFUND_SUCCESS");
});

import { SQL } from "bun";
test.skipIf(!process.env.TEST_OPERATIONS_POOL)("WeChat includes signed adjustments only once, separates orders, recipients and dates", async () => {
  const db=new SQL(process.env.API2BUSINESS_DATABASE_URL!,{max:1});
  try {
    await db.unsafe(`
      CREATE TEMP TABLE usage_logs(user_id bigint,created_at timestamptz,actual_cost numeric,billing_type int);
      CREATE TEMP TABLE users(id bigint,role text,email text,created_at timestamptz,deleted_at timestamptz,balance numeric);
      CREATE TEMP TABLE redeem_codes(used_by bigint,status text,type text,used_at timestamptz,code text,value numeric,id serial,notes text);
      CREATE TEMP TABLE payment_orders(id bigint,user_id bigint,status text,provider_key text,payment_type text,
        recharge_code text,pay_amount numeric,paid_at timestamptz,completed_at timestamptz,created_at timestamptz);
      CREATE TEMP TABLE payment_audit_logs(action text,created_at timestamptz,order_id text,detail text);
      CREATE TEMP TABLE user_affiliate_ledger(user_id bigint,created_at timestamptz,action text,amount numeric);
      CREATE TEMP TABLE promo_code_usages(user_id bigint,used_at timestamptz,bonus_amount numeric);
      INSERT INTO users VALUES (1,'user','a@example.org','2025-01-01',null,160),(2,'admin','b@example.org','2025-01-01',null,1);
      INSERT INTO payment_orders VALUES (1,1,'COMPLETED','alipay','alipay','paid',10,'2026-01-01T01:00Z',null,null);
      INSERT INTO redeem_codes VALUES
        (1,'used','admin_balance','2026-01-01T00:00Z','first',100),
        (1,'used','admin_balance','2026-01-01T01:00Z','reverse',-10),
        (1,'used','admin_balance','2026-01-01T01:00Z','paid',40),
        (1,'used','balance','2026-01-01T01:00Z','gift',30),
        (2,'used','admin_balance','2026-01-01T01:00Z','admin',1),
        (1,'used','admin_balance','2026-01-02T00:00Z','later',18);
    `);
    const [data]=await db.unsafe(dailyProfitFactsQuery,["2026-01-01T00:00Z","2026-01-02T00:00Z",'{"unit":0.25}']);
    expect(data.adjustments).toBe(2);
    expect(Number(data.wechat_cash)).toBe(22.5);
    await db.unsafe(`
      INSERT INTO users VALUES (3,'user','monitor-user@sub2api.platform-infra.local','2025-01-01',null,20);
      INSERT INTO redeem_codes VALUES
        (1,'used','admin_balance','2026-01-01T04:00Z','bonus',20,7,'服务异常补偿'),
        (3,'used','admin_balance','2026-01-01T05:00Z','probe',20,8,null);
    `);
    const [reviewed]=await db.unsafe(dailyProfitFactsQuery,["2026-01-01T00:00Z","2026-01-02T00:00Z",
      JSON.stringify({unit:0.25,entries:[{id:1,userId:1,units:100,cny:20}]})]);
    expect(Number(reviewed.wechat_cash)).toBe(17.5);
    expect(Number(reviewed.free_units)).toBe(40);
    expect(reviewed.estimated_adjustments).toBe(1);
    expect([data.credited,data.reversed,data.revenue_cny].map(Number)).toEqual([100,-10,10]);
  } finally {await db.close();}
});

test("missing or malformed daily facts are never reported as zero income", async () => {
  const read = (rows:unknown[]) => collectDailyProfitFacts({monitor:{timezone:"UTC"}} as never,
    {query:async()=>({rows})} as never,"2026-07-29");
  await expect(read([])).rejects.toThrow("2026-07-29 应有 1 行汇总");
  await expect(read([{},{}])).rejects.toThrow("实际 2 行");
  for (const bad of [null,undefined,"","broken",false]) {
    await expect(read([{opening_redeemable_balance:bad}])).rejects.toThrow("opening_redeemable_balance");
  }
  await expect(read([{opening_redeemable_balance:"0",closing_redeemable_balance:0,
    rollback_failed_events:-1}])).rejects.toThrow("rollback_failed_events");
});
