import { expect, test } from "bun:test";
import { OperationsStore } from "./operations-store";
import { candyPasses, candyScores } from "./probe-outcomes";

test.skipIf(!process.env.TEST_OPERATIONS_POOL)("only answers completed in the scoring window count, even when rounds overlap its edges", async () => {
  const url = process.env.API2BUSINESS_DATABASE_URL;
  if (!url?.includes("@127.0.0.1:")) throw Error("use isolated PostgreSQL");
  const from = Date.UTC(2026, 2, 1);
  const to = from + 8 * 3_600_000;
  const iso = (time: number) => new Date(time).toISOString();
  for (const prepare of [false, true]) {
    const store = new OperationsStore(url, undefined, prepare);
    const accountId = 98765432 + Number(prepare);
    try {
      await store.migrate();
      for (const [requestId, at] of [["expired", from-1], ["start", from], ["last", to-1], ["end", to]] as const) {
        await store.addIdleProbeRound({
          operationId: crypto.randomUUID(), scope:"codex", triggerType:"automatic",
          startedAt:iso(at-2000), completedAt:iso(at+2000), durationMs:4000, status:"succeeded",
          plannedCount:1, readyCount:1, attemptedCount:1, succeededCount:1, failedCount:0, unreadyCount:0, errorSummary:null,
          monitorBalance:{beforeUsd:1,balanceUsd:100,replenished:true},
          requestEvidence:[{accountId, groupId:51, requestId, completedAt:iso(at), qualityOk:true, mode:"codex-candy"}],
        });
      }
      const read = async (limit:number) => (await store.recentIdleProbeFacts(iso(from),iso(to),limit))
        .filter(row => row.account_id === accountId);
      const history = await store.idleProbeHistoryPage(10,0);
      expect(history).toContainEqual(expect.objectContaining({monitor_balance:{beforeUsd:1,balanceUsd:100,replenished:true}}));
      const facts = await read(10);
      expect(facts[0]?.group_id).toBe(51);
      expect(facts.map(row => row.request_id)).toEqual(["last","start"]);
      expect(candyPasses(candyScores(facts).get(accountId) ?? null)).toBe(2);
      expect((await read(1)).map(row => row.request_id)).toEqual(["last"]);
      await store.addIdleProbeRound({
        operationId:crypto.randomUUID(), scope:"codex", triggerType:"automatic",
        startedAt:iso(from+1),completedAt:iso(from+5000),durationMs:4999,status:"failed",
        plannedCount:1,readyCount:1,attemptedCount:1,succeededCount:0,failedCount:1,unreadyCount:0,errorSummary:null,
        requestEvidence:[{accountId,groupId:51,requestKind:"single-tool",mode:"codex-candy",
          qualityOk:false,ordinaryLogRecorded:false,completedAt:iso(from+4000),stage:"receipt",errorMarker:"timeout",
          requestId:null,clientRequestId:null,httpStatus:null,requests:[
            {stage:"call",requestId:"setup",clientRequestId:"c",httpStatus:200},
            {stage:"receipt",requestId:null,clientRequestId:null,httpStatus:null},
          ]}],
      });
      const partial = await read(10);
      expect(partial[1]).toMatchObject({setup_keys:["setup","client:c"],request_id:null,client_request_id:null,
        http_status:null,reachability_only:true,error_marker:"timeout"});
      expect(candyPasses(candyScores(partial).get(accountId) ?? null)).toBe(2);
    } finally { await store.close(); }
  }
}, 30000);
