import { isDeepStrictEqual } from "node:util";
import { normalizeUpstreamWallet } from "./upstream-valuation";

export interface FailoverTemplateRule {
  error_code: number;
  keywords: string[];
  duration_minutes: number;
  description?: string;
}

export interface ConvertedApiKeyPolicyConfig {
  platforms: string[];
  baseUrls: string[];
  poolMode: boolean;
  tempUnschedulableEnabled: boolean;
}

export interface ApiKeyTemplatePolicy {
  converted: boolean;
  poolMode?: boolean;
  tempUnschedulableEnabled: boolean;
  rules: FailoverTemplateRule[];
}

export const EMPTY_CONVERTED_API_KEY_POLICY: ConvertedApiKeyPolicyConfig = {
  platforms: [],
  baseUrls: [],
  poolMode: true,
  tempUnschedulableEnabled: false,
};

export function matchesConvertedApiKeyPolicy(
  policy: ConvertedApiKeyPolicyConfig,
  platform: unknown,
  baseUrl: unknown,
): boolean {
  const normalizedPlatform = String(platform ?? "").trim().toLowerCase();
  const normalizedBaseUrl = normalizeUpstreamWallet(baseUrl);
  return normalizedPlatform !== ""
    && normalizedBaseUrl !== ""
    && policy.platforms.includes(normalizedPlatform)
    && policy.baseUrls.includes(normalizedBaseUrl);
}

export function apiKeyTemplatePolicy(
  policy: ConvertedApiKeyPolicyConfig,
  platform: unknown,
  baseUrl: unknown,
  platformRules: FailoverTemplateRule[],
): ApiKeyTemplatePolicy {
  const normalizedPlatform = String(platform ?? "").trim().toLowerCase();
  if (matchesConvertedApiKeyPolicy(policy, normalizedPlatform, baseUrl)) {
    return {
      converted: true,
      poolMode: policy.poolMode,
      tempUnschedulableEnabled: policy.tempUnschedulableEnabled,
      rules: policy.tempUnschedulableEnabled ? platformRules : [],
    };
  }
  return {
    converted: false,
    ...(normalizedPlatform === "grok" || normalizedPlatform === "opencode_go"
      ? {}
      : { poolMode: normalizedPlatform === "anthropic" }),
    tempUnschedulableEnabled: true,
    rules: platformRules,
  };
}

const templateFields = new Set(["error_code", "keywords", "duration_minutes", "description"]);

// The broker can return a JSON array or its text representation. A malformed
// value cannot verify an intentionally empty template on a converted account.
export function compareTemplateRules(value: unknown, expected: FailoverTemplateRule[]) {
  let actual = value;
  if (typeof actual === "string") {
    try { actual = JSON.parse(actual); }
    catch { return {ok:false,reason:"invalid-template-json"} as const; }
  }
  if (!Array.isArray(actual) || actual.some(rule => !rule || typeof rule !== "object" || Array.isArray(rule)))
    return {ok:false,reason:"invalid-template-shape"} as const;
  const declared = actual.map(rule => Object.fromEntries(
    Object.entries(rule).filter(([key]) => templateFields.has(key)),
  ));
  const metadataKeys = actual.map(rule => Object.keys(rule).filter(key => !templateFields.has(key)))
    .filter(keys => keys.length > 0);
  return {ok:true, declared, metadataKeys, aligned:isDeepStrictEqual(declared,expected),
    exact:isDeepStrictEqual(actual,expected)} as const;
}
