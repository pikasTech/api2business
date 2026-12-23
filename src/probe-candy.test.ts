import { expect, test } from "bun:test";
import { runToolProbe } from "./probe-tool";

const completed = (output: unknown[]) => new Response("data: " + JSON.stringify({
  type: "response.completed", response: { status: "completed", output }
}) + "\n\n");

function trial(change = (input: string) => input, stale = false, textOnly = false) {
  const seen: string[] = [];
  const run = () => runToolProbe("test", "codex-candy", async body => {
    const input = body.input as Record<string, string>[];
    const last = input.at(-1)!;
    if (last.type === "custom_tool_call_output") {
      expect(last.call_id).toBe("id");
      expect(last.output).toMatch(/^R-[0-9a-f]{32}$/);
      return completed([{type:"message",role:"assistant",content:[{type:"output_text",text:stale ? "R-old" : last.output}]}]);
    }
    const question = input.at(-2)!.content;
    expect(question).toContain("| 圆形 | 7 | 9 | 8 |");
    expect(question).toContain("| 五角星形 | 7 | 6 | 4 |");
    expect(question).not.toMatch(/21|{{/);
    expect(question).toContain("text('C-abcdef0000000000:83')");
    const values = JSON.parse(last.content);
    expect(Object.keys(values)).toEqual(["challenge"]);
    seen.push(values.challenge);
    if (textOnly) return completed([{type:"message",role:"assistant",content:[{type:"output_text",text:"21"}]}]);
    return completed([{type:"custom_tool_call",name:"exec",namespace:"functions",call_id:"id",
      input: change(`text('${values.challenge}:21')`)}]);
  });
  return {run,seen};
}

test("same candy question, fresh challenge, verified receipt", async () => {
  const t = trial();
  const a = await t.run(), b = await t.run();
  expect(a.qualityOk && b.qualityOk).toBeTrue();
  expect(a.cachePrefixFingerprint).toBe(b.cachePrefixFingerprint);
  expect(new Set(t.seen).size).toBe(2);
});
test("wrong submissions never get a receipt", async () => {
  for (const [t, reason] of [
    [trial(() => "text('C-abcdef0000000000:83')"), "challenge_mismatch"],
    [trial(x => x.replace(":21", ":20")), "wrong_answer"],
    [trial(x => x.replace(/C-\w+/, "C-dead")), "challenge_mismatch"],
    [trial(x => x + ";extra()"), "invalid_payload"],
    [trial(undefined,false,true), "unexpected_text"]
  ] as const) {
    const result = await t.run();
    expect(result).toMatchObject({qualityOk:false,stage:"call",reason});
    expect(result.requestIds).toHaveLength(1);
  }
  expect(await trial(undefined,true).run()).toMatchObject({qualityOk:false,stage:"receipt",reason:"receipt_mismatch"});
});

test("the fixed bag admits exactly one minimum guaranteed draw", () => {
  // For each shape enumerate the possible presence of apple and peach.
  function choices(round: boolean) {
    const [apple, peach, melon] = round ? [7, 9, 8] : [7, 6, 4];
    const possible = Array.from({ length: apple + peach + melon + 1 }, () => new Set<number>());
    for (let a = 0; a <= apple; a++) for (let p = 0; p <= peach; p++) {
      for (let m = 0; m <= melon; m++) possible[a+p+m].add((a ? 1 : 0) + (p ? 2 : 0));
    }
    return possible;
  }
  const rounds = choices(true), stars = choices(false);
  const guarantees: number[][] = [];
  for (const [r, rs] of rounds.entries()) for (const [s, ss] of stars.entries()) {
    if (r+s > 21) continue;
    const paired = [...rs].every(x => [...ss].every(y => ((x & 1) && (y & 2)) || ((x & 2) && (y & 1))));
    if (paired) guarantees.push([r, s]);
  }
  expect(guarantees).toEqual([[9, 12]]);
});

import { runAutomaticToolProbe } from "./automatic-tool-probe";

test("automatic candy preserves both hops and the verified receipt", async () => {
  const result = await runAutomaticToolProbe(1, 2, "test", "codex-candy", "responses", async body => {
    const last = (body.input as Record<string,string>[]).at(-1)!;
    const response = last.output
      ? completed([{type:"message",role:"assistant",content:[{type:"output_text",text:last.output}]}])
      : completed([{type:"custom_tool_call",name:"exec",call_id:"call",input:`text('${JSON.parse(last.content).challenge}:21')`}]);
    response.headers.set("x-request-id",last.output ? "second" : "first");
    return response;
  });
  expect(result).toMatchObject({mode:"codex-candy",qualityOk:true,ordinaryLogRecorded:true,requestIds:["first","second"]});
});

test.each(["call","receipt"])("pre-header %s timeout never reuses a previous hop", async failing => {
  const result = await runAutomaticToolProbe(1,2,"test","codex-candy","responses", async body => {
    const last = (body.input as Record<string,string>[]).at(-1)!;
    if (failing === "call" || last.output) throw new DOMException("timeout","TimeoutError");
    const response = completed([{type:"custom_tool_call",name:"exec",call_id:"call",input:`text('${JSON.parse(last.content).challenge}:21')`}]);
    response.headers.set("x-request-id","first");
    response.headers.set("x-client-request-id","client-first");
    return response;
  });
  expect(result).toMatchObject({stage:failing,qualityOk:false,reason:"timeout",ordinaryLogRecorded:false,
    httpStatus:null,requestId:null,clientRequestId:null});
  expect(result.requests).toHaveLength(failing === "receipt" ? 2 : 1);
  expect(result.requests.at(-1)).toMatchObject({stage:failing,httpStatus:null,requestId:null,clientRequestId:null});
  expect(result.requests.at(-1)!.headersElapsedMs).toBeGreaterThanOrEqual(0);
  if (failing === "receipt") expect(result.requests[0]).toMatchObject({stage:"call",requestId:"first",clientRequestId:"client-first",httpStatus:200});
});
