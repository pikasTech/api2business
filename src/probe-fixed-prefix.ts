import { createHash } from "node:crypto";
import { PROBE_CACHE_HISTORY } from "./probe-math";

type Row = Record<string, unknown>;

export function buildToolProbeInput(prompt: string, values: Record<string, string | number>, context: Row, fixedItems: readonly Row[] = [], explicitHistory = false) {
  // The implicit write ends after the variable question. Mark a shared content block before it.
  const boundary = explicitHistory ? PROBE_CACHE_HISTORY.findLastIndex(message => message.role === "user") : -1;
  const input: Row[] = [
    ...PROBE_CACHE_HISTORY.map((message, index) => index === boundary
      ? { role: message.role, content: [{ type: "input_text", text: message.content, prompt_cache_breakpoint: { mode: "explicit" } }] }
      : { ...message }),
    ...fixedItems,
    { role: "user", content: prompt },
  ];
  const cachePrefixFingerprint = createHash("sha256").update(JSON.stringify({ ...context, input })).digest("hex");
  input.push({ role: "user", content: JSON.stringify(values) });
  return { input, cachePrefixFingerprint };
}
