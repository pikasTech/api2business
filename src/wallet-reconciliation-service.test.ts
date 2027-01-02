import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { OperationsService } from "./operations-service";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";

const unusedReads = { query: async () => { throw new Error("unexpected query"); } } as unknown as Sub2ApiReadClient;
function fixture() {
  const dir = mkdtempSync(join(tmpdir(),"reconcile-"));
  const config = loadConfig("config/api2business.example.yaml");
  config.operations.ledgerYamlPath = join(dir,"valuation.yaml");
  config.operations.upstreamRechargeLedgerPath = join(dir,"recharge.jsonl");
  writeFileSync(config.operations.ledgerYamlPath, "profit:\n  upstreamBalanceCnyPerApiUsd: 1\n");
  return {config,cleanup:() => rmSync(dir,{recursive:true,force:true})};
}
function latch() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return {wait,release};
}

test("reconciliation shares only concurrent calls for the same window and detail level, then retries after failure", async () => {
  const {config,cleanup} = fixture();
  const gate = latch();
  let calls = 0;
  let fail = false;
  const store = {async walletReconciliationSamples() {
    calls++;
    await gate.wait;
    if (fail) throw new Error("sample unavailable");
    return [];
  }} as unknown as OperationsStore;
  try {
    const service = new OperationsService(config,store,unusedReads);
    const load = () => service.walletReconciliation(1,false);
    const results = [load(),load(),service.walletReconciliation(1,true),service.walletReconciliation(3,false)];
    expect(calls).toBe(3);
    gate.release();
    const [a,b] = await Promise.all(results);
    expect(a).toBe(b);
    expect(a.timing).toMatchObject({queueMs:0,queryMs:0});
    fail = true;
    const pair = await Promise.allSettled([load(),load()]);
    expect(pair.map(p => p.status)).toEqual(["rejected","rejected"]);
    expect(calls).toBe(4);
    fail = false;
    expect((await load()).ok).toBeTrue();
    expect(calls).toBe(5);
  } finally { cleanup(); }
});

test("a completed sample write invalidates an older in-flight report and its cleanup cannot evict the replacement", async () => {
  const {config,cleanup} = fixture();
  const first = latch(), second = latch();
  let calls = 0;
  const store = {
    async walletReconciliationSamples() { await (++calls === 1 ? first : second).wait; return []; },
    async getUpstreamUsageCache() { return []; },
    async setUpstreamUsageCache() {},
  } as unknown as OperationsStore;
  try {
    const service = new OperationsService(config,store,unusedReads);
    const load = () => service.walletReconciliation(7,false);
    const old = load();
    await service.setUpstreamUsageCache([{accountId:1,baseUrl:"https://wallet.example",ok:true,
      quota:{unit:"USD",remaining:8},apiAmountUsdTotal:2}],2,true);
    const fresh = load();
    first.release();
    await old;
    const shared = load();
    expect(calls).toBe(2);
    second.release();
    expect(await fresh).toBe(await shared);
  } finally { cleanup(); }
});

test("ledger and daily comparison failures leave independent balance evidence and query timings intact", async () => {
  const {config,cleanup} = fixture();
  writeFileSync(config.operations.upstreamRechargeLedgerPath,"invalid\n");
  const store = {
    async walletReconciliationSamples() {
      return [2,1].map((remaining_usd,i) => ({
        wallet_key:"https://wallet.example",account_id:7,remaining_usd,at:new Date(1+i),probe_ok:true,cny_per_usd:1,
        account_cost_inputs:[{accountId:7,costRateCnyPerApiUsd:1,source:"detected"}],
      }));
    },
    async getUpstreamUsageCache() { throw new Error("auxiliary unavailable token=private-value"); },
  } as unknown as OperationsStore;
  const reads = {query: async () => ({rows:[],queueDurationMs:2,queryDurationMs:7})} as unknown as Sub2ApiReadClient;
  try {
    const report = await new OperationsService(config,store,reads).walletReconciliation(1,false);
    expect(report).toMatchObject({ok:true,mutation:false,today:null,ledgerAvailable:false,
      timing:{queueMs:2,queryMs:7},wallets:[{difference:1,idleDebit:1}]});
    expect(report.warnings).toEqual(["人民币充值账本读取失败，上游充值账本第 1 行 JSON 无效",
      "今日用量对照失败，auxiliary unavailable token=[REDACTED]"]);
    expect(report.timing.totalMs).toBeGreaterThanOrEqual(0);
  } finally { cleanup(); }
});
