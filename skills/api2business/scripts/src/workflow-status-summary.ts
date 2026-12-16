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
  return value.length > 120 ? value.slice(0, 120) + "…" : value;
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
    error: value.error,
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
    if (result.operation === "usage") {
      for (const key of ["succeeded", "failed", "providers", "quotaWindowCoverage", "quotaProviderCoverage"]) {
        if (key in result) summary[key] = result[key];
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
        const rawError = String(row.error ?? "unknown failure");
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
    const onboarding = record(result.onboarding) ?? (result.operation === "initialize" ? result : null);
    if (onboarding) {
      summary.onboardingStatus = onboarding.status;
      summary.configurationVerified = onboarding.verifiedCount;
      summary.probeVerified = onboarding.probeVerifiedCount;
      summary.onboardingAccounts = Array.isArray(onboarding.accounts) ? onboarding.accounts.slice(0, 20) : [];
      summary.omittedAccounts = Array.isArray(onboarding.accounts) ? Math.max(0, onboarding.accounts.length - 20) : 0;
      summary.probes = Array.isArray(onboarding.probes) ? onboarding.probes.map((value) => {
        const probe = record(value);
        return { scope: probe?.scope, verified: probe?.verified, skipped: probe?.skipped, reason: probe?.reason, error: probe?.error };
      }) : [];
      summary.onboardingError = onboarding.error;
      if (onboarding.status === "partial") summary.nextAction = "配置或探活未全部完成；查看 --json，并对原账号执行 upstreams initialize，不要重复创建";
    }
    summary.resultFieldCount = Object.keys(result).length;
    summary.disclosure = "use --json without --summary for the complete workflow result";
  } else if (value.result !== null && value.result !== undefined) {
    summary.resultType = Array.isArray(value.result) ? "array" : typeof value.result;
    summary.disclosure = "add --json for the complete workflow result";
  }
  return summary;
}
