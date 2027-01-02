import { joinRateSegments, salesRates } from "./sales-rates";
import { compareProbeCosts } from "./probe-cost-comparison";
import { boundedErrorMessage } from "./operation-error";
import { marginStatus } from "./upstream-margin-monitor";
import { channelHealth } from "./observability-channels";
import { observationPath } from "./observation-path";
import { observationErrorKind } from "./observation-write";
import { DateTime } from "luxon";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { WebSample, WebSource } from "./web-performance";
import type { AppConfig } from "./config";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { observabilitySql } from "./observability-sql";
import { configuredWalletKey, preferSharedWalletBalance, usageBalanceSourceAt } from "./upstream-wallet";
import { readUpstreamValuationPolicy } from "./upstream-valuation";
import { statSync } from "node:fs";
import { dailyCostSql, dailyWalletCosts } from "./observability-costs";
import { probeCostReport, probeCostSql, probeRequestCostSql } from "./observability-probe-costs";
import { probeCoverageKeys, taskScopeSourceCoverage, sourceCoverageFacts, sourceCoverageSql } from "./observability-source-coverage";
import {
  consumptionStallSql,
  consumptionStallWalletAccounts,
  evaluateConsumptionStalls,
  parseConsumptionStallAccountFacts,
  parseConsumptionStallDemandFacts,
  type ConsumptionStallWallet,
} from "./consumption-stall";

type Row = Record<string, any>;
const row = (value: unknown): Row => value && typeof value === "object" && !Array.isArray(value) ? value as Row : {};
const finite = (value: unknown): number | null => value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
const iso = (value: unknown): string | null => value instanceof Date ? value.toISOString() : Number.isFinite(Date.parse(String(value))) ? new Date(String(value)).toISOString() : null;

export function observationWindow(start?: string | null, end?: string | null, now = Date.now()): {
  start: string;
  end: string;
  boundary: "[start,end)";
  seconds: number;
} {
  if (Boolean(start) !== Boolean(end)) throw new Error("start and end must be supplied together");
  if ([start,end].some(value => value && !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(value))) throw new Error("invalid observation window: timezone is required");
  const until = end ? Date.parse(end) : now;
  const since = start ? Date.parse(start) : until - 7200000;
  if (!Number.isFinite(since) || !Number.isFinite(until)) throw new Error("invalid observation window: start and end must be valid ISO timestamps");
  if (since >= until) throw new Error("invalid observation window: start must be before end");
  if (until > now + 1000) throw new Error(`invalid observation window: end ${new Date(until).toISOString()} is in the future; use an end no later than ${new Date(now).toISOString()}`);
  return { start: new Date(since).toISOString(), end: new Date(until).toISOString(), boundary: "[start,end)", seconds: (until - since) / 1000 };
}

export function costEvidenceStart(start: string, end: string): string {
  return new Date(Math.min(Date.parse(start), Date.parse(end) - 86_400_000)).toISOString();
}

export function slo(value: number | null, target: number | undefined, direction: "min" | "max" | "above", complete = true) {
  const comparison = direction === "above" ? "gt" : direction === "min" ? "gte" : "lte";
  const sufficient = complete && value !== null && target !== undefined;
  const met = sufficient && (comparison === "gt" ? value > target : comparison === "gte" ? value >= target : value <= target);
  return { value, target: target ?? null, comparison, status: !sufficient ? "insufficient_data" : met ? "met" : "missed" };
}

export function httpFailureSummary(failed: unknown, failures: unknown[]) {
  const total = finite(failed) ?? 0;
  return { total, returned: failures.length, omitted: Math.max(0, total - failures.length) };
}

export function walletGovernance(accounts: Row[], cache: Row[], config: AppConfig, capturedAt: string) {
  const byId = new Map(cache.map(item => [Number(item.account_id), item]));
  const wallets = new Map<string, Row>();
  const observations = new Map<string, Array<{ accountId: number; remainingUsd: number; sourceAt: string }>>();
  for (const account of accounts.filter(a => a.active && a.type === "apikey")) {
    const walletKey = configuredWalletKey(account.base_url, config.sub2api.newApiCredentials) || `unknown-account:${account.id}`;
    let wallet = wallets.get(walletKey);
    if (!wallet) {
      wallet = { walletKey, accountIds: [], platforms: [], remainingUsd: null, state: "unknown", sourceAccountId: null, sourceAt: null, lastAttemptAt: null, lastAttemptOk: null, conflictingBalances: false };
      wallets.set(walletKey, wallet);
    }
    wallet.accountIds.push(Number(account.id));
    if (!wallet.platforms.includes(account.platform)) wallet.platforms.push(account.platform);
    const item = byId.get(Number(account.id));
    if (!item) continue;
    const attemptedAt = iso(item.queried_at);
    if (attemptedAt && (!wallet.lastAttemptAt || attemptedAt > wallet.lastAttemptAt)) {
      wallet.lastAttemptAt = attemptedAt; wallet.lastAttemptOk = row(item.result).ok === true;
    }
    const evidence = row(item.last_success_result ?? item.result);
    const sourceAt = usageBalanceSourceAt(evidence, item.last_success_at ?? item.queried_at);
    const quota = row(evidence.quota);
    const value = evidence.ok === true && quota.unit === "USD" ? finite(quota.remaining) : null;
    if (value !== null && sourceAt) {
      const previous = wallet.sourceAt ? { remaining: wallet.remainingUsd, timestamp: Date.parse(wallet.sourceAt) } : undefined;
      const values = observations.get(walletKey) ?? [];
      const sourceAccountId = Number(row(evidence.walletBalance).sourceAccountId ?? account.id);
      if (!values.some(item => item.accountId === sourceAccountId && item.sourceAt === sourceAt && item.remainingUsd === value)) {
        values.push({ accountId: sourceAccountId, remainingUsd: value, sourceAt });
      }
      observations.set(walletKey, values);
      if (preferSharedWalletBalance(previous, { remaining: value, timestamp: Date.parse(sourceAt) })) {
        Object.assign(wallet, { remainingUsd: value, sourceAt, sourceAccountId: row(evidence.walletBalance).sourceAccountId ?? Number(account.id), state: value < 0 ? "debt" : value === 0 ? "zero" : "known" });
      }
    } else if (!wallet.sourceAt && evidence.ok === true && quota.unlimited === true && !String(evidence.warning ?? "").includes("只返回 API Key 配额")) {
      Object.assign(wallet, { state: "unlimited", sourceAt, sourceAccountId: Number(account.id) });
    }
  }
  const results = [...wallets.values()].map((wallet): Row => {
    const values = observations.get(wallet.walletKey) ?? [];
    const latestAt = values.reduce((latest, value) => value.sourceAt > latest ? value.sourceAt : latest, "");
    const latest = values.filter(value => value.sourceAt === latestAt);
    wallet.conflictingBalances = new Set(latest.map(value => value.remainingUsd)).size > 1;
    wallet.balanceObservations = latest;
    wallet.supersededBalanceObservationCount = values.length - latest.length;
    const ageSeconds = wallet.sourceAt ? Math.max(0, (Date.parse(capturedAt) - Date.parse(wallet.sourceAt)) / 1000) : null;
    const stale = ageSeconds !== null && config.observability ? ageSeconds > config.observability.walletFreshnessSeconds : null;
    return { ...wallet, ageSeconds, freshness: stale === null ? "unknown" : stale ? "stale" : "fresh" };
  }).sort((a,b) => a.walletKey.localeCompare(b.walletKey));
  return { observedAt: capturedAt, walletCount: results.length, accountCount: results.reduce((n,w) => n+w.accountIds.length,0),
    knownBalanceUsd: results.reduce((n,w) => n+(w.remainingUsd ?? 0),0),
    unknownWallets: results.filter(w => w.state === "unknown").length,
    staleWallets: results.filter(w => w.freshness === "stale").length,
    sharedWallets: results.filter(w => w.accountIds.length > 1).length, wallets: results };
}

export function costGovernance(facts: Row, cache: Row[], config: AppConfig, end: string, valuation: { defaultCnyPerApiUsd: number; walletCnyPerApiUsd: Record<string,number> }, valuationAt: string) {
  const accounts = new Map<number, Row>((facts.accounts ?? []).map((a: Row) => [Number(a.id),a]));
  const byId = new Map(cache.map(item => [Number(item.account_id), item]));
  let knownRecords=0, records=0, inScopeRecords=0, outOfScopeRecords=0, knownCostCny=0;
  const costs = (facts.costAccounts ?? []).map((cost: Row) => {
    const account = accounts.get(Number(cost.account_id)) ?? {};
    const accountType = String(account.type ?? "").toLowerCase();
    const inScope = accountType === "apikey";
    const cacheRow = byId.get(Number(cost.account_id));
    const evidence = row(cacheRow?.last_success_result ?? cacheRow?.result);
    const multiplier = row(evidence.billingMultiplier);
    const rate = finite(multiplier.value);
    const observedAt = iso(multiplier.observedAt);
    const walletKey = configuredWalletKey(account.base_url, config.sub2api.newApiCredentials);
    const currencyRate = valuation.walletCnyPerApiUsd[walletKey] ?? valuation.defaultCnyPerApiUsd;
    let reason: string | null = null;
    if (!inScope) reason="non_apikey_not_in_scope";
    else if (!walletKey) reason="wallet_identity_missing";
    else if (!rate || rate<=0 || !observedAt) reason="provider_rate_missing";
    else if (observedAt > end || observedAt > String(cost.first_at)) reason="historical_provider_rate_missing";
    else if (valuationAt > String(cost.first_at)) reason="historical_currency_policy_missing";
    const historical=Number(cost.historical_records ?? 0);
    const fallback=inScope && !reason ? Number(cost.valid_records) : 0;
    const valid=inScope ? historical+fallback : 0;
    const known=valid ? Number(cost.historical_cost_cny ?? 0)+(fallback ? Number(cost.normalized_cost)*rate!*currencyRate : 0) : null;
    if (inScope && valid===Number(cost.records)) reason=null;
    const rowRecords = Number(cost.records);
    const inWindow = cost.in_window !== false;
    if (inWindow) {
      records += rowRecords;
      if (inScope) { inScopeRecords += rowRecords; knownRecords += valid; knownCostCny += known ?? 0; }
      else outOfScopeRecords += rowRecords;
    }
    return { accountId: Number(cost.account_id), accountType, inScope, inWindow, accountingStatus: inScope ? (valid === rowRecords ? "reconciled" : "incomplete") : "not_applicable", day: cost.day ?? null, recent24Hours:cost.recent_24h === true, walletKey: walletKey || null, records: rowRecords, knownRecords: valid,
      missingRecords: inScope ? rowRecords-valid : 0, outOfScopeRecords: inScope ? 0 : rowRecords, knownCostCny: known, reason: inScope ? (reason ?? (valid < rowRecords ? "billing_fields_missing" : null)) : reason,
      historicalRecords: historical,firstHistoricalRateAt:cost.first_rate_at ?? null,lastHistoricalRateAt:cost.last_rate_at ?? null,
      providerRate: rate, providerRateObservedAt: observedAt, currencyRate, currencyPolicyObservedAt: valuationAt };
  });
  return { records, inScopeRecords, outOfScopeRecords, knownRecords, missingRecords: inScopeRecords-knownRecords,
    coveragePercent: inScopeRecords ? knownRecords/inScopeRecords*100 : null,
    knownCostCny, totalCostCny: inScopeRecords > 0 && inScopeRecords===knownRecords ? knownCostCny : null,
    complete: inScopeRecords > 0 && inScopeRecords===knownRecords, accounts: costs };
}

export function observerCoverage(instances: Row[], start: string, end: string) {
  const from=Date.parse(start), until=Date.parse(end);
  let cursor=from, coveredMs=0, failedWrites=0, unlocatedFailedWrites=0, lifetimeFailedWrites=0;
  let invalidWriteHistories=0;
  for (const instance of instances) {
    const left=Math.max(from,Date.parse(iso(instance.started_at) ?? "")), right=Math.min(until,Date.parse(iso(instance.last_seen_at) ?? ""));
    if (right>Math.max(left,cursor)) coveredMs += right-Math.max(left,cursor);
    cursor=Math.max(cursor,right);
    const lifetime=Number(instance.failed_writes ?? 0);
    lifetimeFailedWrites+=lifetime;
    let times=instance.failed_write_times;
    if (typeof times==='string') {
      try { times=JSON.parse(times); } catch { times=null; invalidWriteHistories++; }
    }
    if (Array.isArray(times)) {
      const stamps=times.map((at:unknown)=>typeof at==="string" ? Date.parse(at) : NaN);
      const invalid=stamps.filter((at:number)=>!Number.isFinite(at)).length;
      if (invalid) { invalidWriteHistories++; unlocatedFailedWrites+=invalid; }
      failedWrites+=stamps.filter((at:number)=>at>=from&&at<until).length;
    } else {
      // Legacy counters have no timestamps: retain uncertainty, never invent a clean window.
      unlocatedFailedWrites+=lifetime;
    }
  }
  return { coveredSeconds: coveredMs/1000, windowSeconds: (until-from)/1000, failedWrites,
    lifetimeFailedWrites,unlocatedFailedWrites,invalidWriteHistories,
    complete: coveredMs >= until-from && failedWrites===0 && unlocatedFailedWrites===0 && !invalidWriteHistories, instances };
}

export class OperationalObservability {
  async upstreamMargin() { return marginStatus(this.config,this.store,true); }
  readonly instanceId = crypto.randomUUID();
  readonly startedAt = new Date().toISOString();
  private failedWrites = 0;
  private failedWriteTimes: string[] = [];
  private loop?: ReturnType<typeof monitorEventLoopDelay>;
  private previousLoopMax?: number;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private pending = new Set<Promise<void>>();
  private beat: Promise<void> | null = null;
  private probeCostReads = new Map<string, Promise<Row>>();
  private probeCostCache = new Map<string, { expiresAt: number; payload: Row }>();
  constructor(private config: AppConfig, private store: OperationsStore, private reads: Sub2ApiReadClient) {}
  async start() {
    if (!this.config.observability) return;
    await this.touch();
    this.loop = monitorEventLoopDelay({resolution: 50});
    this.loop.enable();
    this.heartbeat=setInterval(() => {
      if (this.loop) {
        this.previousLoopMax = this.loop.max;
        this.loop.reset();
      }
      void this.touch();
    },30000);
    this.heartbeat.unref();
  }
  // Context for a slow response, not time attributable to this specific visit.
  eventLoopDelayMs() {
    if (!this.loop || (!this.loop.count && !this.previousLoopMax)) return undefined;
    return Math.max(this.previousLoopMax ?? 0, this.loop.max) / 1e6;
  }
  private async touch() {
    if (!this.config.observability) return;
    if (this.beat) return this.beat;
    const oldest=Date.now()-this.config.observability.retentionDays*86400000;
    this.failedWriteTimes=this.failedWriteTimes.filter(at=>Date.parse(at)>=oldest);
    this.beat=this.store.observeInstance(this.instanceId,this.startedAt,this.failedWrites,this.config.observability.retentionDays,[...this.failedWriteTimes])
      .catch(error => this.failedObservation(error, new Date().toISOString()))
      .finally(() => { this.beat=null; });
    return this.beat;
  }
  private failedObservation(error: unknown, observedAt: string, path?: string) {
    this.failedWrites++;
    this.failedWriteTimes.push(observedAt);
    console.error(JSON.stringify({ observedAt, component: "observability", path, reason: observationErrorKind(error),
      error: path ? "http_observation_write_failed" : "heartbeat_write_failed", valuesPrinted: false }));
  }
  private async flushObservations() {
    // A concurrent heartbeat may already have copied the failure counts
    // before one of the pending samples failed. Flush a fresh snapshot.
    await Promise.all(this.pending);
    await this.beat;
    await this.touch();
  }
  observe(request: Request, response: Response, durationMs: number) {
    const path=observationPath(new URL(request.url).pathname);
    if (!path || !this.config.observability) return;
    const completedAt=new Date().toISOString();
    const write=this.store.observeHttp(completedAt,this.instanceId,path,response.status,durationMs)
      .catch(error => this.failedObservation(error, completedAt, path))
      .finally(() => this.pending.delete(write));
    this.pending.add(write);
  }
  async observeWeb(sample: WebSample) {
    if (!this.config.observability) throw new Error("observability unavailable");
    await this.store.observeWeb(sample);
  }

  async webPerformance(start?: string | null, end?: string | null, source: WebSource | null = null) {
    const now = Date.now();
    const window = start || end ? observationWindow(start, end)
      : observationWindow(new Date(now - 86400000).toISOString(), new Date(now).toISOString(), now);
    const rows = await this.store.webPerformance(window.start, window.end, source);
    return { ok: true, window, rows };
  }

  async close() { this.loop?.disable(); if (this.heartbeat) clearInterval(this.heartbeat); await this.flushObservations(); }
  async get(id: string) {
    if (!/^[\da-f-]{36}$/u.test(id)) throw new Error("invalid report id");
    const stored=await this.store.getSnapshot(`observability:${id}`);
    return stored?.payload ?? null;
  }
  async costs(start?: string | null,end?: string | null) {
    if (Boolean(start)!==Boolean(end)) throw new Error("start and end must be supplied together");
    const until=end ?? new Date().toISOString();
    const since=start ?? (end ? null : new Date(Date.parse(until)-168*3_600_000).toISOString());
    const window=observationWindow(since,until);
    const rates=await this.store.observedCostRates(costEvidenceStart(window.start,window.end),window.end);
    const query=await this.reads.query<Row>({key:`observability.costs:${window.start}:${window.end}`,
      kind:"observability.costs",sql:dailyCostSql,
      parameters:[window.start,window.end,JSON.stringify(rates.map((r:Row)=>({...r,at:iso(r.at)}))),this.config.monitor.timezone,this.relayIds()],
      priority:"manual",cacheMode:"bypass-cache"});
    const facts=row(query.rows[0]?.facts);
    const cache=await this.store.getUpstreamUsageCache([]);
    const capturedAt=new Date().toISOString();
    const valuation=readUpstreamValuationPolicy(this.config.operations.ledgerYamlPath);
    const cost=costGovernance(facts,cache,this.config,window.end,valuation,statSync(this.config.operations.ledgerYamlPath).mtime.toISOString());
    const balances=walletGovernance(facts.accounts ?? [],cache,this.config,capturedAt);
    const wallets=dailyWalletCosts(cost.accounts,facts.accounts ?? [],balances.wallets).map(wallet=>{
      const currencyRate=valuation.walletCnyPerApiUsd[wallet.walletKey] ?? valuation.defaultCnyPerApiUsd;
      return {...wallet,recent24Hours:{...wallet.recent24Hours,coveredSeconds:86400},remainingCny:wallet.remainingUsd===null?null:wallet.remainingUsd*currencyRate,
        currencyRate,currencySource:"owning valuation policy"};
    });
    const id=crypto.randomUUID();
    const payload={ok:true,id,capturedAt,window,timeZone:this.config.monitor.timezone,cost,wallets,
      sources:{queryStartedAt:query.queryStartedAt,queryCompletedAt:query.queryCompletedAt,
        queueDurationMs:query.queueDurationMs,queryDurationMs:query.queryDurationMs},
      warnings:cost.complete?[]:["历史成本覆盖不完整；已知成本可用于保守估算，不能视为完整成本或续航保证。"],
      valuesPrinted:false};
    await this.store.completeSnapshot(`observability:${id}`,"observability.costs.v1",payload,capturedAt);
    return payload;
  }
  async compareProbeCosts(start:string,end:string,scope:string|null) {
    if (!this.config.observability) throw Error("observability is not configured in owning YAML");
    const window = observationWindow(start,end);
    if (!start || !end || window.seconds > 86400) throw Error("invalid probe cost comparison: supply start and end within 24 hours");
    const scopes = this.config.operations.upstreamSchedulingV2?.scopes ?? {};
    if (scope !== null && !Object.hasOwn(scopes,scope)) throw Error("invalid probe cost scope");
    const policy = scope ? scopes[scope] : undefined;
    const interval = Math.max(0,...Object.values(scopes).map(s=>s.fingerprintIdleIntervalSeconds ?? 0));
    const lookback = window.seconds + interval + this.config.sub2api.idleProbe.roundTimeoutSeconds;
    const since = new Date(Date.parse(window.start)-lookback*1000).toISOString();
    const timezone = this.config.monitor.timezone;
    const errors:Record<string,string> = {};
    async function read<T>(stage:string,run:()=>Promise<T>) {
      try { return await run(); }
      catch (error) { errors[stage]=boundedErrorMessage(error); return null; }
    }
    const [query,entries,cache] = await Promise.all([
      (async()=>{
        const rates = await read("rates",()=>this.store.observedCostRates(since,window.end));
        if (!rates) return null;
        return read("usage",()=>this.reads.query<Row>({
          key:`observability.probe-requests:${since}:${window.end}`,kind:"observability.probe-costs",
          sql:probeRequestCostSql,parameters:[since,window.end,JSON.stringify(salesRates(rates,this.config,since)),timezone,this.relayIds()],
          setupStatements:["SET LOCAL jit = off"],priority:"manual",cacheMode:"bypass-cache",
        }));
      })(),
      read("rounds",()=>this.store.idleProbeRequestEvidence(since,window.end)),
      read("walletCache",()=>this.store.getUpstreamUsageCache([])),
    ]);
    const metadata = {window,scope,timezone,errors,valuesPrinted:false,mutation:false};
    if (!query) return {...metadata,ok:false};
    const sources = {queryStartedAt:query.queryStartedAt,queryCompletedAt:query.queryCompletedAt,
      queueDurationMs:query.queueDurationMs,queryDurationMs:query.queryDurationMs};
    const result = await read("attribution",async()=>compareProbeCosts(query.rows,entries ?? [],cache ?? [],window,
      scope,policy?.platform,policy?.fingerprintThresholdPercent == null ? undefined : policy.fingerprintThresholdPercent/100));
    if (!result) return {...metadata,ok:false,sources};
    const {previous,current} = result;
    if (!entries) return {...metadata,ok:false,sources,previous:{total:previous.total,iqTest:previous.iqTest},
      current:{total:current.total,iqTest:current.iqTest}};
    const ok = !Object.keys(errors).length && [previous,current].every(r=>
      !r.fingerprint.invalidAccountIds.length && !r.automatic.missingQuestions && !r.manual.missingQuestions);
    return {...metadata,...result,ok,sources};
  }

  async probeCosts(days = 7,end?: string | null,refresh = false) {
    if (!this.config.observability) throw new Error("observability is not configured in owning YAML");
    if (!Number.isInteger(days) || days < 1 || days > 90) throw new Error("days must be an integer from 1 to 90");
    if (end && !/T.*(?:Z|[+-]\d{2}:\d{2})$/u.test(end)) throw new Error("invalid probe cost end: timezone is required");
    const until = end ? Date.parse(end) : Date.now();
    if (!Number.isFinite(until) || until > Date.now() + 1000) throw new Error("invalid probe cost end");
    const asOf = new Date(until).toISOString();
    const key = `${days}:${end ?? "live"}`;
    const cached = this.probeCostCache.get(key);
    if (!refresh && cached && cached.expiresAt > Date.now()) return cached.payload;
    const active = this.probeCostReads.get(key);
    if (!refresh && active) return active;
    const pending = this.collectProbeCosts(days, until, asOf);
    this.probeCostReads.set(key, pending);
    try {
      const result = await pending;
      if (this.probeCostReads.get(key) === pending) {
        this.probeCostCache.set(key,{ expiresAt:Date.now()+60_000,payload:result });
        if (this.probeCostCache.size > 24) this.probeCostCache.delete(this.probeCostCache.keys().next().value!);
      }
      return result;
    } finally {
      if (this.probeCostReads.get(key) === pending) this.probeCostReads.delete(key);
    }
  }
  private async collectProbeCosts(days: number, until: number, asOf: string) {
    const evidenceStart = new Date(until - (days + 9) * 86_400_000).toISOString();
    // Keep the seven complete days and their rate lookback identical for every
    // display length. Older display rows must not change carried recent rates.
    const recentEvidenceStart = new Date(until - (8 + 9) * 86_400_000).toISOString();
    const recentRates = await this.store.observedCostRates(recentEvidenceStart, asOf);
    const olderRates = days > 17 ? await this.store.observedCostRates(evidenceStart, recentEvidenceStart) : [];
    const history = joinRateSegments(olderRates,recentRates,recentEvidenceStart);
    const rates = salesRates(history,this.config,days > 17 ? evidenceStart : recentEvidenceStart);
    const timezone = this.config.monitor.timezone;
    const rateJson = JSON.stringify(rates.map((rate:Row)=>({...rate,at:iso(rate.at)})));
    // A rate lookback is not a usage window. Keep all price evidence but only
    // group the displayed days and seven complete baseline days. Midnight
    // belongs to the following day, so the last included event is just before it.
    const since = DateTime.fromMillis(until - 1, {zone:timezone})
      .minus({days:Math.max(7,days-1)}).startOf("day").toUTC().toISO();
    if (!since) throw Error("invalid probe cost timezone");
    const read = (start:string) => this.reads.query<Row>({
      key:`observability.probe-costs:${days}:${asOf}:${start}`,
      kind:"observability.probe-costs",sql:probeCostSql,parameters:[start,asOf,rateJson,timezone,this.relayIds()],
      // A wide window can trigger seconds of JIT compilation for one read.
      // The broker runs setup and query together in its read-only transaction.
      setupStatements:["SET LOCAL jit = off"],
      priority:"manual",cacheMode:"bypass-cache",
    });
    let query = await read(since);
    const balances = await this.store.getUpstreamUsageCache([]);
    const summarize = () => probeCostReport(row(query.rows[0]?.facts),balances,this.config,{days,asOf,timezone});
    let payload = summarize();
    // With no recent finished day containing a probe there may be an older
    // budget evaluation. Recover that evidence instead of returning an empty day.
    if (!payload.budget.evaluationDay && query.rows[0]?.facts?.days?.length && since>evidenceStart) {
      query = await read(evidenceStart);
      payload = summarize();
    }
    const sources = { queryStartedAt:query.queryStartedAt,queryCompletedAt:query.queryCompletedAt,
      queueDurationMs:query.queueDurationMs,queryDurationMs:query.queryDurationMs };
    return { ...payload, sources };
  }
  async consumptionStalls(start?: string | null,end?: string | null, snapshot?: { cache: Row[]; capturedAt: string }) {
    if (!this.config.observability) throw new Error("observability is not configured in owning YAML");
    const window=observationWindow(start,end);
    const previousEnd=window.start;
    const previousStart=new Date(Date.parse(window.start)-window.seconds*1000).toISOString();
    const previousWindow={...window,start:previousStart,end:previousEnd};
    const query=await this.reads.query<Row>({key:`observability.consumption-stalls:${previousStart}:${window.end}`,
      kind:"observability.consumption-stalls",sql:consumptionStallSql,
      parameters:[previousStart,window.start,window.end],priority:"manual",cacheMode:"bypass-cache"});
    const facts=row(query.rows[0]?.facts);
    const accounts=parseConsumptionStallAccountFacts(facts.accounts);
    const demand=parseConsumptionStallDemandFacts(facts.demand);
    const cache=snapshot?.cache ?? await this.store.getUpstreamUsageCache([]);
    const observedAt=snapshot?.capturedAt ?? new Date().toISOString();
    const wallets=walletGovernance(consumptionStallWalletAccounts(accounts),cache,this.config,observedAt).wallets as ConsumptionStallWallet[];
    const report=evaluateConsumptionStalls({accounts,demand,wallets,config:this.config.observability,
      excludedWalletKeys:this.config.operations.upstreamManagement.quotaMonitor?.excludedWalletKeys ?? [],
      now:window.end,window,previousWindow});
    return {
      ...report,
      sources:{queryStartedAt:query.queryStartedAt,queryCompletedAt:query.queryCompletedAt,
        queueDurationMs:query.queueDurationMs,queryDurationMs:query.queryDurationMs,walletAsOf:observedAt},
    };
  }
  async report(start?: string | null,end?: string | null) {
    if (!this.config.observability) throw new Error("observability is not configured in owning YAML");
    const window=observationWindow(start,end);
    await this.flushObservations();
    // The local evidence, observer history and wallet snapshot are
    // independent. All native queries still go through the same broker.
    const [query, http, sourceCoverage, walletSnapshot, channels, upstreamMargin] = await Promise.all([
      this.reportUsage(window),
      this.store.httpObservationFacts(window.start,window.end),
      this.reportCoverage(window),
      this.reportWallets(window),
      channelHealth(this.reads,window),
      marginStatus(this.config,this.store).catch(error=>({ok:false,status:"unavailable",
        stage:"upstream-margin",error:boundedErrorMessage(error)})),
    ]);
    const facts=row(query.rows[0]?.facts);
    const {cache, capturedAt, consumptionStalls} = walletSnapshot;
    const coverage=observerCoverage(http.instances,window.start,window.end);
    const settings=this.config.observability;
    const total=Number(facts.succeeded)+Number(facts.failed);
    const taskFacts=row(facts.taskScope);
    const taskTotal=Number(taskFacts.succeeded)+Number(taskFacts.failed);
    const taskScope={...taskFacts,scope:"excluding-luna",modelFields:["requested_model","model","upstream_model"],
      rawRequests:total,requests:taskTotal,ttftMissing:Number(taskFacts.streaming)-Number(taskFacts.ttftKnown),
      sourceCoverage:sourceCoverage.taskScope,
      successPercent:taskTotal ? Number(taskFacts.succeeded)/taskTotal*100 : null,
      failurePercent:taskTotal ? Number(taskFacts.failed)/taskTotal*100 : null,
      successSlo:slo(taskTotal ? Number(taskFacts.succeeded)/taskTotal*100 : null,settings.sub2apiSuccessPercent,"above",
        Number(taskFacts.missingRequestIdRecords)===0 && sourceCoverage.taskScope.complete),
      ttftSlo:slo(finite(taskFacts.ttftP95Ms),settings.sub2apiTtftP95Ms,"max",
        Number(taskFacts.ttftKnown)===Number(taskFacts.streaming) && sourceCoverage.taskScope.complete)};
    const id=crypto.randomUUID();
    const valueCosts=(costAccounts:Row[])=>costGovernance({accounts:facts.accounts,costAccounts},cache,this.config,
      window.end,valuation,valuationAt);
    const valuation=readUpstreamValuationPolicy(this.config.operations.ledgerYamlPath);
    const valuationAt=statSync(this.config.operations.ledgerYamlPath).mtime.toISOString();
    const {ultraFast:groupFacts,...systemFacts}=facts;
    const groupIds=this.ultraFastGroups();
    const {costAccounts,...metrics}=row(groupFacts);
    const {accounts:_,...cost}=valueCosts(costAccounts);
    const ultraFast=groupIds.length && groupFacts
      ? {groupIds,...metrics,requests:metrics.succeeded+metrics.failed,cost}
      : {groupIds,status:"unavailable"};
    const payload={ ok:true,id,capturedAt,window,settings,valuesPrinted:false,channels,ultraFast,
      sources:{ sub2api:{ queryStartedAt:query.queryStartedAt,queryCompletedAt:query.queryCompletedAt,queueDurationMs:query.queueDurationMs,queryDurationMs:query.queryDurationMs },
        walletAsOf:capturedAt,costPolicy:"recorded evidence at or before first usage; no historical backfill" },
      broker:this.reads.status(),
      sub2api:{ ...systemFacts,accounts:undefined,costAccounts:undefined,requests:total,taskScope,
        sourceCoverage,
        successSlo:slo(total ? Number(facts.succeeded)/total*100 : null,settings.sub2apiSuccessPercent,"above",Number(facts.missingRequestIdRecords)===0 && sourceCoverage.complete),
        ttftSlo:slo(finite(facts.ttftP95Ms),settings.sub2apiTtftP95Ms,"max",Number(facts.ttftKnown)===Number(facts.streaming) && sourceCoverage.complete) },
      api2business:{ ...http,coverage,httpFailureSummary:httpFailureSummary(http.failed,http.httpFailures ?? []),
        layer:"application; public edge reachability is measured separately",
        non5xxSlo:slo(http.requests ? (http.requests-http.failed)/http.requests*100 : null,settings.api2businessNon5xxPercent,"min",coverage.complete),
        latencySlo:slo(finite(http.latency_p95_ms),settings.api2businessLatencyP95Ms,"max",coverage.complete) },
      wallets:walletGovernance(facts.accounts ?? [],cache,this.config,capturedAt),
      cost:valueCosts(facts.costAccounts),
      consumptionStalls, upstreamMargin,
    };
    await this.store.completeSnapshot(`observability:${id}`,"observability.v1",payload,capturedAt);
    return payload;
  }

  private relayIds() {
    return JSON.stringify(this.config.ranking?.relayApiKeyIds ?? []);
  }

  private ultraFastGroups() {
    return this.config.operations.upstreamSchedulingV2?.scopes.codex?.ultraFastGroupIds ?? [];
  }

  private async reportUsage(window:ReturnType<typeof observationWindow>) {
    const rates=await this.store.observedCostRates(window.start,window.end);
    return await this.reads.query<Row>({ key:`observability:${window.start}:${window.end}`,kind:"observability.window",sql:observabilitySql,
      parameters:[window.start,window.end,JSON.stringify(rates.map((r:Row)=>({...r,at:iso(r.at)}))),JSON.stringify(this.ultraFastGroups()),this.relayIds()],priority:"manual",cacheMode:"bypass-cache" });
  }

  private async reportWallets(window:ReturnType<typeof observationWindow>) {
    const cache=await this.store.getUpstreamUsageCache([]);
    const capturedAt=new Date().toISOString();
    const consumptionStalls=await this.consumptionStalls(window.start,window.end,{cache,capturedAt});
    return {cache,capturedAt,consumptionStalls};
  }

  private async reportCoverage(window:ReturnType<typeof observationWindow>) {
    try {
      // A native terminal log can arrive after the probing client times out.
      // Widen only the evidence lookup, never the SLI or warning window.
      const evidenceStart=new Date(Date.parse(window.start)-this.config.sub2api.idleProbe.roundTimeoutSeconds*1000).toISOString();
      const probeEvidence=await this.store.idleProbeRequestEvidence(evidenceStart,window.end);
      const sourceQuery=await this.reads.query<Row>({key:`observability.source-coverage:${window.start}:${window.end}`,
        kind:"observability.window",sql:sourceCoverageSql,
        parameters:[window.start,window.end,JSON.stringify(probeEvidence.flatMap(probeCoverageKeys))],priority:"manual",cacheMode:"bypass-cache"});
      return {...taskScopeSourceCoverage(sourceQuery.rows[0]?.coverage ?? null),status:"available",
        complete:sourceCoverageFacts(sourceQuery.rows[0]?.coverage ?? null).complete,
        queryStartedAt:sourceQuery.queryStartedAt,queryCompletedAt:sourceQuery.queryCompletedAt,
        queueDurationMs:sourceQuery.queueDurationMs,queryDurationMs:sourceQuery.queryDurationMs};
    } catch (error) {
      const detail=boundedErrorMessage(error);
      console.error(JSON.stringify({component:"observability-source-coverage",error:detail}));
      return {...taskScopeSourceCoverage(null),status:"unavailable",complete:false,error:"source_coverage_query_failed",detail};
    }
  }
}
