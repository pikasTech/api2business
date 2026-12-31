import {failureInfo} from "./probe-failure";
import { generateChallenges, loadDetector, type Analysis, type Output } from "lmfpd-sdk";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { candyCachePrefix } from "./probe-tool";
import { probeCacheUsage } from "./probe-cache-usage";
import { readToolTurn, ToolProbeError } from "./probe-tool-stream";

type Send = (body: Record<string, unknown>, signal: AbortSignal) => Promise<Response>;
type Hop = ReturnType<typeof probeCacheUsage> & { requestId: string | null; clientRequestId: string | null; httpStatus: number | null;
  startedAt: string; durationMs: number; reason: string; index: number };
let detector: ReturnType<typeof loadDetector> | undefined;

async function analyze(samples: Output[]) {
  // Only the pinned reference files are used. Never download a bank on the request path.
  const source = fileURLToPath(new URL("../node_modules/lmfpd/data/", import.meta.url));
  detector ??= loadDetector({ source }).catch(error => { detector = undefined; throw error; });
  const bank = await detector;
  return { bank: bank.builtAt, analysis: bank.analyze(samples, { strict: true }) };
}

async function answer(response: Response, request: Hop) {
  const output = await readToolTurn(response, usage => Object.assign(request, probeCacheUsage(usage)), 4 * 1024 * 1024);
  const text = output.flatMap(item => item.type === "message" && Array.isArray(item.content) ? item.content : [])
    .filter(part => part?.type === "output_text" && typeof part.text === "string")
    .map(part => part.text).join("");
  if (!text.trim()) throw new ToolProbeError("missing_text");
  return text;
}

export function targetConfidence(analysis: Analysis, model: string) {
  if (analysis.decision !== "scored" || analysis.used_outputs !== 3 ||
      analysis.probability_status !== "reference_calibrated") return null;
  const p = analysis.results.find(row => row.model === model.toLowerCase())?.probability;
  return typeof p === "number" && p >= 0 && p <= 1 ? p : null;
}

function failureReason(error: unknown) {
  return error instanceof ToolProbeError ? error.message
    : error instanceof Error && /Timeout|Abort/u.test(error.name) ? "timeout" : "transport";
}

export async function runFingerprint(model: string, send: Send, parallelism: 1 | 2 = 1,
  score = analyze, budget?: {timeoutMs:number; roundDeadline:number; candyStatus?:number|null}) {
  const started = Date.now();
  const {base, prefix, cachePrefixFingerprint} = candyCachePrefix(model);
  // Text challenges do not replay reasoning items into a tool receipt.
  delete base.include;
  const requests: Hop[] = [];
  const samples: Output[] = [];
  const finish = (reason: string, confidence: number | null = null, bank?: string, prediction?: string) =>
    ({ model, reason, confidence, bank, prediction, requests, parallelism, completedAt:new Date().toISOString(), cachePrefixFingerprint, cacheMode:"full", stream:true, completed: samples.length, durationMs: Date.now() - started });
  const status = budget?.candyStatus;
  if (status === 401 || status === 403 || status === 429 || status === 502 || status === 503) return finish(`skipped_candy_http_${status}`);
  let stage = "challenges";
  try {
    // Implicit caching writes through the last user turn. Only SDK-generated text follows it.
    const task = readFileSync(new URL("../skills/api2business/references/fingerprint-task.md", import.meta.url), "utf8").trim();
    const shared = [...prefix, {role:"user",content:task}];
    const challenges = generateChallenges(3);
    stage = "requests";
    for (let i = 0; i < challenges.length;) {
      // Finish the first streamed challenge before sharing its cache with the rest.
      const width = i === 0 ? 1 : parallelism;
      // Drain all launched requests, including late failures, before persisting their IDs.
      const batch = await Promise.allSettled(challenges.slice(i,i+width).map(async ({prompt,expected_count},offset) => {
        const at = Date.now();
        const remaining = budget ? budget.roundDeadline - at : Infinity;
        if (remaining <= 0) throw new ToolProbeError("round_timeout");
        const signal = budget ? AbortSignal.timeout(Math.min(remaining,budget.timeoutMs)) : new AbortController().signal;
        const hop: Hop = {index:i+offset, startedAt:new Date(at).toISOString(),durationMs:0,
          requestId:null, clientRequestId:null,httpStatus:null,reason:"ok",...probeCacheUsage(null)};
        requests.push(hop);
        try {
          const response = await send({...base, stream:true, tool_choice:"none", reasoning:{effort:"low"},
            input:[...shared,{role:"developer",content:prompt}]},signal);
          hop.requestId = response.headers.get("x-request-id");
          hop.clientRequestId = response.headers.get("x-client-request-id");
          hop.httpStatus = response.status;
          return {text:await answer(response,hop),expected_count};
        } catch (error) {
          hop.reason = signal.aborted && budget && remaining <= budget.timeoutMs ? "round_timeout" : failureReason(error);
          throw new ToolProbeError(hop.reason);
        } finally {
          hop.durationMs = Date.now()-at;
        }
      }));
      i += width;
      for (const item of batch) if (item.status === "fulfilled") samples.push(item.value);
      const failed = batch.find(item => item.status === "rejected");
      if (failed) return finish(failureReason(failed.reason));
    }
    stage = "analysis";
    const {bank, analysis} = await score(samples);
    const confidence = targetConfidence(analysis, model);
    return finish(confidence !== null ? "scored" : analysis.decision === "scored"
      ? "uncalibrated_target" : analysis.decision, confidence, bank, analysis.prediction);
  } catch (error) {
    console.warn("fingerprint",stage,samples.length,failureInfo(error));
    return finish("detector");
  }
}
