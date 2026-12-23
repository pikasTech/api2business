import type { UpstreamSchedulingV2Service } from "./upstream-scheduling-v2";

type Row = Record<string, unknown>;
type Snapshot = Awaited<ReturnType<UpstreamSchedulingV2Service["snapshot"]>>;
type Directory = ReturnType<UpstreamSchedulingV2Service["listScopes"]>;

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(r => r && typeof r === "object" && !Array.isArray(r)) : [];
}
function fields(value: unknown, keys: string[]) {
  const result: Row = {};
  if (value && typeof value === "object") {
    const row = value as Row;
    for (const key of keys) if (row[key] !== undefined) result[key] = row[key];
  }
  return result;
}

const accountFields = [
  "accountId","accountName","baseUrl","base_url","upstreamUrl","walletKey","currentStatus","status",
  "currentAvailable","schedulable","groupName","groupNames","accountBalanceCny","quotaCacheAt","quotaCacheStatus",
  "score","priority","grade","confidence","latestSampleAt","attemptCount","selectedCalls","observedAttempts",
  "ttftP95Ms","firstTokenSamples","firstTokenCoverage","successRequests","streamSuccessRequests","failureRequests",
  "failureRate","excludedNonUpstreamErrorRequests","customerErrorRequests","failoverRequests","failoverNotTriggered",
  "failoverRecovered","costSource","detectedCostRateCnyPerApiUsd","candyAttempts","candy","fingerprint","candyPromotion",
];
const historyFields = [
  "started_at","completed_at","trigger_type","status","created_by","recent_call_limit","profile_changed_counts",
  "score_query_duration_ms","score_snapshot_age_seconds","score_error","automation_blocked_reasons",
  "failure_reason","recovery_action","duration_ms",
];
const roundFields = [
  "operationId","triggerType","startedAt","completedAt","status","planned","ready","succeeded","failed","unready","durationMs","monitorBalance",
];
const syncFields = [
  "startedAt","completedAt","status","triggerType","durationMs","selectedCount","changedAccountCount",
  "changedModelCount","failedCount","succeededCount",
];

// The dashboard consumes the same verified snapshot as the CLI. Keep sorting,
// pagination, chart inputs and all expandable rows, without exposing internal
// score evidence or sending each request twice through requestEvidence/cache.
export function schedulingDashboard(snapshot: Snapshot, directory: Directory) {
  const {data,scope,features,cache} = snapshot;
  // Only the quota monitor graphs the group breakdown. Preserve the full
  // snapshot for CLI and monitor reads without copying that series into HTML.
  const { groupHistory: _groupHistory, ...quota } = data.quota ?? {};
  const probes = data.probeHistory ?? {}, modelSync = data.modelSyncHistory ?? {};
  return {
    ok: true, scope, features, cache,
    directory: {defaultScope:directory.defaultScope, scopes:directory.scopes.map(({name,enabled})=>({name,enabled}))},
    data: {
      status:data.status, refreshedAt:data.refreshedAt, recentCallLimit:data.recentCallLimit,
      poolQuality:data.poolQuality, quota:data.quota == null ? data.quota : quota, quotaCoverage:data.quotaCoverage,
      errors:data.errors, automation:data.automation,
      accounts:rows(data.accounts).map(row => ({
        ...fields(row, accountFields), usage:fields(row.usage,["costRateCnyPerApiUsd","apiAmountUsd"]),
        costProbe:fields(row.costProbe,["source"]),
      })),
      usage:rows(data.usage).map(row => fields(row,["id","accountId","account_id","baseUrl","base_url"])),
      priorityHistory:rows(data.priorityHistory).map(row => fields(row,historyFields)),
      probeHistory: {
        cacheSummary:probes.cacheSummary, pagination:probes.pagination,
        records:rows(probes.records).map(row => ({...fields(row,roundFields),cache:row.cache})),
      },
      modelSyncHistory: {
        automaticEnabled:modelSync.automaticEnabled, batchSize:modelSync.batchSize, intervalSeconds:modelSync.intervalSeconds,
        pagination:modelSync.pagination,
        records:rows(modelSync.records).map(row => ({
          ...fields(row,syncFields), accounts:rows(row.accounts).map(a => fields(a,["accountId","account_id","account_name","status"])),
        })),
      },
    },
  };
}
