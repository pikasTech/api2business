import { expect, test } from "bun:test";
import { readToolTurn } from "./probe-tool-stream";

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
