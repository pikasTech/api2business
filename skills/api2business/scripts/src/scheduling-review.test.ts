import { expect, test } from "bun:test";
import { SQL } from "bun";
import { candyPlan } from "./candy-plan";
import { comparePromotion, reviewSql } from "./scheduling-review";
import { upstreamSchedulingV2Help } from "./operation-help";

const pending = {accountId:1,beforePriority:100,desiredPriority:300,priorityMode:"candy-insufficient-passes",
  candyPromotion:{passed:2,required:3}};
const fixed = {accountId:2,beforePriority:1,desiredPriority:1,priorityMode:"fixed"};
const input = {ok:true,scope:"codex",profile:{candyMinimumPasses:3,candyPendingCount:1},changes:[pending,fixed]};
const plan = candyPlan(input);
const native = {id:1,priority:300,status:"active",schedulable:true,external_usage:0,self_usage:1,unknown_usage:0,error_rows:0};
const second = {...native,id:2,priority:1,external_usage:4,self_usage:0};

test("batch filters the output only, fixed priorities and fallback usage stay distinct", () => {
  const r = comparePromotion(plan,[native,second],300,[2]);
  expect(r).toMatchObject({ok:true,total:2,pending:1,matched:2,pendingHits:[1],pendingUsage:{external:0,self:1},
    usage:{external:4,self:1},batch:{total:1,promoted:[]}});
  expect(r.accounts).toHaveLength(1);
  expect(comparePromotion(plan,[{...native,priority:100},second],300,[2]))
    .toMatchObject({ok:false,violations:[1],mismatches:[1]});
  expect(comparePromotion(plan,[native,second],300,[7])).toMatchObject({ok:false,missing:[7]});
  expect(upstreamSchedulingV2Help("review").usage).toContain("--accounts");
});

test("missing evidence, duplicate IDs and malformed progress are explicit failures", () => {
  expect(() => comparePromotion(plan,[native],300,[])).toThrow("状态不完整 2");
  expect(() => comparePromotion(plan,[native,native],300,[])).toThrow("重复");
  expect(() => comparePromotion(plan,[{...native,self_usage:null},second],300,[])).toThrow("self_usage");
  expect(() => candyPlan({...input,changes:[pending,pending]})).toThrow("重复");
  expect(() => candyPlan({...input,changes:[{...pending,candyPromotion:{passed:3,required:3}}]})).toThrow("不符");
  expect(() => candyPlan({...input,changes:[]})).toThrow("明细");
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("PostgreSQL: include out-of-scope business groups, exclude probes and relays, keep unknowns", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  for (const prepare of [true,false]) {
    const db = new SQL(url, {max:1,prepare});
    try {
      await db.begin(async tx => {
        await tx`CREATE TEMP TABLE accounts(id bigint,priority int,schedulable boolean,status text,deleted_at timestamptz)`;
        await tx`CREATE TEMP TABLE users(id bigint,username text,email text)`;
        await tx`CREATE TEMP TABLE api_keys(id bigint,user_id bigint,name text)`;
        await tx`CREATE TEMP TABLE groups(id bigint,name text)`;
        await tx`CREATE TEMP TABLE usage_logs(account_id bigint,api_key_id bigint,group_id bigint,user_id bigint,created_at timestamptz)`;
        await tx`CREATE TEMP TABLE ops_error_logs(account_id bigint,api_key_id bigint,group_id bigint,created_at timestamptz)`;
        await tx`INSERT INTO accounts VALUES(1,300,true,'active',null),(2,1,false,'error',null)`;
        await tx`INSERT INTO users VALUES(1,'Test','Me@example.test'),(2,'Reader','a@example.test')`;
        await tx`INSERT INTO api_keys VALUES(1,1,'self'),(2,2,'reader'),(3,2,'api2business-probe-1'),(4,2,'relay')`;
        await tx`INSERT INTO groups VALUES(2,'pool'),(132,'extra'),(7,'api2business-probe-1')`;
        await tx`INSERT INTO usage_logs VALUES(1,1,2,1,'2026-12-01Z'),(1,2,132,2,'2026-12-01Z'),
          (1,3,2,2,'2026-12-01Z'),(1,4,2,2,'2026-12-01Z'),(1,2,7,2,'2026-12-01Z'),
          (1,null,2,null,'2026-12-01Z'),(1,2,2,2,'2026-12-02Z')`;
        await tx`INSERT INTO ops_error_logs VALUES(1,2,132,'2026-12-01Z'),(NULL,1,2,'2026-12-01Z')`;
        const rows = await tx.unsafe(reviewSql,["2026-12-01Z","2026-12-02Z","2","1,2","4",'["me"]']);
        const result = comparePromotion(plan,rows,300,[]);
        expect(result).toMatchObject({ok:true,pendingUsage:{external:1,self:1,unknown:1,errorRows:1},outsidePlan:{error_rows:1}});
        expect(result.groupsSeen).toContain(132);
      });
    } finally {await db.close();}
  }
});

test("hot demotion checks native tail independently of candy progress", () => {
  const hot = {...pending,priorityMode:"hot-quality-demotion",hotQuality:{held:true},candyPromotion:{passed:4,required:3}};
  const plan = candyPlan({...input,profile:{...input.profile,candyPendingCount:0},changes:[hot,fixed]});
  expect(comparePromotion(plan,[native,second],300,[])).toMatchObject({ok:true,held:[1],pending:0});
  expect(comparePromotion(plan,[{...native,priority:90},second],300,[1]))
    .toMatchObject({ok:false,violations:[1],batch:{promoted:[]}});
});

test("missing or inconsistent hot status is never interpreted as recovery", () => {
  const profile = {...input.profile,candyPendingCount:0,hotAccountRiskCount:1};
  const hot = {...pending,priorityMode:"hot-quality-demotion",candyPromotion:{passed:5,required:3}};
  expect(()=>candyPlan({...input,profile,changes:[hot]})).toThrow("热门降权状态");
  expect(()=>candyPlan({...input,profile,changes:[fixed]})).toThrow("热门降权数量");
});
