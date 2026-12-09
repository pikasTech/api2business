import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { loadConfig } from "../../../../src/config";
import { parseDocument } from "yaml";

export function configureRankingInternalUsers(configPath: string, identitiesFile: string, confirm: boolean) {
  const input: unknown = JSON.parse(readFileSync(identitiesFile, "utf8"));
  if (!Array.isArray(input) || input.some((item) => typeof item !== "string" || !item.trim())) {
    throw new Error("ranking internal identities must be a JSON array of non-empty strings");
  }
  const identities = [...new Set((input as string[]).map((item) => item.trim().toLocaleLowerCase("en-US")))];
  const document = parseDocument(readFileSync(configPath, "utf8"));
  const previous = loadConfig(configPath).ranking.internalIdentities;
  const mode = statSync(configPath).mode & 0o777;
  document.setIn(["ranking", "internalIdentities"], identities);
  const temporary = `${configPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, String(document), { flag: "wx", mode });
    const validated = loadConfig(temporary).ranking.internalIdentities;
    if (confirm) renameSync(temporary, configPath);
    return {
      ok: true, applied: confirm, internalIdentityCount: validated.length,
      changes: JSON.stringify(previous) === JSON.stringify(validated) ? [] : [{ beforeCount: previous.length, afterCount: validated.length }],
      restartRequired: confirm, valuesPrinted: false,
    };
  } finally {
    rmSync(temporary, { force: true });
  }
}
