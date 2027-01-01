#!/usr/bin/env bun
import { emit } from "./src/cli-output";

const args = process.argv.slice(2);
const json = args.includes("--json");
try {
  if (!args.length || args.includes("--help") || args.includes("-h")) {
    const { cliHelp } = await import("./src/cli-help");
    emit(await cliHelp(args), json);
  } else {
    const { runCommand } = await import("./src/cli");
    await runCommand(args);
  }
} catch (error) {
  emit({ ok: false, error: error instanceof Error ? error.message : String(error), valuesPrinted: false }, json);
}
