import { test, expect } from "bun:test";
import { QuotaHistorySource } from "./quota-history-source";
import { loadConfig } from "./config";
import type { OperationsStore } from "./operations-store";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";

function history() {
  const config = loadConfig("config/api2business.example.yaml");
  const counters = { reads: 0, groups: 0, fail: false };
  const time = Date.now() - 600000;
  const store = {
    async getUpstreamQuotaSamples() {
      counters.reads++;
      if (counters.fail) throw new Error("test source unavailable");
      return [0,1,2].flatMap(round => [1,2,3].map(id => ({
        sampled_at: new Date(time + 60000 * round).toISOString(),
        wallet_key: "https://w" + id + ".example", account_id: id,
        schedulable: true, probe_ok: true, remaining_usd: id * 10, remaining_cny: id * 10,
        cny_per_usd: 1, api_amount_usd_total: 6 * (round+1),
        account_cost_inputs: [{accountId:id, apiAmountUsdTotal:id*(round+1), costRateCnyPerApiUsd:0.1*id}],
      })));
    },
  } as unknown as OperationsStore;
  const reads = {
    async query() {
      counters.groups++;
      return { rows: [1,2,3,4].map(id => ({
        account_id: id, wallet_key: "https://w" + (id === 4 ? 1 : id) + ".example",
        group_names: id === 2 ? "Claude" : "GPT 混池||| GPT 不降智", platform: "openai",
      })) };
    },
  } as unknown as Sub2ApiReadClient;
  return { service: new QuotaHistorySource(config, store, reads), counters };
}

test("overlapping renders share the source, preserving wallet, group and account scope", async () => {
  const { service, counters } = history();
  const [mix, claude, all, filtered] = await Promise.all([
    service.summary([], [1]), service.summary([], [2]), service.summary([]), service.summary(["https://w3.example"]),
  ]);
  expect(counters).toMatchObject({reads:2, groups:2});
  expect(mix.totalRemainingCny).toBe(10);
  expect(claude.totalRemainingCny).toBe(20);
  expect(all.totalRemainingCny).toBe(60);
  expect(filtered.totalRemainingCny).toBe(30);
  expect(mix.groupHistory.at(-1)).toMatchObject({codexMix:10,noDegrade:10,claude:0});
  expect(claude.groupHistory.at(-1)).toMatchObject({claude:20,codexMix:0});
  expect(mix.realtimeCostCnyPerApiUsd).toBeCloseTo(0.1);
  expect(claude.realtimeCostCnyPerApiUsd).toBeCloseTo(0.2);
  expect((await service.summary([])).totalRemainingCny).toBe(60);
  expect(counters.reads).toBe(3);
});

test("invalidation and failed quota reads both allow a fresh attempt", async () => {
  const { service, counters } = history();
  counters.fail = true;
  await expect(service.summary([])).rejects.toThrow("unavailable");
  counters.fail = false;
  const first = service.summary([]);
  service.invalidate();
  const next = service.summary([]);
  await Promise.all([first,next]);
  expect(counters.reads).toBe(3);
});
