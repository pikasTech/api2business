import { expect, test } from "bun:test";
import type { AppConfig } from "./config";
import type { Sub2ApiClient } from "./sub2api-client";
import type { Sub2ApiReadClient } from "./sub2api-read-executor";
import { reconcileGatewayServicePolicy } from "./gateway-service-policy";

const policy = { denyAudio: true, requiredModelsByPlatform: { openai: ["gpt-6.1-sol"] }, excludedGroupIds: [] };
const config = { sub2api: { gatewayServicePolicy: policy } } as unknown as AppConfig;
function fixture(mismatch = false) {
  const groups: Record<string, any>[] = [
    { id: 2, platform: "openai", allow_live: true, rate_multiplier: 3, model_allowlist: { enabled: false, models: ["gpt-image-2", "gpt-4o-audio-preview"] } },
    { id: 9, platform: "openai", allow_live: false, model_allowlist: { enabled: false } },
    { id: 62, platform: "grok", allow_live: false, model_allowlist: { enabled: false, models: ["grok-4.7"] } },
  ];
  const calls: unknown[] = [];
  const client = {
    async request() { throw new Error("only broker reads are allowed"); },
    async mutate(method: string, path: string, patch: object) { calls.push({ method, path, patch }); if (!mismatch) Object.assign(groups.find((g) => path.endsWith(`/${g.id}`))!, patch); },
  } as unknown as Sub2ApiClient;
  const reads = { async query({kind,parameters,cacheMode}: {kind:string;parameters:unknown[];cacheMode:string}) {
    expect(cacheMode).toBe("bypass-cache");
    if (kind === "gateway.service-policy.groups") {
      return {rows:structuredClone(groups.filter(g => !parameters.length || g.id === parameters[0]))};
    }
    return { rows: [ { platform: "openai", models: ["gpt-6-astra", "gpt-4o-realtime-preview", "*"] }, { platform: "grok", models: ["grok-voice-latest"] } ] };
  } } as unknown as Sub2ApiReadClient;
  return { client, reads, calls, groups };
}

test("service policy previews safely, repairs every group, and converges without repeated writes", async () => {
  const f = fixture();
  expect((await reconcileGatewayServicePolicy(f.client, f.reads, config, false)).changedCount).toBe(3);
  expect(f.calls).toHaveLength(0);
  expect((await reconcileGatewayServicePolicy(f.client, f.reads, config, true)).updated).toBe(3);
  expect(f.groups[0]?.model_allowlist).toEqual({ enabled: true, models: ["gpt-6-astra", "gpt-6.1-sol", "gpt-image-2"] });
  expect(f.groups[0]?.rate_multiplier).toBe(3);
  expect(f.groups.every((g) => g.allow_live === false)).toBe(true);
  expect(f.groups[2]?.model_allowlist.models).toEqual(["grok-4.7"]);
  expect((await reconcileGatewayServicePolicy(f.client, f.reads, config, true)).changedCount).toBe(0);
  expect(f.calls).toHaveLength(3);
});

test("a native update that is not persisted cannot report policy success", async () => {
  const f = fixture(true);
  await expect(reconcileGatewayServicePolicy(f.client, f.reads, config, true)).rejects.toThrow("readback mismatch");
});

test("exact group exclusions preserve their admission settings and all other writes", async () => {
  const baseline = fixture();
  const excluded = fixture();
  const excludedGroup = structuredClone(excluded.groups[0]);
  const scopedConfig = { sub2api: { gatewayServicePolicy: { ...policy, excludedGroupIds: [2] } } } as unknown as AppConfig;
  const preview = await reconcileGatewayServicePolicy(excluded.client, excluded.reads, scopedConfig, false);
  expect(preview).toMatchObject({ excludedGroupIds: [2], groupCount: 2, changedCount: 2 });
  expect(excluded.calls).toHaveLength(0);
  await reconcileGatewayServicePolicy(baseline.client, baseline.reads, config, true);
  const applied = await reconcileGatewayServicePolicy(excluded.client, excluded.reads, scopedConfig, true);
  expect(applied.updated).toBe(2);
  expect(excluded.groups[0]).toEqual(excludedGroup);
  expect(excluded.calls).toEqual(baseline.calls.slice(1));
});

test("each platform uses one catalog per pass and compares every real group without losing duplicates", async () => {
  const f = fixture();
  f.groups[0]!.model_allowlist.models.push("  MiXeD  ", "mixed", " Gpt-Image-2 ", null, "gpt-*");
  const expected = ["MiXeD", "gpt-6-astra", "gpt-6.1-sol", "gpt-image-2"];
  f.groups[1]!.model_allowlist = {enabled: true, models: [...expected].reverse()};
  f.groups.push({ id: 76, platform: "openai", allow_live: false,
    model_allowlist: {enabled: true, models: [expected[0], expected[0], expected[2], expected[3]]} });
  let platformReads = 0;
  const local = { sub2api: { gatewayServicePolicy: {
    ...policy, requiredModelsByPlatform: { get openai() { platformReads++; return ["gpt-6.1-sol", "MIXED"]; } },
  } } } as unknown as AppConfig;
  const result = await reconcileGatewayServicePolicy(f.client, f.reads, local, true);
  expect(platformReads).toBe(1);
  expect(result.changedCount).toBe(3);
  expect(f.groups[0]!.model_allowlist.models).toEqual(expected);
  expect(f.groups[1]!.model_allowlist.models).toEqual([...expected].reverse());
  expect(f.groups[3]!.model_allowlist.models).toEqual(expected);
  expect(f.groups[2]!.model_allowlist.models).toEqual(["grok-4.7"]);
  // A subsequent pass reads current evidence, even if a different group added it.
  f.groups[1]!.model_allowlist.models.push("added");
  const next = await reconcileGatewayServicePolicy(f.client, f.reads, local, false);
  expect(next.changedCount).toBe(2);
  expect(platformReads).toBe(2);
});

test("no write when any targeted platform lacks admissible evidence", async () => {
  const f = fixture();
  f.groups[2]!.model_allowlist.models = ["grok-voice", " ", "model*", 7];
  await expect(reconcileGatewayServicePolicy(f.client, f.reads, config, true)).rejects.toThrow("no evidenced");
  expect(f.calls).toEqual([]);
});

function withRetirement(groupIds = [2], replacement = "gpt-6-astra", denyAudio = true) {
  return { sub2api:{gatewayServicePolicy:{...policy,denyAudio,
    subscriptionRetirements:{groupIds, models:{"gpt-5.5":replacement}}}} } as unknown as AppConfig;
}

test("retirement is exact, scoped and stable across repeated merges, and reversible", async () => {
  const f = fixture();
  const retiring = withRetirement();
  f.groups[0]!.model_allowlist.models.push("GPT-5.5","gpt-5.50","gpt-5.5-openai-compact");
  await reconcileGatewayServicePolicy(f.client,f.reads,config,true);
  f.calls.length = 0;
  const preview = await reconcileGatewayServicePolicy(f.client,f.reads,retiring,false);
  expect(preview.changedCount).toBe(1);
  expect(preview.groups).toContainEqual(expect.objectContaining({groupId:2,removedRetiredModels:["GPT-5.5"]}));
  expect(f.calls).toEqual([]);
  expect((await reconcileGatewayServicePolicy(f.client,f.reads,retiring,true)).updated).toBe(1);
  const group = f.groups[0]!;
  expect(group.model_allowlist.models).not.toContain("GPT-5.5");
  expect(group.model_allowlist.models).toContain("gpt-5.50");
  expect(group.model_allowlist.models).toContain("gpt-5.5-openai-compact");
  expect(f.groups[1]!.model_allowlist.models).toContain("GPT-5.5");
  expect(group.rate_multiplier).toBe(3);
  expect((await reconcileGatewayServicePolicy(f.client,f.reads,retiring,true)).updated).toBe(0);
  expect((await reconcileGatewayServicePolicy(f.client,f.reads,config,true)).updated).toBe(1);
  expect(group.model_allowlist.models).toContain("GPT-5.5");
});

test("retirement cannot silently target an absent group, another platform or an unlisted replacement", async () => {
  for (const invalid of [withRetirement([2,62]),withRetirement([2,404]),withRetirement([2],"not-in-catalog")]) {
    const f = fixture();
    await expect(reconcileGatewayServicePolicy(f.client,f.reads,invalid,true)).rejects.toThrow();
    expect(f.calls).toEqual([]);
  }
});

test("retirement alone preserves existing audio support and does not expand unrelated lists", async () => {
  const f = fixture();
  const settings = withRetirement([2],"gpt-6-astra",false);
  f.groups[0]!.model_allowlist = {enabled:true,models:["gpt-5.5","gpt-6-astra","gpt-4o-audio-preview"]};
  expect((await reconcileGatewayServicePolicy(f.client,f.reads,settings,true)).updated).toBe(1);
  expect(f.groups[0]!.model_allowlist.models).toEqual(["gpt-6-astra","gpt-4o-audio-preview"]);
  expect(f.groups[0]!.allow_live).toBeTrue();
  expect(f.groups[1]!.model_allowlist.enabled).toBeFalse();
});
