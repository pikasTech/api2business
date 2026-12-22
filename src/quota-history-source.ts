import type { AppConfig } from "./config";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { carryForwardQuotaHistory, quotaHistory, quotaSamplesForAccounts, summarizeQuotaSamples } from "./upstream-quota-monitor";
import { normalizeUpstreamWallet } from "./upstream-valuation";
// @ts-expect-error Shared browser/server module is JavaScript by design.
import { quotaMemberships } from "../static/quota-grouping.js";

const displayHours = 8;
const calculationWindowHours = 1;

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

// Only the unfiltered read and immutable inputs are shared. Never cache a scope
// projection under another scope's key or wait for a failed read to expire.
export class QuotaHistorySource {
  private pending = new Map<string, ReturnType<QuotaHistorySource["load"]>>();

  constructor(private config: AppConfig, private store: OperationsStore, private reads: Sub2ApiReadClient) {}

  invalidate() { this.pending.clear(); }

  private async load(excludedWalletKeys: Set<string>, ultraIds: number[]) {
    const historyStarted = performance.now();
    const rows = await this.store.getUpstreamQuotaSamples(displayHours + calculationWindowHours) as Array<Record<string, unknown>>;
    const historyQueryMs = performance.now() - historyStarted;
    const projectionStarted = performance.now();
    // One load can contain hundreds of rows for the same sampling round.
    // Reuse only parsing results, never a balance or an account projection.
    const rounds = new Map<number | string, string>();
    const wallets = new Map<unknown, string>();
    const timestamp = (raw: unknown) => {
      const key = raw instanceof Date ? raw.getTime() : String(raw);
      let value = rounds.get(key);
      if (value === undefined) {
        value = new Date(String(raw)).toISOString();
        rounds.set(key, value);
      }
      return value;
    };
    const walletFor = (key: unknown) => {
      let value = wallets.get(key);
      if (value === undefined) {
        value = normalizeUpstreamWallet(key);
        wallets.set(key, value);
      }
      return value;
    };
    let samples: import("./upstream-quota-monitor").UpstreamQuotaSample[] = rows.map((row) => ({
      sampledAt: timestamp(row.sampled_at), walletKey: walletFor(row.wallet_key), accountId: Number(row.account_id),
      schedulable: row.schedulable === true, status: String(row.status), provider: String(row.provider),
      probeOk: row.probe_ok === true, remainingUsd: row.remaining_usd == null ? null : Number(row.remaining_usd),
      cnyPerUsd: Number(row.cny_per_usd), remainingCny: row.remaining_cny == null ? null : Number(row.remaining_cny),
      sourceQueriedAt: row.source_queried_at == null ? null : String(row.source_queried_at),
      apiAmountUsdTotal: row.api_amount_usd_total == null ? null : Number(row.api_amount_usd_total),
      walletApiAmountUsdTotal: row.wallet_api_amount_usd_total == null ? null : Number(row.wallet_api_amount_usd_total),
      accountCostInputs: Array.isArray(row.account_cost_inputs)
        ? row.account_cost_inputs.map((item) => {
          const input = object(item);
          return {
            accountId: Number(input.accountId),
            apiAmountUsdTotal: Number(input.apiAmountUsdTotal),
            costRateCnyPerApiUsd: input.costRateCnyPerApiUsd == null ? null : Number(input.costRateCnyPerApiUsd),
            source: input.source === "detected" ? "detected" as const : input.source === "manual" ? "manual" as const : null,
          };
        }).filter((item) => Number.isSafeInteger(item.accountId) && item.accountId > 0
          && Number.isFinite(item.apiAmountUsdTotal)
          && (item.costRateCnyPerApiUsd === null
            || (Number.isFinite(item.costRateCnyPerApiUsd) && item.costRateCnyPerApiUsd > 0)))
        : [],
    })).filter((sample) => !excludedWalletKeys.has(sample.walletKey));
    // 剔除必须发生在历史回填之前，避免被过滤钱包参与任何后续曲线、消耗、成本或汇总计算。
    samples = carryForwardQuotaHistory(samples);
    const walletKeys = [...new Set(samples.map((row) => row.walletKey).filter(Boolean))];
    const projectionMs = performance.now() - projectionStarted;
    const groupsStarted = performance.now();
    const groupRows = walletKeys.length === 0 ? { rows: [] as Record<string, unknown>[] } : await this.reads.query<Record<string, unknown>>({
      key: `upstream-quota-history-groups:${walletKeys.join(",")}`,
      kind: "upstream-quota-history-groups",
      priority: "manual",
      cacheMode: "bypass-cache",
      sql: `WITH account_wallets AS (
          SELECT a.id AS account_id, a.platform,
            regexp_replace(RTRIM(COALESCE(a.credentials->>'base_url', ''), '/'), '/v1$', '') AS wallet_key
          FROM accounts a WHERE a.deleted_at IS NULL
        )
        SELECT aw.account_id, aw.wallet_key, aw.platform,
          array_agg(DISTINCT g.name) FILTER (WHERE g.id = ANY(string_to_array($2, ',')::bigint[])) AS ultra_names,
          COALESCE(string_agg(g.name, '||| ' ORDER BY g.name), '') AS group_names
        FROM account_wallets aw
        LEFT JOIN account_groups ag ON ag.account_id = aw.account_id
        LEFT JOIN groups g ON g.id = ag.group_id AND g.deleted_at IS NULL
        WHERE replace(aw.wallet_key, 'https://direct.rapidapi.cc', 'https://rapidapi.cc') = ANY(string_to_array($1, ',')::text[])
        GROUP BY aw.account_id, aw.wallet_key, aw.platform`,
      parameters: [walletKeys.join(","), ultraIds.join(",")],
    });
    const ultraGroupNames = [...new Set(groupRows.rows.flatMap(row =>
      Array.isArray(row.ultra_names) ? row.ultra_names.map(String) : []))];
    const groupsReadMs = performance.now() - groupsStarted;
    type AccountMeta = { accountId: number; walletKey: string; platform: string; names: string[] };
    const accountsByWallet = new Map<string, AccountMeta[]>();
    for (const row of groupRows.rows) {
      const wallet = normalizeUpstreamWallet(row.wallet_key);
      const entries = accountsByWallet.get(wallet) ?? [];
      entries.push({ accountId: Number(row.account_id), walletKey: wallet, platform: String(row.platform ?? ""), names: String(row.group_names ?? "").split("||| ").filter(Boolean) });
      accountsByWallet.set(wallet, entries);
    }
    return { samples, ultraGroupNames, accountsByWallet, timings: { historyQueryMs, projectionMs, groupsReadMs, sampleCount: rows.length } };
  }

  async summary(excludedWalletKeys: string[], accountIds?: number[]) {
    const ultraIds = this.config.operations.upstreamSchedulingV2?.scopes.codex?.ultraFastGroupIds ?? [];
    const key = JSON.stringify([excludedWalletKeys, ultraIds]);
    let shared = this.pending.get(key);
    if (!shared) {
      shared = this.load(new Set(excludedWalletKeys), [...ultraIds]).finally(() => {
        if (this.pending.get(key) === shared) this.pending.delete(key);
      });
      this.pending.set(key, shared);
    }
    const source = await shared;
    const { accountsByWallet, ultraGroupNames } = source;
    const aggregateStarted = performance.now();
    let samples = source.samples;
    if (accountIds) {
      const ids = new Set(accountIds);
      const wallets = [...accountsByWallet].filter(([, entries]) => entries.some((meta) => ids.has(meta.accountId))).map(([wallet]) => wallet);
      samples = quotaSamplesForAccounts(source.samples, accountIds, wallets);
    }
    type HistoryKey = "ultrafast" | "codexMix" | "noDegrade" | "claude" | "claudeKiro" | "grok";
    const groupLabels: Record<string, HistoryKey> = {
      ultrafast: "ultrafast", "codex-mix": "codexMix", "no-degrade": "noDegrade",
      claude: "claude", "claude-kiro": "claudeKiro", grok: "grok",
    };
    const byRound = new Map<string, Record<HistoryKey, number> & { sampledAt: string }>();
    const memberships = new Map<string, Set<HistoryKey>>();
    // Account metadata doesn't change between samples. Resolve a shared wallet's
    // memberships once, retaining at most one contribution per group per row.
    for (const row of samples) {
      const sampledAt = row.sampledAt;
      if (!byRound.has(sampledAt)) byRound.set(sampledAt,
        { sampledAt, ultrafast: 0, codexMix: 0, noDegrade: 0, claude: 0, claudeKiro: 0, grok: 0 });
      if (row.remainingCny === null) continue;
      let groups = memberships.get(row.walletKey);
      if (!groups) {
        groups = new Set<HistoryKey>();
        for (const meta of accountsByWallet.get(row.walletKey) ?? []) {
          const account = { groupNames: meta.names, platform: meta.platform, baseUrl: meta.walletKey };
          for (const name of quotaMemberships(account, ultraGroupNames)) {
            const key = groupLabels[name];
            if (key) groups.add(key);
          }
        }
        if (!groups.size) groups.add("codexMix");
        memberships.set(row.walletKey, groups);
      }
      const point = byRound.get(sampledAt)!;
      for (const key of groups) point[key] += row.remainingCny;
    }
    const groupedHistory = [...byRound.values()].sort((a, b) => Date.parse(a.sampledAt) - Date.parse(b.sampledAt));
    const summary = summarizeQuotaSamples(samples, calculationWindowHours);
    const history = quotaHistory(samples, calculationWindowHours, displayHours);
    return {
      ok: true,
      windowHours: calculationWindowHours,
      displayHours,
      ...summary,
      history,
      ultraGroupNames,
      groupHistory: groupedHistory.filter((point) => Date.parse(point.sampledAt) >= Date.now() - displayHours * 3_600_000),
      excludedWalletKeys: [...excludedWalletKeys],
      sourceTimingsMs: { ...source.timings, aggregateMs: performance.now() - aggregateStarted },
      valuesPrinted: false,
    };
  }
}
