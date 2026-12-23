import { SQL } from "bun";
import { expect, test } from "bun:test";
import { attributeProbes, probeAttributionSql } from "./probe-attribution";
import { probeLogFacts } from "./account-score-database";
import { probeWindows } from "./probe-outcomes";

const failure = { account_id:32, group_id:51, mode:"codex-candy", trigger_type:"automatic",
  quality_ok:false, reachability_only:true, error_marker:"http_403" };

test("unmatched attempts do not replace passes or imply a failure streak", () => {
  const history = Array.from({length:9}, (_,i) => ({
    ...failure, request_id:String(i), quality_ok:i>=4, reachability_only:i<4, error_marker:i<4?"http_403":null,
  }));
  const {attempts, candy, reachability} = probeWindows(attributeProbes(history, [
    {account_id:32, causes:{0:"billing",1:"billing",2:"routing"}},
    {account_id:99, causes:{3:"upstream-http"}},
  ]));
  expect(attempts.get(32)).toEqual({total:5,wrong:0,abnormal:0,excluded:{billing:2,routing:1,unknown:1}});
  expect(candy.get(32)?.penalty).toBe(0);
  expect(reachability.get(32)).toBe("passed");
  const missing = probeWindows(attributeProbes(history.slice(0,4), []));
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
        (12,NULL,51,'m','cm','business','billing_error',503,NULL,'billing unavailable',NULL,NULL,NULL),
        (13,32,51,'n','cn','upstream','upstream_error',503,NULL,NULL,NULL,'context canceled: dial tcp',NULL),
        (14,32,51,'o','co','upstream','upstream_error',503,NULL,NULL,NULL,'unclassified',NULL),
        (15,32,51,'p','cp','upstream','api_error',403,403,NULL,NULL,'forbidden',NULL),
        (16,32,51,'q','cq','upstream','upstream_error',503,NULL,NULL,NULL,'dial tcp: lookup example.test: no such host',NULL),
        (17,32,51,'r','cr','upstream','upstream_error',503,NULL,NULL,NULL,'context deadline exceeded',NULL)`;
      await tx`INSERT INTO usage_logs VALUES (32,51,'client:ck'),(33,51,'client:cl')`;
      const facts = [{reachability_only:true}, ...Array.from("abcdefghijklm", (key,i) => ({
        ...failure, request_id:key==="c"?null:key, client_request_id:"client:c"+key,
        error_marker:i>=10?"unexpected_text":"http_503", reachability_only:i<10,
      }))];
      const rows = await tx.unsafe<Record<string, unknown>[]>("WITH "+probeAttributionSql.replace("$9","$1")+" SELECT * FROM probe_causes",
        [JSON.stringify(probeLogFacts(facts))]);
      const other = Array.from("adnopbqr", key => ({
        ...failure, mode:"submit_sum", request_id:key, client_request_id:"c"+key,
        http_status:403, reachability_only:false,
      }));
      const proof = await tx.unsafe<Record<string, unknown>[]>("WITH "+probeAttributionSql.replace("$9","$1")+" SELECT * FROM probe_causes",
        [JSON.stringify(probeLogFacts(other))]);
      const excluded = await tx.unsafe<Record<string, unknown>[]>("WITH "+probeAttributionSql.replace("$9","$1")+
        " SELECT error_id FROM excluded_probe_errors ORDER BY error_id",
        [JSON.stringify(probeLogFacts(other))]);
      expect(excluded.map(row => row.error_id)).toEqual([1,4,13,14]);
      const manual = other.map(f => ({...f,trigger_type:"manual"}));
      const manualRows = await tx.unsafe<Record<string, unknown>[]>("WITH "+probeAttributionSql.replace("$9","$1")+" SELECT * FROM probe_causes",
        [JSON.stringify(probeLogFacts(manual))]);
      const manualFacts = attributeProbes(manual,manualRows);
      expect(manualFacts.map(f => f.cause)).toEqual(["billing","routing","unknown","unknown","upstream-http","upstream-billing","dns","link-timeout"]);
      expect(probeWindows(manualFacts.slice(0,4)).reachability.size).toBe(0);
      expect(probeWindows(manualFacts).reachability.get(32)).toBe("repeated-failure");
      const attributed = attributeProbes(other,proof);
      expect(attributed.map(f => f.cause)).toEqual(["billing","routing","unknown","unknown","upstream-http","upstream-billing","dns","link-timeout"]);
      const pass = {...other[0], quality_ok:true, http_status:200, request_id:"pass", client_request_id:null, error_marker:null};
      expect(probeWindows([...attributed.slice(0,4), pass]).reachability.get(32)).toBe("passed");
      expect(probeWindows(attributed).reachability.get(32)).toBe("repeated-failure");
      expect(probeWindows(attributed).candy.size).toBe(0);
      const joined = attributeProbes(facts,rows);
      expect(joined.map(f => f.cause)).toEqual([undefined,"billing","upstream-billing","upstream-http","routing",
        "upstream-link","unknown","unknown","unknown","unknown","routing","reply","unknown","platform-billing"]);
      const result = probeWindows(joined);
      expect(result.attempts.get(32)).toMatchObject({total:4,abnormal:4,wrong:0,excluded:{"platform-billing":1,billing:1,routing:2,unknown:5}});
      expect(result.candy.get(32)?.penalty).toBe(60);
    });
  } finally { await db.close(); }
});

test("legacy math answers retain quality checks while unmatched HTTP failures stay inconclusive", () => {
  const wrong = {...failure, mode:"math", request_id:"a", reachability_only:false, error_marker:"wrong_answer"};
  const http = {...wrong, request_id:"b", http_status:403, error_marker:"http_403"};
  const pass = {...wrong, request_id:"c", quality_ok:true, error_marker:null};
  expect(probeWindows(attributeProbes([http, wrong, pass], [])).reachability.get(32)).toBe("failed");
  expect(probeWindows(attributeProbes([http, pass], [])).reachability.get(32)).toBe("passed");
});

test("count one explicit cause for each failed question and keep untrusted markers private", () => {
  const facts = ["unexpected_text","receipt_mismatch","private-body","http_503","http_503"].map((error_marker,i) =>
    ({...failure, error_marker, request_id:String(i), reachability_only:i>=3}));
  const result = probeWindows(attributeProbes(facts,[{account_id:32,causes:{0:"reply",1:"reply",2:"reply",3:"dns",4:"link-timeout"}}]));
  expect(result.attempts.get(32)?.reasons).toEqual({unexpected_text:1,receipt_mismatch:1,protocol:1,dns:1,"link-timeout":1});
  expect(result.candy.get(32)?.penalty).toBe(60);
});
