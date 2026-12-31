import { expect, test } from "bun:test";
import type { Analysis } from "lmfpd-sdk";
import { runFingerprint, targetConfidence } from "./probe-fingerprint";
import { fingerprintScores } from "./probe-outcomes";
import { probeLogFacts, scoreRecentDatabaseRow } from "./account-score-database";
import { PROBE_CACHE_HISTORY } from "./probe-math";
import { runToolProbe } from "./probe-tool";
import { loadConfig } from "./config";

const model = "gpt-6.3-astra";
const analysis = {decision:"scored", used_outputs:3, prediction:"other", probability_status:"reference_calibrated",
  results:[{model:"other", probability:0.99}, {model, probability:0.01}]} as Analysis;

function reply(text: string, cached?: number) {
  const event = {type:"response.completed",response:{status:"completed",usage:{input_tokens_details:{cached_tokens:cached}},output:[
    {type:"message",content:[{type:"output_text",text}]}
  ]}};
  return new Response("data: "+JSON.stringify(event)+"\n\n",{headers:{"x-request-id":crypto.randomUUID()}});
}

test("only the target probability from a complete calibrated batch counts", async () => {
  const output = "private sample";
  let prefix: unknown[] = [];
  const candy = await runToolProbe(model,"codex-candy",async body=>{
    prefix = (body.input as unknown[]).slice(0,-2);
    return reply("no call");
  });
  expect(prefix.length).toBeGreaterThan(90);
  const bodies: Record<string,unknown>[] = [];
  const result = await runFingerprint(model, async body => {
    bodies.push(body);
    return reply(output,1024);
  }, 2, async samples => {
      expect(samples.map(s=>s.text)).toEqual([output,output,output]);
      return {bank:"v1",analysis};
    });
  expect(bodies).toHaveLength(3);
  for (const body of bodies) {
    expect(body).toMatchObject({stream:true,store:false,tool_choice:"none",reasoning:{effort:"low"}});
    expect(body).not.toHaveProperty("include");
    expect(body.prompt_cache_key).toMatch(/^[0-9a-f]{64}$/);
    expect(body.prompt_cache_key).toBe(candy.cachePrefixFingerprint);
    expect(body.input).toEqual([...prefix,{role:"user",content:expect.any(String)}]);
  }
  expect(result).toMatchObject({reason:"scored",confidence:0.01,prediction:"other",completed:3});
  expect(result.requests.every(r => r.cacheHit && r.cacheReadTokens === 1024)).toBeTrue();
  expect(JSON.stringify(result)).not.toContain(output);
  expect(targetConfidence(analysis, "absent")).toBeNull();
  expect(targetConfidence({...analysis,decision:"partial"}, model)).toBeNull();
  expect(targetConfidence({...analysis,used_outputs:2}, model)).toBeNull();
  for (const [response,reason] of [[new Response("",{status:503}),"http_503"],
    [new Response('data: {"type":"response.incomplete"}\n\n'),"stream_incomplete"],[new Response("invalid"),"missing_terminal"]] as const) {
    const failed = await runFingerprint(model,async () => response);
    expect(failed).toMatchObject({reason,confidence:null,completed:0});
    expect(failed.requests).toHaveLength(1);
  }
});

function fact(i: number, confidence: number) {
  return {account_id:1,mode:"codex-candy",trigger_type:"automatic",model,reachability_only:true,
    fingerprint:{model,confidence,bank:"v1",reason:"scored",completed:3,
      requests:[1,2,3].map(j=>({requestId:i+"-"+j}))}};
}

test("recent five separate automatic judgments ignore retries, other models, missing and manual results", () => {
  const first = fact(1,0.94999);
  const different = fact(7,0);
  different.model = different.fingerprint.model = "other";
  const facts = [first,first,different,{...fact(8,0),trigger_type:"manual"}, {...fact(9,0),fingerprint:null},
    fact(2,0.95),fact(3,1),fact(4,0.1),fact(5,1),fact(6,0)];
  expect(fingerprintScores(facts,0.95).get(1)).toMatchObject({valid:5,low:2,penalty:24,model});
  const fp = fingerprintScores([first],0.95).get(1)!;
  expect(fp.penalty).toBe(20);
  expect(probeLogFacts([first])).toMatchObject([{reachability_only:true,setup_keys:["1-1","1-2","1-3"]}]);
  const policy = loadConfig("config/api2business.example.yaml").sub2api.scorePolicy;
  const row = {success_requests:100, observed_attempts:100, failure_requests:0};
  const base = scoreRecentDatabaseRow(row,100,policy);
  expect(base.score).toBeGreaterThan(40);
  expect(scoreRecentDatabaseRow(row,100,policy,Date.now(),[],{valid:4,wrong:0,abnormal:1,penalty:15},fp).score)
    .toBeCloseTo(Number(base.score)-35);
});

test("parallel transport records all launched requests, even when one fails early", async () => {
  let active = 0;
  const result = await runFingerprint(model, async () => {
    const order = ++active;
    if (order === 2) return new Response("",{status:503});
    await Bun.sleep(10);
    return reply("reply");
  },2);
  expect(result).toMatchObject({confidence:null,reason:"http_503",completed:2,parallelism:2});
  expect(result.requests).toHaveLength(3);
});

test("cache key is stable across independent streamed challenges, missing usage stays unknown", async () => {
  const keys = new Set<string>();
  const prompts = new Set<string>();
  const result = await runFingerprint(model,async body => {
    keys.add(String(body.prompt_cache_key));
    prompts.add(JSON.stringify((body.input as unknown[]).at(-1)));
    return reply("answer",keys.size && prompts.size === 1 ? 0 : undefined);
  },1,async()=>({bank:"v1",analysis}));
  expect(keys).toEqual(new Set([result.cachePrefixFingerprint]));
  expect(prompts.size).toBe(3);
  expect(result.requests.map(r=>r.cacheHit)).toEqual([false,null,null]);
  expect(result).toMatchObject({stream:true,cacheMode:"full"});
});

test("first stream finishes before the next challenges use the same cache prefix", async () => {
  let active = 0;
  const overlap: number[] = [];
  await runFingerprint(model, async () => {
    overlap.push(++active);
    await Bun.sleep(5);
    active--;
    return reply("ok",1024);
  },2,async()=>({bank:"v1",analysis}));
  expect(overlap).toEqual([1,1,2]);
  const failed = await runFingerprint(model,async()=>new Response("",{status:503}),2);
  expect(failed.requests).toHaveLength(1);
});

test("long fingerprint streams accept SSE framing overhead and remain bounded",async()=>{
  const stream = async (size:number)=>new Response(":"+" ".repeat(size)+"\n\n"+await reply("answer",1024).text());
  const result = await runFingerprint(model,()=>stream(1024*1024),2,async()=>({bank:"v1",analysis}));
  expect(result.reason).toBe("scored");
  const overflow = await runFingerprint(model,()=>stream(4*1024*1024));
  expect(overflow.reason).toBe("response_too_large");
  expect(overflow.confidence).toBeNull();
});

test("a failed receipt without fingerprint still excludes a successful setup",()=>{
  const setup = {reachability_only:true,setup_keys:["initial"]};
  expect(probeLogFacts([setup])).toEqual([setup]);
});

test("alias collisions within a batch cannot become three independent replies",()=>{
  const duplicated = fact(1,0);
  Object.assign(duplicated.fingerprint.requests[0],{clientRequestId:"same"});
  Object.assign(duplicated.fingerprint.requests[2],{clientRequestId:"same"});
  expect(fingerprintScores([duplicated],0.95).size).toBe(0);
  const selfAlias = fact(2,0.99);
  Object.assign(selfAlias.fingerprint.requests[0],{clientRequestId:"2-1"});
  expect(fingerprintScores([selfAlias],0.95).get(1)?.valid).toBe(1);
});

test("round budget ends dispatch, pre-header failures are counted and sanitized", async()=>{
  let calls = 0;
  const send = async () => { calls++; throw new Error("private URL"); };
  const expired = await runFingerprint(model,send,2,undefined,{timeoutMs:500,roundDeadline:Date.now()-1});
  expect(expired.reason).toBe("round_timeout");
  expect(calls).toBe(0);
  const result = await runFingerprint(model,send);
  expect(result.requests).toMatchObject([{index:0,httpStatus:null,reason:"transport",requestId:null}]);
  expect(JSON.stringify(result)).not.toContain("private URL");
  expect(calls).toBe(1);
});

test("respect candy authorization and rate-limit responses before starting a fingerprint", async()=>{
  let calls = 0;
  const send = async () => { calls++; return new Response("",{status:503}); };
  for (const candyStatus of [401,403,429,502,503]) {
    const result = await runFingerprint(model,send,2,undefined,{timeoutMs:500,roundDeadline:Infinity,candyStatus});
    expect(result).toMatchObject({reason:`skipped_candy_http_${candyStatus}`,requests:[],completed:0,confidence:null});
  }
  expect(calls).toBe(0);
  await runFingerprint(model,send,2,undefined,{timeoutMs:500,roundDeadline:Infinity,candyStatus:200});
  expect(calls).toBe(1);
});

test("each stream has its own timeout capped by the enclosing round",async()=>{
  const signals = new Set<AbortSignal>();
  const result = await runFingerprint(model, async (_,signal)=>{
    signals.add(signal);
    if (signals.size === 1) return reply("ok",1024);
    return new Promise<Response>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason)));
  },2,undefined,{timeoutMs:5000,roundDeadline:Date.now()+125});
  expect(signals.size).toBe(3);
  expect(result.reason).toBe("round_timeout");
  expect(result.requests.map(r=>r.reason)).toEqual(["ok","round_timeout","round_timeout"]);
});

test("detector failure retains stage and safe code but no sample or exception detail", async () => {
  const warnings:unknown[] = [];
  const warn = console.warn;
  console.warn = (...args) => { warnings.push(args); };
  try {
    const result = await runFingerprint(model, async()=>reply("private answer"), 1, async()=>{
      throw Object.assign(new Error("private body"),{code:"ENOENT",name:"private name"});
    });
    expect(result).toMatchObject({reason:"detector",completed:3,confidence:null});
    expect(warnings).toEqual([["fingerprint","analysis",3,{type:"unknown",code:"ENOENT"}]]);
    expect(JSON.stringify([warnings,result])).not.toContain("private");
  } finally { console.warn = warn; }
});

test("candy and independent challenges explicitly write the same reusable history before the varying suffix", async () => {
  const bodies: Record<string, unknown>[] = [];
  const send = async (body: Record<string, unknown>) => {
    bodies.push(structuredClone(body));
    return reply("answer");
  };
  await runToolProbe(model,"codex-candy",send);
  await runFingerprint(model,send,2,async()=>({bank:"v1",analysis}));
  expect(bodies).toHaveLength(4);
  const boundaries = bodies.map(body => {
    const input = body.input as Record<string, unknown>[];
    const index = input.findIndex(item => Array.isArray(item.content));
    expect(index).toBe(PROBE_CACHE_HISTORY.length - 2);
    expect(input[index]).toEqual({role:"user",content:[{type:"input_text",text:PROBE_CACHE_HISTORY[index].content,
      prompt_cache_breakpoint:{mode:"explicit"}}]});
    expect(input[index+1]?.role).toBe("assistant");
    expect(input[index+2]?.type).toBe("additional_tools");
    expect(JSON.stringify(body).match(/prompt_cache_breakpoint/g)).toHaveLength(1);
    return JSON.stringify(input.slice(0,index+1));
  });
  expect(new Set(boundaries).size).toBe(1);
  bodies.length = 0;
  await runToolProbe("gpt-5.5","codex-candy",send);
  await runToolProbe(model,"codex-custom",send);
  expect(JSON.stringify(bodies)).not.toContain("prompt_cache_breakpoint");
});
