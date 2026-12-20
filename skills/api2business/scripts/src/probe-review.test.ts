import { expect, test } from "bun:test";
import { probeReview } from "./probe-review";
import { operationHelp } from "./operation-help";

const now = Date.parse("2026-01-01T00:30:00Z");
const round = {
  operationId: "a",
  startedAt: new Date(now - 1800000).toISOString(),
  triggerType: "automatic",
  status: "partial",
  attempted: 1,
  requestEvidence: [{ accountId: 1, reason: "wrong_answer", mode: "codex-candy" }],
};
function fixture() {
  return {
    idleProbeHistory: async (page: number) => ({
      ok: true,
      pagination: { totalPages: 2 },
      records:
        page === 1
          ? [
              { ...round, operationId: "manual", triggerType: "manual" },
              { ...round, operationId: "future", startedAt: new Date(now).toISOString() },
              round,
            ]
          : [
              round,
              {
                ...round,
                operationId: "b",
                status: "failed",
                requestEvidence: [{ accountId: 1, reason: "http_503", mode: "codex-candy" }],
              },
              { ...round, operationId: "old", startedAt: new Date(now - 1800001).toISOString() },
            ],
    }),
    idleProbeCoverage: async () => ({
      ok: true,
      accounts: [
        { accountId: 1, coverageRequired: true },
        { accountId: 2, coverageRequired: true },
        { accountId: 3, modelSkipped: true },
        { accountId: 4, coverageRequired: false },
      ],
    }),
    upstreamSchedulingV2Snapshot: async () => ({
      ok: true,
      data: {
        status: "ready",
        complete: true,
        accounts: [{ accountId: 1, score: 70, priority: 300, candy: { penalty: 20 } }, { accountId: 5 }],
      },
    }),
  };
}

test("review joins current coverage with deduplicated automatic evidence in [start,end)", async () => {
  expect(operationHelp(["accounts", "idle-probe", "review", "--help"])).toMatchObject({
    command: "accounts idle-probe review",
  });
  const result = await probeReview(fixture(), "codex", 30, now);
  expect(result).toMatchObject({
    ok: true,
    mutation: false,
    observed: 1,
    missing: [2],
    modelSkipped: [3],
    rounds: 2,
    failedRounds: ["b"],
    modes: { "codex-candy": 2 },
    reasons: { wrong_answer: 1, http_503: 1 },
  });
  expect(result.accounts[0]).toMatchObject({
    id: 1,
    attempts: 2,
    candyWrong: 1,
    priority: 300,
    candy: { penalty: 20 },
  });
  expect(result.accounts.find((x) => x.id === 5)?.state).toBe("outside_coverage");
});

test("review reports bad input and broken history instead of empty success", async () => {
  const client = fixture();
  await expect(probeReview(client, "codex,claude", 30)).rejects.toThrow("--scope");
  await expect(probeReview(client, "codex", 1441)).rejects.toThrow("--window-minutes");
  await expect(
    probeReview({ ...client, idleProbeHistory: async () => ({ ok: false, error: "timeout" }) }, "codex", 30),
  ).rejects.toThrow("第 1 页读取失败：timeout");
  await expect(
    probeReview({ ...client, idleProbeHistory: async () => ({ ok: true, records: [] }) }, "codex", 30),
  ).rejects.toThrow("分页");
});

test("review retains partial data and exposes cache and missing evidence failures", async () => {
  const client = fixture();
  const result = await probeReview(
    {
      ...client,
      idleProbeHistory: async () => ({
        ok: true,
        pagination: { totalPages: 1 },
        records: [{ ...round, attempted: 2 }],
      }),
      upstreamSchedulingV2Snapshot: async () => ({
        ...(await client.upstreamSchedulingV2Snapshot()),
        cache: { state: "stale", error: "refresh failed" },
      }),
    },
    "codex",
    30,
    now,
  );
  expect(result).toMatchObject({
    ok: false,
    cacheError: "refresh failed",
    issues: [{ attempted: 2, evidence: 1 }],
    observed: 1,
  });
});

test("native coverage gaps and automatic candy evidence are separate findings", async () => {
  const client = fixture();
  const coverage = {ok:false, targetCount:2, coveredCount:1, missingCount:1, missingAccountIds:[1],
    actionableMissingAccountIds:[1], accounts:[
      {accountId:1,coverageRequired:true,covered:false},
      {accountId:2,coverageRequired:true,covered:true},
    ]};
  const result = await probeReview({...client,idleProbeCoverage:async()=>coverage},"codex",30,now);
  expect(result).toMatchObject({ok:true,missing:[2],coverage:{complete:false,missingAccountIds:[1]},observed:1});
  for (const invalid of [{missingAccountIds:[2]},{missingCount:3},{coveredCount:2},{error:"upstream disconnected"}]) {
    await expect(probeReview({...client,idleProbeCoverage:async()=>({...coverage,...invalid})},"codex",30,now))
      .rejects.toThrow("探活覆盖");
  }
});

test("fresh snapshot already spanning the window avoids a history read and carries live minimum passes", async () => {
  const client = fixture();
  const snapshot = await client.upstreamSchedulingV2Snapshot();
  let historyRequests = 0;
  const result = await probeReview({...client,
    upstreamSchedulingV2Snapshot:async()=>({...snapshot,features:{planRead:true},data:{...snapshot.data,
      sectionStatus:{"probe-history":{state:"fresh",observedAt:new Date(now).toISOString()}},
      probeHistory:{ok:true,pagination:{page:1,totalPages:1},records:[round]}}}),
    upstreamSchedulingV2Plan:async()=>({ok:true,scope:"codex",profile:{candyMinimumPasses:3,candyPendingCount:1},changes:[
      {accountId:1,priorityMode:"candy-insufficient-passes",beforePriority:110,desiredPriority:300,candyPromotion:{passed:1,required:3}},
    ]}),
    idleProbeHistory:async()=>{historyRequests++;throw new Error("not needed");},
  },"codex",30,now);
  expect(historyRequests).toBe(0);
  expect(result).toMatchObject({ok:true,historySource:"snapshot",promotion:{required:3,pendingCount:1,pendingTailUpdates:[1]}});
  expect(result.accounts[0]).toMatchObject({candyPromotion:{passed:1,required:3},desiredPriority:300});
});

test("read timeouts retain recovered evidence, expose source and never turn missing pages into missed probes", async () => {
  const client = fixture();
  const snapshot = await client.upstreamSchedulingV2Snapshot();
  for (const page of [1,2]) {
    const result = await probeReview({...client,
      upstreamSchedulingV2Snapshot:async()=>({...snapshot,data:{...snapshot.data,
        probeHistory:{ok:true,pagination:{page:1,totalPages:2},records:[round]}}}),
      idleProbeHistory:async n=>{if(n===page) throw new Error("transport timeout");return client.idleProbeHistory(n);},
    },"codex",30,now);
    expect(result).toMatchObject({ok:false,observed:1,missing:[],rounds:1,
      historySource:page===1?"partial-snapshot":"history",historyError:`探活历史第 ${page} 页读取失败：transport timeout`});
    expect(result.accounts.find(x=>x.id===2)?.state).toBe("history_unavailable");
  }
});

test("partial failures name the unavailable source without discarding other findings", async () => {
  const client = fixture();
  const down = async () => { throw new Error("transport timeout"); };
  const coverageFailed = await probeReview({...client,idleProbeCoverage:down},"codex",30,now);
  expect(coverageFailed).toMatchObject({ok:false,coverageError:"transport timeout",rounds:2,missing:[]});
  expect(coverageFailed.accounts[0]).toMatchObject({state:"coverage_unavailable",attempts:2,score:70});
  const snapshotFailed = await probeReview({...client,upstreamSchedulingV2Snapshot:down},"codex",30,now);
  expect(snapshotFailed).toMatchObject({ok:false,snapshotError:"transport timeout",observed:1,missing:[2]});
  const planFailed = await probeReview({...client,upstreamSchedulingV2Plan:down,
    upstreamSchedulingV2Snapshot:async()=>({...await client.upstreamSchedulingV2Snapshot(),features:{planRead:true}}),
  },"codex",30,now);
  expect(planFailed).toMatchObject({ok:false,planError:"transport timeout",observed:1,rounds:2});
});

test("cross-scope and incomplete promotion plans cannot silently become empty progress", async () => {
  const client = fixture();
  for (const plan of [{scope:"gemini"}, {scope:"codex",profile:{}}, {scope:"codex",profile:{candyMinimumPasses:3,candyPendingCount:0},changes:[{accountId:1,priorityMode:"stable-rank"}]}]) {
    const result = await probeReview({...client,
      upstreamSchedulingV2Snapshot:async()=>({...await client.upstreamSchedulingV2Snapshot(),features:{planRead:true}}),
      upstreamSchedulingV2Plan:async()=>({ok:true,...plan})},"codex",30,now,true);
    expect(result.ok).toBe(false);
    expect(result.planError).toMatch(/作用域|提档/);
    expect(result.observed).toBe(1);
  }
});
