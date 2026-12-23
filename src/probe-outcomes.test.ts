import { expect, test } from "bun:test";
import { candyAttempts, candyPasses, candyScores, probeWindows, poolProbeHealth, recentProbeOutcomes } from "./probe-outcomes";
import { exhaustedQuotaWindows } from "./upstream-quota-window";

test("unknown percentage uses absolute credits and missing evidence stays unknown", () => {
  const quotaWindows = [69, null, 0, " ", false].map((remaining, window) =>
    ({ complete: true, remainingPercent: null, remaining, window }));
  expect(exhaustedQuotaWindows({ quotaWindows })).toEqual(["2"]);
});

test("deduplicate failed calls, detect all failed and clear on recovery", () => {
  const fact = { account_id: 1, request_id: "a", quality_ok: false };
  const older = { ...fact, request_id: "b" };
  const outcome = recentProbeOutcomes([fact, fact]);
  expect(outcome.get(1)).toBe("failed");
  expect(recentProbeOutcomes([fact, {...fact, request_id:null, client_request_id:"same"},
    {...fact, client_request_id:"same"}]).get(1)).toBe("failed");
  const rows = [{ currentAvailable: true, accountId: 1, probeOutcome: recentProbeOutcomes([fact, older]).get(1) }];
  expect(poolProbeHealth(rows, true).state).toBe("all-failed");
  expect(poolProbeHealth(rows, false).state).toBe("unknown");
  expect(poolProbeHealth([...rows, {currentAvailable: true}], true).state).toBe("insufficient-evidence");
  rows[0]!.probeOutcome = recentProbeOutcomes([{ ...fact, quality_ok: true }, older]).get(1);
  expect(poolProbeHealth(rows, true).state).toBe("passing");
});

test("distinct automatic candy attempts include protocol and reachability failures", () => {
  const wrong = { account_id: 4, mode: "codex-candy", trigger_type: "automatic", request_id: "1", quality_ok: false, error_marker: "wrong_answer" };
  const pass = (i:number) => ({...wrong, quality_ok:true, error_marker:null,request_id:String(i)});
  const history = [wrong,wrong,{...wrong,request_id:"2"},{...wrong,request_id:"3",error_marker:"unexpected_text"},
    {...wrong,request_id:"4",trigger_type:"manual"},{...wrong,request_id:"5",reachability_only:true}];
  expect(candyAttempts(history).get(4)).toMatchObject({total:3,wrong:2,abnormal:1,excluded:{unknown:1}});
  expect(candyScores(history).get(4)).toEqual({valid:3,wrong:2,abnormal:1,penalty:60});
  expect(candyScores([pass(7),pass(8),pass(9),pass(10),pass(11),...history]).get(4)?.penalty).toBe(0);
});

test("four abnormal attempts in five deduct 48 points and leave one pass, even with older successes", () => {
  const pass = {account_id:32, mode:"codex-candy", trigger_type:"automatic", quality_ok:true};
  const failures = ["unexpected_text","receipt_mismatch","http_503","http_502"].map((error_marker,i) =>
    ({...pass,quality_ok:false,error_marker,cause:i>=2?"upstream-http":"reply",request_id:i ? String(i) : null,completed_at:"2026-12-23T00:00:00Z"}));
  const {attempts,candy} = probeWindows([failures[0]!,...failures,
    ...Array.from({length:5}, (_,i) => ({...pass,request_id:String(i+5)}))]);
  expect(attempts.get(32)).toMatchObject({total:5,wrong:0,abnormal:4});
  expect(candy.get(32)).toEqual({valid:5,wrong:0,abnormal:4,penalty:48});
  expect(candyPasses(candy.get(32)!)).toBe(1);
  expect(candyScores([failures[0]!]).get(32)?.penalty).toBe(20);
});
