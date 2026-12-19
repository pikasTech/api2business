import { SQL } from "bun";

// Bun 1.3.13 can assign a queued, ordinary statement to a connection
// handed straight from a busy query to a waiting begin(). reserve() uses
// the same queue. Never mix those two kinds of callers on one pool.
// Keep rate-read retirement independent of mutations and advisory locks.
// Keep the total at eight. A stalled dashboard read must not evict an
// in-flight HTTP sample, browser beacon or monitor heartbeat.
const limits = {main: 3, observations: 1, rates: 2, mutations: 1, priority: 1} as const;
type Role = keyof typeof limits;
export type ReadPool = "main" | "rates";
export type RecoverablePool = ReadPool | "observations";
export type OperationsSqlFactory = (url: string, max: number, prepare: boolean, role: Role) => SQL;

export class OperationsPools {
  private readonly clients = new Map<Role, SQL>();
  private readonly retiring = new Map<RecoverablePool, Promise<void>>();
  readonly generation = {main: 0, rates: 0, observations: 0};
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
      ...(role !== "priority" ? { idleTimeout: Math.ceil(this.idleMs / 1000) } : {}),
    });
    this.clients.set(role, sql);
    return sql;
  }

  status() {
    return { generation: this.generation.main, rateGeneration: this.generation.rates,
      observationGeneration: this.generation.observations,
      connectionRecycles: this.generation.main + this.generation.rates + this.generation.observations,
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
