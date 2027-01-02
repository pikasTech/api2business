import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("help works without command implementations and execution still reports missing modules", () => {
  const dir = mkdtempSync(join(tmpdir(), "api2business-help-"));
  try {
    mkdirSync(join(dir, "src"));
    const entry = "api2business-cli.ts";
    for (const name of [entry, "src/cli-help.ts", "src/operation-help.ts", "src/web-help.ts", "src/cli-output.ts"]) {
      copyFileSync(new URL("../" + name, import.meta.url), join(dir, name));
    }
    const invoke = (...args: string[]) => {
      const result = Bun.spawnSync([process.execPath, "--no-env-file", "--no-install", entry, ...args, "--json"], { cwd: dir });
      return { status: result.exitCode, body: JSON.parse(result.stdout.toString()) };
    };
    expect(invoke("--help")).toMatchObject({ status: 0, body: { ok: true, commands: expect.any(Array) } });
    expect(invoke("web", "review", "-h")).toMatchObject({ status: 0, body: { command: "web review" } });
    expect(invoke("observability", "--help")).toMatchObject({ status: 0, body: { ok: true } });
    for (const action of ["daily","daily-facts"]) {
      expect(invoke("profit", action, "--help")).toMatchObject({
        status:0,body:{command:"profit "+action,usage:expect.stringContaining(" --over-api ")}});
    }
    expect(invoke("missing", "-h")).toMatchObject({ status: 1, body: { error: "operation_help_not_found" } });
    expect(invoke("config", "validate")).toMatchObject({
      status: 1, body: { ok: false, error: expect.stringContaining("src/cli"), valuesPrinted: false },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
