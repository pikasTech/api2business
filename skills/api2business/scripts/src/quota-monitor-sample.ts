import type { AdminHttpClient } from "../../../../src/admin-http-client";

type Row = Record<string, unknown>;

import { validateSampleOptions, waitForSample, type SampleOptions } from "./sample-workflow";
export type QuotaMonitorSampleOptions = SampleOptions & { baseUrl:string };

function object(value: unknown): Row | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Row : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function finiteNumber(value: unknown): number | null {
  const number = typeof value === "number" ? value : Number(value);
  return Number.isFinite(number) ? number : null;
}

function instant(value: unknown): number | null {
  const timestamp = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isFinite(timestamp) ? timestamp : null;
}

function summaryProjection(value: Row): Row {
  return {
    sampledAt: value.sampledAt ?? null,
    totalRemainingCny: value.totalRemainingCny ?? null,
    schedulableRemainingCny: value.schedulableRemainingCny ?? null,
    unschedulableRemainingCny: value.unschedulableRemainingCny ?? null,
    knownWallets: value.knownWallets ?? null,
    unknownWallets: value.unknownWallets ?? null,
    warning: value.warning ?? null,
    excludedWalletKeys: value.excludedWalletKeys ?? [],
  };
}

function stageProjection(value: Row): Row | null {
  const stages = object(value.stages);
  if (!stages) return null;
  return Object.fromEntries(Object.entries(stages).map(([name, stage]) => {
    const row = object(stage);
    return [name, { ok: row?.ok ?? null, error: row?.error ?? null }];
  }));
}

export async function sampleQuotaMonitor(
  client: Pick<AdminHttpClient, "quotaMonitorSample" | "workflowStatus" | "upstreamQuotaSummary">,
  options: QuotaMonitorSampleOptions,
): Promise<Row> {
  validateSampleOptions(options);
  const baseline = await client.upstreamQuotaSummary();
  const submitted = await client.quotaMonitorSample();
  const workflowId = text(submitted.workflowId);
  if (submitted.ok !== true || !workflowId) {
    return {
      ok: false,
      action: "upstream-quota-sample",
      submittedOk: submitted.ok ?? null,
      workflowId,
      error: text(submitted.error) ?? "quota-monitor sample submission did not return a workflow ID",
      baseline: summaryProjection(baseline),
      valuesPrinted: false,
    };
  }

  const workflow = await waitForSample(client, submitted, workflowId, options);
  const state = text(workflow.state)?.toLowerCase() ?? "unknown";
  if (workflow.ok === false || state !== "completed") {
    return { ok:false, action:"upstream-quota-sample", baseline:summaryProjection(baseline),
      state, workflowId, runId:workflow.runId ?? submitted.runId, timedOut:workflow.timedOut,
      elapsedMs:workflow.elapsedMs, terminal:workflow.terminal, error:workflow.error ?? "额度采样未完成",
      next: `workflow status --id ${workflowId} --over-api ${options.baseUrl}`,
      valuesPrinted:false };
  }

  let summary: Row;
  try {
    summary = await client.upstreamQuotaSummary();
  } catch (error) {
    return {ok:false, action:"upstream-quota-sample", workflowId, state, terminal:true,
      error:error instanceof Error ? error.message : String(error),
      next:`upstreams quota-summary --over-api ${options.baseUrl} --json`,valuesPrinted:false};
  }
  const baselineSampledAt = text(baseline.sampledAt);
  const sampledAt = text(summary.sampledAt);
  const baselineInstant = instant(baselineSampledAt);
  const sampledInstant = instant(sampledAt);
  const cacheAdvanced = sampledInstant !== null && (baselineInstant === null || sampledInstant > baselineInstant);
  const result = object(workflow.result);
  return {
    ok: cacheAdvanced && result?.ok !== false,
    action: "upstream-quota-sample",
    timedOut: false,
    elapsedMs: workflow.elapsedMs,
    workflowId,
    runId: workflow.runId ?? submitted.runId ?? null,
    state,
    terminal: true,
    resultOk: result?.ok ?? null,
    stages: result ? stageProjection(result) : null,
    baselineSampledAt,
    sampledAt,
    cacheAdvanced,
    summary: summaryProjection(summary),
    error:result?.ok === false ? result.error ?? "额度采样业务失败" : null,
    next: cacheAdvanced && result?.ok !== false ? null : "inspect workflow status and quota-summary cache before retrying",
    valuesPrinted: false,
  };
}
