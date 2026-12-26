import { expect, test } from "bun:test";
import { cliHelp } from "./cli-help";

test("empty invocation and config-only help use the same command table without reading YAML", async () => {
  const root = await cliHelp([]);
  expect(root.commands).toContain("backend check");
  expect(await cliHelp(["--config", "absent.yaml", "-h", "--json"])).toEqual(root);
});

test("operation help takes precedence over the command table", async () => {
  const help = await cliHelp(["web", "review", "--help"]);
  expect(help.command).toBe("web review");
  expect(help).not.toHaveProperty("commands");
});

test("unknown operation help reports the requested command without falling back to root help", async () => {
  const result = await cliHelp(["absent", "action", "-h"]);
  expect(result).toMatchObject({ ok: false, error: "operation_help_not_found", command: "absent action" });
  expect(result).not.toHaveProperty("commands");
});
