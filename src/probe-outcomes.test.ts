import { expect, test } from "bun:test";
import { candyAttempts, candyScores, poolProbeHealth, recentProbeOutcomes } from "./probe-outcomes";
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

test("only distinct valid automatic candy answers affect the recent window", () => {
  const wrong = { account_id: 4, mode: "codex-candy", trigger_type: "automatic", request_id: "1", quality_ok: false, error_marker: "wrong_answer" };
  const pass = (i:number) => ({...wrong, quality_ok:true, error_marker:null,request_id:String(i)});
  const history = [wrong,wrong,{...wrong,request_id:"2"},{...wrong,request_id:"3",error_marker:"unexpected_text"},
    {...wrong,request_id:"4",trigger_type:"manual"},{...wrong,request_id:"5",reachability_only:true}];
  expect(candyAttempts(history).get(4)).toEqual({total:4,wrong:2,abnormal:2});
  expect(candyScores(history).get(4)).toEqual({valid:2,wrong:2,penalty:40});
  expect(candyScores([pass(7),pass(8),pass(9),pass(10),pass(11),...history]).get(4)?.penalty).toBe(0);
});
