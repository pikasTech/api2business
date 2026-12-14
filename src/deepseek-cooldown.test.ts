import { expect, test } from "bun:test";
import { loadConfig } from "./config";

test("DeepSeek only treats the supplier's full model cooldown message as a 400 failover", () => {
  const rules = loadConfig("config/api2business.example.yaml")
    .operations.upstreamManagement.failoverRulesByPlatform;
  const message = "model is unavailable on every account (per-model cooldown), try another model";
  const body = JSON.stringify({ error: { message, type: "invalid_request_error" } });
  const matching = (code: number, text: string) => rules.deepseek.find(rule =>
    rule.error_code === code && rule.keywords.some(word => text.toLowerCase().includes(word.toLowerCase())));

  const rule = matching(400, body);
  expect(rule?.duration_minutes).toBe(3);
  expect(rule?.keywords).toContain(message);
  expect(matching(400, "Invalid value: custom_tool_call")).toBeUndefined();
  expect(matching(400, "model is unavailable on every account")).toBeUndefined();
  expect(matching(400, "per-model cooldown")).toBeUndefined();
  expect(matching(502, body)).toBeUndefined();
  expect(Object.entries(rules).filter(([, list]) => list.some(r => r.keywords.includes(message)))
    .map(([platform]) => platform)).toEqual(["deepseek"]);
});
