import { onTestFinished } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function testDirectory(): string {
  const root = mkdtempSync(join(tmpdir(), "api2business-test-"));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
