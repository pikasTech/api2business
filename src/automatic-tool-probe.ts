import { runSingleToolProbe } from './probe-combo';
import { runToolProbe } from './probe-tool';
import type { MathProbeTransport } from './probe-math';

type Hop = { stage: string; requestId: string | null; clientRequestId: string | null; httpStatus: number | null; startedAt: string; headersElapsedMs: number };
export async function runAutomaticToolProbe(accountId: number, groupId: number, model: string, mode: 'codex-custom' | 'codex-candy' | 'submit_sum', transport: MathProbeTransport, send: (body: Record<string, unknown>) => Promise<Response>) {
  const started = Date.now();
  const requests: Hop[] = [];
  const tracked = async (body: Record<string, unknown>) => {
    const at = Date.now();
    // A receipt can time out before headers. Never borrow the call's ID or status.
    const hop: Hop = {stage: requests.length ? 'receipt' : 'call', requestId:null, clientRequestId:null,
      httpStatus:null, startedAt:new Date(at).toISOString(), headersElapsedMs:0};
    requests.push(hop);
    try {
      const response = await send(body);
      hop.requestId = response.headers.get('x-request-id');
      hop.clientRequestId = response.headers.get('x-client-request-id');
      hop.httpStatus = response.status;
      return response;
    } finally {
      hop.headersElapsedMs = Date.now() - at;
    }
  };
  const result = mode !== 'submit_sum' ? await runToolProbe(model, mode, tracked) : await runSingleToolProbe(model, mode, transport, tracked);
  const last = requests.at(-1);
  const ordinaryLogRecorded = requests.length > 0 && requests.every((request) => !!(request.clientRequestId || request.requestId))
    && last?.stage === result.stage && (last?.httpStatus ?? 0) >= 200 && (last?.httpStatus ?? 0) < 300
    && !['transport_error', 'timeout', 'stream_timeout', 'stream_disconnected', 'sse_idle_timeout'].includes(result.reason);
  const end = Date.now();
  return { ...result, accountId, groupId, model, requestKind: 'single-tool', transport, requests, cacheMode: 'full',
    startedAt: new Date(started).toISOString(), completedAt: new Date(end).toISOString(), durationMs: end - started,
    endToEndMs: end - started, ordinaryLogRecorded, httpStatus: last?.stage === result.stage ? last.httpStatus : null,
    requestId: last?.requestId ?? null, clientRequestId: last?.clientRequestId ?? null,
    classification: ordinaryLogRecorded ? 'alive' : 'error', answerClassification: result.reason,
    errorMarker: result.qualityOk ? null : result.reason };
}
