import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { withTestConfig } from "./config-test-fixture";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import { loadConfig } from "./config";

const configDir = resolve(import.meta.dir, "../config");

test("Codex retries subscription sharing input restrictions only on HTTP 400", () => {
  const { failoverRulesByPlatform } = loadConfig(join(configDir, "api2business.example.yaml")).operations.upstreamManagement;
  const message = "User subscription sharing currently supports only text, image, and file messages, item references, additional tools";
  const match = (status: number, text: string) => {
    const body = JSON.stringify({ error: { type: "invalid_request_error", param: "input", message: text } }).toLowerCase();
    return failoverRulesByPlatform.openai.find(rule =>
      rule.error_code === status && rule.keywords.some(keyword => body.includes(keyword.toLowerCase())));
  };
  expect(match(400, message)?.duration_minutes).toBe(3);
  expect(match(422, message)).toBeUndefined();
  expect(match(400, "User subscription sharing is disabled")).toBeUndefined();
  expect(match(400, "Remove unsupported input items or use an API key instead.")).toBeUndefined();
  expect(match(400, "input must be a list")).toBeUndefined();
});

test("Codex retries Subscription Sharing usage limits only on exact HTTP 400 phrase", () => {
  const { failoverRulesByPlatform } = loadConfig(join(configDir, "api2business.example.yaml")).operations.upstreamManagement;
  const message = "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
  const match = (status: number, text: string) => {
    const body = JSON.stringify({ error: { type: "invalid_request_error", message: text } }).toLowerCase();
    return failoverRulesByPlatform.openai.find(rule =>
      rule.error_code === status && rule.keywords.some(keyword => body.includes(keyword.toLowerCase())));
  };
  expect(match(400, message)?.duration_minutes).toBe(3);
  expect(match(422, message)).toBeUndefined();
  expect(match(400, "User subscription sharing is disabled")).toBeUndefined();
  expect(match(400, "The ChatGPT user has reached their general usage limit")).toBeUndefined();
});

test('automatic tool selectors are scoped and math remains the default', () => {
  const config = loadExampleWithMutation(raw => { raw.operations.upstreamSchedulingV2.scopes.codex!.idleProbeMode = 'codex-candy'; });
  expect(config.operations.upstreamSchedulingV2!.scopes.codex!.idleProbeMode).toBe('codex-candy');
  expect(config.operations.upstreamSchedulingV2!.scopes.claude!.idleProbeMode).toBe('math');
  expect(() => loadExampleWithMutation(raw => { raw.operations.upstreamSchedulingV2.scopes.claude!.idleProbeMode = 'codex-candy'; })).toThrow('idleProbeMode');
});

type ExampleConfig = {
  sub2api: { gatewayServicePolicy: Record<string, unknown> };
  operations: {
    upstreamSchedulingV2: {
      modelSyncPolicy?: Record<string, unknown>;
      scopes: Record<string, Record<string, unknown>>;
    };
  };
};

function loadExampleWithMutation(mutator: (raw: ExampleConfig) => void) {
  const raw = parse(readFileSync(join(configDir, "api2business.example.yaml"), "utf8")) as ExampleConfig;
  mutator(raw);
  return withTestConfig(path => {
    writeFileSync(path, JSON.stringify(raw), { mode: 0o600 });
    return loadConfig(path);
  });
}

test("retirement config rejects ambiguous policies, supports clearing, and folds exact IDs", () => {
  const configure = (value: unknown) => loadExampleWithMutation(raw => {
    const policy = raw.sub2api.gatewayServicePolicy;
    policy.excludedGroupIds = [723];
    policy.subscriptionRetirements = value;
  }).sub2api.gatewayServicePolicy?.subscriptionRetirements;
  const accepted = {groupIds:[2], models:{"GPT-5.5":"gpt-6-astra"}};
  expect(configure(accepted)?.models).toEqual({"gpt-5.5":"gpt-6-astra"});
  expect(configure({groupIds:[],models:{}})?.groupIds).toEqual([]);
  for (const value of [
    {groupIds:[2,2]}, {groupIds:[723]}, {groupIds:["2"]}, {groupIds:[]}, {models:{}},
    {models:{"gpt-5.*":"gpt-6"}}, {models:{"gpt-5.5":"GPT-5.5"}}, {models:{"gpt-5.5":"gpt-6","GPT-5.5":"gpt-7"}},
    {models:{"gpt-6.1-sol":"gpt-6"}}, {models:{"gpt-5.5":"gpt-6","gpt-6":"gpt-7"}},
    {models:{"gpt-5.5":"gpt-6\ninvalid"}}, {edgeConfig:"relative/path"}, {groupId:2},
  ]) expect(()=>configure({...accepted,...value})).toThrow("subscriptionRetirements");
});

test("gateway service policy accepts only unique positive integer group IDs", () => {
  const withExclusions = (excludedGroupIds: unknown) => loadExampleWithMutation(raw => {
    raw.sub2api.gatewayServicePolicy.excludedGroupIds = excludedGroupIds;
  });
  expect(withExclusions([723]).sub2api.gatewayServicePolicy?.excludedGroupIds).toEqual([723]);
  expect(withExclusions(undefined).sub2api.gatewayServicePolicy?.excludedGroupIds).toEqual([]);
  expect(withExclusions([]).sub2api.gatewayServicePolicy?.excludedGroupIds).toEqual([]);
  for (const invalid of [[0], [-1], [1.5], ["723"], [723, 723], "723", null]) {
    expect(() => withExclusions(invalid)).toThrow("excludedGroupIds");
  }
});

function loadExampleWithOpencode(platform: string) {
  return loadExampleWithMutation((raw) => {
    const codex = raw.operations.upstreamSchedulingV2.scopes.codex;
    raw.operations.upstreamSchedulingV2.scopes.opencode = {
      ...codex,
      candyMinimumPasses: undefined,
      platform,
      eligibleGroupIds: [191],
    };
  });
}

describe("upstream scheduling v2 platform validation", () => {
  test("accepts a configured opencode_go scope alongside built-in platforms", () => {
    const config = loadExampleWithOpencode("opencode_go");
    expect(config.operations.upstreamSchedulingV2?.scopes.opencode.platform).toBe("opencode_go");
  });

  test("rejects an unsupported platform identifier", () => {
    expect(() => loadExampleWithOpencode("opencode")).toThrow(
      "operations.upstreamSchedulingV2.scopes.opencode.platform must be openai, anthropic, grok, deepseek, opencode_go, command_code, or gemini",
    );
  });

  test("accepts a Gemini scope and loads its failover template", () => {
    const config = loadConfig(join(configDir, "api2business.example.yaml"));
    expect(config.operations.upstreamSchedulingV2?.scopes.gemini).toMatchObject({
      platform: "gemini",
      eligibleGroupIds: [665],
    });
    expect(config.operations.upstreamManagement.failoverTemplates.gemini.platform).toBe("gemini");
    expect(config.sub2api.geminiPriorityPlan?.platform).toBe("gemini");
    expect(config.sub2api.idleProbe.platformModels?.gemini?.slice(0, 3)).toEqual([
      "gemini-4-argon", "gemini-4-hydrogen", "gemini-3.8-flash",
    ]);
    expect(config.operations.upstreamSchedulingV2?.scopes.gemini.features).toMatchObject({
      idleProbe: true,
      modelSyncAutomation: true,
      priorityAutomation: true,
    });
  });

  test("loads the converted API-key policy from owning YAML", () => {
    const config = loadConfig(join(configDir, "api2business.example.yaml"));
    expect(config.operations.upstreamManagement.convertedApiKeyPolicy).toEqual({
      platforms: ["deepseek"],
      baseUrls: ["https://sub.api2business.com"],
      poolMode: true,
      tempUnschedulableEnabled: false,
    });
  });

  test("loads cached idle-probe scopes for opencode and commandcode", () => {
    const config = loadConfig(join(configDir, "api2business.example.yaml"));
    expect(config.operations.upstreamSchedulingV2?.scopes.opencode).toMatchObject({
      platform: "opencode_go",
      eligibleGroupIds: [191],
      idleProbeCacheMode: "full",
      features: { idleProbe: true, priorityAutomation: true, modelSyncAutomation: false },
    });
    expect(config.operations.upstreamSchedulingV2?.scopes.commandcode).toMatchObject({
      platform: "command_code",
      eligibleGroupIds: [193],
      idleProbeCacheMode: "full",
      features: { idleProbe: true, priorityAutomation: true, modelSyncAutomation: false },
    });
    expect(config.sub2api.idleProbe.platformModels?.opencode_go?.slice(0, 3)).toEqual([
      "deepseek-v4.1-flash", "glm-5.3", "glm-5.2",
    ]);
    expect(config.sub2api.idleProbe.platformModels?.command_code?.slice(0, 3)).toEqual([
      "deepseek/deepseek-v4.1-flash", "gpt-6.1-sol", "gpt-6-sol",
    ]);
    expect(config.sub2api.commandCodeScorePolicy?.reliabilityWeight).toBe(60);
    expect(config.sub2api.commandCodePriorityPlan).toMatchObject({
      platform: "command_code",
      eligibleGroupIds: [193],
      reliabilityWeight: 65,
      latencyWeight: 35,
    });
  });

  test("all Codex groups including UltraFast prefer Astra before Sol", () => {
    const config = loadConfig(join(configDir, "api2business.example.yaml"));
    const scopes = config.operations.upstreamSchedulingV2!.scopes;
    expect(scopes.ultrafast).toBeUndefined();
    expect(scopes.codex.eligibleGroupIds).toContain(727);
    expect(scopes.codex.idleProbeModels?.slice(0, 2)).toEqual(["gpt-6.3-astra","gpt-6.2-sol"]);
  });

  test("validates idleProbeCacheMode values", () => {
    const config = loadExampleWithMutation((raw) => {
      raw.operations.upstreamSchedulingV2.scopes.codex.idleProbeCacheMode = "compact";
    });
    expect(config.operations.upstreamSchedulingV2?.scopes.codex.idleProbeCacheMode).toBe("compact");
    expect(() => loadExampleWithMutation((raw) => {
      raw.operations.upstreamSchedulingV2.scopes.codex.idleProbeCacheMode = "bypass";
    })).toThrow("operations.upstreamSchedulingV2.scopes.codex.idleProbeCacheMode must be full or compact");
  });

  test("loads the enabled OpenCode Free scope without modifying Codex probe models", () => {
    const config = loadConfig(join(configDir, "api2business.example.yaml"));
    expect(config.operations.upstreamSchedulingV2?.scopes["opencode-free"]).toMatchObject({
      enabled: true, platform: "openai", eligibleGroupIds: [697],
      accountCapacity: 1,
      priorityPlan: {
        platform: "openai", eligibleGroupIds: [697],
        evidenceTargetAttempts: 50, evidenceTargetFirstTokenSamples: 20,
        minimumPriority: 100, maximumPriority: 300,
      },
      idleProbeIntervalSeconds: 3600, idleProbeCacheMode: "full", idleProbeCandidateLimit: 1,
      idleProbeModels: ["deepseek-v4.1-flash"],
      features: { idleProbe: true, priorityAutomation: true, modelSyncAutomation: false },
    });
    expect(config.operations.upstreamSchedulingV2?.scopes.codex.idleProbeModels).toContain("gpt-6.1-sol");
    for (const invalid of [[], ["flash", "FLASH"]]) {
      expect(() => loadExampleWithMutation((raw) => {
        raw.operations.upstreamSchedulingV2.scopes["opencode-free"].idleProbeModels = invalid;
      })).toThrow("idleProbeModels must contain unique model IDs");
    }
    expect(() => loadExampleWithMutation((raw) => {
      const policy = raw.operations.upstreamSchedulingV2.scopes["opencode-free"].priorityPlan as Record<string, unknown>;
      policy.platform = "grok";
    })).toThrow("operations.upstreamSchedulingV2.scopes.opencode-free.priorityPlan.platform must match");
    expect(() => loadExampleWithMutation((raw) => {
      const policy = raw.operations.upstreamSchedulingV2.scopes["opencode-free"].priorityPlan as Record<string, unknown>;
      policy.eligibleGroupIds = [2];
    })).toThrow("operations.upstreamSchedulingV2.scopes.opencode-free.priorityPlan.eligibleGroupIds must match");
  });

  test("enforces OpenCode Free shared-outlet probe limits", () => {
    expect(() => loadExampleWithMutation((raw) => {
      raw.operations.upstreamSchedulingV2.scopes["opencode-free"].accountCapacity = 2;
    })).toThrow("accountCapacity must be 1 for shared-outlet protection");
    expect(() => loadExampleWithMutation((raw) => {
      delete raw.operations.upstreamSchedulingV2.scopes["opencode-free"].accountCapacity;
    })).toThrow("accountCapacity must be 1 for shared-outlet protection");
    expect(() => loadExampleWithMutation((raw) => {
      raw.operations.upstreamSchedulingV2.scopes["opencode-free"].idleProbeCandidateLimit = 20;
    })).toThrow("idleProbeCandidateLimit must be 1 for shared-outlet protection");
    expect(() => loadExampleWithMutation((raw) => {
      delete raw.operations.upstreamSchedulingV2.scopes["opencode-free"].idleProbeCandidateLimit;
    })).toThrow("idleProbeCandidateLimit must be 1 for shared-outlet protection");
    expect(() => loadExampleWithMutation((raw) => {
      raw.operations.upstreamSchedulingV2.scopes["opencode-free"].idleProbeIntervalSeconds = 180;
    })).toThrow("idleProbeIntervalSeconds must be at least 3600 for shared-outlet protection");
    expect(() => loadExampleWithMutation((raw) => {
      delete raw.operations.upstreamSchedulingV2.scopes["opencode-free"].idleProbeIntervalSeconds;
    })).toThrow("idleProbeIntervalSeconds must be at least 3600 for shared-outlet protection");
  }, 15000);
});

describe("model sync policy validation", () => {
  test.each(["deepseek", "opencode_go", "command_code"])(
    "rejects automatic model sync for disabled platform %s",
    (platform) => {
      expect(() => loadExampleWithMutation((raw) => {
        const codex = raw.operations.upstreamSchedulingV2.scopes.codex;
        raw.operations.upstreamSchedulingV2.scopes[`${platform.replaceAll("_", "-")}-scope`] = {
          ...codex,
          candyMinimumPasses: undefined,
          platform,
          features: { ...(codex.features as Record<string, unknown>), modelSyncAutomation: true },
        };
      })).toThrow(`modelSyncAutomation is forbidden for platform ${platform}`);
    },
  );

  test("still allows automatic model sync for OpenAI when policy is present", () => {
    const config = loadExampleWithMutation((raw) => {
      const features = raw.operations.upstreamSchedulingV2.scopes.codex.features as Record<string, unknown>;
      raw.operations.upstreamSchedulingV2.scopes.codex.features = { ...features, modelSyncAutomation: true };
    });
    expect(config.operations.upstreamSchedulingV2?.scopes.codex.features.modelSyncAutomation).toBe(true);
  });

  test("keeps legacy configurations without policy compatible only when automation is off", () => {
    const config = loadExampleWithMutation((raw) => {
      delete raw.operations.upstreamSchedulingV2.modelSyncPolicy;
      for (const scope of Object.values(raw.operations.upstreamSchedulingV2.scopes)) {
        scope.features = { ...(scope.features as Record<string, unknown>), modelSyncAutomation: false };
      }
    });
    expect(config.operations.upstreamSchedulingV2?.modelSyncPolicy).toBeUndefined();
  });

  test("does not silently open automation when policy is absent", () => {
    expect(() => loadExampleWithMutation((raw) => {
      delete raw.operations.upstreamSchedulingV2.modelSyncPolicy;
      const features = raw.operations.upstreamSchedulingV2.scopes.codex.features as Record<string, unknown>;
      raw.operations.upstreamSchedulingV2.scopes.codex.features = { ...features, modelSyncAutomation: true };
    })).toThrow("modelSyncPolicy is required");
  });

  test("accepts a timezone-qualified alias retention expiry", () => {
    const config = loadExampleWithMutation((raw) => {
      const canonicalModels = raw.operations.upstreamSchedulingV2.modelSyncPolicy?.canonicalModels as Record<string, Record<string, unknown>>;
      canonicalModels["deepseek-v4.1-flash"]!.retainAliasesUntil = "2026-11-26T00:00:00Z";
    });
    expect(config.operations.upstreamSchedulingV2?.modelSyncPolicy?.canonicalModels["deepseek-v4.1-flash"]?.retainAliasesUntil)
      .toBe("2026-11-26T00:00:00Z");
  });

  test("rejects an alias retention expiry without timezone", () => {
    expect(() => loadExampleWithMutation((raw) => {
      const canonicalModels = raw.operations.upstreamSchedulingV2.modelSyncPolicy?.canonicalModels as Record<string, Record<string, unknown>>;
      canonicalModels["deepseek-v4.1-flash"]!.retainAliasesUntil = "2026-11-26T00:00:00";
    })).toThrow("retainAliasesUntil must be an ISO-8601 timestamp with timezone");
  });
});
