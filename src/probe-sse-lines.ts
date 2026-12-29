// Only search newly decoded text. A single SSE line can span thousands of
// network fragments, including a split between CR and LF.
export function sseLines(consume: (line: string) => boolean) {
  const fragments: string[] = [];
  function push(chunk: string) {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      const part = chunk.slice(start, end);
      start = end + 1;
      const line = fragments.length ? fragments.join("") + part : part;
      fragments.length = 0;
      if (consume(line.endsWith("\r") ? line.slice(0, -1) : line)) return true;
    }
    if (start < chunk.length) fragments.push(chunk.slice(start));
    return false;
  }
  // The math probe accepts a final event without the blank line. The tool
  // protocol requires its explicit terminal frame and does not flush at EOF.
  function flush() {
    if (fragments.length) consume(fragments.join(""));
    fragments.length = 0;
    consume("");
  }
  return { push, flush };
}
