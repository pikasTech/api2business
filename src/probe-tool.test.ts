import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { runToolProbe, type ToolProbeMode } from "./probe-tool";
import { PROBE_CACHE_HISTORY } from "./probe-math";
import { readToolTurn } from "./probe-tool-stream";

type Row = Record<string, unknown>;
function complete(output: Row[], usage: Row = {}) {
  return new Response(`data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", output, usage } })}\n\n`);
}

function fixture(mode: ToolProbeMode, change: (call: Row) => Row[] = (call) => [call], answer?: string, cache: number | null = 256) {
  let turns = 0;
  let challenge = "";
  let firstInput: Row[] = [];
  let cacheKey: unknown;
  const send = async (body: Row) => {
    turns++;
    const input = body.input as Row[];
    expect<readonly unknown[]>(input.slice(0, PROBE_CACHE_HISTORY.length)).toEqual(PROBE_CACHE_HISTORY);
    if (turns === 1) {
      firstInput = input.slice();
      cacheKey = body.prompt_cache_key;
      const prompt = String(input.at(-1)?.content);
      expect(prompt).toMatch(/^\{"challenge":"C-[a-f0-9]{16}","left":\d{2},"right":\d{2}\}$/u);
      const values = JSON.parse(prompt);
      challenge = `${values.challenge}:${values.left + values.right}`;
      expect(input.at(-2)?.content).toContain("CHALLENGE:SUM");
      expect(cacheKey).toBe(createHash("sha256").update(JSON.stringify({ tools: body.tools, input: input.slice(0, -1) })).digest("hex"));
      expect(JSON.stringify(input)).not.toMatch(/R-[0-9a-f]{32}/u);
      const tool = mode === "codex-custom"
        ? { type: "custom_tool_call", namespace: "functions", name: "exec", input: ` text( "${challenge}" );` }
        : { type: "function_call", name: "probe_receipt", arguments: JSON.stringify({ challenge }) };
      return complete(change({ ...tool, call_id: "call_probe" }), { cached_tokens: 8192 });
    }
    expect(input.slice(0, firstInput.length)).toEqual(firstInput);
    expect(body.prompt_cache_key).toBe(cacheKey);
    const receipt = input.at(-1)!;
    expect(receipt.type).toBe(mode === "codex-custom" ? "custom_tool_call_output" : "function_call_output");
    expect(receipt.call_id).toBe("call_probe");
    expect(receipt.output).toMatch(/^R-[0-9a-f]{32}$/u);
    return complete([{ type: "message", role: "assistant", content: [{ type: "output_text", text: answer ?? ` ${receipt.output}\n` }] }], cache === null ? {} : { input_tokens_details: { cached_tokens: cache } });
  };
  return { send, count: () => turns };
}

for (const mode of ["codex-custom", "function"] as const) {
  test(`${mode}: one correct receipt is one passing result`, async () => {
    const run = fixture(mode);
    const first = await runToolProbe("test", mode, run.send);
    expect(first).toMatchObject({ qualityOk: true, reason: "correct" });
    expect(run.count()).toBe(2);
    const later = fixture(mode);
    expect(await runToolProbe("test", mode, later.send)).toMatchObject({ qualityOk: true, cachePrefixFingerprint: first.cachePrefixFingerprint });
  });
  test(`${mode}: zero and missing receipt usage do not fail; wrong sums stop at the first turn`, async () => {
    for (const [cache, cacheHit] of [[0, false], [null, null]] as const) {
      const run = fixture(mode, undefined, undefined, cache);
      expect(await runToolProbe("test", mode, run.send)).toMatchObject({ qualityOk: true, reason: "correct", cacheReadTokens: cache, cacheHit, stage: "receipt" });
      expect(run.count()).toBe(2);
    }
    const bad = fixture(mode, (call) => [{ ...call, input: String(call.input).replace(/:\d+/u, ":0"), arguments: String(call.arguments).replace(/:\d+/u, ":0") }]);
    expect(await runToolProbe("test", mode, bad.send)).toMatchObject({ qualityOk: false, reason: "invalid_payload" });
    expect(bad.count()).toBe(1);
  });
}

test("307 shape, wrong namespace, duplicate, wrong challenge and missing id never get receipts", async () => {
  for (const [reason, change] of [
    ["call_type_mismatch", (call: Row) => [{ ...call, type: "function_call", arguments: "{}" }]],
    ["wrong_tool", (call: Row) => [{ ...call, namespace: "other" }]],
    ["call_count", (call: Row) => [call, call]],
    ["invalid_payload", (call: Row) => [{ ...call, input: `${call.input}; extra()` }]],
    ["missing_call_id", (call: Row) => [{ ...call, call_id: " " }]],
  ] as const) {
    const run = fixture("codex-custom", change);
    expect(await runToolProbe("test", "codex-custom", run.send)).toMatchObject({ qualityOk: false, reason });
    expect(run.count()).toBe(1);
  }
});

test("a stale or forged receipt cannot pass", async () => {
  const run = fixture("function", undefined, "R-previous");
  expect(await runToolProbe("test", "function", run.send)).toMatchObject({ qualityOk: false, reason: "receipt_mismatch" });
});

test("a unique unqualified custom call still needs the correct receipt", async () => {
  const run = fixture("codex-custom", (call) => [{ ...call, namespace: undefined }]);
  expect((await runToolProbe("test", "codex-custom", run.send)).qualityOk).toBe(true);
});

test("stream must complete, identity must agree with done events", async () => {
  await expect(readToolTurn(new Response("data: [DONE]\n\n"))).rejects.toThrow("missing_terminal");
  await expect(readToolTurn(new Response(null, { status: 429 }))).rejects.toThrow("http_429");
  await expect(readToolTurn(new Response(null))).rejects.toThrow('missing_response_body');
  const done = 'data: {"type":"response.output_item.done","item":{"type":"function_call"}}\n\n';
  await expect(readToolTurn(new Response(done + await complete([{ type: "custom_tool_call" }]).text()))).rejects.toThrow("stream_item_mismatch");
});

test("a framed completion ends a turn without waiting for socket EOF", async () => {
  let cancelled = false;
  const wire = (await complete([]).text()).replaceAll("\n", "\r\n");
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const byte of new TextEncoder().encode(wire)) controller.enqueue(Uint8Array.of(byte));
    },
    cancel() { cancelled = true; },
  }));
  expect(await readToolTurn(response)).toEqual([]);
  expect(cancelled).toBeTrue();
});

test("timeout evidence, incomplete and transport failure stay distinct", async () => {
  for (const [event, reason] of [
    [{ type: "error", message: "stream disconnected before completion: idle timeout waiting for SSE" }, "sse_idle_timeout"],
    [{ type: "response.incomplete" }, "stream_incomplete"],
    [{ type: "response.failed" }, "stream_failed"],
  ] as const) {
    await expect(readToolTurn(new Response("data: " + JSON.stringify(event) + "\n\n"))).rejects.toThrow(reason);
  }
  for (const name of ["TimeoutError", "NetworkError"]) {
    const response = new Response(new ReadableStream({ start(c) { c.error(new DOMException("", name)); } }));
    await expect(readToolTurn(response)).rejects.toThrow(name === "TimeoutError" ? "stream_timeout" : "stream_disconnected");
  }
});

test("failed stream cleanup preserves HTTP reason and reports only safe diagnostics", async () => {
  const { readProbeBody } = await import("./probe-tool-stream");
  const response = new Response(new ReadableStream({
    cancel() { throw new Error("private upstream body"); },
  }), { status: 503 });
  const errors: string[] = [];
  const original = console.error;
  try {
    console.error = (message) => errors.push(message);
    await expect(readProbeBody(response)).rejects.toThrow("http_503");
    await Bun.sleep(0);
  } finally {
    console.error = original;
  }
  expect(errors.join()).toContain("probe-tool-stream");
  expect(errors.join()).not.toContain("private upstream body");
});
