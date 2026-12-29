import { expect, test } from "bun:test";
import { readProbeStream } from "./probe-isolation";

function split(text: string, width: number, status = 200) {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({
    start(controller) {
      for (let i=0; i<bytes.length; i+=width) controller.enqueue(bytes.subarray(i,i+width));
      controller.close();
    },
  }), { status });
}

test("math probe retains usage, event names and decoded lengths across split CRLF and UTF-8", async () => {
  const text = [
    "event: response.output_text.delta",
    'data: {"delta":',
    'data: "答案🌍42"}',
    "",
    "event: response.completed",
    'data: {"response":{"status":"completed","usage":{"input_tokens":11,"output_tokens":2,"cached_tokens":0}}}',
  ].join("\r\n");
  for (const width of [1,2,7,128,1024]) {
    const response = split(text,width);
    expect(await readProbeStream(response)).toMatchObject({
      visibleText:"答案🌍42", firstVisibleAt:expect.any(Number), terminalReceived:true,
      terminalEvent:"response.completed", terminalStatus:"completed",
      inputTokens:11, outputTokens:2, cacheReadTokens:0, cacheReadField:"cached_tokens",
      responseBytes:text.length, errorBody:"",
    });
    expect(response.body?.locked).toBe(false);
  }
});

test("math probe skips invalid frames, accepts a final DONE and keeps only failed HTTP bodies", async () => {
  const wire = 'data: {bad}\n\n: comment\n\ndata: {"choices":[{"delta":{"content":"1"},"finish_reason":"stop"}]}\n\ndata: [DONE]';
  expect(await readProbeStream(split(wire,3))).toMatchObject({
    visibleText:"1", finishReason:"stop", terminalEvent:"chat.completions.done", errorBody:"",
  });
  const body = "NO AVAILABLE ACCOUNTS\r\n错误";
  expect(await readProbeStream(split(body,1,503))).toMatchObject({
    errorBody:body, responseBytes:body.length, terminalReceived:false, firstVisibleAt:null,
  });
  expect(await readProbeStream(new Response('{"choices":[{"message":{"content":"1"},"finish_reason":"stop"}]}')))
    .toMatchObject({terminalReceived:false,visibleText:""});
});

test("event names survive scalar data, but null and malformed JSON cannot complete the probe", async () => {
  for (const data of ["1","null","{bad}"]) {
    const result = await readProbeStream(split("event: response.completed\ndata: "+data+"\n\n",4));
    expect(result.terminalReceived).toBe(data === "1");
  }
});
