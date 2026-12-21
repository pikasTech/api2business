import { generateChallenges, loadDetector, type Analysis, type Output } from "lmfpd-sdk";
import { fileURLToPath } from "node:url";
import { readProbeBody, ToolProbeError } from "./probe-tool-stream";

type Send = (body: Record<string, unknown>) => Promise<Response>;
type Hop = { requestId: string | null; clientRequestId: string | null; httpStatus: number };
let detector: ReturnType<typeof loadDetector> | undefined;

async function analyze(samples: Output[]) {
  // Only the pinned reference files are used. Never download a bank on the request path.
  const source = fileURLToPath(new URL("../node_modules/lmfpd/data/", import.meta.url));
  detector ??= loadDetector({ source }).catch(error => { detector = undefined; throw error; });
  const bank = await detector;
  return { bank: bank.builtAt, analysis: bank.analyze(samples, { strict: true }) };
}

function answer(payload: Record<string, unknown>) {
  if (payload.status !== "completed") throw new ToolProbeError("incomplete");
  const text = typeof payload.output_text === "string" ? payload.output_text
    : Array.isArray(payload.output) ? payload.output.flatMap(item =>
      item?.type === "message" && Array.isArray(item.content) ? item.content : [])
      .filter(part => part?.type === "output_text" && typeof part.text === "string")
      .map(part => part.text).join("") : "";
  if (!text.trim()) throw new ToolProbeError("missing_text");
  return text;
}

export function targetConfidence(analysis: Analysis, model: string) {
  if (analysis.decision !== "scored" || analysis.used_outputs !== 3 ||
      analysis.probability_status !== "reference_calibrated") return null;
  const p = analysis.results.find(row => row.model === model.toLowerCase())?.probability;
  return typeof p === "number" && p >= 0 && p <= 1 ? p : null;
}

export async function runFingerprint(model: string, send: Send, score = analyze) {
  const started = Date.now();
  const requests: Hop[] = [];
  const samples: Output[] = [];
  const finish = (reason: string, confidence: number | null = null, bank?: string, prediction?: string) =>
    ({ model, reason, confidence, bank, prediction, requests, completed: samples.length, durationMs: Date.now() - started });
  let stage = "detector";
  try {
    // Serialize challenges per binding. A failed round cannot yield a calibrated score.
    for (const {prompt, expected_count} of generateChallenges(3)) {
      stage = "transport";
      const response = await send({ model, input: prompt, stream: false, store: false, max_output_tokens: 4096 });
      requests.push({requestId: response.headers.get("x-request-id"),
        clientRequestId: response.headers.get("x-client-request-id"), httpStatus: response.status});
      const body = await readProbeBody(response);
      stage = "invalid_json";
      samples.push({ text: answer(JSON.parse(body)), expected_count });
    }
    stage = "detector";
    const {bank, analysis} = await score(samples);
    const confidence = targetConfidence(analysis, model);
    return finish(confidence !== null ? "scored" : analysis.decision === "scored"
      ? "uncalibrated_target" : analysis.decision, confidence, bank, analysis.prediction);
  } catch (error) {
    return finish(error instanceof ToolProbeError ? error.message
      : error instanceof Error && /Timeout|Abort/u.test(error.name) ? "timeout" : stage);
  }
}
