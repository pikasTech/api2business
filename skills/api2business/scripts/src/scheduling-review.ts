import type { AdminHttpClient } from "../../../../src/admin-http-client";
import type { AppConfig } from "../../../../src/config";
import { candyEntryPolicy } from "../../../../src/candy-entry";
import { hotProbeReview } from "./hot-probe-review";
import { candyPlan } from "./candy-plan";
import { verifyScheduling } from "./upstream-scheduling-snapshot-summary";

type Client = Pick<AdminHttpClient, "upstreamSchedulingV2Snapshot" | "upstreamSchedulingV2Plan" |
  "upstreamSchedulingV2Scopes" | "sub2ApiRead">;
type Row = Record<string, unknown>;

// The native state and both logs must share the same PostgreSQL snapshot.
// Only per-account totals leave the broker. Keep unassigned traffic separate.
export const reviewSql = `
WITH events AS (
  SELECT account_id,api_key_id,group_id,user_id,false AS failed FROM usage_logs
  WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
    AND (group_id = ANY(string_to_array($3, ',')::bigint[])
      OR account_id = ANY(string_to_array($4, ',')::bigint[]))
  UNION ALL
  SELECT account_id,api_key_id,group_id,NULL::bigint,true FROM ops_error_logs
  WHERE created_at >= $1::timestamptz AND created_at < $2::timestamptz
    AND (group_id = ANY(string_to_array($3, ',')::bigint[])
      OR account_id = ANY(string_to_array($4, ',')::bigint[]))
), classified AS (
  SELECT CASE WHEN e.account_id = ANY(string_to_array($4, ',')::bigint[]) THEN e.account_id END AS id,
    e.group_id,failed, CASE
      WHEN u.email='monitor-user@sub2api.platform-infra.local'
        OR lower(k.name) LIKE 'api2business-probe-%' OR lower(g.name) LIKE 'api2business-probe-%'
        OR lower(u.email) LIKE 'api2business-probe-%@sub2api.platform-infra.local'
        OR e.api_key_id = ANY(string_to_array($5, ',')::bigint[]) THEN 'excluded'
      WHEN u.id IS NULL THEN 'unknown'
      WHEN ARRAY[lower(trim(u.username)),lower(trim(u.email)),lower(trim(split_part(u.email,'@',1)))]
        && ARRAY(SELECT jsonb_array_elements_text($6::text::jsonb)) THEN 'self'
      ELSE 'external' END AS source
  FROM events e LEFT JOIN api_keys k ON k.id=e.api_key_id
    LEFT JOIN users u ON u.id=coalesce(e.user_id,k.user_id) LEFT JOIN groups g ON g.id=e.group_id
), totals AS (
  SELECT id, jsonb_agg(DISTINCT group_id::int) FILTER (WHERE source!='excluded' AND group_id IS NOT NULL) AS groups_seen,
    count(*) FILTER (WHERE NOT failed AND source='external')::int AS external_usage,
    count(*) FILTER (WHERE NOT failed AND source='self')::int AS self_usage,
    count(*) FILTER (WHERE NOT failed AND source='unknown')::int AS unknown_usage,
    count(*) FILTER (WHERE failed AND source!='excluded')::int AS error_rows
  FROM classified GROUP BY id
), native AS (
  SELECT id,priority,schedulable,status FROM accounts
  WHERE deleted_at IS NULL AND id = ANY(string_to_array($4, ',')::bigint[])
)
SELECT id::int,priority::int,schedulable,status,groups_seen,coalesce(external_usage,0) AS external_usage,
  coalesce(self_usage,0) AS self_usage,coalesce(unknown_usage,0) AS unknown_usage,
  coalesce(error_rows,0) AS error_rows FROM native FULL JOIN totals USING(id)`;

function numberField(row: Row, name: string) {
  const n = row[name];
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0)
    throw new Error("原生回读字段无效 " + name + "，账号 " + row.id);
  return n;
}

export function comparePromotion(plan: ReturnType<typeof candyPlan>, rows: Row[], tail: number, selected: number[]) {
  const native = new Map(rows.map(row => [row.id, row]));
  if (native.size !== rows.length) throw new Error("原生账号回读重复");
  const accounts = plan.changes.map(change => {
    const {accountId, candyPromotion, desiredPriority, priorityMode} = change;
    const row = native.get(accountId);
    if (!row || typeof row.schedulable !== "boolean" || typeof row.status !== "string")
      throw new Error("原生账号缺失或状态不完整 " + accountId);
    const priority = numberField(row,"priority");
    const pending = priorityMode === "candy-insufficient-passes";
    const held = "held" in change && !!change.held;
    const groupsSeen = row.groups_seen ?? [];
    if (!Array.isArray(groupsSeen) || groupsSeen.some(id => !Number.isSafeInteger(id)))
      throw new Error("原生流量分组无效 " + accountId);
    return {accountId, groupsSeen, priority, desiredPriority, priorityMode, passed:candyPromotion?.passed ?? null,
      schedulable:row.schedulable, status:row.status, pending, mismatch:priority !== desiredPriority,
      held, tailViolation:(held || pending) && (priority !== tail || desiredPriority !== tail),
      externalUsage:numberField(row,"external_usage"), selfUsage:numberField(row,"self_usage"),
      unknownUsage:numberField(row,"unknown_usage"), errorRows:numberField(row,"error_rows")};
  });
  const groupsSeen = [...new Set(accounts.flatMap(a => a.groupsSeen))];
  const pending = accounts.filter(a => a.pending);
  const ids = (items: typeof accounts) => items.map(a => a.accountId);
  const missing = selected.filter(id => !accounts.some(a => a.accountId === id));
  const mismatches = ids(accounts.filter(a => a.mismatch));
  const violations = ids(accounts.filter(a => a.tailViolation));
  const sum = (items: typeof accounts) => items.reduce((s,a) => ({
    external:s.external+a.externalUsage, self:s.self+a.selfUsage,
    unknown:s.unknown+a.unknownUsage, errorRows:s.errorRows+a.errorRows,
  }), {external:0,self:0,unknown:0,errorRows:0});
  const focus = accounts.filter(a => selected.includes(a.accountId));
  return {ok: !missing.length && !violations.length, required:plan.required, tail,
    total:accounts.length, groupsSeen, pending:pending.length, held:ids(accounts.filter(a => a.held)), violations, mismatches, missing,
    matched:accounts.length-mismatches.length, usage:sum(accounts), pendingUsage:sum(pending),
    outsidePlan:native.get(null) ?? null,
    pendingHits:ids(pending.filter(a => a.externalUsage || a.selfUsage || a.unknownUsage || a.errorRows)),
    ...(selected.length ? {batch:{total:focus.length,usage:sum(focus),
      stopped:ids(focus.filter(a => !a.schedulable || a.status !== "active")),
      promoted:ids(focus.filter(a => a.schedulable && a.status === "active" && !a.pending && !a.held &&
        a.priorityMode !== "fixed" && a.priority < tail))}} : {}),
    accounts:selected.length ? focus : accounts};
}

export async function reviewScheduling(client: Client, config: AppConfig, scope: string | null,
  since: string | null, rounds: number, ids: number[], summary = false) {
  const policy = candyEntryPolicy(config);
  if (!policy || (scope && !scope.split(",").some(s => s.trim() === "codex")))
    throw new Error("提档复验需要启用 Codex 糖果题并包含 codex，其他范围请用 verify");
  const codex = config.operations.upstreamSchedulingV2?.scopes.codex;
  let hotProbes: ReturnType<typeof hotProbeReview> | undefined;
  const verified = await verifyScheduling(client,scope,since,rounds,(name,snapshot) => {
    if (name === "codex" && codex?.hotAccountProbeSlots && codex.fingerprintThresholdPercent)
      hotProbes = hotProbeReview(snapshot,Date.parse(since!),rounds,ids,codex.fingerprintThresholdPercent/100);
  });
  let stage = "codex plan";
  try {
    console.error(stage);
    const raw = await client.upstreamSchedulingV2Plan("codex");
    const plan = candyPlan(raw);
    const end = String(raw.generatedAt);
    if (!(Date.parse(end) > Date.parse(verified.since))) throw new Error("计划时间无效或早于窗口");
    if (plan.required !== policy.required) throw new Error("线上门槛与本地配置不一致");
    stage = "codex native + usage";
    console.error(stage);
    const result = await client.sub2ApiRead({
      key:"scheduling-review:"+crypto.randomUUID(), kind:"scheduling-review", priority:"manual",
      cacheMode:"bypass-cache", sql:reviewSql, parameters:[verified.since,end,policy.groupIds.join(","),
        plan.changes.map(a => a.accountId).join(","),(config.ranking.relayApiKeyIds ?? []).join(","),
        JSON.stringify(config.ranking.internalIdentities.map(s => s.trim().toLowerCase()))],
    });
    if (!Array.isArray(result.rows)) throw new Error("原生回读缺少账号列表");
    const promotion = comparePromotion(plan,result.rows,policy.priority,ids);
    const {accounts, ...totals} = promotion;
    const focus = new Set(hotProbes?.rounds.flatMap(r => r.accounts.map(a => a.accountId)));
    const current = accounts.filter(a => focus.has(a.accountId)).map(({accountId,priority,desiredPriority,held,pending}) =>
      ({accountId,priority,desiredPriority,held,pending}));
    return {...verified, ...(hotProbes ? {hotProbes:{...hotProbes,current}} : {}), ok:verified.ok && promotion.ok,
      promotion:{...(summary ? totals : promotion), end, readAt:result.queryCompletedAt, eligibleGroupIds:policy.groupIds}};
  } catch (error) {
    return {...verified,hotProbes,ok:false,error:stage+" 读取失败，"+(error instanceof Error ? error.message : String(error))};
  }
}
