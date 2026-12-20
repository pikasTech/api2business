import { candyEntryPriority, candyEntryPolicy } from "../../../../src/candy-entry";
import type { AppConfig } from "../../../../src/config";
import type { AdminHttpClient } from "../../../../src/admin-http-client";

type Options = {
  platform: string | null; groups: string | null; baseUrl: string | null; suffix: string | null;
  priority: number | null; capacity: number | null; apiKeyStdin: boolean; poolMode: boolean | null;
  rate: number | null; rechargeCny: number | null; confirm: boolean;
};

function parseGroupIds(raw: string | null) {
  if (raw === null) throw new Error("upstreams create requires --groups <id,id,...>; resolve live business groups before writing");
  const values = raw.split(",").map(item => Number(item.trim()));
  if (!values.length || values.some(value => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("upstreams create requires --groups with positive integer IDs");
  }
  return [...new Set(values)].sort((a,b) => a - b);
}

export async function upstreamCreate(client: Pick<AdminHttpClient, "upstreamCreate">, config: AppConfig,
  parsed: Options, readSecretLine: (flag: string) => Promise<string>) {
  if (!parsed.platform || !["openai","grok","anthropic","deepseek","gemini"].includes(parsed.platform)) {
    throw new Error("upstreams create requires --platform openai|grok|anthropic|deepseek|gemini");
  }
  if (!parsed.baseUrl || !parsed.suffix) throw new Error("upstreams create requires --base-url and --suffix");
  const groupIds = parseGroupIds(parsed.groups);
  if (!parsed.apiKeyStdin) throw new Error("upstreams create requires --api-key-stdin; API keys are never accepted in argv");
  const input = {
    platform: parsed.platform, poolMode: parsed.poolMode ?? false, baseUrl: parsed.baseUrl, suffix: parsed.suffix,
    ...(parsed.rate === null ? {} : { rateCnyPerApiUsd: parsed.rate }),
    ...(parsed.priority === null ? {} : { priority: parsed.priority }),
    ...(parsed.capacity === null ? {} : { capacity: parsed.capacity }),
    groupIds, rechargeCny: parsed.rechargeCny,
  };
  if (!parsed.confirm) {
    const defaults = config.operations.upstreamManagement;
    const initial = candyEntryPriority(config, parsed.platform, groupIds);
    return {
      ok: true, mutation: false, action: "upstream-create",
      plan: {
        ...input, priority: initial ?? parsed.priority ?? defaults.priority, capacity: parsed.capacity ?? defaults.capacity,
        ...(initial === undefined ? {} : { candyMinimumPasses: candyEntryPolicy(config)?.required,
          prioritySource: "sub2api.priorityPlan.maximumPriority" }),
        rateSource: parsed.rate === null
          ? "operations.upstreamManagement.createBootstrapRateCnyPerApiUsd; create 后自动探测并同步"
          : "explicit-temporary; create 后自动探测并同步",
        apiKey: "stdin:redacted",
        onboarding: { modelMappingSync: true, failoverTemplate: "same-platform", probeIsolation: true, manualProbe: true,
          responsesMode: parsed.platform === "openai" ? "force_responses" : "not-applicable" },
      },
      hint: "add --confirm to execute",
    };
  }
  const apiKey = await readSecretLine("--api-key-stdin");
  return await client.upstreamCreate({ ...input, apiKey }, `upstream-create-${crypto.randomUUID()}`);
}
