import { expect, test } from "bun:test";
import { readProbeBody, readToolTurn } from "./probe-tool-stream";

function fragmented(value: string, width: number) {
  const bytes = new TextEncoder().encode(value);
  let offset = 0;
  return new Response(new ReadableStream({
    pull(controller) {
      if (offset >= bytes.length) return controller.close();
      controller.enqueue(bytes.subarray(offset,offset+width));
      offset += width;
    },
  }));
}

test("SSE splits within CRLF, data fields and UTF-8 preserve multiline events",async()=>{
  const message = {type:"message",content:[{type:"output_text",text:"糖果 🍬"}]};
  for (const nl of ["\n","\r\n"]) {
    const body = [":keepalive","","id: 1",'data: {"type":"response.completed",',
      'data: "response":{"status":"completed","output":['+JSON.stringify(message)+']}}',"","data: [DONE]","",""].join(nl);
    for (const width of [1,2,3,7,64,1024]) {
      expect(await readToolTurn(fragmented(body,width))).toEqual([message]);
    }
  }
});

test("a fragmented terminal still requires a complete SSE block and respects the byte cap",async()=>{
  const body = 'data: {"type":"response.completed","response":{"status":"completed","output":[]}}';
  await expect(readToolTurn(fragmented(body+"\n",1))).rejects.toThrow("missing_terminal");
  await expect(readToolTurn(fragmented(body+"\n\n",1),undefined,48)).rejects.toThrow("response_too_large");
});

const terminal = 'data: {"type":"response.completed","response":{"status":"completed","usage":{"total":3},"output":[]}}\n\n';

test("a completed probe consumes usage once and cancels without waiting for the next chunk", async () => {
  let cancelled = 0;
  const encoder = new TextEncoder();
  const bytes = encoder.encode(terminal);
  const response = new Response(new ReadableStream({
    start(c) {
      c.enqueue(bytes);
      c.enqueue(encoder.encode("data: bad trailing data\n\n"));
    },
    cancel() { cancelled++; },
  }));
  const usage: unknown[] = [];
  expect(await readToolTurn(response, value => usage.push(value), bytes.byteLength)).toEqual([]);
  expect(usage).toEqual([{total:3}]);
  expect(cancelled).toBe(1);
  expect(response.body?.locked).toBe(false);
});

test("a completed event cannot conceal errors or byte overflow before it", async () => {
  const size = new TextEncoder().encode(terminal).length;
  await expect(readToolTurn(fragmented(terminal, 3), undefined, size-1)).rejects.toThrow("response_too_large");
  for (const [prefix, reason] of [
    ["data: [DONE]", "missing_terminal"],
    ["data: broken", "invalid_stream"],
    ['data: {"type":"response.incomplete"}', "stream_incomplete"],
    ['data: {"type":"error","message":"idle timeout waiting for SSE"}', "sse_idle_timeout"],
  ] as const) {
    await expect(readToolTurn(fragmented(prefix+"\n\n"+terminal, 8192))).rejects.toThrow(reason);
  }
});

test("transport errors are distinct from usage callback errors", async () => {
  for (const [name, reason] of [["AbortError", "stream_timeout"], ["NetworkError", "stream_disconnected"]] as const) {
    const response = new Response(new ReadableStream({pull(c) {c.error(new DOMException("private", name));}}));
    await expect(readToolTurn(response)).rejects.toThrow(reason);
    expect(response.body?.locked).toBe(false);
  }
  await expect(readToolTurn(fragmented(terminal, 9), () => { throw Error("usage rejected"); })).rejects.toThrow("usage rejected");
});

test("plain probe bodies drain all buffered fragments and flush the UTF-8 decoder", async () => {
  const value = "糖果 🍬\n第二行";
  expect(await readProbeBody(fragmented(value, 1))).toEqual(value);
  expect(await readProbeBody(new Response(new Uint8Array([0xe5, 0x80])))).toBe("\uFFFD");
  await expect(readProbeBody(new Response("x".repeat(1024 * 1024 + 1)))).rejects.toThrow("response_too_large");
  await expect(readProbeBody(new Response(null))).rejects.toThrow("missing_response_body");
  await expect(readProbeBody(new Response("private", {status:503}))).rejects.toThrow("http_503");
});

test("failed probes cancel through a reader without pulling the error body or waiting for EOF", async () => {
  for (const read of [readProbeBody, readToolTurn]) {
    let pulls = 0, cancels = 0, readers = 0;
    const body = new ReadableStream<Uint8Array>({
      pull() { pulls++; },
      cancel() { cancels++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 });
    const response = new Response(body, { status: 502 });
    const stream = response.body!;
    const original = stream.getReader.bind(stream);
    Object.defineProperty(stream, "getReader", { value() { readers++; return original(); } });
    await expect(read(response)).rejects.toThrow("http_502");
    expect(readers).toBe(1);
    expect(pulls).toBe(0);
    expect(cancels).toBe(1);
    expect(stream.locked).toBe(false);
  }
  await expect(readProbeBody(new Response(null, { status: 503 }))).rejects.toThrow("http_503");
});

test("cancel rejection and an already locked body preserve the HTTP classification", async () => {
  const logged: string[] = [];
  const previous = console.error;
  console.error = (value) => { logged.push(String(value)); };
  try {
    const failed = new Response(new ReadableStream({ cancel() { throw new Error("private body"); } }), { status: 429 });
    await expect(readProbeBody(failed)).rejects.toThrow("http_429");
    expect(failed.body!.locked).toBe(false);
    const locked = new Response("private body", { status: 500 });
    const reader = locked.body!.getReader();
    try {
      await expect(readToolTurn(locked)).rejects.toThrow("http_500");
      expect(locked.body!.locked).toBe(true);
    } finally { reader.releaseLock(); }
    await Promise.resolve();
  } finally { console.error = previous; }
  expect(logged.map(x => JSON.parse(x).status)).toEqual([429, 500]);
  expect(logged.join(" ")).not.toContain("private body");
});
