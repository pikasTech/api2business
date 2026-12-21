type Item = Record<string, unknown>;

export class ToolProbeError extends Error {
  constructor(reason: string, readonly implicatedNames: string[] = []) { super(reason); }
}

function cancelProbeStream(stream: ReadableStream | ReadableStreamDefaultReader, status: number) {
  void stream.cancel().catch((error) => {
    console.error(JSON.stringify({ component: "probe-tool-stream", action: "cancel", status,
      errorType: error instanceof Error ? error.name : "unknown", valuesPrinted: false }));
  });
}

async function* readChunks(response: Response, maxBytes = 1024 * 1024) {
  if (!response.ok) {
    if (response.body) cancelProbeStream(response.body, response.status);
    throw new ToolProbeError(`http_${response.status}`);
  }
  if (!response.body) throw new ToolProbeError('missing_response_body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > maxBytes) {
        throw new ToolProbeError("response_too_large");
      }
      yield decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    cancelProbeStream(reader, response.status);
    reader.releaseLock();
  }
  yield decoder.decode();
}

export async function readProbeBody(response: Response): Promise<string> {
  let body = "";
  for await (const chunk of readChunks(response)) body += chunk;
  return body;
}

async function* eventData(response: Response, maxBytes?: number) {
  // Scan each chunk once. A large event can span thousands of network reads.
  const fragments: string[] = [];
  const lines: string[] = [];
  try {
    for await (const chunk of readChunks(response, maxBytes)) {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n",start)) {
        const part = chunk.slice(start,end);
        start = end+1;
        const line = fragments.length ? fragments.join("") + part : part;
        fragments.length = 0;
        if (!line || line === "\r") {
          if (lines.length) yield lines.join("\n");
          lines.length = 0;
        } else if (line.startsWith("data:")) {
          lines.push(line.slice(5).trimStart().replace(/\r$/u,""));
        }
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
    }
  } catch (error) {
    if (error instanceof ToolProbeError) throw error;
    throw new ToolProbeError(error instanceof Error && /Timeout|Abort/u.test(error.name)
      ? "stream_timeout" : "stream_disconnected");
  }
}

export async function readToolTurn(response: Response, onUsage?: (usage: unknown) => void, maxBytes?: number): Promise<Item[]> {
  const items: Item[] = [];
  let terminal: Item[] | undefined;
  for await (const data of eventData(response, maxBytes)) {
    if (!data) continue;
    if (data === "[DONE]") break;
    let event;
    try { event = JSON.parse(data); } catch { throw new ToolProbeError("invalid_stream"); }
    if (!event || typeof event.type !== "string") throw new ToolProbeError("invalid_stream");
    if (event.type === "response.incomplete") throw new ToolProbeError("stream_incomplete");
    if (event.type === "response.failed" || event.type === "error") {
      const message = event.response?.error?.message ?? event.error?.message ?? event.message;
      throw new ToolProbeError(typeof message === "string" && /idle timeout waiting for SSE/i.test(message)
        ? "sse_idle_timeout" : "stream_failed");
    }
    if (event.type === "response.output_item.done") items.push(event.item);
    if (event.type === "response.completed") {
      if (event.response?.status !== "completed" || !Array.isArray(event.response.output)) throw new ToolProbeError("invalid_terminal");
      terminal = event.response.output;
      onUsage?.(event.response.usage);
      break;
    }
  }
  if (!terminal) throw new ToolProbeError("missing_terminal");
  const output = terminal.length ? terminal : items;
  if ([...output, ...items].some((item) => !item || typeof item.type !== "string")) throw new ToolProbeError("invalid_item");
  const wireCalls = items.filter((item) => item.type !== "reasoning" && item.type !== "message");
  const finalCalls = terminal.filter((item) => item.type !== "reasoning" && item.type !== "message");
  if (terminal.length && wireCalls.length) {
    if (wireCalls.length !== finalCalls.length) throw new ToolProbeError("stream_item_mismatch");
    const conflicts = wireCalls.flatMap((item, index) => {
      const final = finalCalls[index];
      if (["type", "call_id", "name", "namespace", "arguments", "input"].every((key) => item[key] === final[key])) return [];
      return [typeof item.name === "string" && item.name === final.name ? item.name : null];
    });
    if (conflicts.length) throw new ToolProbeError("stream_item_mismatch", conflicts.filter((name): name is string => name !== null));
  }
  return output;
}
