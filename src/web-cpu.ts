import { profile } from "bun:jsc";

type Frame = {sourceURL?: string; line?: number; name?: string};
type Trace = {frames: Frame[]; timestamp: number};
type Site = { file: string; function: string; line: number };
type Bucket = {samples: number; top: Map<string, number>};

// Only code locations from the application's own TypeScript sources can leave
// the process. Do not retain call stacks, values, runtime paths or request data.
function location(frame: Frame): Site | undefined {
  const path = frame.sourceURL;
  if (!path || path.includes("node_modules")) return;
  const file = /\/src\/([a-z0-9-]+\.ts)$/u.exec(path)?.[1];
  if (!file || file === "web-cpu.ts") return;
  const name = /^[A-Za-z_$][\w$]{0,80}$/u.test(frame.name ?? "") ? frame.name! : "(anonymous)";
  const line = Number.isSafeInteger(frame.line) && frame.line! > 0 && frame.line! < 100_000 ? frame.line! : 0;
  return {file, function:name, line};
}

export function aggregateProfile(input: unknown) {
  const data = input as {traces?: Trace[]; interval?: number};
  if (!Array.isArray(data?.traces)) throw new Error("Bun CPU sample format unavailable");
  const sites = new Map<string, Site>();
  const totals: Bucket = {samples:0,top:new Map()};
  const seconds = new Map<number, Bucket>();
  const first = data.traces[0]?.timestamp ?? 0;
  for (const trace of data.traces) {
    const second = Math.floor(trace.timestamp-first);
    if (!Number.isSafeInteger(second) || second < 0) continue;
    if (!seconds.has(second)) seconds.set(second,{samples:0,top:new Map()});
    const bucket = seconds.get(second)!;
    bucket.samples++;
    const site = trace.frames.map(location).find(Boolean);
    if (!site) continue;
    const key = site.file + "|" + site.function + "|" + site.line;
    sites.set(key, site);
    totals.samples++;
    for (const counters of [totals.top,bucket.top]) counters.set(key,(counters.get(key) ?? 0)+1);
  }
  const top = (bucket: Bucket, count: number) => [...bucket.top.entries()].sort((a,b)=>b[1]-a[1])
    .slice(0,count).map(([key,hits])=>({...sites.get(key)!,hits}));
  return {samples:data.traces.length, applicationSamples:totals.samples, top:top(totals,15),
    seconds:[...seconds].slice(0,90).map(([offset,bucket])=>({offset,samples:bucket.samples,top:top(bucket,2)}))};
}

let inFlight: Promise<ReturnType<typeof aggregateProfile> & {ok:true;started:string;elapsedMs:number;intervalMs:number}> | undefined;

// Short operator-initiated diagnostics only. A second caller joins the same
// sampler because JavaScriptCore exposes one profiler per VM.
export function sampleWebCpu() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const start = performance.now(), started = new Date().toISOString();
    const intervalMs = 20;
    const result = await profile(async () => { await Bun.sleep(20_000); },intervalMs*1000);
    return {ok:true as const,started,elapsedMs:Math.round(performance.now()-start),intervalMs,
      ...aggregateProfile(result.stackTraces)};
  })().finally(() => { inFlight = undefined; });
  return inFlight;
}
