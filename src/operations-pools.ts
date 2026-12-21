import { SQL } from "bun";

// Bun 1.3.13 can assign a queued, ordinary statement to a connection
// handed straight from a busy query to a waiting begin(). reserve() uses
// the same queue. Never mix those two kinds of callers on one pool.
// Keep rate-read retirement independent of mutations and advisory locks.
// Keep the total at eight. A stalled dashboard read must not evict an
// in-flight HTTP sample, browser beacon or monitor heartbeat.
// Do not queue cash, audits or health behind the two wide history scans
// started in parallel by each scheduling refresh. Keep the aggregate cap.
const limits = {main: 2, history: 1, observations: 1, rates: 2, mutations: 1, priority: 1} as const;
type Role = keyof typeof limits;
export type ReadPool = "main" | "rates" | "history";
export type RecoverablePool = ReadPool | "observations";
export type OperationsSqlFactory = (url: string, max: number, prepare: boolean, role: Role) => SQL;

// Include driver queueing and execution in the same interval. Never record
// a query, key or parameter. Snapshotting the counters requires no DB access.
class ReadActivity {
  private active = new Set<{start: number}>();
  private peak = 0;
  private finished = 0;
  private failures = 0;
  private maxMs = 0;

  begin() {
    const task = {start: performance.now()};
    this.active.add(task);
    this.peak = Math.max(this.peak, this.active.size);
    return (ok: boolean) => {
      this.active.delete(task);
      this.finished++;
      if (!ok) this.failures++;
      this.maxMs = Math.max(this.maxMs, performance.now() - task.start);
    };
  }

  status() {
    const first = this.active.values().next().value;
    return {active: this.active.size, peak: this.peak, finished: this.finished, failures: this.failures,
      oldestMs: first ? Math.round(performance.now() - first.start) : 0, maxMs: Math.round(this.maxMs)};
  }
}

export class OperationsPools {
  private readonly clients = new Map<Role, SQL>();
  readonly reads = {main: new ReadActivity(), history: new ReadActivity(), rates: new ReadActivity()};
  private readonly retiring = new Map<RecoverablePool, Promise<void>>();
  readonly generation = {main: 0, rates: 0, observations: 0, history: 0};
  private retirementFailures = 0;
  private closed = false;

  constructor(
    private readonly url: string,
    private readonly factory: OperationsSqlFactory | undefined,
    private readonly prepare: boolean,
    private readonly idleMs: number,
  ) {}

  get(role: Role): SQL {
    if (this.closed) throw new Error("operations database closed");
    const client = this.clients.get(role);
    if (client) return client;
    const max = limits[role];
    const sql = this.factory ? this.factory(this.url, max, this.prepare, role) : new SQL(this.url, {
      max, prepare: this.prepare,
      connection: { application_name: `api2business-operations-${role}` },
      // A reserved session can be idle while its advisory lock is in use.
      // On Bun 1.3.13 a health ping keeps one main connection alive but the
      // other, once idle-retired, stays absent during later concurrent bursts.
      ...(role !== "priority" && role !== "main" ? { idleTimeout: Math.ceil(this.idleMs / 1000) } : {}),
    });
    this.clients.set(role, sql);
    return sql;
  }

  status() {
    return { generation: this.generation.main, rateGeneration: this.generation.rates,
      observationGeneration: this.generation.observations, historyGeneration: this.generation.history,
      reads: {main: this.reads.main.status(), history: this.reads.history.status(), rates: this.reads.rates.status()},
      connectionRecycles: Object.values(this.generation).reduce((sum, count) => sum + count, 0),
      retirementFailures: this.retirementFailures, recovering: this.retiring.size > 0 };
  }

  async recycle(role: RecoverablePool, observedGeneration: number, readTimeouts: number) {
    while (this.retiring.has(role)) await this.retiring.get(role);
    if (this.closed || observedGeneration !== this.generation[role]) return;
    const expired = this.clients.get(role);
    if (!expired) return;
    this.clients.delete(role);
    this.generation[role]++;
    this.get(role);
    const pending = this.retire(role, expired, readTimeouts);
    this.retiring.set(role, pending);
    try {
      await pending;
    } finally {
      this.retiring.delete(role);
    }
  }

  private async retire(role: RecoverablePool, expired: SQL, readTimeouts: number) {
    // Bun 1.3.13 treats zero as an unbounded drain when work is pending.
    // The driver deadline closes sockets. The outer timer only bounds our wait.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retirement = "closed";
    try {
      retirement = await Promise.race([
        expired.close({timeout: 1}).then(() => "closed"),
        new Promise<string>(resolve => { timer = setTimeout(() => resolve("unconfirmed"), 1500); }),
      ]);
    } catch {
      retirement = "failed";
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (retirement !== "closed") this.retirementFailures++;
    console.error(JSON.stringify({ok: retirement === "closed", component: "operations-database-recovery",
      observedAt: new Date().toISOString(), role, generation: this.generation[role], readTimeouts, retirement,
      retirementFailures: this.retirementFailures, valuesPrinted: false}));
  }

  async close() {
    this.closed = true;
    await Promise.all(this.retiring.values());
    await Promise.all([...new Set(this.clients.values())].map(sql => sql.close()));
    this.clients.clear();
  }
}
