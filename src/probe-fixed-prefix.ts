import { createHash } from "node:crypto";
import { PROBE_CACHE_HISTORY } from "./probe-math";

type Row = Record<string, unknown>;

export function buildToolProbeInput(prompt: string, values: Record<string, string | number>, context: Row, fixedItems: readonly Row[] = []) {
  const input: Row[] = [
    ...PROBE_CACHE_HISTORY.map((message) => ({ ...message })),
    ...fixedItems,
    { role: "user", content: prompt },
  ];
  const cachePrefixFingerprint = createHash("sha256").update(JSON.stringify({ ...context, input })).digest("hex");
  input.push({ role: "user", content: JSON.stringify(values) });
  return { input, cachePrefixFingerprint };
}
