import { createEmbeddedContext } from "../../../../src/bootstrap";
import type { AppConfig, EmbeddedCliTarget } from "../../../../src/config";
import { usesWorkflow, type AppCommand } from "../../../../src/contracts";
import { ApplicationDispatcher } from "../../../../src/dispatcher";
import type { TemporalGateway } from "../../../../src/temporal-client";
import type { parseArgs } from "./cli";

type Parsed = ReturnType<typeof parseArgs>;

async function connectTemporal(config: AppConfig, target: EmbeddedCliTarget): Promise<TemporalGateway> {
  const { TemporalGateway } = await import("../../../../src/temporal-client");
  return TemporalGateway.connect(config, { taskQueue: target.temporalTaskQueue });
}

function appCommand(parsed: Parsed, config: AppConfig): AppCommand | Record<string, unknown> {
  const [group, action] = parsed.command;
  if (group === "backend" && action === "check") return { kind: "backend.check" };
  if (group === "scores" && action === "get") return { kind: "scores.get" };
  if (group === "scores" && action === "refresh") return { kind: "scores.refresh" };
  if (group === "scores" && action === "pool-quality-refresh") return { kind: "pool.quality.sample" };
  if (group === "lottery" && action === "status") return { kind: "lottery.status" };
  if (group === "lottery" && action === "draw") return parsed.confirm ? { kind: "lottery.draw" } : { ok: true, mutation: false, action: "lottery-draw", hint: "add --confirm to execute" };
  if (group === "lottery" && action === "reset") {
    const draws = parsed.draws ?? config.lottery.initialDrawCount;
    return parsed.confirm ? { kind: "lottery.reset", draws, includeRecords: parsed.includeRecords } : { ok: true, mutation: false, action: "lottery-reset", draws, includeRecords: parsed.includeRecords, hint: "add --confirm to execute" };
  }
  if (group === "records" && action === "list") return { kind: "records.list", limit: parsed.limit ?? config.records.publicLimit };
  if (group === "records" && action === "delete") {
    if (!parsed.id) throw new Error("records delete requires --id");
    return parsed.confirm ? { kind: "records.delete", id: parsed.id } : { ok: true, mutation: false, action: "record-delete", id: parsed.id, hint: "add --confirm to execute" };
  }
  if (group === "credit" && action === "test") return { kind: "credit.test", execute: parsed.confirm };
  throw new Error(`unknown command: ${parsed.command.join(" ")}`);
}

function isAppCommand(value: AppCommand | Record<string, unknown>): value is AppCommand {
  return typeof value.kind === "string";
}

export async function embedded(parsed: Parsed, config: AppConfig, target: EmbeddedCliTarget): Promise<unknown> {
  if (parsed.command[0] === "priority") throw new Error("priority runtime CRUD requires --over-api <absolute-http(s)-URL>");
  if (
    parsed.command.join(" ") === "scores rank"
    || parsed.command[0] === "errors"
    || parsed.command.join(" ") === "users impact"
    || parsed.command.join(" ") === "users balance-liability"
    || parsed.command.join(" ") === "profit daily-facts"
    || parsed.command.join(" ") === "accounts economics"
    || parsed.command.join(" ") === "accounts import-economics"
    || parsed.command.join(" ") === "accounts oauth-economics"
    || parsed.command.join(" ") === "accounts inspect"
    || (parsed.command[0] === "accounts" && parsed.command[1] === "lifecycle")
    || parsed.command.join(" ") === "payments alipay-revenue"
    || parsed.command[0] === "observability"
    || parsed.command[0] === "reads"
  ) {
    throw new Error("Sub2API production reads require the Native API transport");
  }
  if (parsed.command.join(" ") === "scores refresh"
    || parsed.command.join(" ") === "scores pool-quality-refresh"
    || parsed.command.join(" ") === "workflow status") {
    const temporal = await connectTemporal(config, target);
    try {
      if (parsed.command.join(" ") === "scores refresh") return await temporal.submit({ kind: "scores.refresh" });
      if (parsed.command.join(" ") === "scores pool-quality-refresh") return await temporal.submit({ kind: "pool.quality.sample" });
      if (!parsed.id) throw new Error("workflow status requires --id");
      return await temporal.status(parsed.id);
    } finally {
      await temporal.close();
    }
  }
  const command = appCommand(parsed, config);
  if (!isAppCommand(command)) return command;
  const context = createEmbeddedContext(config, target);
  let temporal: TemporalGateway | null = null;
  try {
    if (usesWorkflow(command)) temporal = await connectTemporal(config, target);
    return await new ApplicationDispatcher({ lottery: context.service, scores: context.monitor }, temporal).dispatch(command);
  } finally {
    if (temporal) await temporal.close();
    context.close();
  }
}
