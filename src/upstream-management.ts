import type { AppConfig } from "./config";
import type { FailoverRule } from "./failover-rules";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { Sub2ApiRuntimeService } from "./sub2api-runtime-service";
import type { TemporalGateway } from "./temporal-client";
import type { ProbeIsolationService } from "./probe-isolation";
import { dirname, join } from "node:path";
import { readApiKeyCutoffEvents, readApiKeyCutoffHistory, recordApiKeyCutoffEvent, type ApiKeyCutoffTrigger } from "./api-key-cutoff-ledger";
import {
  failedUpstreamUsageResult,
  queryUpstreamUsageConcurrently,
  queryProviderDays,
  type UpstreamUsageResult,
  type UpstreamUsageTarget,
} from "./upstream-usage";
import {
  readUpstreamRechargeCosts,
  rechargeTotalsByAccount,
  recordUpstreamRechargeCost,
  type UpstreamRechargeCostEntry,
} from "./upstream-recharge-ledger";
import {
  normalizeUpstreamWallet,
  readUpstreamValuationPolicy,
  upstreamBalanceRateByWallet,
} from "./upstream-valuation";
import { providerActualCostUsd, upstreamCostBasisSql } from "./upstream-cost-sql";
import { summarizeQuotaProviderCoverage, summarizeQuotaWindowCoverage } from "./upstream-usage";
import { configuredWalletKey } from "./upstream-wallet";
import { initializeUpstreams } from "./upstream-onboarding";
import { candyEntryPolicy, candyEntryPriority, enteringCandyPool, recoverUpstreams, verifyEntryPriority } from "./candy-entry";
import { apiKeyTemplatePolicy, compareTemplateRules } from "./converted-api-key-policy";

type Row = Record<string, unknown>;

function rulesForFailoverPlatform(
  rulesByPlatform: AppConfig["operations"]["upstreamManagement"]["failoverRulesByPlatform"],
  platform: string,
): FailoverRule[] {
  const normalized = platform.toLowerCase();
  if (normalized === "openai" || normalized === "anthropic" || normalized === "grok" || normalized === "deepseek" || normalized === "opencode_go" || normalized === "command_code" || normalized === "gemini") return rulesByPlatform[normalized];
  return [];
}

export interface UpstreamManagementErrorDetails {
  operation?: string;
  partial?: boolean;
  accountId?: number;
  accounting?: Record<string, unknown>;
  availableOAuthCount?: number;
}

export class UpstreamManagementError extends Error {
  constructor(
    message: string,
    readonly status = 502,
    readonly details: UpstreamManagementErrorDetails = {},
  ) {
    super(message);
    this.name = "UpstreamManagementError";
  }
}

export interface UpstreamAccount {
  id: number;
  name: string;
  baseUrl: string;
  walletKey: string;
  suffix: string | null;
  rateCnyPerApiUsd: number | null;
  keyPrefix: string | null;
  poolMode: boolean;
  platform: string;
  type: string;
  status: string;
  schedulable: boolean;
  priority: number | null;
  capacity: number | null;
  proxyId: number | null;
  groupIds: number[];
  groupNames: string[];
  createdAt: string | null;
  updatedAt: string | null;
  rechargeCny: number;
  rechargeCount: number;
}

export interface UpstreamCreateInput {
  baseUrl: string;
  apiKey: string;
  suffix: string;
  rateCnyPerApiUsd: number;
  rateWasSpecified: boolean;
  rechargeCny: number | null;
  priority: number;
  capacity: number;
  groupIds: number[];
  platform: "openai" | "grok" | "anthropic" | "deepseek" | "gemini";
  poolMode: boolean;
  operationId: string;
  description?: string;
}

export type UpstreamWorkerOperation =
  | { action: "create"; input: UpstreamCreateInput }
  | { action: "update"; input: { id: number; baseUrl?: string; suffix?: string; rateCnyPerApiUsd?: number; groupIds?: number[] } }
  | { action: "recharge"; input: { id: number; amountCny: number; operationId: string; description?: string } }
  | { action: "recover"; input: { accountIds: number[] } }
  | { action: "pause"; input: { accountIds: number[] } }
  | { action: "isolation"; input: { accountIds: number[] } }
  | { action: "template"; input: { accountIds: number[] } }
  | { action: "initialize"; input: { accountIds: number[] } }
  | { action: "usage"; input: { accountIds: number[] } };

const accountSelect = `
  SELECT
    a.id,
    a.name,
    a.platform,
    a.type,
    a.status,
    COALESCE(a.schedulable, false) AS schedulable,
    a.priority,
    a.concurrency AS capacity,
    a.proxy_id,
    a.created_at,
    a.updated_at,
    RTRIM(COALESCE(a.credentials->>'base_url', ''), '/') AS base_url,
    CASE
      WHEN COALESCE(a.credentials->>'api_key', '') = '' THEN ''
      ELSE LEFT(a.credentials->>'api_key', 8) || '...'
    END AS key_prefix,
    COALESCE((a.credentials->>'pool_mode')::boolean, false) AS pool_mode,
    COUNT(*) FILTER (WHERE a.status = 'active' AND COALESCE(a.schedulable, false)) OVER()::int AS available_count,
    COALESCE(array_agg(DISTINCT ag.group_id) FILTER (WHERE ag.group_id IS NOT NULL), '{}') AS group_ids,
    COALESCE(array_agg(DISTINCT g.name) FILTER (WHERE g.name IS NOT NULL), '{}') AS group_names,
    COUNT(*) OVER()::int AS total_count
  FROM accounts a
  LEFT JOIN account_groups ag ON ag.account_id = a.id
  LEFT JOIN groups g ON g.id = ag.group_id AND g.deleted_at IS NULL
`;

function money(value: number): number {
  return Math.round(value * 100) / 100;
}

function numeric(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveInteger(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function arrayNumbers(value: unknown): number[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string" ? value.replace(/^\{|\}$/gu, "").split(",").filter(Boolean) : [];
  return [...new Set(values.map(positiveInteger).filter((item): item is number => item !== null))].sort((a, b) => a - b);
}

function arrayStrings(value: unknown): string[] {
  const values = Array.isArray(value)
    ? value
    : typeof value === "string" ? value.replace(/^\{|\}$/gu, "").split(",").filter(Boolean) : [];
  return [...new Set(values.map((item) => String(item).trim()).filter(Boolean))].sort();
}

function localTime(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const date = new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizeBaseUrl(value: string): string {
  const parsed = new URL(value.trim());
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]";
  const secure = parsed.protocol === "https:" || (parsed.protocol === "http:" && loopback);
  if (!secure || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("base_url 必须是没有凭据、查询参数和片段的 HTTPS URL");
  }
  return parsed.toString().replace(/\/$/u, "");
}

export function validateSuffix(value: string): string {
  const suffix = value.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u.test(suffix)) {
    throw new Error("后缀只能包含字母、数字、点、下划线或短横线，长度为 1 至 32");
  }
  return suffix;
}

export function validateRate(value: unknown): number {
  const rate = Number(value);
  if (!Number.isFinite(rate) || rate <= 0 || rate > 1000
    || Math.abs(Math.round(rate * 1_000_000) - rate * 1_000_000) > 1e-7) {
    throw new Error("费率必须为正数且最多保留 6 位小数");
  }
  return rate;
}

export function validateRecharge(value: unknown): number {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0
    || Math.abs(Math.round(amount * 100) - amount * 100) > 1e-8) {
    throw new Error("充值金额必须为正数人民币且最多两位小数");
  }
  return money(amount);
}

export function validatePriority(value: unknown): number {
  const priority = Number(value);
  if (!Number.isSafeInteger(priority) || priority < 1 || priority > 1000) {
    throw new Error("初始优先级必须为 1 至 1000");
  }
  return priority;
}

export function validateCapacity(value: unknown): number {
  const capacity = Number(value);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 100000) {
    throw new Error("并发容量必须为 1 至 100000");
  }
  return capacity;
}

export function validateGroupIds(value: unknown): number[] {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => !Number.isSafeInteger(Number(item)) || Number(item) < 1)) {
    throw new Error("至少选择一个有效号池");
  }
  const groupIds = [...new Set(value.map(Number))].sort((left, right) => left - right);
  if (groupIds.length === 0) throw new Error("至少选择一个有效号池");
  return groupIds;
}

export function formatRate(value: number): string {
  return value.toFixed(6).replace(/0+$/u, "").replace(/\.$/u, "");
}

export function formatUpstreamName(baseUrl: string, suffix: string, rate: number): string {
  return `${normalizeBaseUrl(baseUrl)} ${validateSuffix(suffix)} ${formatRate(validateRate(rate))}`;
}

export function parseUpstreamName(name: string, baseUrl: string): { suffix: string; rateCnyPerApiUsd: number } | null {
  const normalizedBaseUrl = baseUrl.replace(/\/$/u, "");
  const prefix = `${normalizedBaseUrl} `;
  if (!name.startsWith(prefix)) return null;
  const rest = name.slice(prefix.length).trim();
  const separator = rest.lastIndexOf(" ");
  if (separator < 1) return null;
  const suffix = rest.slice(0, separator).trim();
  const rawRate = rest.slice(separator + 1).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u.test(suffix) || !/^\d+(?:\.\d{1,6})?$/u.test(rawRate)) return null;
  const rate = Number(rawRate);
  return Number.isFinite(rate) && rate > 0 ? { suffix, rateCnyPerApiUsd: rate } : null;
}

function parseUpstreamNameTail(name: string): { suffix: string; rateCnyPerApiUsd: number } | null {
  const match = name.trim().match(/\s([A-Za-z0-9][A-Za-z0-9._-]{0,31})\s+(\d+(?:\.\d{1,6})?)$/u);
  if (!match) return null;
  const rate = Number(match[2]);
  return Number.isFinite(rate) && rate > 0 ? { suffix: match[1]!, rateCnyPerApiUsd: rate } : null;
}

function safeMessage(value: string): string {
  return value
    .replace(/sk-[A-Za-z0-9_=+/.-]+/gu, "[REDACTED]")
    .replace(/rt\.\d\.[A-Za-z0-9_-]+/gu, "[REDACTED]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/gu, "[REDACTED]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/gu, "[REDACTED]")
    .slice(0, 500);
}

function parseJsonObject(stdout: string): Row | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const end = trimmed.lastIndexOf("}");
  if (end < 0) return null;
  const candidates: Row[] = [];
  for (let start = trimmed.lastIndexOf("{"); start >= 0; start = trimmed.lastIndexOf("{", start - 1)) {
    try {
      const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) candidates.push(parsed as Row);
    } catch {
      // Continue with the previous JSON object boundary.
    }
  }
  return candidates.find((candidate) => candidate.ok === true) ?? candidates[0] ?? null;
}

function nestedError(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return safeMessage(value.trim());
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Row;
  for (const key of ["error", "message", "stderrTail", "stdoutTail"]) {
    const message = nestedError(row[key]);
    if (message) return message;
  }
  for (const key of ["runtime", "remote", "data", "result", "projection"]) {
    const message = nestedError(row[key]);
    if (message) return message;
  }
  return null;
}

export function findAccountId(value: unknown): number | null {
  return findAccountIdIn(value, false);
}

function findAccountIdIn(value: unknown, allowPlainId: boolean): number | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findAccountIdIn(item, allowPlainId);
      if (found !== null) return found;
    }
    return null;
  }
  const row = value as Row;
  for (const key of ["accountId", "account_id"]) {
    const id = positiveInteger(row[key]);
    if (id !== null) return id;
  }
  if (allowPlainId) {
    const id = positiveInteger(row.id);
    if (id !== null) return id;
  }
  for (const key of ["account", "accountInfo", "createdAccount", "accountData", "data", "runtime", "items", "actual", "result", "projection"]) {
    const found = findAccountIdIn(row[key], ["account", "accountInfo", "createdAccount", "accountData", "data"].includes(key));
    if (found !== null) return found;
  }
  return null;
}

function rowToAccount(row: Row, totals: Map<number, number>, entries: UpstreamRechargeCostEntry[]): UpstreamAccount {
  const id = positiveInteger(row.id) ?? 0;
  const baseUrl = String(row.base_url ?? "");
  const parsed = parseUpstreamName(String(row.name ?? ""), baseUrl) ?? parseUpstreamNameTail(String(row.name ?? ""));
  const accountEntries = entries.filter((entry) => entry.accountId === id);
  return {
    id,
    name: String(row.name ?? ""),
    baseUrl,
    walletKey: normalizeUpstreamWallet(baseUrl),
    suffix: parsed?.suffix ?? null,
    rateCnyPerApiUsd: parsed?.rateCnyPerApiUsd ?? null,
    keyPrefix: row.key_prefix ? String(row.key_prefix) : null,
    poolMode: row.pool_mode === true,
    platform: String(row.platform ?? ""),
    type: String(row.type ?? ""),
    status: String(row.status ?? ""),
    schedulable: row.schedulable === true,
    priority: numeric(row.priority),
    capacity: numeric(row.capacity),
    proxyId: positiveInteger(row.proxy_id),
    groupIds: arrayNumbers(row.group_ids),
    groupNames: arrayStrings(row.group_names),
    createdAt: localTime(row.created_at),
    updatedAt: localTime(row.updated_at),
    rechargeCny: totals.get(id) ?? 0,
    rechargeCount: accountEntries.length,
  };
}

function rechargeTotal(entries: UpstreamRechargeCostEntry[]): number {
  return money(entries.reduce((sum, entry) => sum + entry.amountCny, 0));
}

function searchValue(value: string | null | undefined): string {
  return (value ?? "").trim().slice(0, 120);
}

function operationId(value: string | null | undefined, prefix: string): string {
  const candidate = (value ?? "").trim();
  if (candidate && candidate.length <= 160 && !/[\r\n]/u.test(candidate)) return candidate;
  return `${prefix}-${crypto.randomUUID()}`;
}

function isAlreadyExistsError(error: unknown): boolean {
  return error instanceof UpstreamManagementError
    && /account-name-already-exists|账号名称已存在|already exists/iu.test(error.message);
}

export class UpstreamManagementService {
  private ledgerWriteChain: Promise<void> = Promise.resolve();
  private readonly pendingOperations = new Map<string, {
    operation: UpstreamWorkerOperation;
    submitted: Record<string, unknown>;
    expiresAt: number;
  }>();

  constructor(
    private readonly config: AppConfig,
    private readonly reads: Sub2ApiReadClient,
    private readonly temporal: TemporalGateway | null = null,
    private readonly runtime: Sub2ApiRuntimeService | null = null,
    private readonly probeIsolation: ProbeIsolationService | null = null,
    private readonly margin?: Pick<import("./upstream-margin-monitor").UpstreamMarginMonitor,"heldAccounts">,
  ) {}

  private readLedger(): UpstreamRechargeCostEntry[] {
    return readUpstreamRechargeCosts(this.config.operations.upstreamRechargeLedgerPath);
  }

  private apiKeyCutoffLedgerPath(): string {
    return join(dirname(this.config.operations.accountImportLedgerPath), "api-key-cutoff-events.jsonl");
  }

  apiKeyCutoffHistory() {
    return readApiKeyCutoffHistory(this.apiKeyCutoffLedgerPath(), 100);
  }

  private async recordRecharge(input: {
    operationId: string;
    account: UpstreamAccount;
    amountCny: number;
    description?: string;
  }): Promise<Record<string, unknown>> {
    const run = this.ledgerWriteChain.then(() => recordUpstreamRechargeCost({
      path: this.config.operations.upstreamRechargeLedgerPath,
      operationId: input.operationId,
      occurredOn: new Date().toLocaleDateString("sv-SE", { timeZone: this.config.monitor.timezone }),
      accountId: input.account.id,
      accountName: input.account.name,
      baseUrl: input.account.baseUrl,
      suffix: input.account.suffix ?? "unknown",
      rateCnyPerApiUsd: input.account.rateCnyPerApiUsd,
      amountCny: input.amountCny,
      description: input.description,
    }));
    this.ledgerWriteChain = run.then(() => undefined, () => undefined);
    const result = await run;
    return {
      currency: result.currency,
      mutation: result.mutation,
      operationId: result.entry.operationId,
      entryId: result.entry.id,
      accountId: result.entry.accountId,
      amountCny: result.entry.amountCny,
      pathPrinted: false,
    };
  }

  options(): Record<string, unknown> {
    const settings = this.config.operations.upstreamManagement;
    return {
      ok: true,
      defaults: {
        priority: settings.priority,
        candyEntry: candyEntryPolicy(this.config),
        capacity: settings.capacity,
        groupIds: [...settings.groupIds],
      },
      groups: [
        { id: 2, name: "混合池" },
        { id: 3, name: "自用" },
        { id: 6, name: "Grok" },
      ],
      valuation: readUpstreamValuationPolicy(this.config.operations.ledgerYamlPath),
      benchmark: {
        enabled: this.config.operations.upstreamBenchmark.enabled,
        provider: this.config.operations.upstreamBenchmark.provider,
        benchmarkVersion: this.config.operations.upstreamBenchmark.benchmarkVersion,
        model: this.config.operations.upstreamBenchmark.model,
      },
      valuesRedacted: true,
    };
  }

  private prunePendingOperations(): void {
    const now = Date.now();
    for (const [id, entry] of this.pendingOperations) {
      if (entry.expiresAt <= now) this.pendingOperations.delete(id);
    }
  }

  private async submitOperation(
    operationIdValue: string,
    operation: UpstreamWorkerOperation,
  ): Promise<Record<string, unknown>> {
    this.prunePendingOperations();
    const previous = this.pendingOperations.get(operationIdValue);
    if (previous) return { ...previous.submitted };
    if (!this.temporal) throw new UpstreamManagementError("Temporal worker 当前不可用", 503, { operation: operation.action });
    const submitted = await this.temporal.submit({ kind: "upstream.operation", operationId: operationIdValue });
    const result: Record<string, unknown> = {
      ...submitted,
      ok: true,
      operation: "submitted",
      action: operation.action,
      operationId: operationIdValue,
    };
    this.pendingOperations.set(operationIdValue, {
      operation,
      submitted: result,
      expiresAt: Date.now() + 30 * 60_000,
    });
    return result;
  }

  private createInput(input: {
    baseUrl: string;
    apiKey: string;
    suffix: string;
    rateCnyPerApiUsd?: unknown;
    rechargeCny?: unknown;
    priority?: unknown;
    capacity?: unknown;
    groupIds?: unknown;
    operationId?: string | null;
    description?: string;
    platform?: unknown;
    poolMode?: unknown;
  }): UpstreamCreateInput {
    const settings = this.config.operations.upstreamManagement;
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const suffix = validateSuffix(input.suffix);
    const rateWasSpecified = !(
      input.rateCnyPerApiUsd === undefined
      || input.rateCnyPerApiUsd === null
      || input.rateCnyPerApiUsd === ""
    );
    const rateCnyPerApiUsd = validateRate(
      !rateWasSpecified
        ? settings.createBootstrapRateCnyPerApiUsd
        : input.rateCnyPerApiUsd,
    );
    const apiKey = input.apiKey.trim();
    if (!/^sk-[A-Za-z0-9_=+/.-]{16,}$/u.test(apiKey)) throw new Error("API key 格式无效");
    const rechargeCny = input.rechargeCny === undefined || input.rechargeCny === null || input.rechargeCny === ""
      ? null : validateRecharge(input.rechargeCny);
    const priority = input.priority === undefined || input.priority === null || input.priority === ""
      ? settings.priority : validatePriority(input.priority);
    const capacity = input.capacity === undefined || input.capacity === null || input.capacity === ""
      ? settings.capacity : validateCapacity(input.capacity);
    const groupIds = input.groupIds === undefined || input.groupIds === null
      ? [...settings.groupIds] : validateGroupIds(input.groupIds);
    const platform = String(input.platform ?? "").trim().toLowerCase();
    if (platform !== "openai" && platform !== "grok" && platform !== "anthropic" && platform !== "deepseek" && platform !== "gemini") {
      throw new Error("platform 必须明确填写 openai、grok、anthropic、deepseek 或 gemini");
    }
    const poolMode = input.poolMode === undefined || input.poolMode === null || input.poolMode === ""
      ? false : input.poolMode === true || input.poolMode === "true";
    return {
      baseUrl,
      apiKey,
      suffix,
      rateCnyPerApiUsd,
      rateWasSpecified,
      rechargeCny,
      priority,
      capacity,
      groupIds,
      platform,
      poolMode,
      operationId: operationId(input.operationId, "upstream-create"),
      description: input.description,
    };
  }

  async submitCreate(input: Parameters<UpstreamManagementService["create"]>[0] & {
    operationId?: string | null;
  }): Promise<Record<string, unknown>> {
    const prepared = this.createInput(input);
    return await this.submitOperation(prepared.operationId, { action: "create", input: prepared });
  }

  async submitUpdate(id: number, input: {
    baseUrl?: unknown;
    suffix?: unknown;
    rateCnyPerApiUsd?: unknown;
    groupIds?: unknown;
    operationId?: string | null;
  }): Promise<Record<string, unknown>> {
    if (!positiveInteger(id)) throw new Error("上游账号 ID 无效");
    const baseUrl = input.baseUrl === undefined ? undefined : normalizeBaseUrl(String(input.baseUrl));
    const suffix = input.suffix === undefined ? undefined : validateSuffix(String(input.suffix));
    const rateCnyPerApiUsd = input.rateCnyPerApiUsd === undefined ? undefined : validateRate(input.rateCnyPerApiUsd);
    const groupIds = input.groupIds === undefined ? undefined : validateGroupIds(input.groupIds);
    const idempotency = operationId(input.operationId, `upstream-update-${id}`);
    return await this.submitOperation(idempotency, {
      action: "update",
      input: { id, baseUrl, suffix, rateCnyPerApiUsd, groupIds },
    });
  }

  async submitRecharge(id: number, input: {
    amountCny: unknown;
    operationId?: string | null;
    description?: string;
  }): Promise<Record<string, unknown>> {
    if (!positiveInteger(id)) throw new Error("上游账号 ID 无效");
    const amountCny = validateRecharge(input.amountCny);
    const idempotency = operationId(input.operationId, `upstream-recharge-${id}`);
    return await this.submitOperation(idempotency, {
      action: "recharge",
      input: { id, amountCny, operationId: idempotency, description: input.description },
    });
  }

  async submitUsage(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))];
    if (ids.some((id) => !positiveInteger(id))) throw new Error("上游账号 ID 无效");
    const idempotency = operationId(operationIdValue, "upstream-usage");
    return await this.submitOperation(idempotency, { action: "usage", input: { accountIds: ids } });
  }

  async syncModels(accountIds: number[]): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    return await this.runtime.syncUpstreamModels(
      accountIds,
      this.config.operations.upstreamManagement.mutationTimeoutMs,
      this.config.operations.upstreamSchedulingV2?.modelSyncPolicy,
      { continueOnError: accountIds.length > 1 },
    );
  }

  async updateModelAlias(accountId: number, model: string, target: string): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    if (!positiveInteger(accountId)) throw new Error("upstreams model-alias requires a positive --id");
    return await this.runtime.updateModelAlias(
      accountId, model, target, this.config.operations.upstreamManagement.mutationTimeoutMs,
    );
  }

  async submitRecovery(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))].sort((left, right) => left - right);
    if (ids.length === 0 || ids.some((id) => !positiveInteger(id))) throw new Error("上游恢复需要至少一个有效账号 ID");
    const idempotency = operationId(operationIdValue, "upstream-recover");
    return await this.submitOperation(idempotency, { action: "recover", input: { accountIds: ids } });
  }

  async recover(accountIds: number[]): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds)].sort((left, right) => left - right);
    if (ids.length === 0 || ids.some((id) => !positiveInteger(id))) throw new Error("上游恢复需要至少一个有效账号 ID");
    if (!this.runtime) throw new UpstreamManagementError("Api2Business Sub2API runtime mutation service 不可用", 503, { operation: "recovery" });
    const before = await this.recoveryAccounts(ids);
    const recovery = await recoverUpstreams(this.config, this.runtime, before);
    const recovered = recovery.recoveredAccountIds.length;
    const accounts = recovered ? await this.recoveryAccounts(ids, true) : before;
    return { ok: true, operation: "recover", ...recovery, accounts, recovered, unchanged: ids.length - recovered };
  }

  async submitPause(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))].sort((left, right) => left - right);
    if (ids.length === 0 || ids.some((id) => !positiveInteger(id))) throw new Error("上游暂停需要至少一个有效账号 ID");
    const idempotency = operationId(operationIdValue, "upstream-pause");
    return await this.submitOperation(idempotency, { action: "pause", input: { accountIds: ids } });
  }

  async pause(accountIds: number[], onlyIfActive = false): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds)].sort((left, right) => left - right);
    if (ids.length === 0 || ids.some((id) => !positiveInteger(id))) throw new Error("上游暂停需要至少一个有效账号 ID");
    if (!this.runtime) throw new UpstreamManagementError("Api2Business Sub2API runtime mutation service 不可用", 503, { operation: "pause" });
    const accounts = await Promise.all(ids.map((id) => this.accountQuery(id)));
    if (onlyIfActive && accounts.some(a => !a || a.status !== "active" || !a.schedulable))
      return {ok:true,skipped:true,paused:0};
    const coverageWarnings = await this.pauseCoverageWarnings(ids).catch(() => [{warning:"coverage-unavailable"}]);
    await this.runtime.setSchedulableAccounts(ids, false, this.config.operations.upstreamManagement.mutationTimeoutMs);
    const readback = await Promise.all(ids.map((id) => this.accountQuery(id)));
    const verified = readback.filter((account) => account && account.schedulable === false).length;
    if (verified !== ids.length) throw new Error(`上游暂停回读不一致：${verified}/${ids.length}`);
    return {
      ok: true, operation: "pause", pausedAccountIds: ids, accounts: readback.filter(Boolean),
      paused: ids.length, verifiedCount: verified, coverageWarnings,
    };
  }

  // 暂停前只读核对组内模型覆盖，避免把唯一供给账号停掉后产生 model_not_found。
  // 结果只作警告，不阻断操作；调用方仍需按真实用户错误和候选证据决定是否暂停。
  private async pauseCoverageWarnings(accountIds: number[]): Promise<Row[]> {
    const ids = accountIds.join(",");
    const query = await this.reads.query<Row>({
      key: `upstream-pause-coverage:${ids}`,
      kind: "upstream-pause-coverage",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `WITH target AS (
        SELECT a.id, LOWER(a.platform) AS platform, a.credentials
        FROM accounts a
        WHERE a.deleted_at IS NULL AND a.id = ANY(string_to_array($1::text, ',')::bigint[])
      ), target_models AS (
        SELECT t.id AS account_id, ag.group_id, g.name AS group_name, t.platform, m.key AS model_key
        FROM target t
        JOIN account_groups ag ON ag.account_id = t.id
        LEFT JOIN groups g ON g.id = ag.group_id AND g.deleted_at IS NULL
        CROSS JOIN LATERAL jsonb_object_keys(
          CASE WHEN jsonb_typeof(t.credentials->'model_mapping') = 'object'
            THEN t.credentials->'model_mapping' ELSE '{}'::jsonb END) AS m(key)
      ), remaining AS (
        SELECT LOWER(a.platform) AS platform, ag.group_id, m.key AS model_key
        FROM accounts a
        JOIN account_groups ag ON ag.account_id = a.id
        CROSS JOIN LATERAL jsonb_object_keys(
          CASE WHEN jsonb_typeof(a.credentials->'model_mapping') = 'object'
            THEN a.credentials->'model_mapping' ELSE '{}'::jsonb END) AS m(key)
        WHERE a.deleted_at IS NULL
          AND a.status = 'active'
          AND COALESCE(a.schedulable, false) = true
          AND a.id <> ALL(string_to_array($1::text, ',')::bigint[])
      )
      SELECT tm.group_id, tm.group_name, tm.platform,
        ARRAY_AGG(DISTINCT tm.model_key ORDER BY tm.model_key) AS uncovered_models
      FROM target_models tm
      WHERE NOT EXISTS (
        SELECT 1 FROM remaining r
        WHERE r.group_id = tm.group_id
          AND r.platform = tm.platform
          AND (r.model_key = tm.model_key OR r.model_key = '*')
      )
      GROUP BY tm.group_id, tm.group_name, tm.platform
      ORDER BY tm.group_id`,
      parameters: [ids],
    });
    return query.rows.map((row) => ({
      groupId: positiveInteger(row.group_id),
      groupName: typeof row.group_name === "string" ? row.group_name : null,
      platform: typeof row.platform === "string" ? row.platform : null,
      uncoveredModels: arrayStrings(row.uncovered_models),
    }));
  }

  async submitTemplate(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))];
    if (ids.some((id) => !positiveInteger(id))) throw new Error("上游账号 ID 无效");
    const idempotency = operationId(operationIdValue, "upstream-template");
    return await this.submitOperation(idempotency, { action: "template", input: { accountIds: ids } });
  }

  async submitInitialization(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))];
    if (!ids.length || ids.some((id) => !positiveInteger(id))) throw new Error("初始化需要有效的上游账号 ID");
    return await this.submitOperation(operationId(operationIdValue, "upstream-initialize"), {
      action: "initialize", input: { accountIds: ids },
    });
  }

  async initialize(accountIds: number[]) {
    if (!this.runtime || !this.probeIsolation) throw new Error("上游初始化需要 runtime 和探活隔离服务");
    return await initializeUpstreams(this.config, this.reads, this.runtime, this.probeIsolation, accountIds);
  }

  async submitIsolation(accountIds: number[], operationIdValue?: string | null): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.map(Number))];
    if (ids.length === 0 || ids.some((id) => !positiveInteger(id))) {
      throw new Error("上游隔离需要至少一个有效账号 ID");
    }
    const idempotency = operationId(operationIdValue, "upstream-isolation");
    return await this.submitOperation(idempotency, { action: "isolation", input: { accountIds: ids } });
  }

  claimOperation(id: string): UpstreamWorkerOperation | null {
    this.prunePendingOperations();
    return this.pendingOperations.get(id)?.operation ?? null;
  }

  completeOperation(id: string): Record<string, unknown> {
    const deleted = this.pendingOperations.delete(id);
    return { ok: true, operationId: id, released: deleted, valuesPrinted: false };
  }

  configuredUnprobedFallbackRate(): number {
    return this.config.operations.upstreamManagement.unprobedFallbackRateCnyPerApiUsd;
  }

  async availableOAuthAccountCount(): Promise<number> {
    const query = await this.reads.query<Row>({
      key: "oauth-api-key-cutoff-oauth-availability",
      kind: "oauth-api-key-cutoff-oauth-availability",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: "SELECT COUNT(*)::int AS available_count FROM accounts WHERE deleted_at IS NULL AND LOWER(type) = 'oauth' AND status = 'active' AND COALESCE(schedulable, false) = true",
      parameters: [],
    });
    return Math.max(0, Number(query.rows[0]?.available_count ?? 0));
  }

  async assertOAuthAvailableForApiKeyCutoff(): Promise<number> {
    const availableCount = await this.availableOAuthAccountCount();
    if (availableCount < 1) throw new UpstreamManagementError("OAuth 池没有可用账号，已拒绝切断 API Key", 409, { availableOAuthCount: availableCount });
    return availableCount;
  }

  async guardApiKeyCutoff(): Promise<Record<string, unknown>> {
    const availableOAuthCount = await this.availableOAuthAccountCount();
    return { ok: true, availableOAuthCount, shouldRestore: availableOAuthCount < 1, valuesRedacted: true };
  }

  async beginApiKeyCutoff(context: { operationId: string; durationSeconds: number; trigger?: ApiKeyCutoffTrigger }): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    const availableOAuthCount = await this.assertOAuthAvailableForApiKeyCutoff();
    const query = await this.reads.query<Row>({
      key: "oauth-api-key-cutoff-targets",
      kind: "oauth-api-key-cutoff-targets",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `SELECT id FROM accounts
        WHERE deleted_at IS NULL AND LOWER(platform) = 'openai' AND LOWER(type) = 'apikey'
          AND COALESCE(schedulable, false) = true
        ORDER BY id`,
      parameters: [],
    });
    const accountIds = query.rows.map((row) => positiveInteger(row.id)).filter((id): id is number => id !== null);
    if (accountIds.length) await this.runtime.setSchedulableAccounts(accountIds, false, this.config.operations.upstreamManagement.mutationTimeoutMs);
    const verify = accountIds.length ? await this.reads.query<Row>({
      key: `oauth-api-key-cutoff-verify:${accountIds.join(",")}`,
      kind: "oauth-api-key-cutoff-verify",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: "SELECT id FROM accounts WHERE deleted_at IS NULL AND id = ANY(string_to_array($1::text, $2::text)::bigint[]) AND COALESCE(schedulable, false) = false",
      parameters: [accountIds.join(","), ","],
    }) : null;
    const verified = (verify?.rows ?? []).map((row) => positiveInteger(row.id)).filter((id): id is number => id !== null);
    if (verified.length !== accountIds.length) throw new Error(`API Key 上游关闭回读不一致：${verified.length}/${accountIds.length}`);
    recordApiKeyCutoffEvent(this.apiKeyCutoffLedgerPath(), {
      id: `${context.operationId}:cutoff`, operationId: context.operationId,
      occurredAt: new Date().toISOString(), action: "cutoff",
      beforeCount: accountIds.length, afterCount: 0,
      trigger: context.trigger ?? "manual", durationSeconds: context.durationSeconds,
      result: "success",
    });
    return { ok: true, accountIds, disabledCount: accountIds.length, verifiedCount: verified.length, availableOAuthCount, valuesRedacted: true };
  }

  async beginExternalCutoff(context: { operationId: string; durationSeconds: number; accountId: number; mode: "live" | "dryrun"; requestId?: string; matchedKeyword?: string }): Promise<Record<string, unknown>> {
    const account = await this.accountQuery(context.accountId);
    if (!account || account.platform.toLowerCase() !== "openai" || account.type.toLowerCase() !== "apikey") {
      throw new UpstreamManagementError("外部断流切号只允许作用于 OpenAI API-key 账号", 400, { accountId: context.accountId });
    }
    if (context.mode === "live") {
      if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
      if (account.schedulable) await this.runtime.setSchedulable(context.accountId, false, this.config.operations.upstreamManagement.mutationTimeoutMs);
    }
    recordApiKeyCutoffEvent(this.apiKeyCutoffLedgerPath(), {
      id: `${context.operationId}:cutoff`, operationId: context.operationId, occurredAt: new Date().toISOString(), action: "cutoff",
      beforeCount: account.schedulable ? 1 : 0, afterCount: context.mode === "live" ? 0 : account.schedulable ? 1 : 0,
      trigger: "external-error", durationSeconds: context.durationSeconds, mode: context.mode, accountIds: [context.accountId],
      requestId: context.requestId, matchedKeyword: context.matchedKeyword, reason: "外部断流补偿冷却", result: "success",
      beforeSchedulable: account.schedulable,
    });
    return { ok: true, accountIds: [context.accountId], disabledCount: context.mode === "live" && account.schedulable ? 1 : 0, mode: context.mode, valuesRedacted: true };
  }

  async restoreExternalCutoff(accountIds: number[], context: { operationId: string; durationSeconds: number; mode: "live" | "dryrun"; requestId?: string; matchedKeyword?: string; restoreReason?: string }): Promise<Record<string, unknown>> {
    const accountId = accountIds[0];
    if (!Number.isSafeInteger(accountId) || accountId < 1) throw new Error("外部断流恢复缺少有效账号");
    let restoredCount = 0;
    const cutoffEvent = readApiKeyCutoffEvents(this.apiKeyCutoffLedgerPath(), 500)
      .find((event) => event.action === "cutoff"
        && event.trigger === "external-error"
        && event.operationId === context.operationId
        && event.accountIds?.includes(accountId));
    const ownedSchedulableState = cutoffEvent?.beforeSchedulable === true;
    if (context.mode === "live") {
      const account = await this.accountQuery(accountId);
      if (ownedSchedulableState && !(await this.margin?.heldAccounts())?.has(accountId) && account?.platform.toLowerCase() === "openai" && account.type.toLowerCase() === "apikey" && account.status === "active" && !account.schedulable) {
        if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
        await this.runtime.setSchedulable(accountId, true, this.config.operations.upstreamManagement.mutationTimeoutMs);
        restoredCount = 1;
      }
    }
    recordApiKeyCutoffEvent(this.apiKeyCutoffLedgerPath(), {
      id: `${context.operationId}:restore`, operationId: context.operationId, occurredAt: new Date().toISOString(), action: "restore",
      beforeCount: context.mode === "live" ? 0 : 1, afterCount: context.mode === "live" ? restoredCount : 1,
      trigger: "external-error", durationSeconds: context.durationSeconds, mode: context.mode, accountIds: [accountId],
      requestId: context.requestId, matchedKeyword: context.matchedKeyword, restoreReason: context.restoreReason, reason: "外部断流补偿冷却", result: "success",
      beforeSchedulable: ownedSchedulableState,
    });
    return { ok: true, accountIds: [accountId], restoredCount, mode: context.mode, valuesRedacted: true };
  }

  async restoreApiKeyCutoff(accountIds: number[], context: { operationId: string; durationSeconds: number; trigger?: ApiKeyCutoffTrigger; restoreReason?: string }): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    const requested = [...new Set(accountIds)].filter(positiveInteger).sort((left, right) => left - right);
    if (requested.length === 0) {
      recordApiKeyCutoffEvent(this.apiKeyCutoffLedgerPath(), {
        id: `${context.operationId}:restore`, operationId: context.operationId,
        occurredAt: new Date().toISOString(), action: "restore",
        beforeCount: 0, afterCount: 0, trigger: context.trigger ?? "manual",
        durationSeconds: context.durationSeconds, restoreReason: context.restoreReason,
        result: "success",
      });
      return { ok: true, accountIds: [], restoredCount: 0, skippedCount: 0, valuesRedacted: true };
    }
    const query = await this.reads.query<Row>({
      key: `oauth-api-key-cutoff-restore-targets:${requested.join(",")}`,
      kind: "oauth-api-key-cutoff-restore-targets",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: "SELECT id FROM accounts WHERE deleted_at IS NULL AND id = ANY(string_to_array($1::text, $2::text)::bigint[]) AND LOWER(platform) = 'openai' AND LOWER(type) = 'apikey' AND COALESCE(schedulable, false) = false",
      parameters: [requested.join(","), ","],
    });
    const held = await this.margin?.heldAccounts();
    const targets = query.rows.map((row) => positiveInteger(row.id)).filter((id): id is number => id !== null && !held?.has(id));
    if (targets.length) await this.runtime.setSchedulableAccounts(targets, true, this.config.operations.upstreamManagement.mutationTimeoutMs);
    recordApiKeyCutoffEvent(this.apiKeyCutoffLedgerPath(), {
      id: `${context.operationId}:restore`, operationId: context.operationId,
      occurredAt: new Date().toISOString(), action: "restore",
      beforeCount: 0, afterCount: targets.length,
      trigger: context.trigger ?? "manual", durationSeconds: context.durationSeconds,
      restoreReason: context.restoreReason, result: "success",
    });
    return { ok: true, accountIds: targets, restoredCount: targets.length, skippedCount: requested.length - targets.length, valuesRedacted: true };
  }

  async workflowStatus(id: string): Promise<Record<string, unknown>> {
    if (!this.temporal) throw new UpstreamManagementError("Temporal worker 当前不可用", 503, { operation: "status" });
    return await this.temporal.status(id);
  }

  private async recoveryAccounts(ids: number[], verify = false): Promise<UpstreamAccount[]> {
    const query = await this.reads.query<Row>({
      key: `upstream-recovery-accounts:${ids.join(",")}`, kind: "upstream-recovery-accounts",
      priority: "manual", cacheMode: "bypass-cache",
      sql: `${accountSelect}
        WHERE a.deleted_at IS NULL AND LOWER(a.type) = 'apikey'
          AND a.id = ANY(string_to_array($1::text, ',')::bigint[])
        GROUP BY a.id ORDER BY a.id`,
      parameters: [ids.join(",")],
    });
    const entries = this.readLedger();
    const totals = rechargeTotalsByAccount(entries);
    const accounts = query.rows.map(row => rowToAccount(row, totals, entries));
    const found = new Set(accounts.filter(a => a.type.toLowerCase() === "apikey").map(a => a.id));
    const missing = ids.filter(id => !found.has(id));
    if (missing.length || accounts.length !== ids.length) throw new UpstreamManagementError(
      `上游恢复目标与 API-key 账号不一致，缺少 ${missing.join(",") || "唯一账号"}`, 502, { operation: "recovery" });
    if (verify) {
      const mismatch = accounts.filter(account => account.status !== "active" || !account.schedulable);
      if (mismatch.length) throw new UpstreamManagementError(
        `上游恢复回读不一致，账号 ${mismatch.map(account => account.id).join(",")}`, 502, { operation: "recovery", partial: true });
    }
    return accounts;
  }

  private async accountQuery(id: number): Promise<UpstreamAccount | null> {
    const query = await this.reads.query<Row>({
      key: `upstream-account:${id}`,
      kind: "upstream-account",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `${accountSelect}
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND a.id = $1::bigint
        GROUP BY a.id
        LIMIT 1`,
      parameters: [id],
    });
    const row = query.rows[0];
    if (!row) return null;
    const entries = this.readLedger();
    return rowToAccount(row, rechargeTotalsByAccount(entries), entries);
  }

  private async accountQueryByIdentity(name: string, baseUrl: string): Promise<UpstreamAccount | null> {
    const suffix = parseUpstreamName(name, baseUrl)?.suffix ?? "";
    const query = await this.reads.query<Row>({
      key: `upstream-account-identity:${name}:${baseUrl}`,
      kind: "upstream-account-identity",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `${accountSelect}
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND (
            a.name = $1::text
            OR ($3::text <> '' AND a.name LIKE RTRIM($2::text, '/') || ' ' || $3::text || ' %')
          )
          AND RTRIM(COALESCE(a.credentials->>'base_url', ''), '/') = RTRIM($2::text, '/')
        GROUP BY a.id
        ORDER BY a.id DESC
        LIMIT 1`,
      parameters: [name, baseUrl, suffix],
    });
    const row = query.rows[0];
    if (!row) return null;
    const entries = this.readLedger();
    return rowToAccount(row, rechargeTotalsByAccount(entries), entries);
  }

  private async walletAccounts(baseUrl: string): Promise<UpstreamAccount[]> {
    const query = await this.reads.query<Row>({
      key: `upstream-wallet-accounts:${normalizeUpstreamWallet(baseUrl)}`,
      kind: "upstream-wallet-accounts",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `${accountSelect}
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND regexp_replace(RTRIM(a.credentials->>'base_url', '/'), '/v1$', '') = $1::text
        GROUP BY a.id
        ORDER BY a.id`,
      parameters: [normalizeUpstreamWallet(baseUrl)],
    });
    const wallet = normalizeUpstreamWallet(baseUrl);
    const entries = this.readLedger();
    const totals = rechargeTotalsByAccount(entries);
    return query.rows
      .map((row) => rowToAccount(row, totals, entries))
      .filter((candidate) => normalizeUpstreamWallet(candidate.baseUrl) === wallet);
  }

  private async resolveCreatedAccount(
    accountId: number | null,
    name: string,
    baseUrl: string,
  ): Promise<UpstreamAccount | null> {
    const direct = accountId === null ? null : await this.accountQuery(accountId);
    if (direct) return direct;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const byIdentity = await this.accountQueryByIdentity(name, baseUrl);
      if (byIdentity) return byIdentity;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return null;
  }

  async list(page: number, search: string | null, requestedPageSize?: number): Promise<Record<string, unknown>> {
    const pageSize = requestedPageSize ?? this.config.operations.upstreamManagement.pageSize;
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new Error("upstream page size must be from 1 to 100");
    const normalizedSearch = searchValue(search);
    const offset = (page - 1) * pageSize;
    const query = await this.reads.query<Row>({
      key: `upstreams:${page}:${pageSize}:${normalizedSearch.toLowerCase()}`,
      kind: "upstreams-page",
      priority: "manual",
      cacheMode: "prefer-cache",
      sql: `${accountSelect}
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND (
            $1::text = ''
            OR a.id::text ILIKE '%' || $1::text || '%'
            OR a.name ILIKE '%' || $1::text || '%'
            OR a.credentials->>'base_url' ILIKE '%' || $1::text || '%'
            OR a.status ILIKE '%' || $1::text || '%'
            OR CASE
              WHEN a.status = 'active' AND COALESCE(a.schedulable, false) THEN '可调度'
              WHEN a.status = 'active' THEN '已停调度'
              ELSE '异常'
            END ILIKE '%' || $1::text || '%'
            OR a.schedulable::text ILIKE '%' || $1::text || '%'
            OR LEFT(a.credentials->>'api_key', 8) ILIKE '%' || $1::text || '%'
          )
        GROUP BY a.id
        ORDER BY a.id DESC
        LIMIT $2::int OFFSET $3::int`,
      parameters: [normalizedSearch, pageSize, offset],
    });
    const total = Number(query.rows[0]?.total_count ?? 0);
    const availableTotal = Number(query.rows[0]?.available_count ?? 0);
    const entries = this.readLedger();
    const totals = rechargeTotalsByAccount(entries);
    const accounts = query.rows.map((row) => ({
      ...rowToAccount(row, totals, entries),
      walletKey: configuredWalletKey(row.base_url, this.config.sub2api.newApiCredentials),
    }));
    return {
      ok: true,
      page,
      pageSize,
      search: normalizedSearch,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      availableTotal,
      rechargeTotalCny: rechargeTotal(entries),
      rechargeCount: entries.length,
      accounts,
      databaseQueries: query.cached ? 0 : 1,
      queueDurationMs: query.queueDurationMs,
      queryDurationMs: query.queryDurationMs,
    };
  }

  async quotaMonitorUsage(
    accountIds: number[],
    rates: Map<number, number | null> | Promise<Map<number, number | null>> = new Map(),
  ): Promise<Record<string, unknown>> {
    const ids = [...new Set(accountIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    // Independent databases. Only the price conversion depends on both.
    const [query, providerRateByAccount] = await Promise.all([this.reads.query<Row>({
      key: `upstreams.quota-monitor-usage:${ids.join(",") || "all"}`,
      kind: "upstreams.quota-monitor-usage",
      priority: "manual",
      cacheMode: "prefer-cache",
      // One bounded time scan. A bucket belongs to a single group, regardless
      // of how many other groups the account served during the day.
      sql: `
        WITH selected AS MATERIALIZED (
          SELECT a.id, a.name, a.platform, a.status, COALESCE(a.schedulable, false) AS schedulable,
            a.temp_unschedulable_until, a.rate_limit_reset_at, a.overload_until, a.expires_at,
            a.auto_pause_on_expired, RTRIM(COALESCE(a.credentials->>'base_url',''),'/') AS base_url
          FROM accounts a
          WHERE a.deleted_at IS NULL AND LOWER(a.type) = 'apikey'
            AND (${ids.length ? "a.id = ANY(string_to_array($1, ',')::bigint[])" : "TRUE"})
        ), memberships AS (
          SELECT ag.account_id, array_agg(DISTINCT g.name ORDER BY g.name) AS group_names
          FROM account_groups ag JOIN selected s ON ag.account_id=s.id
          JOIN groups g ON g.id=ag.group_id AND g.deleted_at IS NULL AND g.name IS NOT NULL
          GROUP BY ag.account_id
        ), buckets AS (
          SELECT u.account_id, g.name AS group_name,
            to_timestamp(floor(extract(epoch FROM u.created_at) / 300) * 300) AS bucket_at,
            SUM(u.actual_cost / NULLIF(u.rate_multiplier, 0))::numeric AS actual_div_sale_usd,
            COUNT(*) FILTER (WHERE u.actual_cost > 0 AND (u.rate_multiplier IS NULL OR u.rate_multiplier <= 0))::int AS sale_rate_missing_count,
            COUNT(*)::int AS request_count
          FROM usage_logs u JOIN selected s ON s.id=u.account_id LEFT JOIN groups g ON g.id=u.group_id
          WHERE u.created_at >= now() - INTERVAL '24 hours'
            AND LOWER(CONCAT_WS(' ', u.requested_model, u.model, u.upstream_model)) NOT LIKE '%luna%'
          GROUP BY 1, 2, 3
        ), grouped AS (
          SELECT account_id, group_name, SUM(actual_div_sale_usd) AS actual_div_sale_usd,
            SUM(sale_rate_missing_count)::int AS sale_rate_missing_count, SUM(request_count)::int AS request_count,
            json_agg(json_build_object('sampledAt', bucket_at, 'groupName', COALESCE(group_name,''),
              'apiAmountUsd', actual_div_sale_usd, 'requestCount', request_count) ORDER BY bucket_at) AS usage_buckets
          FROM buckets GROUP BY account_id, group_name
        )
        SELECT a.id AS account_id, a.name, a.platform, a.base_url, m.group_names,
          a.status, a.schedulable, a.temp_unschedulable_until, a.rate_limit_reset_at, a.overload_until,
          a.expires_at, a.auto_pause_on_expired, g.group_name, g.actual_div_sale_usd,
          g.sale_rate_missing_count, g.usage_buckets, g.request_count
        FROM selected a LEFT JOIN grouped g ON g.account_id=a.id
        LEFT JOIN memberships m ON m.account_id=a.id
        ORDER BY a.id, g.group_name`,
      parameters: ids.length ? [ids.join(",")] : [],
    }), rates]);
    type UsageRow = {
      accountId: number;
      status: string;
      schedulable: boolean;
      tempUnschedulableUntil: string | null;
      rateLimitResetAt: string | null;
      overloadUntil: string | null;
      expiresAt: string | null;
      autoPauseOnExpired: boolean;
      groupName: string;
      apiAmountUsd: number | null;
      actualDivSaleUsd: number;
      saleRateMissingCount: number;
      usageBuckets: Row[];
      requestCount: number;
    };
    const directory = new Map<number, Row>();
    const rows: UsageRow[] = query.rows.map((row) => {
      const accountId = Number(row.account_id);
      const baseUrl = String(row.base_url ?? "");
      if (!ids.length && baseUrl && !directory.has(accountId)) {
        directory.set(accountId, { id: accountId, name: String(row.name ?? ""), baseUrl,
          walletKey: configuredWalletKey(baseUrl, this.config.sub2api.newApiCredentials),
          platform: String(row.platform ?? ""), groupNames: arrayStrings(row.group_names) });
      }
      const buckets = typeof row.usage_buckets === "string" ? JSON.parse(row.usage_buckets) : row.usage_buckets ?? [];
      if (!Array.isArray(buckets)) throw new Error(`账号 #${accountId} 用量时间分桶格式错误`);
      return { accountId, status: String(row.status ?? ""), schedulable: row.schedulable === true,
        tempUnschedulableUntil: row.temp_unschedulable_until == null ? null : String(row.temp_unschedulable_until),
        rateLimitResetAt: row.rate_limit_reset_at == null ? null : String(row.rate_limit_reset_at),
        overloadUntil: row.overload_until == null ? null : String(row.overload_until),
        expiresAt: row.expires_at == null ? null : String(row.expires_at), autoPauseOnExpired: row.auto_pause_on_expired === true,
        groupName: String(row.group_name || ""), apiAmountUsd: null, actualDivSaleUsd: Number(row.actual_div_sale_usd ?? 0),
        saleRateMissingCount: Number(row.sale_rate_missing_count ?? 0), usageBuckets: buckets,
        requestCount: Number(row.request_count ?? 0) };
    });
    // Sub2API actual_cost 可能已包含下游售卖倍率；用实时有效倍率折回供应商实际成本。
    // 一个账号可能按组聚合成多行，只把账号级实际成本落到一个业务组，避免重复计入。
    const byAccount = new Map<number, typeof rows>();
    for (const row of rows) {
      const group = byAccount.get(row.accountId);
      if (group) group.push(row);
      else byAccount.set(row.accountId, [row]);
    }
    for (const [accountId, accountRows] of byAccount) {
      const rate = providerRateByAccount.get(accountId);
      const missingSaleRate = accountRows.some((row) => Number(row.saleRateMissingCount || 0) > 0);
      const deRatedActual = Number(accountRows.reduce((sum, row) => sum + Number(row.actualDivSaleUsd || 0), 0));
      const actual = missingSaleRate ? null : providerActualCostUsd(deRatedActual, rate);
      const target = accountRows.find((row) => row.groupName && !row.groupName.startsWith('api2business-probe-') && row.groupName !== '自用') ?? accountRows[0];
      if (actual === null) {
        for (const row of accountRows) { row.apiAmountUsd = null; row.usageBuckets = []; }
        continue;
      }
      // Recover the original account-wide chronology before attaching it once.
      const sourceBuckets = accountRows.flatMap(row => row.usageBuckets)
        .sort((a, b) => String(a.sampledAt).localeCompare(String(b.sampledAt)));
      const usageBuckets = sourceBuckets.map((bucket) => ({
        sampledAt: String(bucket.sampledAt ?? ''), groupName: String(bucket.groupName ?? ''),
        apiAmountUsd: providerActualCostUsd(Number(bucket.apiAmountUsd), rate), requestCount: Number(bucket.requestCount ?? 0),
      })).filter((bucket): bucket is { sampledAt: string; groupName: string; apiAmountUsd: number; requestCount: number } => bucket.apiAmountUsd !== null && bucket.sampledAt !== "");
      for (const row of accountRows) { row.apiAmountUsd = row === target ? actual : null; row.usageBuckets = row === target ? usageBuckets : []; }
    }
    return { ok: true, windowHours: 24, rows, ...(!ids.length ? { accounts: [...directory.values()].reverse() } : {}), databaseQueries: query.cached ? 0 : 1, queueDurationMs: query.queueDurationMs, queryDurationMs: query.queryDurationMs };
  }

  private async usageTargets(accountIds: number[], history = false) {
    const settings = this.config.operations.upstreamManagement;
    const query = await this.reads.query<Row>({
      key: `upstream-usage-targets:${history ? "daily:" : ""}${accountIds.length ? accountIds.join(",") : "all"}`,
      kind: "upstream-usage-targets",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `WITH usage_totals AS (
        -- 先按账号预聚合用量，再左连接账号元数据。此前的 accounts 与
        -- usage_logs 直接连接会迫使规划器对每个账号做全表历史聚合，
        -- 在 157 个账号上耗时 11s 以上并触发 15s 读超时。
        -- actual_cost is the user/API-key charge and includes the
        -- downstream billing multiplier.  It is not the provider's
        -- standard API-USD output used as the denominator for CNY/API-USD
        -- procurement cost.  Keep this query on the canonical standard
        -- amount so the quota sampler does not mix customer billing with
        -- upstream cost.
        SELECT
          usage.account_id,
          COALESCE(SUM(${upstreamCostBasisSql("usage")}), 0)::numeric AS account_api_amount_usd_total
        FROM usage_logs usage
        ${history ? "WHERE false" : ""}
        GROUP BY usage.account_id
      ),
      targets AS (
        SELECT
          a.id,
          a.name,
          RTRIM(COALESCE(a.credentials->>'base_url', ''), '/') AS base_url,
          COALESCE(a.credentials->>'api_key', '') AS api_key,
          a.status,
          COALESCE(a.schedulable, false) AS schedulable,
          COALESCE(usage_totals.account_api_amount_usd_total, 0)::numeric AS account_api_amount_usd_total
        FROM accounts a
        LEFT JOIN usage_totals ON usage_totals.account_id = a.id
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND NULLIF(a.credentials->>'api_key', '') IS NOT NULL
          AND ($1::text = '' OR a.id = ANY(string_to_array($1::text, $2::text)::bigint[]))
      )
      SELECT targets.*,
        SUM(account_api_amount_usd_total) OVER()::numeric AS api_amount_usd_total
      FROM targets
      ORDER BY id`,
      parameters: [accountIds.join(","), ","],
    });
    const prepared = query.rows.map((item): {
      target: UpstreamUsageTarget | null;
      failure: UpstreamUsageResult | null;
    } => {
      const rawBaseUrl = String(item.base_url ?? "");
      const common = {
        id: Number(item.id),
        name: String(item.name ?? ""),
        apiKey: String(item.api_key ?? ""),
        status: String(item.status ?? "unknown"),
        schedulable: item.schedulable === true,
        apiAmountUsdTotal: Number(item.account_api_amount_usd_total ?? 0),
      };
      try {
        const baseUrl = normalizeBaseUrl(rawBaseUrl);
        return {
          target: {
            ...common,
            baseUrl,
            walletKey: configuredWalletKey(baseUrl, this.config.sub2api.newApiCredentials),
          },
          failure: null,
        };
      } catch (error) {
        return {
          target: null,
          failure: failedUpstreamUsageResult({
            ...common,
            baseUrl: rawBaseUrl,
            walletKey: normalizeUpstreamWallet(rawBaseUrl),
          }, settings.usageDays, [error instanceof Error ? error.message : String(error)]),
        };
      }
    });
    const targets = prepared.flatMap((item) => item.target ? [item.target] : []);
    return {query,prepared,targets};
  }

  async providerHistory(accountIds:number[], days:number) {
    if (!accountIds.length) return [];
    const {targets} = await this.usageTargets(accountIds,true);
    const {usageConcurrency,usageTimeoutMs} = this.config.operations.upstreamManagement;
    const pending = targets.values();
    const results = new Map<number,Awaited<ReturnType<typeof queryProviderDays>>>();
    await Promise.all(Array.from({length:Math.min(targets.length,usageConcurrency)}, async () => {
      for (const t of pending) results.set(t.id,await queryProviderDays(t,days,usageTimeoutMs));
    }));
    return accountIds.map(accountId=>results.get(accountId) ?? {accountId,status:null,items:[]});
  }

  async usage(accountIds: number[]): Promise<Record<string, unknown>> {
    const settings = this.config.operations.upstreamManagement;
    const {query,prepared,targets} = await this.usageTargets(accountIds);
    const queried = await queryUpstreamUsageConcurrently(targets, {
      concurrency: settings.usageConcurrency,
      timeoutMs: settings.usageTimeoutMs,
      days: settings.usageDays,
    });
    let queriedIndex = 0;
    const results = prepared.map((item) => item.failure ?? queried[queriedIndex++]!);
    const resolvedAccountIds = new Set(query.rows.map((item) => Number(item.id)));
    return {
      ok: true,
      operation: "usage",
      requestedAccountIds: accountIds,
      unresolvedRequestedAccountIds: accountIds.filter((accountId) => !resolvedAccountIds.has(accountId)),
      targetCount: query.rows.length,
      succeeded: results.filter((result) => result.ok).length,
      failed: results.filter((result) => !result.ok).length,
      providers: {
        sub2api: results.filter((result) => result.provider === "sub2api").length,
        newApi: results.filter((result) => result.provider === "new-api").length,
        unknown: results.filter((result) => result.provider === "unknown").length,
      },
      databaseQueries: query.cached ? 0 : 1,
      queueDurationMs: query.queueDurationMs,
      queryDurationMs: query.queryDurationMs,
      upstreamConcurrency: settings.usageConcurrency,
      apiAmountUsdTotal: Number(query.rows[0]?.api_amount_usd_total ?? 0),
      quotaWindowCoverage: summarizeQuotaWindowCoverage(results),
      quotaProviderCoverage: summarizeQuotaProviderCoverage(results),
      lowQuotaWarnings: results.flatMap((result) => result.lowQuotaWarnings.map((warning) => ({
        accountId: result.accountId,
        accountName: result.accountName,
        baseUrl: result.baseUrl,
        ...warning,
      }))).slice(0, 50),
      results,
      valuesRedacted: true,
    };
  }

  async synchronizeDetectedRates(results: UpstreamUsageResult[], options: {
    fallbackRateCnyPerApiUsd?: number;
  } = {}): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    const policy = readUpstreamValuationPolicy(this.config.operations.ledgerYamlPath);
    const synchronized: number[] = [];
    const alreadySynchronized: number[] = [];
    const retained: Array<{ accountId: number; reason: string }> = [];
    const failed: Array<{ accountId: number; error: string }> = [];
    const fallbackRate = options.fallbackRateCnyPerApiUsd === undefined
      ? null
      : validateRate(options.fallbackRateCnyPerApiUsd);
    for (const result of results) {
      const accountPlatform = (await this.accountQuery(result.accountId))?.platform;
      const multiplier = Number(result.billingMultiplier.value);
      const parsed = parseUpstreamName(result.accountName, result.baseUrl) ?? parseUpstreamNameTail(result.accountName);
      if (result.billingMultiplier.value == null || !Number.isFinite(multiplier) || multiplier <= 0) {
        if (fallbackRate !== null && parsed) {
          try {
            const name = formatUpstreamName(result.baseUrl, parsed.suffix, fallbackRate);
            await this.runtime.configureApiKeyAccounts([result.accountId], { name },
              this.config.operations.upstreamManagement.mutationTimeoutMs, accountPlatform);
            const readback = await this.accountQuery(result.accountId);
            if (!readback || readback.name !== name || readback.rateCnyPerApiUsd === null
              || Math.abs(readback.rateCnyPerApiUsd - fallbackRate) > 0.0000005) {
              throw new Error("探测失败回退费率写入后排队回读不一致");
            }
            result.billingMultiplier.synchronizedRateCnyPerApiUsd = fallbackRate;
            result.billingMultiplier.syncStatus = "synchronized";
            result.billingMultiplier.syncMessage = `未取得有效正倍率，已回退为 ${formatRate(fallbackRate)} 元/刀`;
            synchronized.push(result.accountId);
            continue;
          } catch (error) {
            failed.push({ accountId: result.accountId, error: safeMessage(error instanceof Error ? error.message : String(error)) });
          }
        }
        result.billingMultiplier.syncStatus = "retained-manual";
        result.billingMultiplier.syncMessage = fallbackRate === null
          ? "未取得有效正倍率，保留手工费率"
          : "未取得有效正倍率，回退费率写入失败，保留当前费率";
        retained.push({ accountId: result.accountId, reason: "invalid-or-missing-multiplier" });
        continue;
      }
      if (!parsed) {
        result.billingMultiplier.syncStatus = "retained-manual";
        result.billingMultiplier.syncMessage = "账号名称缺少可保留的后缀，未自动改名";
        retained.push({ accountId: result.accountId, reason: "unparseable-account-suffix" });
        continue;
      }
      const wallet = normalizeUpstreamWallet(result.walletKey ?? result.baseUrl);
      const walletRate = upstreamBalanceRateByWallet(wallet, policy.defaultCnyPerApiUsd, policy.walletCnyPerApiUsd);
      const detectedRate = Number(formatRate(multiplier * walletRate));
      result.billingMultiplier.previousManualRateCnyPerApiUsd = parsed.rateCnyPerApiUsd;
      result.billingMultiplier.synchronizedRateCnyPerApiUsd = detectedRate;
      if (Math.abs(parsed.rateCnyPerApiUsd - detectedRate) <= 0.0000005) {
        result.billingMultiplier.syncStatus = "already-synchronized";
        result.billingMultiplier.syncMessage = "手工费率已与探测成本一致";
        alreadySynchronized.push(result.accountId);
        continue;
      }
      try {
        const name = formatUpstreamName(result.baseUrl, parsed.suffix, detectedRate);
        await this.runtime.configureApiKeyAccounts([result.accountId], { name },
          this.config.operations.upstreamManagement.mutationTimeoutMs, accountPlatform);
        const readback = await this.accountQuery(result.accountId);
        if (!readback || readback.name !== name || readback.rateCnyPerApiUsd === null
          || Math.abs(readback.rateCnyPerApiUsd - detectedRate) > 0.0000005) {
          throw new Error("探测费率写入后排队回读不一致");
        }
        result.billingMultiplier.syncStatus = "synchronized";
        result.billingMultiplier.syncMessage = `已从 ${formatRate(parsed.rateCnyPerApiUsd)} 同步为 ${formatRate(detectedRate)} 元/刀`;
        synchronized.push(result.accountId);
      } catch (error) {
        const message = safeMessage(error instanceof Error ? error.message : String(error));
        result.billingMultiplier.syncStatus = "failed";
        result.billingMultiplier.syncMessage = message;
        failed.push({ accountId: result.accountId, error: message });
      }
    }
    return {
      attempted: results.length,
      synchronizedCount: synchronized.length,
      alreadySynchronizedCount: alreadySynchronized.length,
      retainedCount: retained.length,
      failedCount: failed.length,
      synchronized,
      alreadySynchronized,
      retained,
      failed,
      valuesRedacted: true,
    };
  }

  async applyTemplate(accountIds: number[]): Promise<Record<string, unknown>> {
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    const query = await this.reads.query<Row>({
      key: `upstream-template-targets:${accountIds.length ? accountIds.join(",") : "all"}`,
      kind: "upstream-template-targets",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `SELECT a.id, a.platform, a.credentials->>'base_url' AS base_url
        FROM accounts a
        WHERE a.deleted_at IS NULL
          AND LOWER(a.type) = 'apikey'
          AND LOWER(a.platform) IN ('openai', 'anthropic', 'grok', 'deepseek', 'opencode_go', 'command_code', 'gemini')
          AND NULLIF(a.credentials->>'base_url', '') IS NOT NULL
          AND ($1::text = '' OR a.id = ANY(string_to_array($1::text, $2::text)::bigint[]))
        ORDER BY a.id`,
      parameters: [accountIds.join(","), ","],
    });
    const skipped: Array<{ accountId: number; platform: string; reason: string }> = [];
    const ids: number[] = [];
    const failed: Array<{ accountId: number; error: string }> = [];
    const templateGroups = new Map<string, {
      platform: string;
      policy: ReturnType<typeof apiKeyTemplatePolicy>;
      accountIds: number[];
    }>();
    for (const row of query.rows) {
      const accountId = Number(row.id);
      const platform = String(row.platform ?? "").toLowerCase();
      if (positiveInteger(accountId) === null) continue;
      const rules = rulesForFailoverPlatform(this.config.operations.upstreamManagement.failoverRulesByPlatform, platform);
      if (rules.length === 0) {
        skipped.push({ accountId, platform, reason: "platform-has-no-failover-template" });
        continue;
      }
      ids.push(accountId);
      const policy = apiKeyTemplatePolicy(
        this.config.operations.upstreamManagement.convertedApiKeyPolicy,
        platform,
        row.base_url,
        rules,
      );
      const groupKey = `${platform}:${policy.converted ? "converted" : "platform"}`;
      const group = templateGroups.get(groupKey) ?? { platform, policy, accountIds: [] };
      group.accountIds.push(accountId);
      templateGroups.set(groupKey, group);
    }
    const applied = ids;
    for (const { platform, policy, accountIds: platformAccountIds } of templateGroups.values()) {
      try {
        await this.runtime.applyApiKeyFailoverTemplates(
          platformAccountIds,
          this.config.operations.upstreamManagement.mutationTimeoutMs,
          platform,
          policy,
        );
      } catch (error) {
        failed.push(...platformAccountIds.map((accountId) => ({ accountId, error: safeMessage(error instanceof Error ? error.message : String(error)) })));
      }
    }
    const verify = applied.length ? await this.reads.query<Row>({
      key: `upstream-template-verify:${applied.join(",")}`,
      kind: "upstream-template-verify",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `SELECT id,
          COALESCE((credentials->>'pool_mode')::boolean, false) AS pool_mode,
          COALESCE((credentials->>'temp_unschedulable_enabled')::boolean, false) AS temp_enabled,
          COALESCE(credentials->'temp_unschedulable_rules', '[]'::jsonb) AS temp_rules
        FROM accounts
        WHERE deleted_at IS NULL
          AND id = ANY(string_to_array($1::text, $2::text)::bigint[])
        ORDER BY id`,
      parameters: [applied.join(","), ","],
    }) : null;
    const expectedRulesByPlatform = this.config.operations.upstreamManagement.failoverRulesByPlatform;
    const verified: number[] = [];
    const misaligned: Array<{
      accountId: number;
      reason: string;
      converted?: boolean;
      poolMode?: unknown;
      tempEnabled?: unknown;
      ruleCount?: number;
      rulesAligned?: boolean;
    }> = [];
    for (const row of verify?.rows ?? []) {
      const accountId = Number(row.id);
      const target = query.rows.find((candidate) => Number(candidate.id) === accountId);
      const platform = String(target?.platform ?? "").toLowerCase();
      const expectedRules = rulesForFailoverPlatform(expectedRulesByPlatform, platform);
      const policy = apiKeyTemplatePolicy(
        this.config.operations.upstreamManagement.convertedApiKeyPolicy,
        platform,
        target?.base_url,
        expectedRules,
      );
      const comparison = compareTemplateRules(row.temp_rules,policy.rules);
      if (!comparison.ok) {
        misaligned.push({accountId,converted:policy.converted,reason:comparison.reason,rulesAligned:false});
        continue;
      }
      const rulesAligned = comparison.aligned;
      const poolAligned = policy.poolMode === undefined || row.pool_mode === policy.poolMode;
      const tempAligned = row.temp_enabled === policy.tempUnschedulableEnabled;
      if (poolAligned && tempAligned && rulesAligned) verified.push(accountId);
      else misaligned.push({
        accountId,
        reason: "runtime-template-readback-mismatch",
        converted: policy.converted,
        poolMode: row.pool_mode,
        tempEnabled: row.temp_enabled,
        ruleCount: comparison.declared.length,
        rulesAligned,
      });
    }
    for (const accountId of applied) {
      if (!verified.includes(accountId) && !misaligned.some((item) => item.accountId === accountId)) {
        misaligned.push({ accountId, reason: "runtime-account-missing-from-readback" });
      }
    }
    return {
      ok: failed.length === 0 && misaligned.length === 0,
      operation: "template",
      requestedAccountIds: accountIds,
      targetCount: ids.length,
      skippedCount: skipped.length,
      appliedCount: applied.length,
      failedCount: failed.length,
      verifiedCount: verified.length,
      misalignedCount: misaligned.length,
      applied,
      skipped,
      failed,
      verified,
      misaligned,
      databaseQueries: (query.cached ? 0 : 1) + (verify?.cached ? 0 : verify ? 1 : 0),
      queueDurationMs: query.queueDurationMs + (verify?.queueDurationMs ?? 0),
      queryDurationMs: query.queryDurationMs + (verify?.queryDurationMs ?? 0),
      valuesRedacted: true,
    };
  }

  async ensureProbeIsolation(accountIds: number[]): Promise<Record<string, unknown>> {
    if (!this.probeIsolation) throw new Error("Api2Business 上游探活隔离服务不可用");
    const requested = [...new Set(accountIds.map(Number))].sort((left, right) => left - right);
    if (requested.length === 0 || requested.some((accountId) => !positiveInteger(accountId))) {
      throw new Error("上游隔离需要至少一个有效账号 ID");
    }
    const query = await this.reads.query<Row>({
      key: `upstream-isolation-targets:${requested.join(",")}`,
      kind: "upstream-isolation-targets",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `SELECT id
        FROM accounts
        WHERE deleted_at IS NULL
          AND LOWER(type) = 'apikey'
          AND id = ANY(string_to_array($1::text, $2::text)::bigint[])
        ORDER BY id`,
      parameters: [requested.join(","), ","],
    });
    const targets = query.rows.map((item) => Number(item.id)).filter(positiveInteger);
    const completed: Array<{ accountId: number; groupId: number; keyCreated: boolean }> = [];
    const failed: Array<{ accountId: number; error: string }> = requested
      .filter((accountId) => !targets.includes(accountId))
      .map((accountId) => ({ accountId, error: "账号不存在或不是 API-key 上游" }));
    for (const accountId of targets) {
      try {
        const binding = await this.probeIsolation.ensure(accountId);
        completed.push({ accountId, groupId: binding.groupId, keyCreated: binding.keyCreated });
      } catch (error) {
        failed.push({ accountId, error: safeMessage(error instanceof Error ? error.message : String(error)) });
      }
    }
    return {
      ok: failed.length === 0,
      operation: "probe-isolation",
      requestedAccountIds: requested,
      targetCount: targets.length,
      completedCount: completed.length,
      failedCount: failed.length,
      completed,
      failed,
      databaseQueries: query.cached ? 0 : 1,
      queueDurationMs: query.queueDurationMs,
      queryDurationMs: query.queryDurationMs,
      valuesRedacted: true,
    };
  }

  async create(input: {
    baseUrl: string;
    apiKey: string;
    suffix: string;
    rateCnyPerApiUsd: unknown;
    rateWasSpecified: boolean;
    rechargeCny?: unknown;
    priority?: unknown;
    capacity?: unknown;
    groupIds?: unknown;
    operationId?: string | null;
    description?: string;
    platform: "openai" | "grok" | "anthropic" | "deepseek" | "gemini";
    poolMode: boolean;
  }): Promise<Record<string, unknown>> {
    const baseUrl = normalizeBaseUrl(input.baseUrl);
    const suffix = validateSuffix(input.suffix);
    const rate = validateRate(input.rateCnyPerApiUsd);
    if (!/^sk-[A-Za-z0-9_=+/.-]{16,}$/u.test(input.apiKey.trim())) throw new Error("API key 格式无效");
    const recharge = input.rechargeCny === undefined || input.rechargeCny === null || input.rechargeCny === ""
      ? null : validateRecharge(input.rechargeCny);
    const name = formatUpstreamName(baseUrl, suffix, rate);
    const settings = this.config.operations.upstreamManagement;
    const requestedPriority = input.priority === undefined || input.priority === null || input.priority === ""
      ? settings.priority : validatePriority(input.priority);
    const capacity = input.capacity === undefined || input.capacity === null || input.capacity === ""
      ? settings.capacity : validateCapacity(input.capacity);
    const groupIds = input.groupIds === undefined || input.groupIds === null
      ? [...settings.groupIds] : validateGroupIds(input.groupIds);
    const target = this.config.monitor.target;
    let createResult: Row | null = null;
    let createError: unknown = null;
    let account = await this.accountQueryByIdentity(name, baseUrl);
    let recovered = account !== null;
    const newPriority = candyEntryPriority(this.config, input.platform, groupIds);
    // Retrying creation after the account has earned a rank must not reset that rank.
    const creationPriority = (existing: UpstreamAccount | null) => {
      if (!existing) return newPriority ?? requestedPriority;
      if (newPriority === undefined) return requestedPriority;
      return enteringCandyPool(this.config, existing, groupIds) ?? existing.priority ?? requestedPriority;
    };
    let priority = creationPriority(account);
    if (account && recharge === null) {
      const existingProbe = this.probeIsolation?.get(account.id) ?? null;
      const expectedGroups = [...new Set([
        ...groupIds,
        ...(existingProbe ? [existingProbe.groupId] : []),
      ])].sort((left, right) => left - right);
      const actualGroups = [...account.groupIds].sort((left, right) => left - right);
      if (input.rateWasSpecified && account.priority === priority && account.capacity === capacity
        && (account.proxyId ?? 0) === settings.proxyId
        && JSON.stringify(actualGroups) === JSON.stringify(expectedGroups)) {
        return {
          ok: true,
          operation: "create-recovered",
          recovered: true,
          account,
          idempotentFastPath: true,
          skipDetection: true,
          accounting: null,
          warnings: [],
        };
      }
    }
    if (!account) {
      if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
      try {
        const result = await this.runtime.createApiKeyAccount({
          name, platform: input.platform, type: "apikey",
          credentials: { base_url: baseUrl, api_key: input.apiKey.trim() },
          extra: input.platform === "openai" ? { openai_responses_mode: "force_responses" } : {},
          priority, concurrency: capacity, proxy_id: settings.proxyId,
          group_ids: groupIds, auto_pause_on_expired: true, schedulable: true,
        }, operationId(input.operationId, `upstream-create-${name.replace(/[^A-Za-z0-9]+/gu, "-").slice(0, 48)}`), settings.mutationTimeoutMs);
        createResult = result;
      } catch (error) {
        if (isAlreadyExistsError(error)) recovered = true;
        else createError = error;
      }
    }
    const accountId = findAccountId(createResult) ?? account?.id ?? null;
    account = await this.resolveCreatedAccount(accountId, name, baseUrl);
    if (!account) {
      if (createError !== null) throw createError;
      throw new UpstreamManagementError(
        recovered || createResult !== null
          ? "runtime 已创建或已存在账号，但排队回读未找到稳定账号 ID；请勿重复创建，稍后从上游列表重试"
          : "runtime 创建失败且排队回读未找到同名账号",
        502,
        { operation: "create", partial: recovered || createResult !== null },
      );
    }
    if (createError !== null) recovered = true;
    const resolvedAccountId = account.id;
    const resolvedAccount = account;
    if (recovered) priority = creationPriority(resolvedAccount);
    // 保留稳定 ID；worker 在同一作业中初始化并核验，不把创建成功当成配置齐全。
    const warnings: string[] = [];
    const postProcess = async () => {
      try {
        const probeBinding = this.probeIsolation?.get(resolvedAccountId) ?? null;
        const effectiveGroupIds = [...new Set([
          ...groupIds,
          ...(probeBinding ? [probeBinding.groupId] : []),
        ])];
        const desiredGroupIds = [...effectiveGroupIds].sort((left, right) => left - right);
        const actualGroupIds = [...resolvedAccount.groupIds].sort((left, right) => left - right);
        if (!this.runtime) throw new Error("Sub2API runtime mutation service 不可用");
        const needsRuntimeSettings = resolvedAccount.priority !== priority || resolvedAccount.capacity !== capacity
          || (resolvedAccount.proxyId ?? 0) !== settings.proxyId || JSON.stringify(actualGroupIds) !== JSON.stringify(desiredGroupIds);
        const templateRules = rulesForFailoverPlatform(
          this.config.operations.upstreamManagement.failoverRulesByPlatform,
          input.platform,
        );
        const templatePolicy = apiKeyTemplatePolicy(
          this.config.operations.upstreamManagement.convertedApiKeyPolicy,
          input.platform,
          baseUrl,
          templateRules,
        );
        await this.runtime.configureApiKeyAccounts(
          [resolvedAccountId],
          {
            ...(needsRuntimeSettings ? { priority, concurrency: capacity, group_ids: effectiveGroupIds, proxy_id: settings.proxyId } : {}),
            credentials: templatePolicy.converted ? {
              ...(templatePolicy.poolMode === undefined ? {} : { pool_mode: templatePolicy.poolMode }),
              temp_unschedulable_enabled: templatePolicy.tempUnschedulableEnabled,
              temp_unschedulable_rules: templatePolicy.rules,
            } : {
              pool_mode: input.poolMode,
              ...(templateRules.length > 0 ? {
                temp_unschedulable_enabled: true,
                temp_unschedulable_rules: templateRules,
              } : {
                temp_unschedulable_enabled: false,
                temp_unschedulable_rules: [],
              }),
            },
          },
          settings.mutationTimeoutMs,
          input.platform,
        );
      } catch (error) {
        warnings.push(`账号已创建，运行设置未完成：${safeMessage(error instanceof Error ? error.message : String(error))}`);
      }
    };
    await postProcess();
    if (newPriority !== undefined && (!recovered || enteringCandyPool(this.config, account, groupIds) !== undefined)) {
      try {
        if (!this.runtime) throw new Error("Sub2API runtime mutation service 不可用");
        await verifyEntryPriority(this.runtime, [resolvedAccountId], priority, settings.mutationTimeoutMs);
        account = { ...account, priority };
      } catch (error) {
        warnings.push(`账号 ${resolvedAccountId} 已创建，初始优先级未核实：${safeMessage(error instanceof Error ? error.message : String(error))}`);
      }
    }
    let accounting: Record<string, unknown> | null = null;
    if (recharge !== null) {
      try {
        accounting = await this.recordRecharge({
          operationId: operationId(input.operationId, `upstream-create-${resolvedAccountId}`),
          account,
          amountCny: recharge,
          description: input.description,
        });
      } catch (error) {
        throw new UpstreamManagementError(
          `账号已创建，但人民币充值记账失败：${error instanceof Error ? error.message : String(error)}`,
          500,
          { operation: "accounting", partial: true, accountId: resolvedAccountId },
        );
      }
      const refreshed = await this.accountQuery(resolvedAccountId);
      if (!refreshed) throw new UpstreamManagementError("充值记账完成但排队查询未找到账号", 502, {
        operation: "create", partial: true, accountId: resolvedAccountId, accounting,
      });
      account = refreshed;
    }
    return {
      ok: warnings.length === 0,
      operation: recovered ? "create-recovered" : "create",
      recovered,
      account,
      onboarding: { status: "pending" },
      warnings,
      accounting,
    };
  }

  async updateScopeCapacity(scopeName: string, requestedCapacity?: unknown): Promise<Record<string, unknown>> {
    const scope = this.config.operations.upstreamSchedulingV2?.scopes[scopeName];
    if (!scope || scope.enabled !== true) throw new Error(`scheduling scope ${scopeName} is not enabled`);
    const capacity = scope.accountCapacity;
    if (capacity === undefined) throw new Error(`operations.upstreamSchedulingV2.scopes.${scopeName}.accountCapacity is required`);
    if (requestedCapacity !== undefined && validateCapacity(requestedCapacity) !== capacity) {
      throw new Error(`requested capacity must match operations.upstreamSchedulingV2.scopes.${scopeName}.accountCapacity=${capacity}`);
    }
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");

    const query = async (cacheMode: "bypass-cache") => await this.reads.query<{
      id: number;
      name: string;
      platform: string;
      concurrency: number;
      status: string;
      schedulable: boolean;
    }>({
      key: `upstreams.scope-capacity.${scopeName}.${Date.now()}`,
      kind: "upstreams.scope-capacity",
      priority: "manual",
      cacheMode,
      sql: `SELECT a.id, a.name, LOWER(a.platform) AS platform, a.concurrency, a.status,
          COALESCE(a.schedulable, false) AS schedulable
        FROM accounts a
        JOIN account_groups ag ON ag.account_id = a.id
        WHERE ag.group_id = ANY(string_to_array($1::text, ',')::bigint[])
          AND a.deleted_at IS NULL
          AND LOWER(a.platform) = $2::text
        ORDER BY a.id`,
      parameters: [scope.eligibleGroupIds.join(","), scope.platform],
    });

    const before = await query("bypass-cache");
    if (before.rows.length === 0) {
      throw new Error(`scheduling scope ${scopeName} has no accounts in groups ${scope.eligibleGroupIds.join(",")}`);
    }
    const accountIds = before.rows.map((row) => positiveInteger(row.id)).filter((id): id is number => id !== null);
    if (accountIds.length !== before.rows.length || new Set(accountIds).size !== accountIds.length) {
      throw new Error(`scheduling scope ${scopeName} returned invalid or duplicate account IDs`);
    }
    const changedCount = before.rows.filter((row) => Number(row.concurrency) !== capacity).length;
    const mutation = changedCount === 0
      ? null
      : await this.runtime.setAccountConcurrency(
        accountIds,
        capacity,
        this.config.operations.upstreamManagement.mutationTimeoutMs,
      );

    const after = mutation === null ? before : await query("bypass-cache");
    const afterIds = after.rows.map((row) => positiveInteger(row.id)).filter((id): id is number => id !== null);
    if (afterIds.join(",") !== accountIds.join(",")) {
      throw new Error(`scheduling scope ${scopeName} account membership changed during capacity update`);
    }
    const mismatched = after.rows.filter((row) => Number(row.concurrency) !== capacity);
    if (mismatched.length > 0) {
      throw new Error(`scheduling scope ${scopeName} capacity readback mismatch for accounts ${mismatched.map((row) => row.id).join(",")}`);
    }

    return {
      ok: true,
      action: "upstream-scope-capacity",
      mutation: mutation !== null,
      scope: scopeName,
      platform: scope.platform,
      groupIds: scope.eligibleGroupIds,
      capacity,
      accountCount: accountIds.length,
      changedCount,
      accountIds,
      mutationResult: mutation,
      verifiedCount: after.rows.length,
      valuesPrinted: false,
    };
  }

  async update(id: number, input: {
    baseUrl?: unknown;
    suffix?: unknown;
    rateCnyPerApiUsd?: unknown;
    groupIds?: unknown;
  }): Promise<Record<string, unknown>> {
    const account = await this.accountQuery(id);
    if (!account) throw new UpstreamManagementError("上游账号不存在", 404, { operation: "update", accountId: id });
    if (!this.runtime) throw new Error("Api2Business Sub2API runtime mutation service 不可用");
    const baseUrl = input.baseUrl === undefined ? account.baseUrl : normalizeBaseUrl(String(input.baseUrl));
    let name: string | undefined;
    if (input.suffix !== undefined || input.rateCnyPerApiUsd !== undefined) {
      const suffix = input.suffix === undefined ? account.suffix : validateSuffix(String(input.suffix));
      const rate = input.rateCnyPerApiUsd === undefined ? account.rateCnyPerApiUsd : validateRate(input.rateCnyPerApiUsd);
      if (!suffix || rate === null) throw new Error("当前账号缺少可解析的后缀或费率，请同时填写后缀和费率");
      name = formatUpstreamName(baseUrl, suffix, rate);
    }
    const templateRules = rulesForFailoverPlatform(
      this.config.operations.upstreamManagement.failoverRulesByPlatform,
      account.platform,
    );
    const templatePolicy = apiKeyTemplatePolicy(
      this.config.operations.upstreamManagement.convertedApiKeyPolicy,
      account.platform,
      baseUrl,
      templateRules,
    );
    const groupIds = input.groupIds === undefined ? undefined : validateGroupIds(input.groupIds);
    const initialPriority = groupIds && enteringCandyPool(this.config, account, groupIds);
    await this.runtime.configureApiKeyAccounts([id], {
      ...(name && name !== account.name ? { name } : {}),
      ...(groupIds ? { group_ids: groupIds } : {}),
      ...(initialPriority === undefined ? {} : { priority: initialPriority }),
      credentials: {
        ...(baseUrl !== account.baseUrl ? { base_url: baseUrl } : {}),
        ...(templatePolicy.converted ? {
          ...(templatePolicy.poolMode === undefined ? {} : { pool_mode: templatePolicy.poolMode }),
          temp_unschedulable_enabled: templatePolicy.tempUnschedulableEnabled,
          temp_unschedulable_rules: templatePolicy.rules,
        } : {
          pool_mode: account.poolMode,
          ...(templateRules.length > 0 ? {
            temp_unschedulable_enabled: true,
            temp_unschedulable_rules: templateRules,
          } : {
            temp_unschedulable_enabled: false,
            temp_unschedulable_rules: [],
          }),
        }),
      },
    }, this.config.operations.upstreamManagement.mutationTimeoutMs, account.platform);
    if (initialPriority !== undefined) {
      await verifyEntryPriority(this.runtime, [id], initialPriority, this.config.operations.upstreamManagement.mutationTimeoutMs);
    }
    const updated = await this.accountQuery(id);
    if (!updated) throw new UpstreamManagementError("runtime 改名完成但排队查询未找到账号", 502, { operation: "update", accountId: id });
    return { ok: true, operation: "update", account: updated };
  }

  async recharge(id: number, input: {
    amountCny: unknown;
    operationId?: string | null;
    description?: string;
  }): Promise<Record<string, unknown>> {
    const amountCny = validateRecharge(input.amountCny);
    let account = await this.accountQuery(id);
    if (!account) throw new UpstreamManagementError("上游账号不存在", 404, { operation: "recharge", accountId: id });
    const accounting = await this.recordRecharge({
      operationId: operationId(input.operationId, `upstream-recharge-${id}`),
      account,
      amountCny,
      description: input.description,
    });
    const walletAccounts = await this.walletAccounts(account.baseUrl);
    const inactive = walletAccounts.filter(candidate => candidate.status !== "active" || !candidate.schedulable);
    const held = inactive.length ? await this.margin?.heldAccounts() : undefined;
    const recoveryTargets = inactive.filter(candidate => !held?.has(candidate.id));
    let recovery: Awaited<ReturnType<typeof recoverUpstreams>> = { recoveredAccountIds: [], tailAccountIds: [] };
    let refreshed: UpstreamAccount | null;
    if (recoveryTargets.length && !this.runtime) throw new UpstreamManagementError(
      "充值已记账，但 Api2Business Sub2API runtime mutation service 不可用",
      502,
      { operation: "recovery", partial: true, accountId: id, accounting },
    );
    if (recoveryTargets.length && this.runtime) {
      try {
        recovery = await recoverUpstreams(this.config, this.runtime, recoveryTargets);
        const verified = await this.recoveryAccounts(recovery.recoveredAccountIds, true);
        refreshed = verified.find(candidate => candidate.id === id) ?? await this.accountQuery(id);
      } catch (error) {
        throw new UpstreamManagementError(
          `充值已记账，同源账号恢复失败：${error instanceof Error ? error.message : String(error)}`,
          502, { operation: "recovery", partial: true, accountId: id, accounting });
      }
    } else refreshed = await this.accountQuery(id);
    if (!refreshed) throw new UpstreamManagementError("充值完成但排队查询未找到账号", 502, {
      operation: "recharge", partial: true, accountId: id, accounting,
    });
    account = refreshed;
    return {
      ok: true,
      operation: "recharge",
      account,
      accounting,
      recovered: recovery.recoveredAccountIds.length > 0,
      ...recovery,
      marginHeldAccountIds: inactive.filter(a=>held?.has(a.id)).map(a=>a.id),
      walletAccountIds: walletAccounts.map((candidate) => candidate.id),
    };
  }
}
