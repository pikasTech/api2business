import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { parse } from "yaml";

export interface UpstreamValuationPolicy {
  currency: "CNY";
  defaultCnyPerApiUsd: number;
  walletCnyPerApiUsd: Record<string, number>;
}

function object(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

export function normalizeUpstreamWallet(value: unknown): string {
  const url = String(value ?? "").trim().split(/\s+/u)[0] ?? "";
  const normalized = url.replace(/\/v1\/?$/u, "").replace(/\/$/u, "");
  return normalized.replace(/^https:\/\/direct\.rapidapi\.cc$/u, "https://rapidapi.cc");
}

// Fast lookup is only safe on the normalized, immutable map below. A caller
// passing raw keys may have several aliases for the same wallet (first wins).
const indexed = new WeakSet<object>();
let lastPolicy: { identity: string; value: UpstreamValuationPolicy } | undefined;

export function upstreamBalanceRateByWallet(
  wallet: string,
  defaultRate: number,
  overrides: Record<string, unknown>,
): number {
  const configured = indexed.has(overrides)
    ? Object.hasOwn(overrides, wallet) ? overrides[wallet] : undefined
    : Object.entries(overrides).find(([key]) => normalizeUpstreamWallet(key) === wallet)?.[1];
  return checkedRate(configured, defaultRate, wallet);
}

function checkedRate(configured: unknown, defaultRate: number, wallet: string) {
  const rate = configured === undefined ? defaultRate : Number(configured);
  if (!Number.isFinite(rate) || rate <= 0) {
    throw new Error(`profit.upstreamBalanceCnyPerApiUsdByWallet.${wallet} must be positive`);
  }
  return rate;
}

export function readUpstreamValuationPolicy(ledgerPath: string): UpstreamValuationPolicy {
  // A file can be edited in place twice inside the same filesystem clock tick.
  // Read its current bytes on every call; retain only a digest and parsed rates.
  const source = readFileSync(ledgerPath, "utf8");
  const identity = createHash("sha256").update(source).digest("hex");
  if (lastPolicy?.identity === identity) return lastPolicy.value;
  const root = object(parse(source));
  const profit = object(root.profit);
  const defaultRate = Number(profit.upstreamBalanceCnyPerApiUsd ?? 1);
  if (!Number.isFinite(defaultRate) || defaultRate <= 0) {
    throw new Error("profit.upstreamBalanceCnyPerApiUsd must be positive");
  }
  const configured = object(profit.upstreamBalanceCnyPerApiUsdByWallet);
  const rates = new Map<string, number>();
  for (const [wallet, value] of Object.entries(configured)) {
    const key = normalizeUpstreamWallet(wallet);
    if (!rates.has(key)) rates.set(key, checkedRate(value, defaultRate, key));
  }
  const walletCnyPerApiUsd = Object.freeze(Object.fromEntries(rates));
  indexed.add(walletCnyPerApiUsd);
  const value = Object.freeze({ currency: "CNY" as const, defaultCnyPerApiUsd: defaultRate, walletCnyPerApiUsd });
  lastPolicy = { identity, value };
  return value;
}
