import { reviewedRates } from "./wallet-review";
import { DateTime } from "luxon";
import { createHash, randomInt, randomUUID } from "node:crypto";
import type { AppConfig, IdentityField } from "./config";
import { LotteryStore } from "./store";
import { Sub2ApiClient } from "./sub2api-client";
import type { DrawRecord, PublicDrawRecord, PublicRankingRow, Sub2ApiUser } from "./types";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { usageAmounts, usageMargin } from "./usage-margin";
import type { OperationsStore } from "./operations-store";
import { collectUserRanking } from "./user-ranking-database";
import { closedUsageDays, collectUserUsageTrend } from "./user-usage-trend";

class Mutex {
  private tail = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

function normalized(value: string): string {
  return value.trim().toLocaleLowerCase("en-US");
}

function identityValues(user: Pick<Sub2ApiUser,"username" | "email">, fields: IdentityField[]): string[] {
  return fields.map((field) => {
    if (field === "username") return normalized(user.username ?? "");
    if (field === "email") return normalized(user.email ?? "");
    return normalized((user.email ?? "").split("@", 1)[0] ?? "");
  }).filter(Boolean);
}

function maskEmail(email: string): string {
  const [local, domain] = email.split("@", 2);
  if (!domain) return "匿名用户";
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"*".repeat(Math.max(2, Math.min(5, local.length - visible.length)))}@${domain}`;
}

function displayName(user: Sub2ApiUser): string {
  return user.username.trim() || maskEmail(user.email);
}

export function rankingDisplayName(user: Sub2ApiUser): string {
  return user.email.trim() || user.username.trim() || "匿名用户";
}

export class LotteryService {
  private readonly mutex = new Mutex();

  constructor(
    readonly config: AppConfig,
    private readonly store: LotteryStore,
    private readonly sub2api: Sub2ApiClient,
    private readonly reads: Sub2ApiReadClient | null = null,
    private readonly costStore?: Pick<OperationsStore, "observedCostRates">,
  ) {}

  private userExclusion() {
    const eligibility = this.config.lottery.eligibility;
    const roles = new Set(eligibility.excludedRoles.map(normalized));
    const statuses = new Set(eligibility.statuses.map(normalized));
    const identities = new Set(eligibility.excludedIdentities.map(normalized));
    return (user: Pick<Sub2ApiUser,"username" | "email" | "role" | "status">) => roles.has(normalized(user.role)) || !statuses.has(normalized(user.status)) || identityValues(user, eligibility.identityFields).some((value) => identities.has(value));
  }

  async eligibleUsers(now = new Date()): Promise<Sub2ApiUser[]> {
    const excluded = this.userExclusion();
    const cutoff = now.getTime() - this.config.lottery.eligibility.activeWithinHours * 60 * 60 * 1000;
    return (await this.sub2api.listUsers()).filter((user) => {
      if (excluded(user) || !user.last_active_at) return false;
      const activeAt = Date.parse(user.last_active_at);
      return Number.isFinite(activeAt) && activeAt >= cutoff && activeAt <= now.getTime();
    });
  }

  // The page needs a count, not a series of full admin user pages. Drawing
  // still reads the live candidate list independently at the point of action.
  private async eligibleCount(now = new Date()): Promise<number> {
    if (!this.reads) return (await this.eligibleUsers(now)).length;
    const excluded = this.userExclusion();
    const cutoff = new Date(now.getTime() - this.config.lottery.eligibility.activeWithinHours * 3600000);
    const interval = [cutoff.toISOString(), now.toISOString()];
    const result = await this.reads.query<Record<string, unknown>>({
      kind: "users.eligibility.preview", key: JSON.stringify(["users.eligibility.preview", ...interval]),
      sql: `SELECT username, email, role, status FROM users
        WHERE deleted_at IS NULL AND last_active_at >= $1::timestamptz AND last_active_at <= $2::timestamptz`,
      parameters: interval, priority: "manual", cacheMode: "bypass-cache",
    });
    let count = 0;
    for (const row of result.rows) {
      if (!excluded({username:String(row.username ?? ""), email:String(row.email ?? ""),
        role:String(row.role ?? ""), status:String(row.status ?? "")})) count++;
    }
    return count;
  }

  async ranking(now = new Date(), options: Omit<Extract<import("./contracts").AppCommand, {kind:"ranking.get"}>, "kind"> = {}) {
    const excludeInternal = options.excludeInternal !== false;
    const internal = new Set(this.config.ranking.internalIdentities.map(normalized));
    const isSelf = (user: Sub2ApiUser) => identityValues(user, ["username", "email", "emailLocalPart"])
      .some(value => internal.has(value));
    const ineligible = this.userExclusion();
    const excluded = (user: Sub2ApiUser) => ineligible(user) || (excludeInternal && isSelf(user));
    const local = DateTime.fromJSDate(now, { zone: this.config.ranking.timezone });
    const startDate = local.minus({ days: this.config.ranking.windowDays - 1 }).toISODate();
    const endDate = local.toISODate();
    if (!startDate || !endDate) throw new Error("failed to calculate ranking date range");
    if (this.reads) {
      const start = local.minus({ days: this.config.ranking.windowDays - 1 }).startOf("day").toUTC().toISO()!;
      const end = local.plus({ days: 1 }).startOf("day").toUTC().toISO()!;
      const todayStart = local.startOf("day").toUTC().toISO()!;
      const unit = this.config.ranking.balanceUnitCny;
      const reviews = this.config.operations?.upstreamManagement?.quotaMonitor?.walletReviews ?? [];
      const reviewVersion = reviews.length ? createHash("sha256").update(JSON.stringify(reviews)).digest("hex") : undefined;
      const reuse = !options.details && options.history?.reviewVersion === reviewVersion;
      const history = reuse && options.trendDays ? closedUsageDays(options.history, local, options.trendDays) : [];
      const trendDays = options.trendDays && options.trendDays - history.length;
      type RateEvent = Record<string, unknown> & { account_id: string | number; at: string | Date };
      let rates: RateEvent[] = [];
      let failedWindow: {start:string; end:string} | undefined;
      let costError = this.costStore ? null : "成本历史未接入";
      if (this.costStore) {
        try {
          // Even an incremental usage query needs the same rate history as
          // a full weekly refresh, including infrequently sampled accounts.
          const days = Math.max(this.config.ranking.windowDays, trendDays ?? 1, 7);
          let until = now.toISOString();
          let anchors = new Set<string>();
          for (let offset = 0; offset < days; offset += 7) {
            const span = Math.min(days, offset + 7);
            const since = local.minus({ days: span - 1 }).startOf("day").toUTC().toISO()!;
            failedWindow = {start:since,end:until};
            const batch: RateEvent[] = await this.costStore.observedCostRates(since, until);
            // An older segment cannot supply evidence missing in the newer one.
            if (offset > 0) {
              const accounts = new Set(batch.map(row => String(row.account_id)));
              for (const id of accounts) {
                if (!anchors.has(id)) rates.push({account_id: id, at: until, rate_cny: null, wallet_rate_cny: null});
              }
            }
            anchors = new Set(batch.filter(row => new Date(row.at).getTime() === Date.parse(since))
              .map(row => String(row.account_id)));
            rates = batch.concat(rates);
            until = since;
          }
        } catch (error) {
          costError = rates.length ? "较早日期成本历史读取失败，保留近期数据" : "成本历史读取失败";
          const errorType = error instanceof Error ? error.name : "unknown";
          if (failedWindow) costError += `（${failedWindow.start} 至 ${failedWindow.end}，${errorType}）`;
          console.error(JSON.stringify({component:"ranking-costs", failedWindow, errorType, valuesPrinted:false}));
        }
      }
      // Contract estimates replace every wallet observation for the selected
      // relay, including gaps, from the earliest day in either query.
      const prices = this.config.ranking.accountCostCnyPerApiUsd ?? {};
      if (Object.keys(prices).length) {
        const span = Math.max(this.config.ranking.windowDays, trendDays ?? 1);
        const at = local.minus({days: span - 1}).startOf("day").toUTC().toISO()!;
        rates = rates.filter(row => !Object.hasOwn(prices, String(row.account_id)));
        for (const [account_id, rate_cny] of Object.entries(prices)) {
          rates.push({account_id, at, rate_cny, wallet_rate_cny: null});
        }
      }
      if (reviews.length) rates = reviewedRates(rates,reviews);
      const combine = trendDays !== undefined && this.config.ranking.windowDays === 1;
      const since = combine ? local.minus({days:trendDays-1}).startOf("day").toUTC().toISO()! : start;
      const query = await collectUserRanking(this.reads, since, end, todayStart, "manual", rates,
        this.config.ranking.relayApiKeyIds, combine ? this.config.ranking.timezone : undefined, options.details);
      const leaderboard = combine ? query.rows.filter(row =>
        !row.is_detail && row.date === endDate && String(row.role ?? "").toLowerCase() !== "admin") : query.rows;
      const sourceRows = leaderboard.map((row) => ({
        amounts: usageAmounts(row),
        user: {
          id: Number(row.user_id), username: String(row.username ?? ""), email: String(row.email ?? ""),
          role: String(row.role ?? ""), status: String(row.status ?? ""), balance: Number(row.balance ?? 0),
        },
        actualCost: Number(row.actual_cost ?? 0), requests: Number(row.requests ?? 0),
        tokens: Number(row.tokens ?? 0), rechargeCny: Number(row.recharge_cny ?? 0) + Number(row.wechat_units ?? 0) * (unit ?? 0),
      })).filter(({ user }) => !excluded(user));
      const sales = sourceRows.filter(row => !isSelf(row.user));
      const economics = usageMargin(sales.map(row => row.amounts), unit);
      const rows = sourceRows.map((row, index) => ({
        selfUse: isSelf(row.user),
        economics: isSelf(row.user) ? usageMargin([row.amounts]) : usageMargin([row.amounts], unit, economics.matchedRate),
        rank: index + 1, displayName: rankingDisplayName(row.user), actualCost: row.actualCost,
        requests: row.requests, tokens: row.tokens, balanceUsd: row.user.balance, rechargeCny: row.rechargeCny,
      }));
      const trend = trendDays === undefined ? undefined : await collectUserUsageTrend(
        this.reads, now, this.config.ranking.timezone, trendDays, excluded, rates, unit, isSelf, this.config.ranking.relayApiKeyIds,
        combine ? query : undefined, options.details,
      );
      if (trend) trend.reviewVersion = reviewVersion;
      if (trend && history.length) {
        trend.days += history.length;
        trend.startDate = history[0]!.date;
        trend.points = history.concat(trend.points);
      }
      const totals = sourceRows.reduce((totals, row) => {
        totals.actualCost += row.actualCost;
        totals.requests += row.requests;
        totals.tokens += row.tokens;
        totals.balanceUsd += Math.max(0, row.user.balance);
        totals.rechargeCny += row.rechargeCny;
        return totals;
      }, { actualCost: 0, requests: 0, tokens: 0, balanceUsd: 0, rechargeCny: 0 });
      // Use the same order of summation for the sales total and the last chart point.
      const today = trend?.points.at(-1);
      if (today && this.config.ranking.windowDays === 1 && today.date === endDate) {
        const actualCost = sales.reduce((sum,row) => sum + row.actualCost, 0);
        const requests = sales.reduce((sum,row) => sum + row.requests, 0);
        const tokens = sales.reduce((sum,row) => sum + row.tokens, 0);
        const { revenueCny, profitCny, margin, missingRecords, records, walletRateRecords, walletRateCostCny } = economics;
        Object.assign(today, { actualCost, requests, tokens, revenueCny, profitCny, margin, missingRecords, records, walletRateRecords, walletRateCostCny });
      }
      return {
        excludeInternal, trend, costError, economics, totals,
        rows, activeUsers: rows.length, pageSize: this.config.ranking.displayLimit,
        startDate, endDate, queryCompletedAt: trend?.queryCompletedAt ?? query.queryCompletedAt,
        databaseQueries: (query.cached ? 0 : 1) + (trend?.databaseQueries ?? 0),
      };
    }
    if (options.trendDays !== undefined) throw new Error("每日用量曲线需要配置排队读取通道");
    const [source, users] = await Promise.all([this.sub2api.getUsageRanking(startDate, endDate), this.sub2api.listUsers()]);
    const userMap = new Map(users.map((user) => [user.id, user]));
    const filtered = source.ranking
      .map((row) => ({ row, user: userMap.get(row.user_id) }))
      .filter((item): item is { row: typeof item.row; user: Sub2ApiUser } => Boolean(item.user) && !excluded(item.user!));
    const rows = filtered
      .map(({ row, user }, index) => ({
        rank: index + 1,
        displayName: rankingDisplayName(user),
        actualCost: row.actual_cost,
        requests: row.requests,
        tokens: row.tokens,
        balanceUsd: user.balance,
        rechargeCny: 0,
      }));
    return {
      excludeInternal, trend: undefined,
      rows, activeUsers: rows.length, pageSize: this.config.ranking.displayLimit,
      totals: filtered.reduce((totals, { row, user }) => ({
        actualCost: totals.actualCost + row.actual_cost,
        requests: totals.requests + row.requests,
        tokens: totals.tokens + row.tokens,
        balanceUsd: totals.balanceUsd + Math.max(0, user.balance),
        rechargeCny: totals.rechargeCny,
      }), { actualCost: 0, requests: 0, tokens: 0, balanceUsd: 0, rechargeCny: 0 }),
      startDate,
      endDate,
    };
  }

  private publicRecord(record: DrawRecord): PublicDrawRecord {
    return {
      id: record.id,
      drawnAt: record.drawnAt,
      eligibleCount: record.eligibleCount,
      winnerDisplayName: record.winnerDisplayName,
      prizeAmountUsd: record.prizeAmountUsd,
      creditStatus: record.creditStatus,
    };
  }

  async publicState(summary = false): Promise<Record<string, unknown>> {
    // The draw screen only needs current eligibility and public results. A
    // separate user ranking would read historical rates and all user totals.
    const state = await this.status(!summary);
    if (summary) state.eligibleUserCount = await this.eligibleCount();
    return {
      ...state,
      records: (state.records as DrawRecord[]).map((record) => this.publicRecord(record)),
      rankingWindowDays: this.config.ranking.windowDays,
    };
  }

  async publicDraw(): Promise<PublicDrawRecord> {
    return this.publicRecord(await this.draw());
  }

  async status(includeLiveData = false): Promise<Record<string, unknown>> {
    const grants = this.store.reconcileGrants();
    const result: Record<string, unknown> = {
      ok: true,
      remainingDraws: grants.remainingDraws,
      nextGrantAt: grants.nextGrantAt,
      dailyGrantCount: this.config.lottery.dailyGrant.count,
      prizeAmountUsd: this.config.lottery.prize.amountUsd,
      activeWithinHours: this.config.lottery.eligibility.activeWithinHours,
      automaticCredit: {
        enabled: this.config.lottery.automaticCredit.enabled,
        mode: this.config.lottery.automaticCredit.mode,
      },
      records: this.store.listRecords(this.config.records.publicLimit),
    };
    if (includeLiveData) {
      const [eligible, ranking] = await Promise.all([this.eligibleUsers(), this.ranking()]);
      result.eligibleUserCount = eligible.length;
      result.ranking = ranking;
    }
    return result;
  }

  async draw(): Promise<DrawRecord> {
    return await this.mutex.run(async () => {
      const state = this.store.reconcileGrants();
      if (state.remainingDraws < 1) throw new Error("no draw chance is available");
      const users = await this.eligibleUsers();
      if (users.length === 0) throw new Error("no eligible user was active in the configured window");
      const winner = users[randomInt(users.length)]!;
      const record: DrawRecord = {
        id: randomUUID(),
        drawnAt: new Date().toISOString(),
        eligibleCount: users.length,
        winnerUserId: winner.id,
        winnerDisplayName: displayName(winner),
        prizeAmountUsd: this.config.lottery.prize.amountUsd,
        creditStatus: this.config.lottery.automaticCredit.enabled ? (this.config.lottery.automaticCredit.mode === "dry-run" ? "dry_run" : "pending") : "disabled",
        creditMessage: this.config.lottery.automaticCredit.enabled ? (this.config.lottery.automaticCredit.mode === "dry-run" ? "YAML dry-run：未修改账户额度" : "等待自动充值") : "YAML 开关关闭：未修改账户额度",
      };
      this.store.createDraw(record);
      if (this.config.lottery.automaticCredit.enabled && this.config.lottery.automaticCredit.mode === "live") {
        try {
          await this.sub2api.addBalance(winner.id, record.prizeAmountUsd, `${this.config.lottery.automaticCredit.notesPrefix} ${record.id}`);
          record.creditStatus = "succeeded";
          record.creditMessage = "Sub2API 余额增加成功";
        } catch (error) {
          record.creditStatus = "failed";
          record.creditMessage = error instanceof Error ? error.message : String(error);
        }
        this.store.updateCredit(record.id, record.creditStatus, record.creditMessage);
      }
      return record;
    });
  }

  reset(draws: number, includeRecords: boolean): Record<string, unknown> {
    const result = this.store.resetData(draws, includeRecords);
    return { ok: true, ...result, includeRecords };
  }

  listRecords(limit: number): DrawRecord[] {
    return this.store.listRecords(limit);
  }

  deleteRecord(id: string): Record<string, unknown> {
    const deleted = this.store.deleteRecord(id);
    if (!deleted) throw new Error(`draw record ${id} does not exist`);
    return { ok: true, deletedId: id };
  }

  async creditTest(execute: boolean): Promise<Record<string, unknown>> {
    const test = this.config.lottery.creditTest;
    const users = await this.sub2api.listUsers();
    const target = users.find((user) => normalized(user.role) === "admin" && identityValues(user, test.identityFields).includes(normalized(test.targetIdentifier)));
    if (!target) throw new Error("configured admin credit-test target was not found");
    const plan = {
      ok: true,
      execute,
      targetUserId: target.id,
      targetDisplayName: displayName(target),
      role: target.role,
      amountUsd: test.amountUsd,
      automaticCreditEnabled: this.config.lottery.automaticCredit.enabled,
    };
    if (!execute) return plan;
    const before = target.balance;
    const updated = await this.sub2api.addBalance(target.id, test.amountUsd, test.notes);
    const observedDeltaUsd = Number((updated.balance - before).toFixed(8));
    if (Math.abs(observedDeltaUsd - test.amountUsd) > 0.00000001) throw new Error(`admin credit test delta mismatch: expected ${test.amountUsd}, observed ${observedDeltaUsd}`);
    return {
      ...plan,
      credited: true,
      observedDeltaUsd,
      operationFingerprint: createHash("sha256").update(`${target.id}:${test.amountUsd}:${test.notes}`).digest("hex").slice(0, 16),
    };
  }
}
