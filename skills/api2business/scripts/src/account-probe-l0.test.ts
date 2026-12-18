import { expect, test } from "bun:test";
import { assertAccountProbeScope } from "./account-probe-l0";

test("math-probe accepts Gemini and rejects unsupported scopes", () => {
  expect(() => assertAccountProbeScope("math-probe", "gemini")).not.toThrow();
  expect(() => assertAccountProbeScope("math-probe", "unsupported"))
    .toThrow("accounts math-probe does not support scope unsupported");
});

test("candy is only a manual Codex tool probe", async () => {
  const { runAccountProbeL0 } = await import("./account-probe-l0");
  const parsed = { command: ["accounts","tool-probe"], mode: "codex-candy", scope: "claude" };
  await expect(runAccountProbeL0(parsed as Parameters<typeof runAccountProbeL0>[0], {} as Parameters<typeof runAccountProbeL0>[1]))
    .rejects.toThrow("codex also supports");
});
