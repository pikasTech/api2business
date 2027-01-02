import { test, expect } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withTestConfig } from "../../../../src/config-test-fixture";
import { configureEconomics } from "./configure-economics";

test("economics previews and validates a minimal edit before applying", () => {
  withTestConfig((config, dir) => {
    const file = join(dir,"input.json");
    const source = readFileSync("config/api2business.example.yaml","utf8").replace("  balanceUnitCny: 0.25\n","");
    writeFileSync(config,source);
    writeFileSync(file,'{"balanceUnitCny":0.25,"codexCostWeight":12}');
    expect(configureEconomics(config,file,false).applied).toBeFalse();
    expect(readFileSync(config,"utf8")).toBe(source);
    expect(configureEconomics(config,file,true).after).toEqual({balanceUnitCny:0.25,codexCostWeight:12});
    writeFileSync(file,JSON.stringify({accountCostCnyPerApiUsd:{"1557":0.7}}));
    expect(configureEconomics(config,file,true).after).toMatchObject({accountCostCnyPerApiUsd:{"1557":0.7}});
    expect(configureEconomics(config,file,false).changed).toBeFalse();
    const valid = readFileSync(config,"utf8");
    for (const bad of ['{"balanceUnitCny":0}','{"codexCostWeight":101}','{"bad":1}',
      '{"accountCostCnyPerApiUsd":{"-1":0.7}}','{"accountCostCnyPerApiUsd":{"1557":-1}}']) {
      writeFileSync(file,bad);
      expect(()=>configureEconomics(config,file,true)).toThrow();
      expect(readFileSync(config,"utf8")).toBe(valid);
    }
  });
});

test("wallet edits preserve ledger content, normalize aliases and isolate a single wallet", () => {
  withTestConfig((config,dir) => {
    const ledger = join(dir,"ledger.yaml");
    const file = join(dir,"wallet.json");
    writeFileSync(config,readFileSync("config/api2business.example.yaml","utf8").replace("/var/lib/api2business/sub2api-pool.yaml",ledger));
    const original = 'profit:\n  upstreamBalanceCnyPerApiUsd: 1\n  upstreamBalanceCnyPerApiUsdByWallet:\n    "https://other.example": 0.1 # keep\n  periodCosts: []\n';
    writeFileSync(ledger,original);
    const update = (patch: unknown, confirm = true) => {
      writeFileSync(file,JSON.stringify({walletCnyPerApiUsd:patch}));
      return configureEconomics(config,file,confirm);
    };
    const patch = {"https://a.example/v1":0.2};
    expect(update(patch,false)).toMatchObject({beforeRate:1,afterRate:0.2,applied:false});
    expect(readFileSync(ledger,"utf8")).toBe(original);
    expect(update(patch).changed).toBeTrue();
    expect(update(patch).changed).toBeFalse();
    expect(update({"https://a.example":0.3})).toMatchObject({beforeRate:0.2,afterRate:0.3});
    const expected = original.replace('    "https://other','    "https://a.example": 0.3\n    "https://other');
    expect(readFileSync(ledger,"utf8")).toBe(expected);
    for (const bad of [{},{"https://a.example":-1},{"https://a.example":1,...patch},{"https://u:p@a.example":1}]) {
      expect(()=>update(bad)).toThrow();
    }
    expect(readFileSync(ledger,"utf8")).toBe(expected);
  });
});

test("first wallet override works without an existing map", () => {
  withTestConfig((config,dir) => {
    const ledger = join(dir,"ledger.yaml");
    const file = join(dir,"wallet.json");
    writeFileSync(config,readFileSync("config/api2business.example.yaml","utf8").replace("/var/lib/api2business/sub2api-pool.yaml",ledger));
    writeFileSync(ledger,"profit: {upstreamBalanceCnyPerApiUsd: 1}\n");
    for (const host of ["a","b"]) {
      writeFileSync(file,JSON.stringify({walletCnyPerApiUsd:{["https://"+host+".example"]:0.2}}));
      expect(configureEconomics(config,file,true).changed).toBeTrue();
      expect(configureEconomics(config,file,true).changed).toBeFalse();
    }
  });
});

test("WeChat evidence is validated, previewed by count and replaced without exposing individual receipts", () => {
  withTestConfig((config,dir) => {
    const file = join(dir,"pricing.json");
    writeFileSync(config,readFileSync("config/api2business.example.yaml","utf8"));
    const entry = {id:101,userId:2,units:440,cny:100};
    const rule = {afterId:102,userId:3,units:900,cny:200};
    const update = (entries:unknown[],recurring:unknown[],confirm=true) => {
      writeFileSync(file,JSON.stringify({wechatPricing:{entries,recurring}}));
      return configureEconomics(config,file,confirm);
    };
    expect(update([entry],[rule],false)).toMatchObject({before:{wechatEntries:0},after:{wechatEntries:1,wechatRecurring:1}});
    expect(JSON.stringify(update([entry],[rule]))).not.toContain("userId");
    expect(update([entry],[rule]).changed).toBeFalse();
    for (const bad of [null,rule,{...entry,cny:-1},{...entry,units:0},{...entry,id:0},{...entry,estimated:"false"}]) {
      expect(()=>update([bad],[])).toThrow();
    }
    expect(()=>update([entry,entry],[])).toThrow();
    expect(()=>update([],[rule,rule])).toThrow();
    expect(update([],[]).before).toMatchObject({wechatEntries:1,wechatRecurring:1});
  });
});
