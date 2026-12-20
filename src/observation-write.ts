import { isRecoverableDatabaseConnectionError } from "./database-connection";

// Fixed migration text only. Existing HTTP observations have no event ID:
// retain them as recorded, without inventing identities for old requests.
export const observationSchema = `
      CREATE TABLE IF NOT EXISTS api2business_http_observations (
        completed_at timestamptz NOT NULL, instance_id text NOT NULL,
        path text NOT NULL, status integer NOT NULL, duration_ms double precision NOT NULL
      );
      CREATE INDEX IF NOT EXISTS api2business_http_observations_time
        ON api2business_http_observations(completed_at);
      CREATE INDEX IF NOT EXISTS api2business_http_observations_path_time
        ON api2business_http_observations(path, completed_at);
      ALTER TABLE api2business_http_observations ADD COLUMN IF NOT EXISTS event_id uuid;
      CREATE UNIQUE INDEX IF NOT EXISTS api2business_http_observations_event
        ON api2business_http_observations(event_id) WHERE event_id IS NOT NULL;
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
`;

export function observationErrorKind(error: unknown) {
  if (isRecoverableDatabaseConnectionError(error)) return "connection";
  return error instanceof Error && error.name === "operations_read_timeout" ? "timeout" : "database";
}

// Observation IDs or the instance and heartbeat timestamp stay fixed.
// The store has already replaced the broken pool before retry.
export async function persistSample(kind: "http" | "web" | "heartbeat" | "idle-probe", insert: () => Promise<unknown>) {
  try {
    await insert();
  } catch (error) {
    if (!isRecoverableDatabaseConnectionError(error)) throw error;
    let recovered = false;
    try {
      await insert();
      recovered = true;
    } finally {
      console.warn(JSON.stringify({ component: "observation-connection-retry", kind, recovered,
        observedAt: new Date().toISOString(), valuesPrinted: false }));
    }
  }
}
