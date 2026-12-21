import type { SQL } from "bun";
import type { OperationsPools, ReadPool } from "./operations-pools";
import { observationErrorKind } from "./observation-write";

// Database-wide totals for this application's selected read pool only. Never
// read SQL text, client addresses, identifiers or operator supplied labels.
const counters = ["sessions", "idle", "idleTransaction", "executing", "waitingLock",
  "waitingIo", "writingClient", "readingClient", "otherActive", "oldestActiveMs"] as const;
type Counts = Record<typeof counters[number], number>;

export function pressureQuery(sql: SQL, role: ReadPool = "main") {
  return sql<Counts[]>`SELECT COUNT(*)::int AS sessions,
    COUNT(*) FILTER (WHERE state='idle')::int AS idle,
    COUNT(*) FILTER (WHERE state LIKE 'idle in transaction%')::int AS "idleTransaction",
    COUNT(*) FILTER (WHERE state='active' AND wait_event_type IS NULL)::int AS executing,
    COUNT(*) FILTER (WHERE state='active' AND wait_event_type IN ('Lock','LWLock'))::int AS "waitingLock",
    COUNT(*) FILTER (WHERE state='active' AND wait_event_type='IO')::int AS "waitingIo",
    COUNT(*) FILTER (WHERE state='active' AND wait_event='ClientWrite')::int AS "writingClient",
    COUNT(*) FILTER (WHERE state='active' AND wait_event='ClientRead')::int AS "readingClient",
    COUNT(*) FILTER (WHERE state='active' AND wait_event_type NOT IN ('Lock','LWLock','IO')
      AND wait_event NOT IN ('ClientRead','ClientWrite'))::int AS "otherActive",
    COALESCE(MAX(EXTRACT(EPOCH FROM (clock_timestamp()-query_start))*1000)
      FILTER (WHERE state='active'),0)::float8 AS "oldestActiveMs"
    FROM pg_stat_activity WHERE datname=current_database() AND usename=current_user
      AND application_name=${"api2business-operations-" + role} AND backend_type='client backend'`;
}

export class OperationsPressure {
  private pending = false;
  last: Record<string, unknown> | null = null;

  // The dashboard can saturate both main and history. Sample from an
  // independent ordinary pool while those reads are still outstanding.
  watch(pools: OperationsPools, role: ReadPool, timeoutMs: number) {
    if (role === "rates") return;
    return setTimeout(() => {
      void this.capture(pools, () => this.sample(pools, role, timeoutMs / 2), role);
    }, timeoutMs / 2);
  }

  private async sample(pools: OperationsPools, role: ReadPool, timeoutMs: number) {
    const query = pressureQuery(pools.get("observations"), role);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([Promise.resolve(query), new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(Object.assign(new Error("pressure timeout"), {name:"operations_read_timeout"}));
          try { query.cancel?.(); } catch (error) {
            console.warn(JSON.stringify({component:"operations-pressure-cancel",reason:observationErrorKind(error),valuesPrinted:false}));
          }
        }, timeoutMs);
      })]);
    } finally {
      clearTimeout(timer);
    }
  }

  async capture(pools: OperationsPools, load: () => Promise<Counts[]>, role: ReadPool = "main") {
    if (this.pending) return;
    this.pending = true;
    const start = performance.now();
    const generation = pools.generation[role];
    const event = {observedAt: new Date().toISOString(), generation, role, main: pools.reads.main.status(),
      historyActive: pools.reads.history.status().active, history: pools.reads.history.status()};
    try {
      const [row] = await load();
      if (!row || !counters.every(key => Number.isFinite(row[key]))) throw new Error("invalid activity summary");
      const counts = Object.fromEntries(counters.map(key => [key, Math.round(row[key])]));
      this.last = {...event, ok: true, counts};
    } catch (error) {
      this.last = {...event, ok: false, reason: observationErrorKind(error)};
    } finally {
      this.pending = false;
    }
    this.last.durationMs = Math.round(performance.now()-start);
    this.last.sameGeneration = generation === pools.generation[role];
    console.warn(JSON.stringify({component: "operations-database-pressure", ...this.last, valuesPrinted: false}));
  }
}
