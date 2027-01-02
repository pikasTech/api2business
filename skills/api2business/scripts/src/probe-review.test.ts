import { expect, test } from "bun:test";
import { probeReview, readProbeReview } from "./probe-review";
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

test("review separates unsent, scored and unavailable fingerprints across overlapping pages",async()=>{
  const client = fixture();
  const fingerprint = {reason:"scored",bank:"ref",model:"model",confidence:.94,completed:3,
    cacheMode:"full",stream:true,cachePrefixFingerprint:"same",requests:[
      {requestId:"a",cacheHit:true,cacheReadTokens:21},{requestId:"b",cacheHit:false},{requestId:"c"}]};
  const x = {...round.requestEvidence[0],model:"model",cachePrefixFingerprint:"same",fingerprint};
  const records = [{...round,attempted:3,requestEvidence:[x,
    {...x,accountId:2,fingerprint:{...fingerprint,reason:"skipped_candy_http_403",confidence:null,completed:0,requests:[]}},
    {...x,accountId:4,fingerprint:{...fingerprint,reason:"stream_timeout",confidence:null,completed:0,requests:[{}]}}]}];
  const result = await probeReview({...client,idleProbeHistory:async()=>({ok:true,pagination:{totalPages:2},records})},
    "codex",30,now,false,{threshold:.95});
  expect(result).toMatchObject({ok:true,rounds:1,fingerprint:{groups:3,attempted:2,attemptedAccounts:2,scored:1,
    scoredAccounts:1,low:1,unsent:1,requests:4,cache:{hit:1,miss:1,unknown:2,readTokens:21},
    reasons:{scored:1,skipped_candy_http_403:1,stream_timeout:1}}});

});

test("a failed second page keeps successful evidence and reports the API cause",async()=>{
  const client = fixture();
  const result = await probeReview({...client,idleProbeHistory:async n=>n===1?client.idleProbeHistory(n):
    {ok:false,error:"source unavailable"}},"codex",30,now);
  expect(result).toMatchObject({ok:false,rounds:1,missing:[],historyError:"探活历史第 2 页读取失败：source unavailable"});
});

test("fixed window summary reads no snapshot and checks the two live deductions once",async()=>{
  let snapshots=0,plans=0;
  const client = {...fixture(),upstreamSchedulingV2Snapshot:async()=>{snapshots++; throw Error("unexpected");},
    upstreamSchedulingV2Plan:async()=>{
      plans++;
      return {ok:true,scope:"codex",profile:{candyMinimumPasses:3,candyPendingCount:0},changes:[
        {accountId:1,priorityMode:"stable-rank",beforePriority:1,desiredPriority:1,candyPromotion:{passed:3,required:3},
          baseCombinedScore:90,combinedScore:50,candy:{penalty:20},fingerprint:{penalty:20}},
        {accountId:2,priorityMode:"fixed",beforePriority:2,desiredPriority:2},
      ]};
    }};
  const args = {scope:"codex",windowMinutes:null,summary:true,
    since:"2026-01-01T08:00:00+08:00",until:"2026-01-01T00:30:00Z"};
  const policy = {idleProbeMode:"codex-candy",fingerprintThresholdPercent:95};
  const result = await readProbeReview(client,args,policy);
  expect(result).toMatchObject({ok:true,rounds:2,start:"2026-01-01T00:00:00.000Z",end:"2026-01-01T00:30:00.000Z",
    snapshotStatus:"not_requested",penalties:{checked:1,mismatches:[]},fingerprint:{withoutFingerprint:2,groups:0}});
  expect(result).not.toHaveProperty("accounts");
  expect([snapshots,plans]).toEqual([0,1]);
  const broken = await readProbeReview({...client,upstreamSchedulingV2Plan:async()=>{
    const plan=await client.upstreamSchedulingV2Plan();
    plan.changes[0]!.combinedScore=70;
    return plan;
  }},args,policy);
  expect(broken).toMatchObject({ok:false,penalties:{checked:1,mismatches:[1]}});
  for (const invalid of [{since:null},{windowMinutes:2},{since:"2026-01-01T00:00:00"},
    {since:"2026-01-02T00:00:00Z"},{since:"2025-12-30T00:00:00Z"}])
    await expect(readProbeReview(client,{...args,...invalid},policy)).rejects.toThrow();
  expect(plans).toBe(2);
});

test("malformed scored or non-streaming evidence fails visibly without hiding HTTP failures",async()=>{
  const fp = {reason:"scored",completed:3,bank:"ref",confidence:.98,model:"test",
    stream:true,cacheMode:"full",cachePrefixFingerprint:"prefix",requests:[{requestId:"a"},{requestId:"a"},{requestId:"b"}]};
  const x = {...round.requestEvidence[0],model:"test",cachePrefixFingerprint:"prefix",fingerprint:fp};
  const records = [{...round,attempted:2,requestEvidence:[x,{...x,accountId:2,
    fingerprint:{...fp,stream:false,reason:"http_503",requests:[{}]}}]}];
  const result = await probeReview({...fixture(),idleProbeHistory:async()=>({ok:true,pagination:{totalPages:1},records})},
    "codex",30,now);
  expect(result).toMatchObject({ok:false,fingerprint:{scored:0,low:null,invalidAccountIds:[1,2],
    reasons:{scored:1,http_503:1},roundsWithoutScores:1}});
});

test("review counts wallet checks and failure stages once per automatic round", async () => {
  const records = [
    { ...round, monitorBalance:{checkFailed:false, beforeUsd:3, balanceUsd:100, replenished:true},
      requestEvidence:[{accountId:1, qualityOk:false,stage:"receipt"}] },
    { ...round, operationId:"b", monitorBalance:{checkFailed:true},
      requestEvidence:[{accountId:1, qualityOk:false,stage:"call"}] },
    { ...round, operationId:"old" },
  ];
  const result = await probeReview({...fixture(), idleProbeHistory:async () => ({
    ok:true,pagination:{totalPages:1},records:[...records, ...records],
  })}, "codex", 30, now);
  expect(result.wallet).toMatchObject({checked:1,failed:1,unknown:1,replenished:1,minimumBeforeUsd:3,latest:{balanceUsd:100}});
  expect(result.failureStages).toEqual({call:1,receipt:1});
  expect(result.issues).toContainEqual(expect.objectContaining({operationId:"b",error:"探活余额检查失败"}));
});

test("comparison reuses exact UTC bounds, retains review when cost query fails, and redacts nested errors",async()=>{
  const args={scope:"codex",since:"2026-01-01T08:00:00+08:00",until:"2026-01-01T00:30:00Z",
    compare:true,windowMinutes:null,summary:true};
  const calls:unknown[]=[];
  const result=await readProbeReview({...fixture(),compareProbeCosts:async(...params)=>{
    calls.push(params);
    throw {error:{code:"timeout",message:"rate selection sk-private"}};
  }},args);
  expect(calls).toEqual([["2026-01-01T00:00:00.000Z","2026-01-01T00:30:00.000Z","codex"]]);
  expect(result).toMatchObject({ok:false,rounds:2,comparison:{ok:false,errors:{comparison:expect.stringContaining("timeout rate selection")}}});
  expect(JSON.stringify(result)).not.toContain("sk-private");
});
