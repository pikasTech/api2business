import { AsyncLocalStorage } from "node:async_hooks";

type Phase = "to_handler" | "loop_max" | "cache_read" | "cache_write" | "compute" | "ops_max" | "rates_max" | "broker_queue_max" | "broker_query_max";
type Timings = { values: Map<Phase, number>; layer?: "memory" | "persistent" | "joined" };
const scope = new AsyncLocalStorage<Timings>();

// A maximum, not a sum: parallel database calls may overlap each other.
export function recordPhase(phase: Phase, ms: number) {
  const values = scope.getStore()?.values;
  if (values && Number.isFinite(ms) && ms >= 0) values.set(phase, Math.max(ms, values.get(phase) ?? 0));
}

export function recordCacheLayer(layer: Timings["layer"]) {
  const trace = scope.getStore();
  if (trace) trace.layer = layer;
}

export async function timed<T>(phase: Phase, run: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try { return await run(); }
  finally { recordPhase(phase, performance.now() - start); }
}

export function withRequestTiming(run: () => Promise<Response>, started: number,
  forwardedAt?: string | null, loopMaxMs?: number) {
  return scope.run({ values: new Map() }, async () => {
    if (forwardedAt && /^\d{13}$/u.test(forwardedAt)) recordPhase("to_handler", Date.now() - Number(forwardedAt));
    if (loopMaxMs !== undefined) recordPhase("loop_max", loopMaxMs);
    const response = await run();
    const trace = scope.getStore()!;
    const phases = ["app;dur=" + (performance.now() - started).toFixed(1)];
    for (const [phase, ms] of trace.values) phases.push(phase + ";dur=" + ms.toFixed(1));
    if (trace.layer) {
      response.headers.set("x-api2business-cache-layer", trace.layer);
      phases.push("cache;desc=" + trace.layer);
    }
    response.headers.set("server-timing", phases.join(", "));
    return response;
  });
}
