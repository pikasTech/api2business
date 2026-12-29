import { normalizeUpstreamWallet } from "./upstream-valuation";

type Row = Record<string, unknown>;
type Change = { at: string; previousAt: string; usd: number; rate: number; cny: number };

export function walletFlows(rows: Row[], excluded: string[], details: boolean) {
  const ignored = new Set(excluded.map(normalizeUpstreamWallet));
  const wallets = new Map<string, {
    wallet: string; firstAt: string; lastAt: string; firstUsd: number; lastUsd: number;
    samples: number; increases: number; decreases: number; increaseCny: number; decreaseCny: number;
    changes?: Change[];
  }>();
  for (const row of rows) {
    const wallet = normalizeUpstreamWallet(row.wallet_key);
    if (!wallet || ignored.has(wallet) || row.remaining_usd == null) continue;
    const at = new Date(row.at instanceof Date ? row.at : String(row.at)).toISOString();
    const balance = Number(row.remaining_usd);
    const rate = Number(row.cny_per_usd);
    if (!Number.isFinite(balance) || !Number.isFinite(rate) || rate <= 0) throw new Error("历史钱包余额或估值无效");
    const current = wallets.get(wallet);
    if (!current) {
      wallets.set(wallet, {wallet, firstAt:at, lastAt:at, firstUsd:balance, lastUsd:balance,
        samples:1, increases:0, decreases:0, increaseCny:0, decreaseCny:0, changes:details ? [] : undefined});
      continue;
    }
    if (at <= current.lastAt) continue;
    const usd = balance - current.lastUsd;
    const cny = usd * rate;
    if (usd > 0) { current.increases++; current.increaseCny += cny; }
    if (usd < 0) { current.decreases++; current.decreaseCny -= cny; }
    if (usd !== 0) current.changes?.push({at,previousAt:current.lastAt,usd,rate,cny});
    current.samples++;
    current.lastUsd = balance;
    current.lastAt = at;
  }
  return [...wallets.values()].sort((a,b) => b.decreaseCny - a.decreaseCny);
}
