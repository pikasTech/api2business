import type { AppConfig } from "./config";
import type { Sub2ApiClient } from "./sub2api-client";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { isAudioRequest } from "./scoring-error-policy";
import { isAbsolute } from "node:path";

type Row = Record<string, unknown>;
export interface GatewayServicePolicy {
  denyAudio: boolean;
  requiredModelsByPlatform: Record<string, string[]>;
  excludedGroupIds: number[];
  subscriptionRetirements?: {
    groupIds: number[];
    models: Record<string, string>;
    edgeConfig?: string;
  };
}

export function parseSubscriptionRetirements(value: Row, policy: GatewayServicePolicy) {
  const {groupIds, models, edgeConfig} = value;
  const path = "sub2api.gatewayServicePolicy.subscriptionRetirements";
  if (Object.keys(value).some(key => !["groupIds","models","edgeConfig"].includes(key))) {
    throw new Error(`${path} contains an unknown field`);
  }
  if (!Array.isArray(groupIds) || groupIds.some(id => !Number.isSafeInteger(id) || id < 1
      || policy.excludedGroupIds.includes(id)) || new Set(groupIds).size !== groupIds.length) {
    throw new Error(`${path}.groupIds must be unique positive IDs outside excludedGroupIds`);
  }
  if (!models || typeof models !== "object" || Array.isArray(models)
      || Boolean(groupIds.length) !== Boolean(Object.keys(models).length)) {
    throw new Error(`${path} requires groupIds and models, or both empty to clear`);
  }
  if (edgeConfig !== undefined && (typeof edgeConfig !== "string" || !isAbsolute(edgeConfig))) {
    throw new Error(`${path}.edgeConfig must be an absolute path to the owning edge YAML`);
  }
  const exact = (name: unknown): name is string => typeof name === "string"
    && /^[a-z0-9][a-z0-9._:/-]{0,159}$/i.test(name) && !isAudioRequest([name]);
  const required = new Set((policy.requiredModelsByPlatform.openai ?? []).map(name => name.trim().toLowerCase()));
  const retired = new Map<string,string>();
  for (const [model,replacement] of Object.entries(models)) {
    if (!exact(model) || !exact(replacement) || retired.has(model.toLowerCase()) || required.has(model.toLowerCase())) {
      throw new Error(`${path}.models requires unique, exact text IDs without conflicting required models`);
    }
    retired.set(model.toLowerCase(), replacement);
  }
  if ([...retired.values()].some(name => retired.has(name.toLowerCase()))) {
    throw new Error(`${path}.models cannot recommend a retired model`);
  }
  return {groupIds: groupIds as number[], models: Object.fromEntries(retired),
    ...(edgeConfig === undefined ? {} : {edgeConfig})};
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}
function record(value: unknown): Row {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
}
function allowedModels(models: Iterable<string>): string[] {
  const unique = new Map<string, string>();
  for (const value of models) {
    const model = value.trim();
    if (!model || model.includes("*") || isAudioRequest([model])) continue;
    const key = model.toLocaleLowerCase("en-US");
    if (!unique.has(key)) unique.set(key, model);
  }
  return [...unique.values()].sort();
}

// A canonical list is sorted and unique. Preserve the old exact, case-sensitive
// comparison even if the gateway returns a different order or duplicate values.
function sameModels(raw: unknown, expected: string[]): boolean {
  const values = strings(raw);
  if (values.length !== expected.length) return false;
  if (values.every((model, index) => model === expected[index])) return true;
  return values.sort().every((model, index) => model === expected[index]);
}

async function readGroups(reads: Sub2ApiReadClient, id?: number) {
  const key = "gateway.service-policy.groups";
  return (await reads.query<Row>({
    key: id === undefined ? key : key + "." + id, kind: key, priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT id::int, platform, model_allowlist, allow_live FROM groups
      WHERE deleted_at IS NULL AND status = 'active'${id === undefined ? "" : " AND id = $1"} ORDER BY id`,
    parameters: id === undefined ? [] : [id],
  })).rows;
}

// 计划与回读都走同一排队通道。原生 PUT 仅提交准入字段。
export async function reconcileGatewayServicePolicy(
  client: Sub2ApiClient, reads: Sub2ApiReadClient, config: AppConfig, confirm: boolean,
): Promise<Record<string, unknown>> {
  const policy = config.sub2api.gatewayServicePolicy;
  const retirement = policy?.subscriptionRetirements;
  const targets = new Set(retirement?.groupIds ?? []);
  if (!policy || (!policy.denyAudio && !targets.size)) {
    return { ok: true, skipped: true, reason: "no active gateway service policies", mutation: false };
  }
  const retired = new Set(Object.keys(retirement?.models ?? {}));
  const catalog = await reads.query<{ platform: string; models: string[] }>({
    key: "gateway.service-policy.models", kind: "gateway.service-policy.models", priority: "manual", cacheMode: "bypass-cache",
    sql: `SELECT platform, array_agg(DISTINCT model ORDER BY model) AS models FROM (
      SELECT a.platform, jsonb_object_keys(CASE WHEN jsonb_typeof(a.credentials->'model_mapping')='object'
        THEN a.credentials->'model_mapping' ELSE '{}'::jsonb END) AS model
      FROM accounts a WHERE a.deleted_at IS NULL
    ) catalog WHERE model IS NOT NULL GROUP BY platform`, parameters: [],
  });
  const groups = await readGroups(reads);
  for (const id of targets) {
    if (!groups.some(group => Number(group.id) === id && group.platform === "openai")) {
      throw new Error(`subscription retirement group ${id} is not an active OpenAI group`);
    }
  }
  // Every group on a platform gets the same catalog for this one reconciliation.
  // Keep the original evidence order (catalog, every group, required models).
  // Excluded groups contribute evidence but are never updated.
  const byPlatform = new Map<string, Set<string>>();
  for (const item of catalog.rows) byPlatform.set(item.platform, new Set(strings(item.models)));
  for (const group of groups) {
    const platform = String(group.platform);
    let known = byPlatform.get(platform);
    if (!known) byPlatform.set(platform, known = new Set());
    for (const model of strings(record(group.model_allowlist).models)) known.add(model);
  }
  const normalized = new Map<string, string[]>();
  const excludedGroupIds = new Set(policy.excludedGroupIds);
  const plan = groups.filter((group) => !excludedGroupIds.has(Number(group.id))
    && (policy.denyAudio || targets.has(Number(group.id)))).map((group) => {
    const before = record(group.model_allowlist);
    const platform = String(group.platform);
    let models = normalized.get(platform);
    if (!models) {
      const known = byPlatform.get(platform)!;
      for (const required of policy.requiredModelsByPlatform[platform] ?? []) known.add(required);
      models = allowedModels(known);
      normalized.set(platform, models);
    }
    if (!policy.denyAudio) {
      models = strings(before.models);
      if (before.enabled !== true || models.some(model => model.includes("*"))) {
        throw new Error(`group ${group.id} needs an exact allowlist to preserve the existing audio policy`);
      }
    }
    const subscription = targets.has(Number(group.id));
    if (subscription) {
      // Apply after the union. Neither another group's list nor a model sync can reintroduce a retired ID.
      models = models.filter(model => !retired.has(model.trim().toLowerCase()));
      const offered = new Set(models.map(model => model.trim().toLowerCase()));
      for (const replacement of Object.values(retirement!.models)) {
        if (!offered.has(replacement.toLowerCase())) {
          throw new Error(`group ${group.id} cannot recommend unlisted model ${replacement}`);
        }
      }
    }
    if (!models.length) throw new Error(`group ${group.id} has no evidenced non-audio model catalog`);
    const removed = subscription ? strings(before.models).filter(model => retired.has(model.trim().toLowerCase())) : [];
    return { groupId: Number(group.id), platform, models, removed, subscription,
      changed: before.enabled !== true || !sameModels(before.models, models) || (policy.denyAudio && group.allow_live === true) };
  });
  let updated = 0;
  if (confirm) for (const item of plan.filter((item) => item.changed)) {
    const active = config.sub2api.gatewayServicePolicy;
    if (active !== policy && JSON.stringify(active) !== JSON.stringify(policy)) {
      throw new Error("gateway policy changed during reconciliation, rerun preview");
    }
    await client.mutate("PUT", `/admin/groups/${item.groupId}`, {
      model_allowlist: { enabled: true, models: item.models.slice() }, ...(policy.denyAudio ? { allow_live: false } : {}),
    });
    const [saved] = await readGroups(reads, item.groupId);
    if (!saved) throw new Error(`group ${item.groupId} missing from service policy readback`);
    const actual = record(saved.model_allowlist);
    if (actual.enabled !== true || (policy.denyAudio && saved.allow_live !== false)
      || !sameModels(actual.models, item.models)) throw new Error(`group ${item.groupId} service policy readback mismatch`);
    updated += 1;
  }
  return { ok: true, mutation: confirm, denyAudio: policy.denyAudio, excludedGroupIds: [...excludedGroupIds],
    ...(retirement ? {subscriptionRetirements:{groupIds:retirement.groupIds, models:retirement.models}} : {}),
    groupCount: plan.length, changedCount: plan.filter((item) => item.changed).length, updated,
    groups: plan.map((item) => ({ groupId: item.groupId, platform: item.platform, modelCount: item.models.length,
      ...(item.subscription ? {removedRetiredModels:item.removed} : {}), changed: item.changed })), valuesPrinted: false };
}
