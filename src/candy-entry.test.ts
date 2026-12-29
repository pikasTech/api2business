import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "./config";
import { Sub2ApiRuntimeService } from "./sub2api-runtime-service";
import { UpstreamManagementService } from "./upstream-management";
import { upstreamCreate } from "../skills/api2business/scripts/src/upstream-create";

type Row = Record<string, any>;
const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) rmSync(dir, {recursive:true,force:true});
});
const baseUrl = "https://example.test";
const create = {baseUrl, apiKey:"sk-" + "x".repeat(20), suffix:"plus", rateCnyPerApiUsd:0.1,
  rateWasSpecified:true, platform:"openai" as const, poolMode:false, groupIds:[2], priority:1};
const account = (id: number, patch: Row = {}): Row => ({
  id, base_url:baseUrl, name:baseUrl + " plus 0.1", type:"apikey", platform:"openai",
  status:"active", schedulable:false, priority:125, capacity:16, proxy_id:0, group_ids:[2], ...patch,
});

function fixture(initial: Row[] = [], held?:Set<number>) {
  const config = loadConfig("config/api2business.example.yaml");
  const dir = mkdtempSync(join(tmpdir(),"entry-test-"));
  folders.push(dir);
  config.operations.upstreamRechargeLedgerPath = join(dir,"ledger.jsonl");
  config.operations.ledgerYamlPath = join(dir,"valuation.yaml");
  writeFileSync(config.operations.ledgerYamlPath, "profit: {upstreamBalanceCnyPerApiUsd: 1}\n");
  const scope = config.operations.upstreamSchedulingV2!.scopes.codex!;
  scope.idleProbeMode = "codex-candy";
  scope.candyMinimumPasses = 4;
  config.sub2api.priorityPlan.maximumPriority = 312;
  const state = new Map<number,Row>(initial.map(row => [row.id,row]));
  const writes: Row[] = [];
  const queries: string[] = [];
  const readbacks: number[] = [];
  const reads = {
    query: async ({kind, parameters}: {kind:string;parameters:unknown[]}) => {
      queries.push(kind);
      if (kind === "upstream-account-identity" || kind === "upstream-wallet-accounts") {
        return {rows:[...state.values()]};
      }
      if (kind !== "upstream-account" && kind !== "upstream-recovery-accounts") throw Error(kind);
      return { rows:String(parameters[0]).split(",").map(id => state.get(Number(id))).filter(Boolean) };
    },
  };
  const native = {
    getAccount: async (id:number) => {
      readbacks.push(id);
      return state.get(id);
    },
    mutate: async (method:string, path:string, body:Row) => {
      if (method !== "POST") throw Error(method);
      if (path === "/admin/accounts/batch") {
        const row = body.accounts[0];
        writes.push({first:true,priority:row.priority,schedulable:row.schedulable});
        state.set(8,account(8,{...row,capacity:row.concurrency}));
        return {accountId:8};
      }
      if (path !== "/admin/accounts/bulk-update") throw Error(path);
      const {account_ids:ids,credentials,...patch} = body;
      writes.push({ids,...patch});
      for (const id of ids) Object.assign(state.get(id)!, patch);
      return {success:ids.length,failed:0,success_ids:ids};
    },
  };
  const runtime = new Sub2ApiRuntimeService(native as never);
  const service = new UpstreamManagementService(config,reads as never,null,runtime,null,
    held && {heldAccounts:async()=>held});
  return {config,scope,state,writes,queries,readbacks,native,runtime,service};
}

test("first native create is enabled at the configured tail even with an explicit old priority", async () => {
  const {service,writes,state,readbacks} = fixture();
  expect(service.options()).toMatchObject({defaults:{candyEntry:{priority:312,required:4}}});
  const result = await service.create(create);
  expect(writes[0]).toEqual({first:true,priority:312,schedulable:true});
  expect(result).toMatchObject({ok:true,account:{id:8,priority:312},warnings:[]});
  expect(readbacks).toEqual([8]);
  state.get(8)!.priority = 117;
  const before = writes.length;
  expect(await service.create(create)).toMatchObject({idempotentFastPath:true,account:{priority:117}});
  expect(writes.length).toBe(before);
});

test("moving into Codex is one group and priority write, editing a ranked account retains its rank", async () => {
  const {service,writes,state} = fixture([account(9,{schedulable:true,group_ids:[41]})]);
  await service.update(9,{groupIds:[727]});
  expect(writes).toMatchObject([{ids:[9],priority:312,group_ids:[727]}]);
  state.get(9)!.priority = 103;
  await service.update(9,{groupIds:[2,727]});
  await service.update(9,{rateCnyPerApiUsd:0.2});
  expect(writes.slice(1).every(patch => patch.priority === undefined)).toBeTrue();
  expect(state.get(9)?.priority).toBe(103);
});

test("recovery groups native writes and keeps healthy, fixed, unrelated groups and platforms intact", async () => {
  const {service,writes,readbacks,queries,config} = fixture([
    account(1),account(2,{status:"error",schedulable:true}),account(3,{schedulable:true}),
    account(4,{platform:"grok"}),account(5,{group_ids:[91]}),account(6),
  ]);
  config.sub2api.priorityPlan.fixedPriorities = {"6":125};
  expect(await service.recover([6,1,2,2,5,4,3])).toMatchObject({
    recovered:5, unchanged:1, recoveredAccountIds:[1,2,4,5,6], tailAccountIds:[1,2],
  });
  expect(queries).toHaveLength(2);
  expect(writes).toEqual([
    {ids:[1,2],status:"active",schedulable:true,priority:312},
    {ids:[4,5,6],status:"active",schedulable:true},
  ]);
  expect(readbacks).toEqual([1,2]);
  expect(await service.recover([1,2,3])).toMatchObject({recovered:0,unchanged:3});
  expect(writes).toHaveLength(2);
});

test("same-wallet recharge restores stopped API keys at entry priority once and skips healthy siblings", async () => {
  const {service,writes} = fixture([account(7,{schedulable:true}),account(8),account(9,{status:"error"})]);
  const input = {amountCny:50,operationId:"test-recharge-siblings"};
  expect(await service.recharge(7,input)).toMatchObject({
    recovered:true, walletAccountIds:[7,8,9], recoveredAccountIds:[8,9], tailAccountIds:[8,9],
    accounting:{mutation:true},
  });
  expect(await service.recharge(7,input)).toMatchObject({recovered:false,accounting:{mutation:false}});
  expect(writes).toEqual([{ids:[8,9],status:"active",schedulable:true,priority:312}]);
});

test("recovery rejects incomplete identity, failed native acknowledgements and incorrect priority readback", async () => {
  const {service,writes,native,runtime} = fixture([account(1),account(2,{type:"oauth"})]);
  await expect(service.recover([1,2])).rejects.toThrow("API-key");
  await expect(service.recover([1,3])).rejects.toThrow("账号");
  expect(writes).toBeEmpty();
  native.getAccount = async id => account(id,{priority:1});
  await expect(service.recover([1])).rejects.toThrow("原生回读不一致");
  for (const result of [{success:0,failed:0},{success:1,failed:0,success_ids:[2]},{}]) {
    const broken = new Sub2ApiRuntimeService({mutate:async()=>result} as never);
    await expect(broken.recoverAccounts([1],500,312)).rejects.toThrow("bulk account recovery");
  }
  await expect(runtime.recoverAccounts([1],500,0)).rejects.toThrow("priority");
});

test("a failed entry verification retains the created id and discloses a partial result", async () => {
  const {native,service} = fixture();
  native.getAccount = async id => account(id,{priority:1});
  const result = await service.create(create);
  expect(result).toMatchObject({ok:false,account:{id:8}});
  expect(String(result.warnings)).toContain("原生回读不一致");
});

test("same wallet recovery checks every sibling and retries without duplicating the ledger entry", async () => {
  const {native,service,state,writes} = fixture([account(7,{schedulable:true}),account(8),account(9)]);
  const mutate = native.mutate;
  native.mutate = async (method,path,body) => {
    const result = await mutate(method,path,body);
    state.get(9)!.schedulable = false;
    return result;
  };
  const input = {amountCny:50,operationId:"test-recharge-retry"};
  await expect(service.recharge(7,input)).rejects.toThrow("恢复回读不一致，账号 9");
  native.mutate = mutate;
  expect(await service.recharge(7,input)).toMatchObject({accounting:{mutation:false},recoveredAccountIds:[9]});
  expect(writes.map(item => item.ids)).toEqual([[8,9],[9]]);
});

test("a failed native read in one group does not suppress recovery in a different group", async () => {
  const {native,service,writes,state} = fixture([account(1),account(2,{platform:"grok"})]);
  native.getAccount = async () => { throw Error("verification transport unavailable"); };
  await expect(service.recover([1,2])).rejects.toThrow("账号 1 未确认恢复，verification transport unavailable");
  expect(writes).toHaveLength(2);
  expect(state.get(2)).toMatchObject({priority:125,schedulable:true});
});

test("CLI preview reads no secret, follows owning settings and never changes other create paths", async () => {
  const {config,scope,service,writes} = fixture();
  const parsed = {...create,groups:"2,2",priority:1,rate:null,rechargeCny:null,apiKeyStdin:true,capacity:null,confirm:false};
  const forbidden = async (): Promise<never> => { throw Error("unexpected secret or network access"); };
  const preview = (platform:string) => upstreamCreate({upstreamCreate:forbidden},config,{...parsed,platform},forbidden);
  expect(await preview("openai")).toMatchObject({mutation:false,plan:{priority:312,groupIds:[2],candyMinimumPasses:4}});
  expect(await preview("grok")).toMatchObject({mutation:false,plan:{priority:1}});
  scope.idleProbeMode = "math";
  expect(await preview("openai")).toMatchObject({mutation:false,plan:{priority:1}});
  await service.create(create);
  expect(writes[0]).toEqual({first:true,priority:1,schedulable:true});
});

test("a loss pause on the recharge anchor survives recharge without blocking siblings or explicit recovery",async()=>{
  const {service,writes,state}=fixture([account(7),account(8),account(9,{schedulable:true})],new Set([7]));
  const input={amountCny:50,operationId:"loss-pause-recharge"};
  expect(await service.recharge(7,input)).toMatchObject({
    accounting:{mutation:true},marginHeldAccountIds:[7],recoveredAccountIds:[8],account:{id:7,schedulable:false},
  });
  expect(await service.recharge(7,input)).toMatchObject({accounting:{mutation:false},recovered:false});
  expect(writes).toEqual([{ids:[8],status:"active",schedulable:true,priority:312}]);
  expect(state.get(7)?.schedulable).toBeFalse();
  expect(await service.recover([7])).toMatchObject({recoveredAccountIds:[7]});
});

test("automatic pause rechecks schedulability and verifies write despite unavailable model coverage",async()=>{
  const {service,writes,state}=fixture([account(7),account(8,{schedulable:true})]);
  expect(await service.pause([7],true)).toMatchObject({skipped:true});
  expect(writes).toEqual([]);
  expect(await service.pause([8],true)).toMatchObject({verifiedCount:1,coverageWarnings:[{warning:"coverage-unavailable"}]});
  expect(state.get(8)?.schedulable).toBeFalse();
});
