import { responseErrorDetail } from "../../../../src/http-response-body";
import { quotaCoverageProvider } from "../../../../src/upstream-usage";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

// Failed requests may carry "unknown" even for a known quota endpoint.
function quotaRefreshGroups(rows: unknown[]) {
  const groups = new Map<string, {
    provider: string; schedulable: boolean | null; ok: boolean | null; status: string | null;
    count: number; sampleError: string | null; sampleWarning: string | null;
  }>();
  for (const raw of rows) {
    const row = record(raw);
    if (!row) continue;
    const provider = quotaCoverageProvider(row);
    if (!provider) continue;
    const schedulable = typeof row.schedulable === "boolean" ? row.schedulable : null;
    const ok = typeof row.ok === "boolean" ? row.ok : null;
    const status = typeof row.status === "string" ? row.status : null;
    const key = JSON.stringify([provider, schedulable, ok, status]);
    const group = groups.get(key) ?? { provider, schedulable, ok, status, count: 0, sampleError: null, sampleWarning: null };
    group.count++;
    group.sampleError ??= sample(row.error);
    group.sampleWarning ??= sample(row.warning);
    groups.set(key, group);
  }
  return [...groups.values()];
}

function sample(value: unknown) {
  if (typeof value !== "string" || !value.trim()) return null;
  const message = responseErrorDetail({error:value});
  return message.length > 120 ? message.slice(0, 120) + "…" : message;
}

function rateSync(result: Record<string, unknown>) {
  return record(result.rateSynchronization) ?? record(record(result.detection)?.rateSynchronization);
}

export function upstreamStatus(value: Record<string, unknown>): Record<string, unknown> {
  const result = record(value.result);
  const onboarding = record(result?.onboarding);
  const modelSync = record(result?.modelSync);
  const sync = result && rateSync(result);
  const unresolved = result?.unresolvedRequestedAccountIds;
  let reason: string | undefined;
  if (value.ok === false || ["failed","terminated","cancelled","timed_out","not_found"].includes(String(value.state)))
    reason = "上游作业失败 " + value.state;
  else if (value.terminal === true && (value.state !== "completed" || !result))
    reason = "作业终态缺少成功结果";
  else if (Number(sync?.failedCount) > 0)
    reason = "费率同步失败 " + sync?.failedCount + " 个账号";
  else if (result?.operation === "usage" && (Number(result.failed) > 0 || (Array.isArray(unresolved) && unresolved.length)))
    reason = "额度查询存在失败或未找到的账号";
  else if (modelSync?.ok === false)
    reason = responseErrorDetail(modelSync) || "模型映射同步失败";
  else if (onboarding?.ok === false || onboarding?.status === "partial" || onboarding?.status === "failed")
    reason = responseErrorDetail(onboarding) || "上游初始化未全部完成";
  else if (result?.ok === false || result?.status === "partial" || result?.status === "failed"
    || Number(result?.failedCount) > 0 || Number(result?.misalignedCount) > 0)
    reason = "上游作业未全部成功 " + (result?.status ?? result?.operation ?? "");
  if (!reason) return value;
  return {...value, ok:false, error:responseErrorDetail(value) || responseErrorDetail(result) || reason};
}

export function summarizeWorkflowStatus(value: Record<string, unknown>): Record<string, unknown> {
  const result = record(value.result);
  const summary: Record<string, unknown> = {
    target: value.target,
    transport: value.transport,
    ok: value.ok,
    workflowId: value.workflowId,
    runId: value.runId,
    state: value.state,
    terminal: value.terminal,
    error: responseErrorDetail(value) || null,
  };
  if (result) {
    summary.resultOk = result.ok;
    summary.resultStatus = result.status;
    summary.refreshedAt = result.refreshedAt;
    summary.window = result.window;
    summary.groupCount = Array.isArray(result.groups) ? result.groups.length : null;
    summary.accountCount = Array.isArray(result.accounts) ? result.accounts.length : null;
    for (const key of ["targetCount", "appliedCount", "verifiedCount", "failedCount", "misalignedCount", "skippedCount"]) {
      if (key in result) summary[key] = result[key];
    }
    if (Array.isArray(result.warnings) && result.warnings.length) {
      summary.warningCount = result.warnings.length;
      summary.warnings = result.warnings.slice(0,10).map(error => responseErrorDetail({error}));
    }
    if (["create", "create-recovered", "update"].includes(String(result.operation))) {
      const account = record(result.account);
      summary.accountId = account?.id;
      if (result.operation === "update") summary.groupIds = account?.groupIds;
    }
    const detection = record(result.detection);
    if (detection) summary.detection = {ok:detection.ok, succeeded:detection.succeeded, failed:detection.failed,
      error:responseErrorDetail(detection) || null};
    const sync = rateSync(result);
    if (sync) {
      summary.rateSynchronization = {synchronized:sync.synchronizedCount, unchanged:sync.alreadySynchronizedCount,
        retained:sync.retainedCount, failed:sync.failedCount,
        failures:Array.isArray(sync.failed) ? sync.failed.slice(0,10).map(raw=>({
          accountId:record(raw)?.accountId,error:responseErrorDetail(raw),
        })) : []};
    }
    if (result.operation === "usage") {
      for (const key of ["succeeded", "failed", "providers", "quotaWindowCoverage", "quotaProviderCoverage"]) {
        if (key in result) summary[key] = result[key];
      }
      const unresolved = result.unresolvedRequestedAccountIds;
      if (Array.isArray(unresolved) && unresolved.length) {
        summary.unresolvedCount = unresolved.length;
        summary.unresolvedRequestedAccountIds = unresolved.slice(0,20);
      }
      summary.quotaRefreshGroups = Array.isArray(result.results) ? quotaRefreshGroups(result.results) : null;
      const warnings = Array.isArray(result.lowQuotaWarnings)
        ? result.lowQuotaWarnings.map(record).filter((row): row is Record<string, unknown> => row !== null)
        : [];
      summary.lowQuotaWarningCount = warnings.length;
      summary.lowQuotaWarnings = warnings.slice(0, 20);
      const failedGroups = new Map<string, { provider: string; error: string; errorTruncated: boolean; count: number; accountIds: Array<number> }>();
      for (const raw of Array.isArray(result.results) ? result.results : []) {
        const row = record(raw);
        if (!row || row.ok === true) continue;
        const provider = String(row.provider ?? "unknown");
        const rawError = responseErrorDetail(row) || "unknown failure";
        const error = rawError.length > 240 ? `${rawError.slice(0, 240)}…` : rawError;
        const errorTruncated = error !== rawError;
        const key = `${provider}\u0000${error}`;
        const group = failedGroups.get(key) ?? { provider, error, errorTruncated, count: 0, accountIds: [] };
        group.count += 1;
        const accountId = Number(row.accountId);
        if (Number.isSafeInteger(accountId) && accountId > 0 && group.accountIds.length < 10) group.accountIds.push(accountId);
        failedGroups.set(key, group);
      }
      const groups = [...failedGroups.values()].sort((left, right) => right.count - left.count || left.provider.localeCompare(right.provider) || left.error.localeCompare(right.error));
      summary.failedResultGroupCount = groups.length;
      summary.failedResultGroups = groups.slice(0, 20).map((group) => ({
        ...group,
        omittedAccountIds: Math.max(0, group.count - group.accountIds.length),
      }));
    }
    const modelSync = record(result.modelSync);
    if (modelSync) {
      const mapping = Array.isArray(modelSync.results)
        ? modelSync.results.map(record).find(item => Number(item?.accountId) === Number(modelSync.accountId)) : null;
      summary.modelSync = {ok:modelSync.ok, accountId:modelSync.accountId, persisted:mapping?.persisted,
        persistedModelCount:mapping?.persistedModelCount, error:responseErrorDetail(modelSync) || null};
    }
    const onboarding = record(result.onboarding) ?? (result.operation === "initialize" ? result : null);
    if (onboarding) {
      summary.onboardingStatus = onboarding.status;
      summary.configurationVerified = onboarding.verifiedCount;
      summary.probeVerified = onboarding.probeVerifiedCount;
      summary.probeSkipped = onboarding.probeSkippedCount;
      summary.onboardingAccounts = Array.isArray(onboarding.accounts) ? onboarding.accounts.slice(0, 20).map(raw => {
        const row = record(raw);
        return row?.error ? {...row, error:responseErrorDetail(row)} : row;
      }) : [];
      summary.omittedAccounts = Array.isArray(onboarding.accounts) ? Math.max(0, onboarding.accounts.length - 20) : 0;
      summary.probes = Array.isArray(onboarding.probes) ? onboarding.probes.map((value) => {
        const probe = record(value);
        const failed = Array.isArray(probe?.results) ? probe.results.filter(item => record(item)?.ok === false) : [];
        const failures = failed.slice(0,10).map(item=>{
          const row = record(item), response = record(row?.response);
          return {accountId:row?.accountId,model:row?.model,httpStatus:response?.httpStatus,
            stage:response?.stage,qualityOk:response?.qualityOk,errorMarker:response?.errorMarker,
            answerClassification:response?.answerClassification};
        });
        const skippedIds = Array.isArray(probe?.modelSkippedAccountIds) ? probe.modelSkippedAccountIds : [];
        return { scope: probe?.scope, modelSkippedAccountIds:skippedIds.slice(0,10),
          omittedSkipped:Math.max(0,skippedIds.length-10), failures, omittedFailures:failed.length-failures.length, verified: probe?.verified, skipped: probe?.skipped, reason: probe?.reason, error: responseErrorDetail(probe) || null };
      }) : [];
      summary.onboardingError = responseErrorDetail(onboarding) || null;
      if (["partial","failed"].includes(String(onboarding.status))) summary.nextAction = onboarding.failedCount || onboarding.status === "failed"
        ? "在原账号上用 upstreams initialize 补齐配置，不重复创建"
        : "配置已完成，检查探活失败原因或在途作业后再决定是否复测";
      if (modelSync?.ok === false) summary.nextAction = "检查映射失败原因，使用 upstreams models sync 同步原账号";
    }
    summary.resultFieldCount = Object.keys(result).length;
    summary.disclosure = "use --json without --summary for the complete workflow result";
  } else if (value.result !== null && value.result !== undefined) {
    summary.resultType = Array.isArray(value.result) ? "array" : typeof value.result;
    summary.disclosure = "add --json for the complete workflow result";
  }
  return summary;
}
