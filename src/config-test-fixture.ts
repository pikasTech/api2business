import { cpSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// loadConfig resolves templates relative to the parent of the YAML directory.
// Keep temporary YAML, validation copies and inputs outside the deployment tree.
export function withTestConfig<T>(run: (file: string, root: string) => T): T {
  const root = mkdtempSync(join(tmpdir(), "api2business-config-test-"));
  try {
    const config = join(root, "config");
    mkdirSync(config);
    cpSync(resolve(import.meta.dir, "../config/failover-templates"), join(config, "failover-templates"), {
      recursive: true,
    });
    return run(join(config, "test.yaml"), root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
