import { cachePrices } from "./margin-cache-replay";
import type { AppConfig } from "./config";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import type { UpstreamManagementService } from "./upstream-management";
import type { UpstreamQuotaSample } from "./upstream-quota-monitor";
import { userRankingParameters } from "./user-ranking-database";
import { currentPrices, marginAccounts, marginRates, marginSql, marginWindow, replayLoss,
  type FrozenLoss, type MarginAccount } from "./upstream-margin";
import type { MarginPolicy } from "./upstream-margin-policy";

const key = "upstream-margin", version = "upstream-margin.v1";
type Store = Pick<OperationsStore,"getSnapshot"|"completeSnapshot"|"failSnapshotRefresh"|"observedCostRates"|"audit">;
type Snapshot = {
  window: ReturnType<typeof marginWindow>;
  policy: MarginPolicy;
  timing: {queueMs:number;queryMs:number};
  records: MarginAccount[];
  recovery: ReturnType<typeof replayLoss>[];
};

async function readSnapshot(store: Store) {
  const saved = await store.getSnapshot(key);
  return {data:saved?.payload as Snapshot | undefined, error:saved?.last_error ?? null};
}

function summary(data: Snapshot) {
  const ids = (alert:string) => data.records.filter(a => a.alerts.includes(alert)).map(a => a.accountId);
  return {accounts:data.records.length, losses:ids("loss"), recentLosses:ids("recent-loss"),
    lossAmounts:data.records.filter(a=>a.alerts.includes("loss") || a.alerts.includes("recent-loss"))
      .map(a=>({accountId:a.accountId,requests:a.total.requests,profitCny:a.total.profitCny,
        recentProfitCny:a.recent.profitCny,reliable:a.reliable,schedulable:a.schedulable})),
    uncertainCosts:ids("uncertain-cost"), candidates:data.records.filter(a=>a.candidate).map(a=>a.accountId),
    paused:data.recovery.filter(a=>a.state==="paused").map(a=>a.accountId),
    pending:data.recovery.filter(a=>a.state==="pending").map(a=>a.accountId),
    failed:data.recovery.filter(a=>a.state==="pause-failed").map(a=>a.accountId),
    profitableReplay:data.recovery.filter(a=>a.assessment==="profitable").map(a=>a.accountId)};
}

export async function marginStatus(config: AppConfig, store: Store, details = false) {
  const policy = config.operations.upstreamManagement?.quotaMonitor?.upstreamMargin;
  if (!policy) return {ok:true,status:"disabled"};
  const {data,error} = await readSnapshot(store);
  const {quotaSampleIntervalSeconds,quotaSampleTimeoutSeconds} = config.operations.upstreamManagement;
  const ageSeconds = data ? Math.max(0,Math.floor((Date.now()-Date.parse(data.window.end))/1000)) : null;
  const stale = ageSeconds !== null && ageSeconds > quotaSampleIntervalSeconds + quotaSampleTimeoutSeconds;
  const failed = data?.recovery.some(row=>row.state==="pause-failed");
  const status = error ? "failed" : stale ? "stale" : failed ? "partial" : data ? "available" : "waiting";
  return {ok:!error && !stale && !failed, status, error, policy,
    sampledPolicy:data?.policy, window:data?.window, ageSeconds, timing:data?.timing, summary:data && summary(data),
    ...(details && data ? {records:data.records,recovery:data.recovery} : {})};
}

export class UpstreamMarginMonitor {
  constructor(private config: AppConfig, private store: Store, private reads: Sub2ApiReadClient) {}

  async heldAccounts() {
    const {data} = await readSnapshot(this.store);
    return new Set(data?.recovery.filter(a => a.state !== "observed-paused").map(a => a.accountId));
  }

  private running?: Promise<unknown>;
  async sample(samples: UpstreamQuotaSample[], upstreams: Pick<UpstreamManagementService,"pause">) {
    const policy = this.config.operations.upstreamManagement.quotaMonitor.upstreamMargin;
    if (!policy) return;
    if (this.running) return this.running;
    this.running = this.run(policy,samples,upstreams).catch(async (error) => {
      const failure = "margin_sampling_failed";
      console.error(JSON.stringify({component:key, failure, errorType:error instanceof Error ? error.name : "unknown"}));
      await this.store.failSnapshotRefresh(key,version,failure);
      return {ok:false,error:failure};
    }).finally(()=>{ this.running=undefined; });
    return this.running;
  }

  private async run(policy: MarginPolicy, samples: UpstreamQuotaSample[], upstreams: Pick<UpstreamManagementService,"pause">) {
    // Hot reload replaces entire config sections. Use the same estimate and
    // exclusion list for every stage of a window.
    const config = {...this.config};
    const window = marginWindow(policy,new Date());
    const {data} = await readSnapshot(this.store);
    const previous = new Map(data?.recovery.map(a => [a.accountId,a]));
    const prices = currentPrices(samples,config);
    const history = await this.store.observedCostRates(window.start,window.end);
    const rates = marginRates(history,config,window.start,prices);
    const query = await this.reads.query({
      key:key+":"+window.end,kind:key,priority:"automatic",cacheMode:"bypass-cache",
      sql:marginSql,setupStatements:["SET LOCAL jit = off"],
      parameters:userRankingParameters(window.start,window.end,window.recentStart,rates,config.ranking.relayApiKeyIds),
    });
    const accounts = marginAccounts(query.rows,config,policy,prices);
    const records = accounts.filter(a=>a.total.records);
    const unit = config.ranking.balanceUnitCny;
    const mix = accounts.filter(a=>!a.schedulable || a.candidate).flatMap(a=>previous.get(a.accountId)?.cacheMix ?? a.cacheMix);
    const overrides = await cachePrices(this.reads,mix,window.end).catch(()=>null);
    const recovery: Snapshot["recovery"] = [];
    const timing = {queueMs:query.queueDurationMs,queryMs:query.queryDurationMs};
    const snapshot = {window,policy,records,recovery,timing};
    const save = () => this.store.completeSnapshot(key,version,snapshot,window.end);
    for (const account of accounts) {
      const {accountId,total,recent,schedulable,reliable} = account;
      const prior = previous.get(accountId);
      if (!schedulable) {
        if (prior) recovery.push(replayLoss({...prior,state:prior.state==="observed-paused" ? prior.state : "paused"},account,overrides));
        else if (reliable && total.profitCny! < 0)
          recovery.push(replayLoss({accountId,total,recent,window,state:"observed-paused",unit,cacheMix:account.cacheMix},account,overrides));
      }
    }
    for (const account of records) {
      if (!account.candidate || policy.mode !== "enforce" ||
          this.config.operations.upstreamManagement.quotaMonitor.upstreamMargin !== policy) continue;
      const {accountId,total,recent} = account;
      const loss: FrozenLoss = {accountId,total,recent,window,state:"pending",unit,cacheMix:account.cacheMix};
      const decision = replayLoss(loss,account,overrides);
      recovery.push(decision);
      // Persist ownership before mutation. A restart between the write and
      // readback must not let a recharge or cutoff timer restore the account.
      await save();
      try {
        const result = await upstreams.pause([accountId],true);
        decision.state = result.skipped ? "observed-paused" : "paused";
        decision.coverageWarnings = result.coverageWarnings;
        account.schedulable = false;
        account.candidate = false;
      } catch {
        decision.state = "pause-failed";
      }
      await this.store.audit("upstream.margin.pause", decision.state==="pause-failed" ? "failed" :
        decision.state==="paused" ? "succeeded" : "skipped", "automatic",
        {accountId,window,policy,total,recent},{state:decision.state,coverageWarnings:decision.coverageWarnings})
        .catch(()=>console.warn(JSON.stringify({component:key,accountId,error:"audit_failed"})));
    }
    await save();
    const result = summary(snapshot);
    if (records.some(a=>a.alerts.length) || result.failed.length || result.profitableReplay.length)
      console.warn(JSON.stringify({component:key,window,...result}));
    return {ok:!result.failed.length,...result};
  }
}
