import { webPerformanceSql, type WebSample } from "./web-performance";
import { recordPhase } from "./request-timing";
import { SQL } from "bun";
import { isRecoverableDatabaseConnectionError } from "./database-connection";
import { usageBalanceSourceAt } from "./upstream-wallet";

export type CashDirection = "income" | "expense";

export interface PriorityOptimizationQueueLease {
  queueName: "priority-optimization-global";
  queuedAt: string;
  acquiredAt: string;
  waitMs: number;
}

type OperationsSqlFactory = (databaseUrl: string, max: number, prepare: boolean) => SQL;

export function authoritativeUsageBalance(result: Record<string, unknown>): boolean {
  if (result.ok !== true) return false;
  const quota = result.quota && typeof result.quota === "object" && !Array.isArray(result.quota)
    ? result.quota as Record<string, unknown>
    : {};
  const remaining = quota.remaining == null || quota.remaining === "" ? NaN : Number(quota.remaining);
  if (String(quota.unit ?? "").toUpperCase() === "USD" && Number.isFinite(remaining)) return true;
  // Key-level unlimited quota is not a numeric wallet observation. Warning
  // wording varies across login/billing failures and must not grant authority.
  return false;
}

export function postgresBigintArrayLiteral(values: number[]): string {
  if (values.some((value) => !Number.isSafeInteger(value) || value <= 0)) {
    throw new Error("PostgreSQL bigint array values must be positive integers");
  }
  return `{${values.join(",")}}`;
}

export function parsePlanJsonField(planId: string, field: string, value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`priority plan ${planId} field ${field} contains invalid JSON`);
  }
}

export class OperationsStore {
  private sql: SQL;
  private priorityOptimizationQueueSql: SQL;
  private connectionGeneration = 0;
  private recyclePromise: Promise<void> | null = null;
  private closed = false;
  private readTimeouts = 0;
  private activeOperations = 0;
  private connectionRecycles = 0;
  private retirementFailures = 0;

  constructor(
    private readonly databaseUrl: string,
    private readonly sqlFactory?: OperationsSqlFactory,
    private readonly prepareStatements = false,
    private readonly readTimeoutMs = 15_000,
  ) {
    this.sql = this.createSql("main");
    this.priorityOptimizationQueueSql = this.createSql("priority");
  }

  async migrate(): Promise<void> {
    await this.sql.unsafe(`
      CREATE TABLE IF NOT EXISTS api2business_http_observations (
        completed_at timestamptz NOT NULL, instance_id text NOT NULL,
        path text NOT NULL, status integer NOT NULL, duration_ms double precision NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api2business_http_observations_time
        ON api2business_http_observations(completed_at);
      CREATE INDEX IF NOT EXISTS api2business_http_observations_path_time
        ON api2business_http_observations(path, completed_at);
      CREATE TABLE IF NOT EXISTS api2business_web_observations (
        sample_id uuid PRIMARY KEY, received_at timestamptz NOT NULL DEFAULT now(),
        page text NOT NULL, viewport text NOT NULL, source text NOT NULL, revision text NOT NULL,
        outcome text NOT NULL, cache text NOT NULL, final boolean NOT NULL, metrics jsonb NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api2business_web_observations_time ON api2business_web_observations(received_at);
      CREATE TABLE IF NOT EXISTS api2business_observer_instances (
        instance_id text PRIMARY KEY, started_at timestamptz NOT NULL,
        last_seen_at timestamptz NOT NULL, failed_writes integer NOT NULL DEFAULT 0
      );
      ALTER TABLE api2business_observer_instances
        ADD COLUMN IF NOT EXISTS failed_write_times jsonb;
      CREATE TABLE IF NOT EXISTS api2business_cash_entries (
        id uuid PRIMARY KEY,
        occurred_on date NOT NULL,
        direction text NOT NULL CHECK (direction IN ('income','expense')),
        category text NOT NULL,
        amount_cny numeric(14,2) NOT NULL CHECK (amount_cny > 0),
        description text NOT NULL,
        operator text NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        voided_at timestamptz,
        voided_by text,
        void_reason text
      );
      CREATE TABLE IF NOT EXISTS api2business_priority_plans (
        id uuid PRIMARY KEY,
        created_at timestamptz NOT NULL DEFAULT now(),
        expires_at timestamptz NOT NULL,
        created_by text NOT NULL,
        status text NOT NULL CHECK (status IN ('pending','applied','failed','expired')),
        recent_call_limit integer NOT NULL,
        priorities jsonb NOT NULL,
        result jsonb NOT NULL,
        applied_at timestamptz,
        apply_result jsonb
      );
      ALTER TABLE api2business_priority_plans
        ADD COLUMN IF NOT EXISTS trigger_type text NOT NULL DEFAULT 'manual';
      ALTER TABLE api2business_priority_plans
        ADD COLUMN IF NOT EXISTS completed_at timestamptz;
      ALTER TABLE api2business_priority_plans
        ADD COLUMN IF NOT EXISTS execution_started_at timestamptz;
      CREATE TABLE IF NOT EXISTS api2business_operation_audit (
        id uuid PRIMARY KEY,
        action text NOT NULL,
        status text NOT NULL,
        operator text NOT NULL,
        input_summary jsonb NOT NULL,
        result_summary jsonb NOT NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS api2business_api_cache (
        cache_key text PRIMARY KEY,
        status integer NOT NULL,
        headers jsonb NOT NULL,
        body text NOT NULL,
        cached_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS api2business_snapshots (
        snapshot_key text PRIMARY KEY,
        schema_version text NOT NULL,
        payload jsonb,
        captured_at timestamptz,
        refresh_started_at timestamptz,
        last_error text,
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS api2business_upstream_usage_cache (
        account_id bigint PRIMARY KEY,
        result jsonb NOT NULL,
        queried_at timestamptz NOT NULL DEFAULT now(),
        last_success_result jsonb,
        last_success_at timestamptz
      );
      ALTER TABLE api2business_upstream_usage_cache
        ADD COLUMN IF NOT EXISTS last_success_result jsonb;
      ALTER TABLE api2business_upstream_usage_cache
        ADD COLUMN IF NOT EXISTS last_success_at timestamptz;
      UPDATE api2business_upstream_usage_cache
      SET last_success_result=result, last_success_at=queried_at
      WHERE last_success_result IS NULL
        AND COALESCE((result->>'ok')::boolean, false)
        AND (
          (jsonb_typeof(result->'quota'->'remaining') = 'number'
            AND UPPER(COALESCE(result->'quota'->>'unit', '')) = 'USD')
        );
      UPDATE api2business_upstream_usage_cache
      SET last_success_result=NULL, last_success_at=NULL
      WHERE last_success_result->>'provider' = 'new-api'
        AND last_success_result->'quota'->>'remaining' IS NULL
        AND COALESCE(last_success_result->>'warning', '') LIKE '%只返回 API Key 配额%';
      CREATE TABLE IF NOT EXISTS api2business_upstream_quota_samples (
        sampled_at timestamptz NOT NULL,
        wallet_key text NOT NULL,
        account_id bigint NOT NULL,
        schedulable boolean NOT NULL,
        status text NOT NULL,
        provider text NOT NULL,
        probe_ok boolean NOT NULL,
        remaining_usd numeric,
        cny_per_usd numeric NOT NULL,
        remaining_cny numeric,
        source_queried_at timestamptz,
        api_amount_usd_total numeric,
        wallet_api_amount_usd_total numeric,
        account_cost_inputs jsonb NOT NULL DEFAULT '[]'::jsonb,
        PRIMARY KEY (sampled_at, wallet_key)
      );
      ALTER TABLE api2business_upstream_quota_samples
        ADD COLUMN IF NOT EXISTS api_amount_usd_total numeric;
      ALTER TABLE api2business_upstream_quota_samples
        ADD COLUMN IF NOT EXISTS wallet_api_amount_usd_total numeric;
      ALTER TABLE api2business_upstream_quota_samples
        ADD COLUMN IF NOT EXISTS account_cost_inputs jsonb NOT NULL DEFAULT '[]'::jsonb;
      CREATE INDEX IF NOT EXISTS api2business_upstream_quota_samples_wallet_time_idx
        ON api2business_upstream_quota_samples(wallet_key, sampled_at DESC);
      CREATE INDEX IF NOT EXISTS api2business_upstream_quota_samples_success_wallet_time_idx
        ON api2business_upstream_quota_samples(wallet_key, sampled_at DESC)
        WHERE probe_ok=true AND remaining_usd IS NOT NULL;
      CREATE INDEX IF NOT EXISTS api2business_upstream_quota_samples_time_idx
        ON api2business_upstream_quota_samples(sampled_at);
      CREATE TABLE IF NOT EXISTS api2business_oauth_runtime_samples (
        sampled_at timestamptz NOT NULL,
        profile text NOT NULL CHECK (profile IN ('codex','grok')),
        api_amount_usd_total numeric NOT NULL,
        expected_api_amount_usd numeric,
        remaining_expected_api_amount_usd numeric,
        account_count integer NOT NULL,
        normal_count integer NOT NULL,
        rate_limited_count integer NOT NULL,
        error_count integer NOT NULL,
        PRIMARY KEY (sampled_at, profile)
      );
      CREATE INDEX IF NOT EXISTS api2business_oauth_runtime_samples_profile_time_idx
        ON api2business_oauth_runtime_samples(profile, sampled_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_pool_quality_samples (
        sampled_at timestamptz NOT NULL,
        platform text NOT NULL DEFAULT 'codex' CHECK (platform ~ '^[a-z][a-z0-9-]{0,63}$'),
        raw_call_count integer NOT NULL DEFAULT 0,
        raw_success_requests integer NOT NULL DEFAULT 0,
        raw_failure_requests integer NOT NULL DEFAULT 0,
        raw_failover_requests integer NOT NULL DEFAULT 0,
        raw_failover_recovered integer NOT NULL DEFAULT 0,
        raw_first_token_samples integer NOT NULL DEFAULT 0,
        score numeric,
        grade text NOT NULL,
        observed_attempts numeric NOT NULL,
        success_requests numeric NOT NULL,
        failure_requests numeric NOT NULL,
        failure_rate numeric,
        failover_requests numeric NOT NULL,
        failover_recovered numeric NOT NULL,
        ttft_p95_ms integer,
        first_token_samples numeric NOT NULL DEFAULT 0,
        error_attribution_total numeric NOT NULL DEFAULT 0,
        error_attributed numeric NOT NULL DEFAULT 0,
        error_unattributed numeric NOT NULL DEFAULT 0,
        effective_sample_weight numeric NOT NULL DEFAULT 0,
        sample_weighting text NOT NULL DEFAULT 'recent-call-decay-buckets',
        participation jsonb NOT NULL
        ,PRIMARY KEY (sampled_at, platform)
      );
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS platform text NOT NULL DEFAULT 'codex';
      ALTER TABLE api2business_pool_quality_samples
        DROP CONSTRAINT IF EXISTS api2business_pool_quality_samples_platform_check;
      ALTER TABLE api2business_pool_quality_samples
        DROP CONSTRAINT IF EXISTS api2business_pool_quality_samples_pkey;
      ALTER TABLE api2business_pool_quality_samples
        ADD CONSTRAINT api2business_pool_quality_samples_pkey PRIMARY KEY (sampled_at, platform);
      -- Deployments briefly used duration_* columns. Add the canonical TTFT
      -- columns back in place before querying without dropping old diagnostics.
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_first_token_samples integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS ttft_p95_ms integer;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS first_token_samples numeric NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN observed_attempts TYPE numeric USING observed_attempts::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN success_requests TYPE numeric USING success_requests::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN failure_requests TYPE numeric USING failure_requests::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN failover_requests TYPE numeric USING failover_requests::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN failover_recovered TYPE numeric USING failover_recovered::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN first_token_samples TYPE numeric USING first_token_samples::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS error_attribution_total integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS error_attributed integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS error_unattributed integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN error_attribution_total TYPE numeric USING error_attribution_total::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN error_attributed TYPE numeric USING error_attributed::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ALTER COLUMN error_unattributed TYPE numeric USING error_unattributed::numeric;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS effective_sample_weight numeric NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_call_count integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_success_requests integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_failure_requests integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_failover_requests integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS raw_failover_recovered integer NOT NULL DEFAULT 0;
      ALTER TABLE api2business_pool_quality_samples
        ADD COLUMN IF NOT EXISTS sample_weighting text NOT NULL DEFAULT 'recent-call-decay-buckets';
      ALTER TABLE api2business_pool_quality_samples
        ADD CONSTRAINT api2business_pool_quality_samples_platform_check
        CHECK (platform ~ '^[a-z][a-z0-9-]{0,63}$') NOT VALID;
      CREATE INDEX IF NOT EXISTS api2business_pool_quality_samples_time_idx
        ON api2business_pool_quality_samples(sampled_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_bugteam_cost_samples (
        sampled_at timestamptz NOT NULL,
        product text NOT NULL,
        status text NOT NULL CHECK (status IN ('ok','empty','error')),
        available integer,
        unit_price_cny numeric,
        minimum_unit_price_cny numeric,
        maximum_unit_price_cny numeric,
        minimum_remaining_seconds integer,
        maximum_remaining_seconds integer,
        expected_cost_cny_per_api_usd numeric,
        minimum_expected_cost_cny_per_api_usd numeric,
        maximum_expected_cost_cny_per_api_usd numeric,
        fill_rate_api_usd_per_hour numeric,
        error_summary text,
        PRIMARY KEY (sampled_at, product)
      );
      CREATE INDEX IF NOT EXISTS api2business_bugteam_cost_samples_product_time_idx
        ON api2business_bugteam_cost_samples(product, sampled_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_idle_probe_rounds (
        id uuid PRIMARY KEY,
        operation_id text NOT NULL UNIQUE,
        scope text NOT NULL DEFAULT 'codex',
        trigger_type text NOT NULL CHECK (trigger_type IN ('manual','automatic')),
        started_at timestamptz NOT NULL,
        completed_at timestamptz NOT NULL,
        status text NOT NULL CHECK (status IN ('succeeded','partial','failed','skipped')),
        planned_count integer NOT NULL,
        ready_count integer NOT NULL,
        attempted_count integer NOT NULL,
        succeeded_count integer NOT NULL,
        failed_count integer NOT NULL,
        unready_count integer NOT NULL,
        duration_ms integer NOT NULL,
        error_summary text
      );
      ALTER TABLE api2business_idle_probe_rounds
        ADD COLUMN IF NOT EXISTS scope text NOT NULL DEFAULT 'codex';
      ALTER TABLE api2business_idle_probe_rounds
        ADD COLUMN IF NOT EXISTS request_evidence jsonb NOT NULL DEFAULT '[]'::jsonb;
      UPDATE api2business_idle_probe_rounds
      SET status = 'failed',
          error_summary = COALESCE(error_summary, '探活计划存在未就绪账号')
      WHERE status = 'succeeded'
        AND planned_count > 0
        AND ready_count = 0
        AND attempted_count = 0
        AND unready_count > 0;
      CREATE INDEX IF NOT EXISTS api2business_idle_probe_rounds_scope_started_at_idx
        ON api2business_idle_probe_rounds(scope, started_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_upstream_benchmark_runs (
        id uuid PRIMARY KEY,
        account_id bigint NOT NULL,
        provider text NOT NULL,
        benchmark_version text NOT NULL,
        model text NOT NULL,
        state text NOT NULL CHECK (state IN ('running','succeeded','failed')),
        score numeric(6,2),
        dimensions jsonb NOT NULL DEFAULT '{}'::jsonb,
        probes jsonb NOT NULL DEFAULT '[]'::jsonb,
        requested_at timestamptz NOT NULL DEFAULT now(),
        completed_at timestamptz,
        duration_ms integer,
        error_summary text
      );
      CREATE INDEX IF NOT EXISTS api2business_upstream_benchmark_account_time
        ON api2business_upstream_benchmark_runs (account_id, requested_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_upstream_benchmark_events (
        id bigserial PRIMARY KEY,
        run_id uuid NOT NULL REFERENCES api2business_upstream_benchmark_runs(id) ON DELETE CASCADE,
        sequence integer NOT NULL,
        occurred_at timestamptz NOT NULL DEFAULT now(),
        stage text NOT NULL,
        probe_id text,
        level text NOT NULL CHECK (level IN ('info','success','error')),
        message text NOT NULL,
        duration_ms integer,
        details jsonb NOT NULL DEFAULT '{}'::jsonb,
        UNIQUE (run_id, sequence)
      );
      CREATE INDEX IF NOT EXISTS api2business_upstream_benchmark_events_run_sequence
        ON api2business_upstream_benchmark_events (run_id, sequence);
      CREATE INDEX IF NOT EXISTS api2business_idle_probe_rounds_started_at_idx
        ON api2business_idle_probe_rounds(started_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_upstream_model_sync_rounds (
        id uuid PRIMARY KEY,
        operation_id text NOT NULL UNIQUE,
        scope text NOT NULL,
        platform text NOT NULL,
        trigger_type text NOT NULL CHECK (trigger_type IN ('manual','automatic')),
        started_at timestamptz NOT NULL,
        completed_at timestamptz,
        status text NOT NULL CHECK (status IN ('planned','running','succeeded','partial','failed','skipped')),
        batch_size integer NOT NULL,
        selected_count integer NOT NULL DEFAULT 0,
        attempted_count integer NOT NULL DEFAULT 0,
        succeeded_count integer NOT NULL DEFAULT 0,
        failed_count integer NOT NULL DEFAULT 0,
        changed_account_count integer NOT NULL DEFAULT 0,
        changed_model_count integer NOT NULL DEFAULT 0,
        cursor_before integer,
        cursor_after integer,
        duration_ms integer,
        error_summary text,
        created_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS api2business_upstream_model_sync_rounds_scope_started_idx
        ON api2business_upstream_model_sync_rounds(scope, started_at DESC);
      CREATE TABLE IF NOT EXISTS api2business_upstream_model_sync_accounts (
        id bigserial PRIMARY KEY,
        round_id uuid NOT NULL REFERENCES api2business_upstream_model_sync_rounds(id) ON DELETE CASCADE,
        account_id bigint NOT NULL,
        account_name text NOT NULL,
        status text NOT NULL CHECK (status IN ('planned','running','succeeded','failed')),
        model_count_before integer,
        model_count_after integer,
        changed_model_count integer NOT NULL DEFAULT 0,
        error_summary text,
        started_at timestamptz,
        completed_at timestamptz
      );
      CREATE INDEX IF NOT EXISTS api2business_upstream_model_sync_accounts_round_idx
        ON api2business_upstream_model_sync_accounts(round_id, id);
      CREATE INDEX IF NOT EXISTS api2business_cash_entries_occurred_on_idx
        ON api2business_cash_entries(occurred_on DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS api2business_operation_audit_created_at_idx
        ON api2business_operation_audit(created_at DESC);
    `);
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.recyclePromise) await this.recyclePromise;
    await Promise.all([this.sql.close(), this.priorityOptimizationQueueSql.close()]);
  }

  async health(): Promise<void> {
    await this.readQuery(() => this.sql`SELECT 1 AS ok`, Math.min(this.readTimeoutMs, 4_000));
  }

  async recoverConnection(error: unknown): Promise<boolean> {
    if (!isRecoverableDatabaseConnectionError(error)) return false;
    // A concurrent request may already have replaced the stale pool. Probing the
    // current generation avoids recycling that fresh pool for a late old error.
    await this.health();
    return true;
  }

  async getApiCache(key: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT cache_key, status, headers, body, cached_at
      FROM api2business_api_cache WHERE cache_key=${key}
    `);
    return row ?? null;
  }

  async setApiCache(key: string, status: number, headers: Record<string, string>, body: string) {
    return await this.withConnectionRecovery(async () => {
      const [row] = await this.sql`
        INSERT INTO api2business_api_cache (cache_key, status, headers, body, cached_at)
        VALUES (${key}, ${status}, ${JSON.stringify(headers)}::text::jsonb, ${body}, now())
        ON CONFLICT (cache_key) DO UPDATE SET
          status=EXCLUDED.status, headers=EXCLUDED.headers, body=EXCLUDED.body, cached_at=now()
        RETURNING status, headers, body, cached_at
      `;
      if (!row) throw new Error("缓存写入未返回已保存的快照");
      return row;
    });
  }

  private createSql(role: "main" | "priority"): SQL {
    const max = role === "main" ? 4 : 1;
    if (this.sqlFactory) return this.sqlFactory(this.databaseUrl, max, this.prepareStatements);
    return new SQL(this.databaseUrl, {
      max, prepare: this.prepareStatements,
      connection: { application_name: `api2business-operations-${role}` },
      // A reserved session can be idle while its advisory lock is in use.
      ...(role === "main" ? { idleTimeout: Math.ceil(this.readTimeoutMs / 1000) } : {}),
    });
  }

  connectionStatus() {
    return { generation: this.connectionGeneration, connectionRecycles: this.connectionRecycles,
      retirementFailures: this.retirementFailures,
      readTimeouts: this.readTimeouts, readTimeoutMs: this.readTimeoutMs, recovering: this.recyclePromise !== null };
  }

  async readWithConnectionRecovery<T>(operation: () => Promise<T>): Promise<T> {
    return await this.withConnectionRecovery(() => this.readDeadline(operation(), this.readTimeoutMs));
  }

  private async readQuery<T>(query: () => PromiseLike<T> & { cancel?: () => void }, timeoutMs = this.readTimeoutMs): Promise<T> {
    const atCall = new Error();
    return await this.withConnectionRecovery(async () => {
      const startedAt = performance.now();
      try {
        return await this.readDeadline(query(), timeoutMs);
      } catch (error) {
        const caller = atCall.stack?.split("\n")[2]?.trim() ?? "unknown";
        console.error(JSON.stringify({ ok: false, component: "operations-database-read",
          caller, durationMs: Math.round(performance.now() - startedAt),
          errorType: error instanceof Error ? error.name : "unknown", valuesPrinted: false }));
        throw error;
      } finally { recordPhase("ops_max", performance.now() - startedAt); }
    }, timeoutMs < this.readTimeoutMs);
  }

  private async persistQuery<T>(query: () => PromiseLike<T> & { cancel?: () => void }): Promise<T> {
    const generation = this.connectionGeneration;
    try {
      return await this.readDeadline(query(), this.readTimeoutMs);
    } catch (error) {
      if (isRecoverableDatabaseConnectionError(error) || (error instanceof Error && error.name === "operations_read_timeout")) {
        await this.recycleConnections(generation);
      }
      // A lost write acknowledgement is not permission to replay a business mutation.
      throw error;
    }
  }

  private async readDeadline<T>(query: PromiseLike<T> & { cancel?: () => void }, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const businessRead = timeoutMs === this.readTimeoutMs;
    if (businessRead) this.activeOperations++;
    try {
      return await Promise.race([
        Promise.resolve(query),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            this.readTimeouts += 1;
            const error = Object.assign(new Error(`经营库读取超过 ${timeoutMs}ms`), { name: "operations_read_timeout" });
            reject(error);
            try { query.cancel?.(); } catch { /* Pool retirement below also terminates the stale query. */ }
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      if (businessRead) this.activeOperations--;
    }
  }

  private async withConnectionRecovery<T>(operation: () => Promise<T>, shortProbe = false): Promise<T> {
    // A readiness SELECT can time out in the queue before the data queries
    // have reached their own deadline. Never disconnect those queries just
    // because of the shorter probe. Genuine connection errors still recycle.
    const recover = async (error: unknown, generation: number) => {
      const timeout = error instanceof Error && error.name === "operations_read_timeout";
      if (!timeout && !isRecoverableDatabaseConnectionError(error)) throw error;
      if (shortProbe && timeout && this.activeOperations > 0) return;
      await this.recycleConnections(generation);
    };
    const observedGeneration = this.connectionGeneration;
    try {
      return await operation();
    } catch (error) {
      await recover(error, observedGeneration);
      const retryGeneration = this.connectionGeneration;
      try {
        return await operation();
      } catch (retryError) {
        await recover(retryError, retryGeneration);
        throw retryError;
      }
    }
  }

  private async recycleConnections(observedGeneration: number): Promise<void> {
    while (this.recyclePromise) await this.recyclePromise;
    if (this.closed || observedGeneration !== this.connectionGeneration) return;
    const recycle = (async () => {
      const expiredSql = this.sql;
      // Main reads must not release the independent priority-operation advisory lock.
      this.sql = this.createSql("main");
      this.connectionGeneration += 1;
      this.connectionRecycles += 1;
      // Bun 1.3.13 treats zero as an unbounded drain when work is pending.
      // The driver deadline closes sockets. The outer timer only bounds our wait.
      let timer: ReturnType<typeof setTimeout> | undefined;
      let retirement = "closed";
      try {
        retirement = await Promise.race([
          expiredSql.close({ timeout: 1 }).then(() => "closed"),
          new Promise<string>(resolve => { timer = setTimeout(() => resolve("unconfirmed"), 1500); }),
        ]);
      } catch {
        retirement = "failed";
      } finally {
        if (timer) clearTimeout(timer);
      }
      if (retirement !== "closed") this.retirementFailures++;
      console.error(JSON.stringify({ ok: retirement === "closed", component: "operations-database-recovery",
        generation: this.connectionGeneration, readTimeouts: this.readTimeouts,
        retirement, retirementFailures: this.retirementFailures, valuesPrinted: false }));
    })();
    this.recyclePromise = recycle;
    try {
      await recycle;
    } finally {
      if (this.recyclePromise === recycle) this.recyclePromise = null;
    }
  }

  async observeHttp(completedAt: string, instanceId: string, path: string, status: number, durationMs: number) {
    await this.persistQuery(() => this.sql`INSERT INTO api2business_http_observations
      (completed_at,instance_id,path,status,duration_ms)
      VALUES (${completedAt},${instanceId},${path},${status},${durationMs})`);
  }

  async observeWeb(sample: WebSample) {
    // At most one visit per document. A pagehide delivery may arrive first.
    await this.persistQuery(() => this.sql`
      INSERT INTO api2business_web_observations AS previous
        (sample_id,page,viewport,source,revision,outcome,cache,final,metrics)
      VALUES (${sample.id}::uuid,${sample.page},${sample.viewport},${sample.source},${sample.revision},
        ${sample.outcome},${sample.cache},${sample.final},${JSON.stringify(sample.metrics)}::text::jsonb)
      ON CONFLICT(sample_id) DO UPDATE SET metrics=previous.metrics || EXCLUDED.metrics, final=true
      WHERE NOT previous.final AND EXCLUDED.final
        AND previous.page=EXCLUDED.page AND previous.source=EXCLUDED.source
        AND previous.revision=EXCLUDED.revision AND previous.viewport=EXCLUDED.viewport
        AND previous.outcome=EXCLUDED.outcome`);
  }

  async webPerformance(start: string, end: string) {
    return Array.from(await this.readQuery(() => this.sql.unsafe(webPerformanceSql, [start,end])));
  }

  async observeInstance(instanceId: string, startedAt: string, failedWrites: number, retentionDays: number, failedWriteTimes: string[] | null = null) {
    await this.persistQuery(() => this.sql`INSERT INTO api2business_observer_instances (instance_id,started_at,last_seen_at,failed_writes,failed_write_times)
      VALUES (${instanceId},${startedAt},now(),${failedWrites},${failedWriteTimes===null?null:JSON.stringify(failedWriteTimes)}::jsonb) ON CONFLICT (instance_id)
      DO UPDATE SET last_seen_at=now(),failed_writes=EXCLUDED.failed_writes,failed_write_times=EXCLUDED.failed_write_times`);
    await this.persistQuery(() => this.sql`WITH retired AS (
      DELETE FROM api2business_web_observations WHERE received_at < now()-${retentionDays}*interval '1 day'
    ) DELETE FROM api2business_http_observations WHERE completed_at < now()-${retentionDays}*interval '1 day'`);
  }

  async observedCostRates(start: string, end: string) {
    return await this.readQuery(() => this.sql`
      WITH RECURSIVE anchors AS (
        -- The wallet/time index can jump to the next wallet after each anchor.
        (SELECT wallet_key, sampled_at FROM api2business_upstream_quota_samples
         WHERE sampled_at<${start} AND sampled_at>=${start}::timestamptz - interval '30 days'
         ORDER BY wallet_key, sampled_at DESC LIMIT 1)
        UNION ALL
        SELECT candidate.wallet_key,candidate.sampled_at FROM anchors previous
        CROSS JOIN LATERAL (
          SELECT wallet_key,sampled_at FROM api2business_upstream_quota_samples
          WHERE wallet_key > previous.wallet_key
            AND sampled_at<${start} AND sampled_at>=${start}::timestamptz - interval '30 days'
          ORDER BY wallet_key, sampled_at DESC LIMIT 1
        ) candidate
      ), selected_rounds AS MATERIALIZED (
        SELECT DISTINCT sampled_at FROM anchors
        WHERE sampled_at<${start}::timestamptz - interval '4 days'
      ), evidence AS (
        -- New rounds can be read directly. Older anchors must retain all
        -- wallets at the same timestamp, even if only one wallet picked it.
        SELECT sampled_at,cny_per_usd,account_cost_inputs FROM api2business_upstream_quota_samples
        WHERE sampled_at<${end} AND sampled_at>=${start}::timestamptz - interval '4 days'
        UNION ALL
        SELECT s.sampled_at,s.cny_per_usd,s.account_cost_inputs FROM api2business_upstream_quota_samples s
        JOIN selected_rounds USING (sampled_at)
      ), per_sample AS (
        SELECT (i->>'accountId')::bigint AS account_id, s.sampled_at AS at,
          MAX(CASE WHEN (i->>'costRateCnyPerApiUsd')::numeric>0
            THEN (i->>'costRateCnyPerApiUsd')::double precision END) AS rate_cny,
          MAX(CASE WHEN s.cny_per_usd>0 THEN s.cny_per_usd::double precision END) AS wallet_rate_cny
        FROM evidence s CROSS JOIN LATERAL jsonb_array_elements(s.account_cost_inputs) i
        GROUP BY 1,2
      ), compared AS (
        SELECT *, LAG(rate_cny) OVER w AS prior_rate, LAG(wallet_rate_cny) OVER w AS prior_wallet,
          LAG(at) OVER w AS prior_at
        FROM per_sample WINDOW w AS (PARTITION BY account_id ORDER BY at)
      ), differences AS MATERIALIZED (
        -- Keep the first row even if it is unpriced: the wallet-only fallback
        -- applies to an absent account, never an observed but unpriced one.
        SELECT account_id,at,rate_cny,wallet_rate_cny FROM compared
        WHERE prior_at IS NULL
           OR (rate_cny IS NOT NULL AND rate_cny IS DISTINCT FROM prior_rate)
           OR (wallet_rate_cny IS NOT NULL AND wallet_rate_cny IS DISTINCT FROM prior_wallet)
      ), raw_accounts AS MATERIALIZED (
        SELECT DISTINCT account_id FROM differences
      ), candidates AS (
        SELECT account_id,at,rate_cny,wallet_rate_cny FROM differences
        UNION ALL
        SELECT c.account_id,w.at,NULL::double precision,w.cny_per_usd::double precision
        FROM api2business_upstream_usage_cache c
        JOIN LATERAL (
          SELECT s.sampled_at AS at,s.cny_per_usd FROM api2business_upstream_quota_samples s
          WHERE s.wallet_key=COALESCE(c.result->>'walletKey','') AND s.cny_per_usd>0
          ORDER BY s.sampled_at LIMIT 1
        ) w ON true
        LEFT JOIN raw_accounts r USING (account_id)
        WHERE r.account_id IS NULL
      ), filled AS (
        SELECT account_id,at,rate_cny,wallet_rate_cny,
          COUNT(rate_cny) OVER w AS rate_group,COUNT(wallet_rate_cny) OVER w AS wallet_group
        FROM candidates WINDOW w AS (PARTITION BY account_id ORDER BY at)
      ), carried AS (
        SELECT account_id,at,
          MAX(rate_cny) OVER (PARTITION BY account_id,rate_group) AS rate_cny,
          MAX(wallet_rate_cny) OVER (PARTITION BY account_id,wallet_group) AS wallet_rate_cny
        FROM filled
      ), changes AS (
        SELECT *,LAG(rate_cny) OVER w AS previous_rate,LAG(wallet_rate_cny) OVER w AS previous_wallet_rate
        FROM carried WINDOW w AS (PARTITION BY account_id ORDER BY at)
      ), events AS MATERIALIZED (
        SELECT account_id,at,rate_cny,wallet_rate_cny FROM changes
        WHERE previous_rate IS DISTINCT FROM rate_cny OR previous_wallet_rate IS DISTINCT FROM wallet_rate_cny
      ), carried_before_window AS (
        -- Emit the last known rate at the window edge so consumers can carry
        -- it across the boundary without needing the full prior history.
        SELECT DISTINCT ON (account_id) account_id,${start}::timestamptz AS at,rate_cny,wallet_rate_cny
        FROM events WHERE at<${start}
        ORDER BY account_id,at DESC
      ) SELECT * FROM carried_before_window
        UNION ALL SELECT * FROM events WHERE at>=${start}
      ORDER BY account_id,at
    `);
  }

  async httpObservationFacts(start: string, end: string) {
    const [row] = await this.readQuery(() => this.sql`SELECT COUNT(*)::int AS requests,
      COUNT(*) FILTER (WHERE status>=500)::int AS failed,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS latency_p95_ms,
      MIN(completed_at) AS first_request_at, MAX(completed_at) AS last_request_at
      FROM api2business_http_observations WHERE completed_at>=${start} AND completed_at<${end}`);
    const pathBreakdown = await this.readQuery(() => this.sql`SELECT path,COUNT(*)::int AS requests,
      COUNT(*) FILTER (WHERE status>=500)::int AS failed,
      percentile_cont(0.50) WITHIN GROUP (ORDER BY duration_ms) AS latency_p50_ms,
      percentile_cont(0.95) WITHIN GROUP (ORDER BY duration_ms) AS latency_p95_ms,
      MAX(duration_ms) AS latency_max_ms
      FROM api2business_http_observations
      WHERE completed_at>=${start} AND completed_at<${end}
      GROUP BY path ORDER BY latency_p95_ms DESC,path`);
    const httpFailures = await this.readQuery(() => this.sql`SELECT completed_at,path,status,duration_ms,instance_id
      FROM api2business_http_observations
      WHERE completed_at>=${start} AND completed_at<${end} AND status>=500
      ORDER BY completed_at,path LIMIT 100`);
    const instances = await this.readQuery(() => this.sql`SELECT instance_id,started_at,last_seen_at,failed_writes,failed_write_times
      FROM api2business_observer_instances WHERE started_at<${end} AND last_seen_at>=${start}
      ORDER BY started_at`);
    return { ...row, pathBreakdown: Array.from(pathBreakdown), httpFailures: Array.from(httpFailures), instances: Array.from(instances) };
  }

  async getSnapshot(key: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT snapshot_key, schema_version, payload, captured_at, refresh_started_at,
        last_error, updated_at
      FROM api2business_snapshots WHERE snapshot_key=${key}
    `);
    return row ?? null;
  }

  async beginSnapshotRefresh(key: string, schemaVersion: string, startedAt: string) {
    await this.persistQuery(() => this.sql`
      INSERT INTO api2business_snapshots
        (snapshot_key, schema_version, refresh_started_at, last_error, updated_at)
      VALUES (${key}, ${schemaVersion}, ${startedAt}, NULL, now())
      ON CONFLICT (snapshot_key) DO UPDATE SET
        schema_version=EXCLUDED.schema_version,
        refresh_started_at=EXCLUDED.refresh_started_at,
        last_error=NULL,
        updated_at=now()
    `);
  }

  async completeSnapshot(key: string, schemaVersion: string, payload: Record<string, unknown>, capturedAt: string) {
    await this.persistQuery(() => this.sql`
      INSERT INTO api2business_snapshots
        (snapshot_key, schema_version, payload, captured_at, refresh_started_at, last_error, updated_at)
      VALUES (${key}, ${schemaVersion}, ${payload}::jsonb, ${capturedAt}, NULL, NULL, now())
      ON CONFLICT (snapshot_key) DO UPDATE SET
        schema_version=EXCLUDED.schema_version,
        payload=EXCLUDED.payload,
        captured_at=EXCLUDED.captured_at,
        refresh_started_at=NULL,
        last_error=NULL,
        updated_at=now()
    `);
  }

  async failSnapshotRefresh(key: string, schemaVersion: string, error: string) {
    await this.sql`
      INSERT INTO api2business_snapshots
        (snapshot_key, schema_version, refresh_started_at, last_error, updated_at)
      VALUES (${key}, ${schemaVersion}, NULL, ${error.slice(0, 500)}, now())
      ON CONFLICT (snapshot_key) DO UPDATE SET
        schema_version=EXCLUDED.schema_version,
        refresh_started_at=NULL,
        last_error=EXCLUDED.last_error,
        updated_at=now()
    `;
  }

  async getUpstreamUsageCache(accountIds: number[]) {
    if (!accountIds.length) return await this.readQuery(() => this.sql`
      SELECT account_id, result, queried_at, last_success_result, last_success_at
      FROM api2business_upstream_usage_cache ORDER BY account_id
    `);
    const accountIdArray = postgresBigintArrayLiteral(accountIds);
    return await this.readQuery(() => this.sql`
      SELECT account_id, result, queried_at, last_success_result, last_success_at
      FROM api2business_upstream_usage_cache
      WHERE account_id = ANY(${accountIdArray}::bigint[]) ORDER BY account_id
    `);
  }

  async setUpstreamUsageCache(results: Array<Record<string, unknown>>, samples: import("./upstream-quota-monitor").UpstreamQuotaSample[] = [], apiAmountUsdTotal: number | null = null) {
    await this.sql.begin(async (tx) => {
      for (const result of results) {
        const accountId = Number(result.accountId);
        if (!Number.isSafeInteger(accountId) || accountId <= 0) continue;
        const hasAuthoritativeBalance = authoritativeUsageBalance(result);
        await tx`
          INSERT INTO api2business_upstream_usage_cache (
            account_id, result, queried_at, last_success_result, last_success_at
          ) VALUES (
            ${accountId}, ${result}::jsonb, now(),
            ${hasAuthoritativeBalance ? result : null}::jsonb,
            ${hasAuthoritativeBalance ? usageBalanceSourceAt(result, new Date()) : null}::timestamptz
          )
          ON CONFLICT (account_id) DO UPDATE SET
            result=EXCLUDED.result,
            queried_at=now(),
            last_success_result=CASE
              WHEN ${hasAuthoritativeBalance} THEN EXCLUDED.result
              ELSE api2business_upstream_usage_cache.last_success_result
            END,
            last_success_at=CASE
              WHEN ${hasAuthoritativeBalance} THEN EXCLUDED.last_success_at
              ELSE api2business_upstream_usage_cache.last_success_at
            END
        `;
      }
      for (const sample of samples) {
        await tx`
          INSERT INTO api2business_upstream_quota_samples (
            sampled_at, wallet_key, account_id, schedulable, status, provider,
            probe_ok, remaining_usd, cny_per_usd, remaining_cny, source_queried_at,
            api_amount_usd_total, wallet_api_amount_usd_total, account_cost_inputs
          ) VALUES (${sample.sampledAt}, ${sample.walletKey}, ${sample.accountId},
            ${sample.schedulable}, ${sample.status}, ${sample.provider}, ${sample.probeOk},
            ${sample.remainingUsd}, ${sample.cnyPerUsd}, ${sample.remainingCny}, ${sample.sourceQueriedAt},
            ${apiAmountUsdTotal}, ${sample.walletApiAmountUsdTotal ?? null}, ${sample.accountCostInputs ?? []}::jsonb)
          ON CONFLICT (sampled_at, wallet_key) DO NOTHING
        `;
      }
    });
  }

  async walletFlowSamples(start: string, end: string) {
    return await this.readQuery(() => this.sql`
      SELECT wallet_key, COALESCE(source_queried_at,sampled_at) AS at, remaining_usd, cny_per_usd
      FROM api2business_upstream_quota_samples
      WHERE sampled_at >= ${start} AND sampled_at < ${end}
        AND probe_ok AND remaining_usd IS NOT NULL
        AND COALESCE(source_queried_at,sampled_at) >= ${start}
        AND COALESCE(source_queried_at,sampled_at) < ${end}
      ORDER BY at, sampled_at DESC, wallet_key
    `);
  }

  async getUpstreamQuotaSamples(hours: number) {
    return await this.readQuery(() => this.sql`
      SELECT sampled_at, wallet_key, account_id, schedulable, status, provider,
        probe_ok, remaining_usd, cny_per_usd, remaining_cny, source_queried_at,
        api_amount_usd_total, wallet_api_amount_usd_total, account_cost_inputs
      FROM api2business_upstream_quota_samples
      JOIN (
        -- The partial index is ordered by wallet and newest sample. Step to
        -- the next wallet after each anchor instead of walking every old row.
        WITH RECURSIVE anchors AS (
          (
            SELECT wallet_key, sampled_at
            FROM api2business_upstream_quota_samples
            WHERE probe_ok=true AND remaining_usd IS NOT NULL
              AND sampled_at < now() - (${hours}::text || ' hours')::interval
            ORDER BY wallet_key, sampled_at DESC LIMIT 1
          )
          UNION ALL
          SELECT candidate.wallet_key, candidate.sampled_at FROM anchors previous
          CROSS JOIN LATERAL (
            SELECT wallet_key, sampled_at
            FROM api2business_upstream_quota_samples
            WHERE wallet_key > previous.wallet_key AND probe_ok=true AND remaining_usd IS NOT NULL
              AND sampled_at < now() - (${hours}::text || ' hours')::interval
            ORDER BY wallet_key, sampled_at DESC LIMIT 1
          ) candidate
        )
        SELECT sampled_at FROM api2business_upstream_quota_samples
        WHERE sampled_at >= now() - (${hours}::text || ' hours')::interval
        UNION
        SELECT sampled_at FROM anchors
        UNION
        SELECT sampled_at FROM (
          SELECT DISTINCT sampled_at FROM api2business_upstream_quota_samples
          ORDER BY sampled_at DESC LIMIT 13
        ) recent
      ) selected_rounds USING (sampled_at)
      ORDER BY sampled_at, wallet_key
    `);
  }

  async getLatestSuccessfulUpstreamQuotaSamples() {
    return await this.readQuery(() => this.sql`
      SELECT DISTINCT ON (wallet_key)
        sampled_at, wallet_key, account_id, remaining_usd, cny_per_usd,
        remaining_cny, source_queried_at, account_cost_inputs, probe_ok
      FROM api2business_upstream_quota_samples
      WHERE probe_ok=true AND remaining_cny IS NOT NULL
      ORDER BY wallet_key, sampled_at DESC
    `);
  }

  async addOAuthRuntimeSamples(samples: import("./oauth-runtime-monitor").OAuthRuntimeSample[]) {
    await this.sql.begin(async (tx) => {
      for (const sample of samples) {
        await tx`
          INSERT INTO api2business_oauth_runtime_samples (
            sampled_at, profile, api_amount_usd_total, expected_api_amount_usd,
            remaining_expected_api_amount_usd, account_count, normal_count,
            rate_limited_count, error_count
          ) VALUES (${sample.sampledAt}, ${sample.profile}, ${sample.apiAmountUsdTotal},
            ${sample.expectedApiAmountUsd}, ${sample.remainingExpectedApiAmountUsd},
            ${sample.accountCount}, ${sample.normalCount}, ${sample.rateLimitedCount}, ${sample.errorCount})
          ON CONFLICT (sampled_at, profile) DO NOTHING
        `;
      }
    });
  }

  async getOAuthRuntimeSamples(profile: "codex" | "grok", hours: number) {
    return await this.readQuery(() => this.sql`
      SELECT sampled_at, profile, api_amount_usd_total, expected_api_amount_usd,
        remaining_expected_api_amount_usd, account_count, normal_count,
        rate_limited_count, error_count
      FROM api2business_oauth_runtime_samples
      WHERE profile=${profile}
        AND (sampled_at >= now() - (${hours}::text || ' hours')::interval
          OR sampled_at IN (
            SELECT sampled_at FROM api2business_oauth_runtime_samples
            WHERE profile=${profile} ORDER BY sampled_at DESC LIMIT 13
          ))
      ORDER BY sampled_at
    `);
  }

  async addPoolQualitySample(sample: import("./pool-quality-monitor").PoolQualitySample) {
    await this.sql`
      INSERT INTO api2business_pool_quality_samples (
        sampled_at, platform, raw_call_count, raw_success_requests, raw_failure_requests,
        raw_failover_requests, raw_failover_recovered, raw_first_token_samples,
        score, grade, observed_attempts, success_requests, failure_requests,
        failure_rate, failover_requests, failover_recovered, ttft_p95_ms,
        first_token_samples, error_attribution_total, error_attributed, error_unattributed,
        effective_sample_weight, sample_weighting, participation
      ) VALUES (${sample.sampledAt}, ${sample.platform}, ${sample.rawCallCount}, ${sample.rawSuccessRequests},
        ${sample.rawFailureRequests}, ${sample.rawFailoverRequests}, ${sample.rawFailoverRecovered},
        ${sample.rawFirstTokenSamples}, ${sample.score}, ${sample.grade}, ${sample.observedAttempts},
        ${sample.successRequests}, ${sample.failureRequests}, ${sample.failureRate},
        ${sample.failoverRequests}, ${sample.failoverRecovered}, ${sample.ttftP95Ms},
        ${sample.firstTokenSamples}, ${sample.errorAttribution.total},
        ${sample.errorAttribution.attributed}, ${sample.errorAttribution.unattributed},
        ${sample.effectiveSampleWeight}, ${sample.sampleWeighting},
        ${sample.participation}::jsonb)
      ON CONFLICT (sampled_at, platform) DO NOTHING
    `;
  }

  async getPoolQualitySamples(hours: number, platform = "codex") {
    return await this.readQuery(() => this.sql`
      SELECT sampled_at, platform, raw_call_count, raw_success_requests, raw_failure_requests,
        raw_failover_requests, raw_failover_recovered, raw_first_token_samples,
        score, grade, observed_attempts, success_requests,
        failure_requests, failure_rate, failover_requests, failover_recovered,
        ttft_p95_ms, first_token_samples, error_attribution_total, error_attributed,
        error_unattributed, effective_sample_weight, sample_weighting, participation
      FROM api2business_pool_quality_samples
      WHERE platform = ${platform}
        AND (sampled_at >= now() - (${hours}::text || ' hours')::interval
         OR sampled_at IN (
           SELECT sampled_at FROM api2business_pool_quality_samples WHERE platform = ${platform}
           ORDER BY sampled_at DESC LIMIT 13
         ))
      ORDER BY sampled_at
    `);
  }

  async getPoolQualitySamplesByLimit(limit: number, platform = "codex") {
    return await this.readQuery(() => this.sql`
      SELECT sampled_at, platform, raw_call_count, raw_success_requests, raw_failure_requests,
        raw_failover_requests, raw_failover_recovered, raw_first_token_samples,
        score, grade, observed_attempts, success_requests,
        failure_requests, failure_rate, failover_requests, failover_recovered,
        ttft_p95_ms, first_token_samples, error_attribution_total, error_attributed,
        error_unattributed, effective_sample_weight, sample_weighting, participation
      FROM (
        SELECT sampled_at, platform, raw_call_count, raw_success_requests, raw_failure_requests,
          raw_failover_requests, raw_failover_recovered, raw_first_token_samples,
          score, grade, observed_attempts, success_requests,
          failure_requests, failure_rate, failover_requests, failover_recovered,
          ttft_p95_ms, first_token_samples, error_attribution_total, error_attributed,
          error_unattributed, effective_sample_weight, sample_weighting, participation
        FROM api2business_pool_quality_samples
        WHERE platform = ${platform}
        ORDER BY sampled_at DESC
        LIMIT ${limit}
      ) recent
      ORDER BY sampled_at
    `);
  }

  async addBugTeamCostSample(sample: import("./bugteam-cost-monitor").BugTeamCostSample) {
    await this.sql`
      INSERT INTO api2business_bugteam_cost_samples (
        sampled_at, product, status, available, unit_price_cny,
        minimum_unit_price_cny, maximum_unit_price_cny,
        minimum_remaining_seconds, maximum_remaining_seconds,
        expected_cost_cny_per_api_usd, minimum_expected_cost_cny_per_api_usd,
        maximum_expected_cost_cny_per_api_usd, fill_rate_api_usd_per_hour,
        error_summary
      ) VALUES (${sample.sampledAt}, ${sample.product}, ${sample.status}, ${sample.available},
        ${sample.unitPriceCny}, ${sample.minimumUnitPriceCny}, ${sample.maximumUnitPriceCny},
        ${sample.minimumRemainingSeconds}, ${sample.maximumRemainingSeconds},
        ${sample.expectedCostCnyPerApiUsd}, ${sample.minimumExpectedCostCnyPerApiUsd},
        ${sample.maximumExpectedCostCnyPerApiUsd}, ${sample.fillRateApiUsdPerHour},
        ${sample.errorSummary})
      ON CONFLICT (sampled_at, product) DO NOTHING
    `;
  }

  async getLatestSuccessfulBugTeamCostSample(product: string): Promise<import("./bugteam-cost-monitor").BugTeamCostSample | null> {
    const rows = await this.readQuery(() => this.sql`
      SELECT sampled_at, product, status, available, unit_price_cny,
        minimum_unit_price_cny, maximum_unit_price_cny,
        minimum_remaining_seconds, maximum_remaining_seconds,
        expected_cost_cny_per_api_usd, minimum_expected_cost_cny_per_api_usd,
        maximum_expected_cost_cny_per_api_usd, fill_rate_api_usd_per_hour,
        error_summary
      FROM api2business_bugteam_cost_samples
      WHERE product=${product} AND status='ok'
      ORDER BY sampled_at DESC
      LIMIT 1
    `) as Array<Record<string, unknown>>;
    const row = rows[0];
    if (!row) return null;
    const numeric = (value: unknown) => value === null || value === undefined ? null : Number(value);
    return {
      sampledAt: String(row.sampled_at),
      product: String(row.product),
      status: "ok",
      available: numeric(row.available),
      unitPriceCny: numeric(row.unit_price_cny),
      minimumUnitPriceCny: numeric(row.minimum_unit_price_cny),
      maximumUnitPriceCny: numeric(row.maximum_unit_price_cny),
      minimumRemainingSeconds: numeric(row.minimum_remaining_seconds),
      maximumRemainingSeconds: numeric(row.maximum_remaining_seconds),
      expectedCostCnyPerApiUsd: numeric(row.expected_cost_cny_per_api_usd),
      minimumExpectedCostCnyPerApiUsd: numeric(row.minimum_expected_cost_cny_per_api_usd),
      maximumExpectedCostCnyPerApiUsd: numeric(row.maximum_expected_cost_cny_per_api_usd),
      fillRateApiUsdPerHour: numeric(row.fill_rate_api_usd_per_hour),
      errorSummary: row.error_summary === null || row.error_summary === undefined ? null : String(row.error_summary),
    };
  }

  async getBugTeamCostSamples(product: string, hours: number) {
    return await this.readQuery(() => this.sql`
      SELECT sampled_at, product, status, available, unit_price_cny,
        minimum_unit_price_cny, maximum_unit_price_cny,
        minimum_remaining_seconds, maximum_remaining_seconds,
        expected_cost_cny_per_api_usd, minimum_expected_cost_cny_per_api_usd,
        maximum_expected_cost_cny_per_api_usd, fill_rate_api_usd_per_hour,
        error_summary
      FROM api2business_bugteam_cost_samples
      WHERE product=${product}
        AND sampled_at >= now() - (${hours}::text || ' hours')::interval
      ORDER BY sampled_at
    `);
  }

  async addIdleProbeRound(input: {
    operationId: string;
    scope: string;
    triggerType: "manual" | "automatic";
    startedAt: string;
    completedAt: string;
    status: "succeeded" | "partial" | "failed" | "skipped";
    plannedCount: number;
    readyCount: number;
    attemptedCount: number;
    succeededCount: number;
    failedCount: number;
    unreadyCount: number;
    durationMs: number;
    errorSummary: string | null;
    requestEvidence?: Array<Record<string, unknown>>;
  }) {
    await this.sql`
      INSERT INTO api2business_idle_probe_rounds (
        id, operation_id, scope, trigger_type, started_at, completed_at, status,
        planned_count, ready_count, attempted_count, succeeded_count,
        failed_count, unready_count, duration_ms, error_summary, request_evidence
      ) VALUES (${crypto.randomUUID()}, ${input.operationId}, ${input.scope}, ${input.triggerType},
        ${input.startedAt}, ${input.completedAt}, ${input.status}, ${input.plannedCount},
        ${input.readyCount}, ${input.attemptedCount}, ${input.succeededCount},
        ${input.failedCount}, ${input.unreadyCount}, ${input.durationMs}, ${input.errorSummary},
        (${ { requests: input.requestEvidence ?? [] } }::jsonb)->'requests')
      ON CONFLICT (operation_id) DO NOTHING
    `;
  }

  async idleProbeHistoryPage(limit: number, offset: number, scope = "codex") {
    return await this.readQuery(() => this.sql`
      WITH page AS MATERIALIZED (
        SELECT * FROM api2business_idle_probe_rounds
        WHERE scope=${scope}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      )
      SELECT operation_id, trigger_type, started_at, completed_at, status,
        planned_count, ready_count, attempted_count, succeeded_count,
        failed_count, unready_count, duration_ms, error_summary,
        CASE WHEN jsonb_typeof(request_evidence)='string' THEN (request_evidence #>> '{}')::jsonb
          ELSE request_evidence END AS request_evidence,
        (SELECT COUNT(*)::int FROM api2business_idle_probe_rounds WHERE scope=${scope}) AS total_count
      FROM page ORDER BY started_at DESC, id DESC
    `);
  }

  async idleProbeRequestEvidence(start: string, end: string) {
    return await this.readQuery(() => this.sql`
      SELECT evidence FROM api2business_idle_probe_rounds r,
        LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.request_evidence)='string'
          THEN (r.request_evidence #>> '{}')::jsonb ELSE r.request_evidence END) AS p(evidence)
      WHERE r.started_at < ${end}::timestamptz AND r.completed_at >= ${start}::timestamptz
    `);
  }

  async recentIdleProbeFacts(start: string, end: string, maximumPerAccount = 2000) {
    return await this.readQuery(() => this.sql`
      WITH ranked AS MATERIALIZED (
        SELECT jsonb_build_object(
          'account_id', NULLIF(evidence->>'accountId', '')::bigint,
          'request_id', NULLIF(evidence->>'requestId', ''),
          'client_request_id', CASE WHEN evidence->>'requestKind' = 'single-tool' AND NULLIF(evidence->>'clientRequestId','') IS NOT NULL
            THEN 'client:' || (evidence->>'clientRequestId') ELSE NULLIF(evidence->>'clientRequestId', '') END,
          'setup_keys', CASE WHEN evidence->>'requestKind' = 'single-tool' AND jsonb_array_length(evidence->'requests') = 2
            THEN jsonb_build_array(evidence#>>'{requests,0,requestId}', 'client:' || (evidence#>>'{requests,0,clientRequestId}')) ELSE '[]'::jsonb END,
          'completed_at', NULLIF(evidence->>'completedAt', '')::timestamptz,
          'mode', evidence->>'mode', 'trigger_type', r.trigger_type,
          'quality_ok', COALESCE((evidence->>'qualityOk')::boolean, false),
          'ttft_ms', NULLIF(evidence->>'ttftMs', '')::numeric,
          'reachability_only', COALESCE(evidence->>'requestKind' = 'single-tool', false)
            AND evidence->>'ordinaryLogRecorded' IS DISTINCT FROM 'true',
          'error_marker', NULLIF(evidence->>'errorMarker', '')
        ) AS fact,
        ROW_NUMBER() OVER (
          PARTITION BY NULLIF(evidence->>'accountId', '')::bigint
          ORDER BY NULLIF(evidence->>'completedAt', '')::timestamptz DESC
        ) AS account_rank
        FROM api2business_idle_probe_rounds r,
          LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.request_evidence)='string'
            THEN (r.request_evidence #>> '{}')::jsonb ELSE r.request_evidence END) AS p(evidence)
        WHERE r.started_at < ${end}::timestamptz
          AND r.completed_at >= ${start}::timestamptz
          AND evidence ? 'qualityOk'
          AND (evidence->>'mode' = 'codex-candy' OR evidence->>'requestKind' IS DISTINCT FROM 'single-tool' OR evidence->>'ordinaryLogRecorded' = 'true'
            OR (evidence->>'qualityOk' = 'false' AND evidence->>'httpStatus' ~ '^[45][0-9]{2}$'))
          AND NULLIF(evidence->>'completedAt', '') IS NOT NULL
      )
      SELECT fact
      FROM ranked
      WHERE account_rank <= ${Math.max(1, Math.floor(maximumPerAccount))}
      ORDER BY fact->>'completed_at' DESC
    `).then((rows: Array<Record<string, unknown>>) => rows.map((row) => row.fact as Record<string, unknown>));
  }

  async createModelSyncRound(input: {
    operationId: string;
    scope: string;
    platform: string;
    triggerType: "manual" | "automatic";
    startedAt: string;
    batchSize: number;
    accountIds: Array<{ id: number; name: string }>;
    cursorBefore: number | null;
  }) {
    const id = crypto.randomUUID();
    await this.sql.begin(async (tx) => {
      await tx`
        INSERT INTO api2business_upstream_model_sync_rounds
          (id, operation_id, scope, platform, trigger_type, started_at, status, batch_size,
           selected_count, cursor_before)
        VALUES (${id}, ${input.operationId}, ${input.scope}, ${input.platform}, ${input.triggerType},
          ${input.startedAt}, 'running', ${input.batchSize}, ${input.accountIds.length}, ${input.cursorBefore})
      `;
      for (const account of input.accountIds) {
        await tx`
          INSERT INTO api2business_upstream_model_sync_accounts
            (round_id, account_id, account_name, status)
          VALUES (${id}, ${account.id}, ${account.name.slice(0, 500)}, 'planned')
        `;
      }
    });
    return id;
  }

  async finishModelSyncRound(input: {
    id: string;
    status: "succeeded" | "partial" | "failed" | "skipped";
    attemptedCount: number;
    succeededCount: number;
    failedCount: number;
    changedAccountCount: number;
    changedModelCount: number;
    cursorAfter: number | null;
    errorSummary: string | null;
    durationMs: number;
  }) {
    await this.sql`
      UPDATE api2business_upstream_model_sync_rounds
      SET completed_at=now(), status=${input.status}, attempted_count=${input.attemptedCount},
        succeeded_count=${input.succeededCount}, failed_count=${input.failedCount},
        changed_account_count=${input.changedAccountCount}, changed_model_count=${input.changedModelCount},
        cursor_after=${input.cursorAfter}, error_summary=${input.errorSummary}, duration_ms=${input.durationMs}
      WHERE id=${input.id}
    `;
  }

  async updateModelSyncAccount(input: {
    roundId: string;
    accountId: number;
    status: "running" | "succeeded" | "failed";
    modelCountBefore?: number | null;
    modelCountAfter?: number | null;
    changedModelCount?: number;
    errorSummary?: string | null;
  }) {
    await this.sql`
      UPDATE api2business_upstream_model_sync_accounts
      SET status=${input.status},
        model_count_before=COALESCE(${input.modelCountBefore ?? null}, model_count_before),
        model_count_after=COALESCE(${input.modelCountAfter ?? null}, model_count_after),
        changed_model_count=COALESCE(${input.changedModelCount ?? null}, changed_model_count),
        error_summary=${input.errorSummary ?? null},
        started_at=COALESCE(started_at, now()),
        completed_at=CASE WHEN ${input.status} IN ('succeeded','failed') THEN now() ELSE completed_at END
      WHERE round_id=${input.roundId} AND account_id=${input.accountId}
    `;
  }

  async modelSyncHistoryPage(limit: number, offset: number, scope: string) {
    return await this.readQuery(() => this.sql`
      WITH page AS MATERIALIZED (
        SELECT * FROM api2business_upstream_model_sync_rounds
        WHERE scope=${scope}
        ORDER BY started_at DESC, id DESC
        LIMIT ${limit} OFFSET ${offset}
      )
      SELECT id, operation_id, scope, platform, trigger_type, started_at, completed_at, status,
        batch_size, selected_count, attempted_count, succeeded_count, failed_count,
        changed_account_count, changed_model_count, cursor_before, cursor_after,
        duration_ms, error_summary,
        (SELECT COUNT(*)::int FROM api2business_upstream_model_sync_rounds WHERE scope=${scope}) AS total_count
      FROM page ORDER BY started_at DESC, id DESC
    `);
  }

  async latestModelSyncCursor(scope: string): Promise<number | null> {
    const [row] = await this.readQuery(() => this.sql`
      SELECT cursor_after
      FROM api2business_upstream_model_sync_rounds
      WHERE scope=${scope} AND status IN ('succeeded','partial','failed')
      ORDER BY completed_at DESC NULLS LAST, started_at DESC, id DESC
      LIMIT 1
    `);
    return row?.cursor_after == null ? null : Number(row.cursor_after);
  }

  async modelSyncRoundAccounts(roundId: string) {
    return await this.readQuery(() => this.sql`
      SELECT account_id, account_name, status, model_count_before, model_count_after,
        changed_model_count, error_summary, started_at, completed_at
      FROM api2business_upstream_model_sync_accounts
      WHERE round_id=${roundId}
      ORDER BY id ASC
    `);
  }

  async latestAutomaticIdleProbeRound(): Promise<{
    operation_id: string;
    completed_at: string;
    status: "succeeded" | "partial" | "failed" | "skipped";
  } | null> {
    const rows = await this.readQuery(() => this.sql`
      SELECT operation_id, completed_at::text AS completed_at, status
      FROM api2business_idle_probe_rounds
      WHERE trigger_type = 'automatic'
      ORDER BY completed_at DESC, id DESC
      LIMIT 1
    `) as Array<{
      operation_id: string;
      completed_at: string;
      status: "succeeded" | "partial" | "failed" | "skipped";
    }>;
    return rows[0] ?? null;
  }

  async startUpstreamBenchmark(input: { accountId: number; provider: string; benchmarkVersion: string; model: string }) {
    const id = crypto.randomUUID();
    await this.sql`
      INSERT INTO api2business_upstream_benchmark_runs
        (id, account_id, provider, benchmark_version, model, state)
      VALUES (${id}, ${input.accountId}, ${input.provider}, ${input.benchmarkVersion}, ${input.model}, 'running')
    `;
    return id;
  }

  async addUpstreamBenchmarkEvent(runId: string, input: { stage: string; probeId?: string | null; level?: "info" | "success" | "error"; message: string; durationMs?: number | null; details?: Record<string, unknown> }) {
    await this.sql`
      INSERT INTO api2business_upstream_benchmark_events
        (run_id, sequence, stage, probe_id, level, message, duration_ms, details)
      SELECT ${runId}, COALESCE(MAX(sequence), 0) + 1, ${input.stage}, ${input.probeId ?? null},
        ${input.level ?? "info"}, ${input.message.slice(0, 500)}, ${input.durationMs ?? null},
        ${input.details ?? {}}::jsonb
      FROM api2business_upstream_benchmark_events WHERE run_id=${runId}
    `;
  }

  async finishUpstreamBenchmark(id: string, input: { state: "succeeded" | "failed"; score: number | null; dimensions: Record<string, unknown>; probes: unknown[]; durationMs: number; errorSummary: string | null }) {
    await this.sql`
      UPDATE api2business_upstream_benchmark_runs SET
        state=${input.state}, score=${input.score}, dimensions=${input.dimensions}::jsonb,
        probes=${input.probes}::jsonb, completed_at=now(), duration_ms=${input.durationMs},
        error_summary=${input.errorSummary}
      WHERE id=${id}
    `;
  }

  async latestUpstreamBenchmarks(accountIds: number[] = []) {
    if (!accountIds.length) return await this.readQuery(() => this.sql`
      SELECT DISTINCT ON (account_id) id, account_id, provider, benchmark_version, model,
        state, score, dimensions, probes, requested_at, completed_at, duration_ms, error_summary
      FROM api2business_upstream_benchmark_runs ORDER BY account_id, requested_at DESC
    `);
    const values = postgresBigintArrayLiteral(accountIds);
    return await this.readQuery(() => this.sql`
      SELECT DISTINCT ON (account_id) id, account_id, provider, benchmark_version, model,
        state, score, dimensions, probes, requested_at, completed_at, duration_ms, error_summary
      FROM api2business_upstream_benchmark_runs
      WHERE account_id = ANY(${values}::bigint[]) ORDER BY account_id, requested_at DESC
    `);
  }

  async upstreamBenchmarkRun(id: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT id, account_id, provider, benchmark_version, model, state, score, dimensions,
        probes, requested_at, completed_at, duration_ms, error_summary
      FROM api2business_upstream_benchmark_runs WHERE id=${id}
    `);
    return row ?? null;
  }

  async upstreamBenchmarkEvents(id: string, limit = 100) {
    return await this.readQuery(() => this.sql`
      SELECT sequence, occurred_at, stage, probe_id, level, message, duration_ms, details
      FROM api2business_upstream_benchmark_events WHERE run_id=${id}
      ORDER BY sequence ASC LIMIT ${limit}
    `);
  }

  async upstreamBenchmarkHistory(accountId: number, limit = 20) {
    return await this.readQuery(() => this.sql`
      SELECT id, account_id, provider, benchmark_version, model, state, score, dimensions,
        probes, requested_at, completed_at, duration_ms, error_summary
      FROM api2business_upstream_benchmark_runs WHERE account_id=${accountId}
      ORDER BY requested_at DESC LIMIT ${limit}
    `);
  }

  async restoreUpstreamUsageSuccess(accountId: number, result: Record<string, unknown>) {
    await this.sql`
      INSERT INTO api2business_upstream_usage_cache (
        account_id, result, queried_at, last_success_result, last_success_at
      ) VALUES (${accountId}, ${result}::jsonb, now(), ${result}::jsonb, ${usageBalanceSourceAt(result)}::timestamptz)
      ON CONFLICT (account_id) DO UPDATE SET
        last_success_result=EXCLUDED.last_success_result,
        last_success_at=EXCLUDED.last_success_at
    `;
  }

  async withPriorityOptimizationQueue<T>(
    operation: (lease: PriorityOptimizationQueueLease) => Promise<T>,
  ): Promise<T> {
    const queuedAt = new Date().toISOString();
    const queuedAtMs = Date.now();
    const connection = await this.priorityOptimizationQueueSql.reserve();
    let locked = false;
    let reusable = true;
    try {
      await connection`
        SELECT pg_advisory_lock(
          hashtext(${"api2business"}),
          hashtext(${"priority-optimization-global"})
        )
      `;
      locked = true;
      // Every executing priority plan owns this existing global lock. Once it
      // is acquired, started pending plans belong to interrupted executions,
      // not live writers. Preserve partial-write uncertainty; never replay them.
      await connection`
        WITH interrupted AS (
          UPDATE api2business_priority_plans
          SET status='failed', completed_at=now(), apply_result=jsonb_build_object(
            'writeMode', 'interrupted-execution',
            'verification', 'unknown-partial-write',
            'reason', 'previous-execution-ended-before-completion',
            'reconciledAt', now(),
            'recovery', 'next-normal-priority-cycle'
          )
          WHERE status='pending' AND execution_started_at IS NOT NULL
          RETURNING id, created_by
        )
        INSERT INTO api2business_operation_audit
          (id, action, status, operator, input_summary, result_summary)
        SELECT gen_random_uuid(), 'priority.plan.interrupted', 'failed', created_by,
          jsonb_build_object('planId', id),
          jsonb_build_object('verification', 'unknown-partial-write',
            'recovery', 'next-normal-priority-cycle')
        FROM interrupted
      `;
      const acquiredAt = new Date().toISOString();
      return await operation({
        queueName: "priority-optimization-global",
        queuedAt,
        acquiredAt,
        waitMs: Date.now() - queuedAtMs,
      });
    } finally {
      if (locked) {
        try {
          await connection`
            SELECT pg_advisory_unlock(
              hashtext(${"api2business"}),
              hashtext(${"priority-optimization-global"})
            )
          `;
        } catch {
          reusable = false;
          await connection.close();
        }
      }
      if (reusable) connection.release();
    }
  }

  async addCash(input: { occurredOn: string; direction: CashDirection; category: string; amountCny: number; description: string; operator: string }) {
    const id = crypto.randomUUID();
    const [row] = await this.sql`
      INSERT INTO api2business_cash_entries
        (id, occurred_on, direction, category, amount_cny, description, operator)
      VALUES (${id}, ${input.occurredOn}, ${input.direction}, ${input.category},
        ${input.amountCny}, ${input.description}, ${input.operator})
      RETURNING id, occurred_on, direction, category, amount_cny, description,
        operator, created_at, voided_at, voided_by, void_reason
    `;
    return row;
  }

  async voidCash(id: string, operator: string, reason: string) {
    const [row] = await this.sql`
      UPDATE api2business_cash_entries
      SET voided_at=now(), voided_by=${operator}, void_reason=${reason}
      WHERE id=${id} AND voided_at IS NULL
      RETURNING id, occurred_on, direction, category, amount_cny, description,
        operator, created_at, voided_at, voided_by, void_reason
    `;
    if (!row) throw new Error("cash entry does not exist or is already voided");
    return row;
  }

  async cashSummary(period: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT
        COUNT(*)::int AS total_count,
        COALESCE(SUM(amount_cny) FILTER (WHERE direction='income' AND voided_at IS NULL AND to_char(occurred_on, 'YYYY-MM')=${period}), 0) AS income_cny,
        COALESCE(SUM(amount_cny) FILTER (WHERE direction='expense' AND voided_at IS NULL AND to_char(occurred_on, 'YYYY-MM')=${period}), 0) AS expense_cny
      FROM api2business_cash_entries
    `);
    return row ?? { income_cny: 0, expense_cny: 0 };
  }

  async cashDaySummary(day: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT
        COUNT(*) FILTER (WHERE voided_at IS NULL)::int AS total_count,
        COALESCE(SUM(amount_cny) FILTER (WHERE direction='income' AND voided_at IS NULL), 0) AS income_cny,
        COALESCE(SUM(amount_cny) FILTER (WHERE direction='expense' AND voided_at IS NULL), 0) AS expense_cny
      FROM api2business_cash_entries
      WHERE occurred_on=${day}
    `);
    return row ?? { total_count: 0, income_cny: 0, expense_cny: 0 };
  }

  async listCashPage(limit: number, offset: number) {
    return await this.readQuery(() => this.sql`
      SELECT id, occurred_on, direction, category, amount_cny, description,
        operator, created_at, voided_at, voided_by, void_reason,
        COUNT(*) OVER()::int AS total_count
      FROM api2business_cash_entries ORDER BY occurred_on DESC, created_at DESC
      LIMIT ${limit} OFFSET ${offset}
    `);
  }

  async createPlan(input: {
    operator: string;
    recentCallLimit: number;
    ttlMinutes: number;
    priorities: Record<string, number>;
    result: unknown;
    triggerType?: "manual" | "automatic";
    executionStartedAt?: string | null;
  }) {
    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
    await this.sql`
      INSERT INTO api2business_priority_plans
        (id, expires_at, created_by, status, recent_call_limit, priorities, result,
          trigger_type, execution_started_at)
      VALUES (${id}, ${expiresAt}, ${input.operator}, 'pending',
        ${input.recentCallLimit}, ${input.priorities}::jsonb,
        ${input.result}::jsonb, ${input.triggerType ?? "manual"},
        ${input.executionStartedAt ?? null})
    `;
    return { id, expiresAt: expiresAt.toISOString() };
  }

  async getPlan(id: string) {
    const [row] = await this.readQuery(() => this.sql`
      SELECT id, created_at, expires_at, created_by, status, recent_call_limit,
        priorities, result, applied_at, apply_result, trigger_type, completed_at,
        execution_started_at
      FROM api2business_priority_plans WHERE id=${id}
    `);
    if (!row) throw new Error("priority plan does not exist");
    const plan = row as Record<string, unknown>;
    for (const key of ["priorities", "result", "apply_result"]) {
      plan[key] = parsePlanJsonField(id, key, plan[key]);
    }
    return plan;
  }

  async markPlanExecutionStarted(id: string) {
    const [row] = await this.sql`
      UPDATE api2business_priority_plans
      SET execution_started_at=COALESCE(execution_started_at, now())
      WHERE id=${id} AND status='pending'
      RETURNING execution_started_at
    `;
    if (!row) throw new Error("priority plan is not pending");
    return row;
  }

  async finishPlan(
    id: string,
    status: "applied" | "failed",
    result: unknown,
    jitterPercent: number,
  ) {
    return await this.sql.begin(async (tx) => {
      const [plan] = await tx`
        UPDATE api2business_priority_plans
        SET status=${status}, applied_at=now(), completed_at=now(),
          execution_started_at=COALESCE(execution_started_at, now()),
          apply_result=${result}::jsonb
        WHERE id=${id}
        RETURNING trigger_type, execution_started_at, completed_at
      `;
      if (!plan) throw new Error("priority plan does not exist");

      return {
        execution_started_at: plan.execution_started_at,
        completed_at: plan.completed_at,
        next_run_at: null,
      };
    });
  }

  async priorityHistory(limit: number) {
    return await this.readQuery(() => this.sql`
      SELECT id, created_at, execution_started_at, completed_at, created_by,
        trigger_type, status, recent_call_limit, priorities, result, apply_result,
        CASE WHEN completed_at IS NULL THEN NULL
          ELSE EXTRACT(EPOCH FROM (
            completed_at - COALESCE(execution_started_at, created_at)
          )) * 1000
        END AS duration_ms
      FROM api2business_priority_plans
      ORDER BY created_at DESC LIMIT ${limit}
    `);
  }

  async audit(action: string, status: string, operator: string, input: unknown, result: unknown) {
    await this.sql`
      INSERT INTO api2business_operation_audit
        (id, action, status, operator, input_summary, result_summary)
      VALUES (${crypto.randomUUID()}, ${action}, ${status}, ${operator},
        ${input}::jsonb, ${result}::jsonb)
    `;
  }

  async audits(limit: number, offset: number) {
    return await this.readQuery(() => this.sql`
      SELECT id, action, status, operator, input_summary, result_summary, created_at,
        COUNT(*) OVER()::int AS total_count
      FROM api2business_operation_audit ORDER BY created_at DESC LIMIT ${limit} OFFSET ${offset}
    `);
  }

  async auditCount() {
    const [row] = await this.readQuery(() => this.sql`SELECT COUNT(*)::int AS total_count FROM api2business_operation_audit`);
    return Number(row?.total_count ?? 0);
  }
}
