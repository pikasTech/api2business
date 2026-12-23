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

// Consume synchronously between network reads. Avoid an async generator and
// extra promise chain for every fragment and every event.
async function readChunks(response: Response, consume: (chunk: string) => boolean, maxBytes = 1024 * 1024) {
  if (!response.ok) {
    // Bun 1.3.13 can retain an unread fetch body after stream.cancel().
    // Cancel via a reader without pulling the error body or waiting for the peer.
    const body = response.body;
    if (body && !body.locked) {
      const reader = body.getReader();
      cancelProbeStream(reader, response.status);
      reader.releaseLock();
    } else if (body) {
      // Preserve the HTTP failure and report a rejected cancellation if already locked.
      cancelProbeStream(body, response.status);
    }
    throw new ToolProbeError(`http_${response.status}`);
  }
  if (!response.body) throw new ToolProbeError('missing_response_body');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();

  let bytes = 0;
  try {
    while (true) {
      const batch = await reader.readMany();
      if (batch.done) break;
      for (const chunk of batch.value) {
        bytes += chunk.byteLength;
        if (bytes > maxBytes) throw new ToolProbeError("response_too_large");
        if (consume(decoder.decode(chunk, { stream: true }))) return;
      }
    }
  } finally {
    cancelProbeStream(reader, response.status);
    reader.releaseLock();
  }
  consume(decoder.decode());
}

export async function readProbeBody(response: Response): Promise<string> {
  let body = "";
  await readChunks(response, chunk => { body += chunk; return false; });
  return body;
}

async function eventData(response: Response, accept: (data: string) => boolean, maxBytes?: number) {
  // Scan each chunk once. A large event can span thousands of network reads.
  const fragments: string[] = [];
  const lines: string[] = [];
  try {
    await readChunks(response, chunk => {
      let start = 0;
      for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n",start)) {
        const part = chunk.slice(start,end);
        start = end+1;
        const line = fragments.length ? fragments.join("") + part : part;
        fragments.length = 0;
        if (!line || line === "\r") {
          if (lines.length && accept(lines.length === 1 ? lines[0]! : lines.join("\n"))) return true;
          lines.length = 0;
        } else if (line.startsWith("data:")) {
          lines.push(line.slice(5).trimStart().replace(/\r$/u,""));
        }
      }
      if (start < chunk.length) fragments.push(chunk.slice(start));
      return false;
    }, maxBytes);
  } catch (error) {
    if (error instanceof ToolProbeError) throw error;
    throw new ToolProbeError(error instanceof Error && /Timeout|Abort/u.test(error.name)
      ? "stream_timeout" : "stream_disconnected");
  }
}

export async function readToolTurn(response: Response, onUsage?: (usage: unknown) => void, maxBytes?: number, onEvent?: (event: Item) => void): Promise<Item[]> {
  const items: Item[] = [];
  let terminal: Item[] | undefined;
  let usage: unknown;
  await eventData(response, data => {
    if (!data) return false;
    if (data === "[DONE]") return true;
    let event;
    try { event = JSON.parse(data); } catch { throw new ToolProbeError("invalid_stream"); }
    if (!event || typeof event.type !== "string") throw new ToolProbeError("invalid_stream");
    onEvent?.(event);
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
      usage = event.response.usage;
      return true;
    }
    return false;
  }, maxBytes);
  if (!terminal) throw new ToolProbeError("missing_terminal");
  onUsage?.(usage);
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
