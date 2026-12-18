import type { AdminHttpClient } from "../../../../src/admin-http-client";
type Row = Record<string, unknown>;
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "terminated", "timed_out", "not_found"]);

export interface SampleOptions {
  timeoutMs: number;
  pollIntervalMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  onProgress?: (event: Row) => void;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function validateSampleOptions(options: SampleOptions) {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1) throw new Error("timeoutMs must be a positive integer");
  const poll = options.pollIntervalMs ?? 3000;
  if (!Number.isSafeInteger(poll) || poll < 1) throw new Error("pollIntervalMs must be a positive integer");
}

export async function waitForSample(
  client: Pick<AdminHttpClient, "workflowStatus">, submitted: Row, workflowId: string, options: SampleOptions,
): Promise<Row> {
  const pollIntervalMs = options.pollIntervalMs ?? 3000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? Bun.sleep;

  const startedAt = now();
  const deadline = startedAt + options.timeoutMs;
  let workflow: Row = submitted;
  while (true) {
    const state = text(workflow.state)?.toLowerCase() ?? "unknown";
    const terminal = workflow.terminal === true || TERMINAL_STATES.has(state);
    const elapsedMs = Math.max(0, now() - startedAt);
    options.onProgress?.({ workflowId, state, terminal, elapsedMs });
    if (terminal || workflow.ok === false) break;
    if (now() >= deadline) {
      return {
        ok: false,
        timedOut: true,
        timeoutMs: options.timeoutMs,
        elapsedMs,
        workflowId,
        runId: submitted.runId ?? null,
        state,
        terminal: false,
        valuesPrinted: false,
      };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(1, deadline - now())));
    if (now() >= deadline) continue;
    try {
      workflow = await client.workflowStatus(workflowId);
    } catch (error) {
      return { ok:false, workflowId, terminal:false, state, elapsedMs:now()-startedAt,
        error: error instanceof Error ? error.message : String(error), valuesPrinted:false };
    }
  }

  return { ...workflow, workflowId, runId:workflow.runId ?? submitted.runId ?? null,
    timedOut:false, elapsedMs:Math.max(0,now()-startedAt) };
}

export async function samplePoolQuality(
  client: Pick<AdminHttpClient, "workflowStatus" | "workflowSubmit" | "poolQuality">,
  scope: string, options: SampleOptions, url: string,
): Promise<Row> {
  validateSampleOptions(options);
  const submitted = await client.workflowSubmit({kind:"pool.quality.sample"});
  const id = text(submitted.workflowId);
  if (!id || submitted.ok !== true) return {...submitted, ok:false, error:submitted.error ?? "采样未返回工作流 ID"};
  const status = await waitForSample(client, submitted, id, options);
  const result = status.result as Row | undefined;
  const failures = result?.failures;
  const receipt = { workflowId:id, runId:status.runId, state:status.state, elapsedMs:status.elapsedMs,
    terminal:status.terminal, timedOut:status.timedOut, scope, failures };
  if (status.ok !== true || status.state !== "completed" || result?.ok !== true ||
      (Array.isArray(failures) && failures.length)) {
    return {...receipt, ok:false, error:status.error ?? result?.error ?? "池级采样未完成或存在失败",
      next:`workflow status --id ${id} --over-api ${url} --json`};
  }
  try {
    const quality = await client.poolQuality(scope);
    const sample = Date.parse(String(result.sampledAt));
    const read = Date.parse(String(quality.sampledAt));
    // The stored sample timestamp is rounded down to whole seconds.
    const current = read >= Math.floor(sample / 1000) * 1000 && quality.sampleStale !== true
      && quality.platform === scope;
    return {...receipt, ...quality, workflowId:id, ok:quality.ok === true && current,
      error:quality.error ?? (current && quality.ok === true ? null : "池级回读失败、作用域不符或样本过期"),
      next:current && quality.ok === true ? null : `scores pool-quality --scope ${scope} --over-api ${url} --json`};
  } catch (error) {
    return {...receipt, ok:false, error:error instanceof Error ? error.message : String(error),
      next:`scores pool-quality --scope ${scope} --over-api ${url} --json`};
  }
}
