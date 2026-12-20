import type { AppConfig } from "./config";
import type { Sub2ApiRuntimeService } from "./sub2api-runtime-service";
import type { UpstreamAccount } from "./upstream-management";
import { CANDY_WINDOW_SIZE } from "./probe-outcomes";

// Use the very same scope and tail as the ranker. Never use the generic
// management default for the period before a new account's first ranking.
export function candyEntryPolicy(config: AppConfig) {
  const scope = config.operations.upstreamSchedulingV2?.scopes.codex;
  if (!scope?.enabled || scope.idleProbeMode !== "codex-candy") return null;
  const { platform, eligibleGroupIds, maximumPriority } = config.sub2api.priorityPlan;
  return {
    platform, groupIds: eligibleGroupIds, priority: maximumPriority, required: scope.candyMinimumPasses,
    windowSize: CANDY_WINDOW_SIZE, retentionHours: config.sub2api.scoreSamplePolicy.retentionHours,
  };
}

export function candyEntryPriority(config: AppConfig, platform: string, groupIds: number[], id?: number) {
  const policy = candyEntryPolicy(config);
  if (!policy || platform.toLowerCase() !== policy.platform || !groupIds.some(id => policy.groupIds.includes(id))) {
    return undefined;
  }
  if (id !== undefined && Object.hasOwn(config.sub2api.priorityPlan.fixedPriorities, id)) return undefined;
  return policy.priority;
}

type Entry = Pick<UpstreamAccount, "id" | "platform" | "type" | "groupIds" | "status" | "schedulable">;

export function enteringCandyPool(config: AppConfig, account: Entry, groups: number[]) {
  if (account.type.toLowerCase() !== "apikey") return undefined;
  if (account.schedulable && account.status === "active"
      && candyEntryPriority(config, account.platform, account.groupIds, account.id) !== undefined) return undefined;
  return candyEntryPriority(config, account.platform, groups, account.id);
}

export async function verifyEntryPriority(runtime: Sub2ApiRuntimeService, ids: number[], priority: number, timeout: number) {
  const rows = await runtime.readAccountPriorities(ids, timeout);
  const verified = new Set(rows.filter(row => row.accountType?.toLowerCase() === "apikey" && row.priority === priority)
    .map(row => row.accountId));
  const missing = ids.filter(id => !verified.has(id));
  if (missing.length) throw new Error(`上游初始优先级 ${priority} 原生回读不一致，账号 ${missing.join(",")}`);
}

// Never issue a separate "enable" before setting the initial priority. Accounts
// from other platforms and fixed ranks stay on their original recovery path.
export async function recoverUpstreams(config: AppConfig, runtime: Sub2ApiRuntimeService, accounts: Entry[]) {
  const batches = new Map<number | undefined, number[]>();
  const timeout = config.operations.upstreamManagement.mutationTimeoutMs;
  for (const account of accounts) {
    if (account.status === "active" && account.schedulable) continue;
    const priority = enteringCandyPool(config, account, account.groupIds);
    const batch = batches.get(priority) ?? [];
    batch.push(account.id);
    batches.set(priority, batch);
  }
  const recoveredAccountIds: number[] = [];
  const tailAccountIds: number[] = [];
  const failures: string[] = [];
  for (const [priority, ids] of batches) {
    try {
      await runtime.recoverAccounts(ids, timeout, priority);
      if (priority !== undefined) {
        const size = config.operations.priorityWrite.batchSize;
        for (let offset = 0; offset < ids.length; offset += size) {
          await verifyEntryPriority(runtime, ids.slice(offset, offset + size), priority, timeout);
        }
        tailAccountIds.push(...ids);
      }
      recoveredAccountIds.push(...ids);
    } catch (error) {
      failures.push(`账号 ${ids.join(",")} 未确认恢复，${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (failures.length) throw new Error(failures.join("。"));
  return { recoveredAccountIds: recoveredAccountIds.sort((a,b) => a - b), tailAccountIds };
}
