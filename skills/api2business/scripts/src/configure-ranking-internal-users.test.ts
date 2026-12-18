import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parse } from "yaml";
import { configureRankingInternalUsers } from "./configure-ranking-internal-users";

test("ranking internal identities are validated, previewed privately, and confirmed through YAML", () => {
  mkdirSync(resolve(".state"), { recursive: true });
  const directory = mkdtempSync(resolve(".state", "ranking-identities-test-"));
  try {
    const config = resolve("config", `${basename(directory)}.yaml`);
    const identities = join(directory, "identities.json");
    const original = readFileSync("config/api2business.example.yaml", "utf8");
    writeFileSync(config, original);
    writeFileSync(identities, JSON.stringify(["test_user", " TEST_USER ", "test_user@example.test"]));
    const preview = configureRankingInternalUsers(config, identities, false);
    expect(preview.applied).toBe(false);
    expect(preview.internalIdentityCount).toBe(2);
    expect(JSON.stringify(preview)).not.toContain("test_user");
    expect(readFileSync(config, "utf8")).toBe(original);
    const applied = configureRankingInternalUsers(config, identities, true);
    expect(applied.applied).toBe(true);
    expect(applied.internalIdentityCount).toBe(2);
    expect(parse(readFileSync(config, "utf8")).ranking.internalIdentities).toEqual(["test_user", "test_user@example.test"]);
    writeFileSync(identities, JSON.stringify({identities:["internal"],relayApiKeyIds:[11,12]}));
    expect(configureRankingInternalUsers(config, identities, true).relayKeyCount).toBe(2);
    expect(parse(readFileSync(config, "utf8")).ranking.relayApiKeyIds).toEqual([11,12]);
    writeFileSync(identities, "[1]");
    expect(() => configureRankingInternalUsers(config, identities, true)).toThrow("non-empty strings");
  } finally {
    rmSync(resolve("config", `${basename(directory)}.yaml`), { force: true });
    rmSync(directory, { recursive: true, force: true });
  }
});
