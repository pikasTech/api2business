import { recordCacheLayer, timed } from "./request-timing";

export type ApiCacheRow = { status: unknown; headers: unknown; body: unknown; cached_at: unknown };
type Loader = (key: string) => Promise<ApiCacheRow | null>;

// Mirror only canonical, finite, authenticated read keys. The native API is
// the only writer. A refresh must replace the committed row, never draft JSON.
export function isFirstViewKey(url: URL): boolean {
  if (url.pathname === "/api/ranking") return /^\?days=(?:7|30)&excludeInternal=(?:true|false)$/u.test(url.search);
  if (url.pathname === "/api/account-import/options") return !url.search;
  return url.pathname === "/api/operations/oauth-cost"
    && /^\?profile=(?:codex|grok)&page=1&archivedPage=1$/u.test(url.search);
}

export class FirstViewCache {
  private entries = new Map<string, ApiCacheRow>();
  private pending = new Map<string, Promise<ApiCacheRow | null>>();

  constructor(private load: Loader) {}

  async read(key: string, mirror: boolean) {
    if (mirror) {
      const row = this.entries.get(key);
      if (row) { recordCacheLayer("memory"); return row; }
      const reading = this.pending.get(key);
      if (reading) { recordCacheLayer("joined"); return await reading; }
    }
    recordCacheLayer("persistent");
    const fetched = timed("cache_read", () => this.load(key));
    if (!mirror) return await fetched;
    const pending = fetched.then(row => {
      // A newer refresh may have finished while the old SELECT was waiting.
      if (this.pending.get(key) !== pending) return this.entries.get(key) ?? row;
      if (row) this.entries.set(key, row);
      return row;
    }).finally(() => {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    });
    this.pending.set(key, pending);
    return await pending;
  }

  committed(key: string, row: ApiCacheRow | void) {
    this.pending.delete(key);
    if (row) this.entries.set(key, row);
    else this.entries.delete(key);
  }
}
