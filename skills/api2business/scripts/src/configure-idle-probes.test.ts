import {expect, test} from "bun:test";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {withTestConfig} from "../../../../src/config-test-fixture";
import {loadConfig} from "../../../../src/config";
import {configureIdleProbes} from "./configure-idle-probes";

test("migrate an existing candy YAML before loading it, validate before write and keep other settings", () => {
  withTestConfig((path, root) => {
    const original = readFileSync("config/api2business.example.yaml","utf8")
      .replace("idleProbeMode: math","idleProbeMode: codex-candy").replace("        candyMinimumPasses: 3\n","");
    writeFileSync(path,original);
    expect(()=>loadConfig(path)).toThrow("candyMinimumPasses");
    const file = join(root,"input.json");
    writeFileSync(file, JSON.stringify({codex:{candyMinimumPasses:3}}));
    expect(configureIdleProbes(path,file,false).changed).toBeTrue();
    expect(readFileSync(path,"utf8")).toBe(original);
    expect(configureIdleProbes(path,file,true).applied).toBeTrue();
    expect(configureIdleProbes(path,file,false).changed).toBeFalse();
    expect(loadConfig(path).operations.upstreamSchedulingV2!.scopes.codex).toMatchObject({
      idleProbeMode:"codex-candy",candyMinimumPasses:3,
    });
    const valid = readFileSync(path,"utf8");
    for (const patch of [{claude:{candyMinimumPasses:3}},...[0,1,6,2.5,"3"].map(candyMinimumPasses=>({codex:{candyMinimumPasses}}))]) {
      writeFileSync(file, JSON.stringify(patch));
      expect(()=>configureIdleProbes(path,file,true)).toThrow();
      expect(readFileSync(path,"utf8")).toBe(valid);
    }
  });
});

test("staged fingerprint policy is validated before writing the owning YAML", () => {
  withTestConfig((path,root) => {
    const file = join(root,"fp.json");
    writeFileSync(path,readFileSync("config/api2business.example.yaml"));
    const apply = (policy:unknown) => {
      writeFileSync(file,JSON.stringify({codex:policy}));
      return configureIdleProbes(path,file,true);
    };
    expect(()=>apply({fingerprintBatchSize:2})).toThrow();
    apply({mode:"codex-candy",fingerprintBatchSize:2,fingerprintThresholdPercent:95});
    expect(()=>apply({fingerprintThresholdPercent:101})).toThrow();
    apply({fingerprintBatchSize:10});
    expect(loadConfig(path).operations.upstreamSchedulingV2!.scopes.codex).toMatchObject({
      fingerprintBatchSize:10,fingerprintThresholdPercent:95,
    });
    expect(apply({fingerprintBatchSize:0}).changed).toBeTrue();
  });
});

test("hot slots require full eligibility and leave room for rotation", () => {
  withTestConfig((path,root) => {
    const file = join(root,"hot.json");
    writeFileSync(path,readFileSync("config/api2business.example.yaml"));
    const apply = (codex:unknown) => {
      writeFileSync(file,JSON.stringify({codex}));
      return configureIdleProbes(path,file,true);
    };
    const hot = {hotAccountProbeSlots:2, hotAccountWindowSeconds:900, hotAccountRecoverySlots:1,
      hotAccountMinimumRequests:3, hotAccountRecoveryPasses:2};
    expect(()=>apply(hot)).toThrow();
    apply({...hot,mode:"codex-candy",fingerprintBatchSize:10,fingerprintThresholdPercent:95});
    for (const patch of [{hotAccountProbeSlots:9},{fingerprintBatchSize:3},{hotAccountRecoveryPasses:1}])
      expect(()=>apply(patch)).toThrow();
    expect(loadConfig(path).operations.upstreamSchedulingV2!.scopes.codex).toMatchObject(hot);
    for (const patch of [{fingerprintHotEvery:5},{fingerprintStableEvery:10},
        {fingerprintHotEvery:0,fingerprintStableEvery:10},{fingerprintHotEvery:5,fingerprintStableEvery:3},
        {fingerprintHotEvery:2.5,fingerprintStableEvery:10}]) expect(()=>apply(patch)).toThrow();
    const intervals={fingerprintHotEvery:5,fingerprintStableEvery:10};
    expect(apply(intervals).changed).toBeTrue();
    expect(loadConfig(path).operations.upstreamSchedulingV2!.scopes.codex).toMatchObject({...hot,...intervals});
    expect(apply(intervals).changed).toBeFalse();
    const idle={fingerprintIdleWindowSeconds:86400,fingerprintIdleIntervalSeconds:3600};
    for (const patch of [{fingerprintIdleIntervalSeconds:3600},{...idle,fingerprintIdleWindowSeconds:0},
        {...idle,fingerprintIdleIntervalSeconds:-1},{...idle,fingerprintIdleIntervalSeconds:1.5}])
      expect(()=>apply(patch)).toThrow();
    writeFileSync(file,JSON.stringify({codex:idle}));
    expect(configureIdleProbes(path,file,false)).toMatchObject({applied:false,changed:true});
    expect(apply(idle).changed).toBeTrue();
    expect(loadConfig(path).operations.upstreamSchedulingV2!.scopes.codex).toMatchObject({...hot,...intervals,...idle});
    expect(apply(idle).changed).toBeFalse();
    expect(apply({fingerprintIdleIntervalSeconds:0}).changed).toBeTrue();
    expect(apply({hotAccountProbeSlots:0}).changed).toBeTrue();
  });
});
