import { expect, spyOn, test } from "bun:test";
import { loadConfig, type EmbeddedCliTarget } from "../../../../src/config";
import { TemporalGateway } from "../../../../src/temporal-client";
import { parseArgs } from "./cli";
import { embedded } from "./embedded";

const example = "config/api2business.example.yaml";
const target: EmbeddedCliTarget = {
  mode: "embedded", databasePath: ":memory:", scoreCachePath: ":memory:",
  monitorWorkDir: ".", temporalTaskQueue: "test-queue",
};
const args = (...command: string[]) => parseArgs(["--config", example, ...command]);

test("embedded preview and rejected requests never open a workflow connection", async () => {
  const config = loadConfig(example);
  const connect = spyOn(TemporalGateway, "connect").mockRejectedValue(new Error("unexpected connection"));
  try {
    expect(await embedded(args("lottery", "reset"), config, target)).toMatchObject({
      mutation: false, action: "lottery-reset", draws: config.lottery.initialDrawCount,
    });
    await expect(embedded(args("records", "delete"), config, target)).rejects.toThrow("requires --id");
    await expect(embedded(args("reads", "query"), config, target)).rejects.toThrow("Native API transport");
    expect(connect).not.toHaveBeenCalled();
  } finally {
    connect.mockRestore();
  }
});

test("workflow commands share the configured queue and close on success and failure", async () => {
  const config = loadConfig(example);
  const events: string[] = [];
  const gateway = Object.assign(Object.create(TemporalGateway.prototype), {
    async submit(command: { kind: string }) { events.push(command.kind); return { ok: true }; },
    async status(id: string) { events.push(id); throw new Error("workflow unavailable"); },
    async close() { events.push("close"); },
  });
  const connect = spyOn(TemporalGateway, "connect").mockResolvedValue(gateway);
  try {
    expect(await embedded(args("scores", "refresh"), config, target)).toEqual({ ok: true });
    await expect(embedded(args("workflow", "status", "--id", "sample"), config, target))
      .rejects.toThrow("workflow unavailable");
    expect(connect).toHaveBeenCalledTimes(2);
    expect(connect).toHaveBeenCalledWith(config, { taskQueue: target.temporalTaskQueue });
    expect(events).toEqual(["scores.refresh", "close", "sample", "close"]);
  } finally {
    connect.mockRestore();
  }
});
