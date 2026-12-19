import { expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readUpstreamValuationPolicy, upstreamBalanceRateByWallet } from "./upstream-valuation";

test("unmodified rates are shared without exposing mutable policy, including alias order and file replacement", () => {
  const dir = mkdtempSync(join(tmpdir(), "quota-valuation-"));
  const file = join(dir, "rates.yaml");
  const source = (n: number) => ["profit:", "  upstreamBalanceCnyPerApiUsd: 1.1",
    "  upstreamBalanceCnyPerApiUsdByWallet:", '    "https://a.example/v1": ' + n,
    '    "https://a.example": 2'].join("\n");
  try {
    writeFileSync(file, source(4));
    const a = readUpstreamValuationPolicy(file);
    expect(readUpstreamValuationPolicy(file)).toBe(a);
    expect(Object.isFrozen(a.walletCnyPerApiUsd)).toBeTrue();
    expect(upstreamBalanceRateByWallet("https://a.example", 1, a.walletCnyPerApiUsd)).toBe(4);
    expect(upstreamBalanceRateByWallet("https://b.example", 3, a.walletCnyPerApiUsd)).toBe(3);
    writeFileSync(file, source(6));
    expect(readUpstreamValuationPolicy(file).walletCnyPerApiUsd["https://a.example"]).toBe(6);
    writeFileSync(file + ".new", source(7));
    renameSync(file + ".new", file);
    expect(readUpstreamValuationPolicy(file).walletCnyPerApiUsd["https://a.example"]).toBe(7);
    writeFileSync(file, source(0));
    expect(() => readUpstreamValuationPolicy(file)).toThrow("must be positive");
    rmSync(file);
    expect(() => readUpstreamValuationPolicy(file)).toThrow();
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
