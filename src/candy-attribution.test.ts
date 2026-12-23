import { SQL } from "bun";
import { expect, test } from "bun:test";
import { attributeCandy, candyAttributionSql } from "./candy-attribution";
import { probeLogFacts } from "./account-score-database";
import { probeWindows } from "./probe-outcomes";

const failure = { account_id:32, group_id:51, mode:"codex-candy", trigger_type:"automatic",
  quality_ok:false, reachability_only:true, error_marker:"http_403" };

test("unmatched attempts do not replace passes or imply a failure streak", () => {
  const history = Array.from({length:9}, (_,i) => ({
    ...failure, request_id:String(i), quality_ok:i>=4, reachability_only:i<4, error_marker:i<4?"http_403":null,
  }));
  const {attempts, candy, reachability} = probeWindows(attributeCandy(history, [
    {account_id:32, causes:{0:"billing",1:"billing",2:"routing"}},
    {account_id:99, causes:{3:"upstream-http"}},
  ]));
  expect(attempts.get(32)).toEqual({total:5,wrong:0,abnormal:0,excluded:{billing:2,routing:1,unknown:1}});
  expect(candy.get(32)?.penalty).toBe(0);
  expect(reachability.get(32)).toBe("passed");
  const missing = probeWindows(attributeCandy(history.slice(0,4), []));
  expect(missing.candy.size).toBe(0);
  expect(missing.reachability.size).toBe(0);
  expect(missing.attempts.get(32)?.excluded?.unknown).toBe(4);
});

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("classify same-word wallet failures by actual hop, group and request identity", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const db = new SQL(url, {max:1,prepare:false});
  try {
    await db.begin(async tx => {
      await tx`CREATE TEMP TABLE ops_error_logs (id int, account_id bigint, group_id bigint, request_id text,
        client_request_id text, error_phase text, error_type text, status_code int, upstream_status_code int,
        error_message text, error_body text, upstream_error_message text, upstream_error_detail text,
        created_at timestamptz DEFAULT now()) ON COMMIT DROP`;
      await tx`CREATE TEMP TABLE usage_logs (account_id bigint, group_id bigint, request_id text) ON COMMIT DROP`;
      await tx`INSERT INTO ops_error_logs VALUES
        (1,NULL,51,'a','ca','request','billing_error',403,NULL,'insufficient balance',NULL,NULL,NULL),
        (2,32,51,'b','cb','upstream','upstream_error',503,403,NULL,NULL,'insufficient balance',NULL),
        (3,32,51,'c','cc','upstream','upstream_error',502,522,NULL,NULL,NULL,NULL),
        (4,NULL,51,'d','cd','routing','rate_limit_error',429,NULL,NULL,NULL,NULL,NULL),
        (5,32,51,'e','ce','upstream','upstream_error',503,NULL,NULL,NULL,'dial tcp: connection refused',NULL),
        (6,33,51,'f','cf','upstream','upstream_error',503,502,NULL,NULL,NULL,NULL),
        (7,32,50,'g','cg','upstream','upstream_error',503,502,NULL,NULL,NULL,NULL),
        (8,32,51,'h','other','upstream','upstream_error',503,502,NULL,NULL,NULL,NULL),
        (9,32,51,'i','ci','internal','server_error',500,NULL,NULL,NULL,NULL,NULL),
        (10,32,51,'j','cj','upstream','upstream_error',503,502,NULL,NULL,'model not found',NULL),
        (11,32,51,'k','ck','upstream','failover_event',503,502,NULL,NULL,NULL,NULL),
        (12,NULL,51,'m','cm','business','billing_error',503,NULL,'billing unavailable',NULL,NULL,NULL)`;
      await tx`INSERT INTO usage_logs VALUES (32,51,'client:ck'),(33,51,'client:cl')`;
      const facts = [{reachability_only:true}, ...Array.from("abcdefghijklm", (key,i) => ({
        ...failure, request_id:key==="c"?null:key, client_request_id:"client:c"+key,
        error_marker:i>=10?"unexpected_text":"http_503", reachability_only:i<10,
      }))];
      const rows = await tx.unsafe<Record<string, unknown>[]>("WITH "+candyAttributionSql.replace("$9","$1")+" SELECT * FROM candy_causes",
        [JSON.stringify(probeLogFacts(facts))]);
      const joined = attributeCandy(facts,rows);
      expect(joined.map(f => f.cause)).toEqual([undefined,"billing","upstream-billing","upstream-http","routing",
        "upstream-link","unknown","unknown","unknown","unknown","routing","reply","unknown","platform-billing"]);
      const result = probeWindows(joined);
      expect(result.attempts.get(32)).toMatchObject({total:4,abnormal:4,wrong:0,excluded:{"platform-billing":1,billing:1,routing:2,unknown:5}});
      expect(result.candy.get(32)?.penalty).toBe(60);
    });
  } finally { await db.close(); }
});
