type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Union of keys, since unmatched reviews and failed sources can have fewer fields.
function table(items: Row[]) {
  const columns = [...new Set(items.flatMap(item => Object.keys(item)))];
  return { columns, rows: items.map(item => columns.map(key => item[key] ?? null)) };
}

function tables(value: unknown): unknown {
  if (Array.isArray(value)) {
    if (value.length && value.every(isRow)) return table(value.map(fields));
    return value.map(tables);
  }
  return isRow(value) ? fields(value) : value;
}

function fields(value: Row): Row {
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, tables(item)]));
}

function scopes(snapshots: Row) {
  const summary: Row[] = [], pool: Row[] = [], priority: Row[] = [], cache: Row[] = [];
  const details: Row = Object.create(null);
  for (const [scope, snapshot] of Object.entries(snapshots)) {
    if (!isRow(snapshot)) {
      details[scope] = snapshot;
      continue;
    }
    const { pool: quality, priority: latest, previousAutomaticAt, cache: state,
      failedSources, errors, probeHealth, available, failingAccounts, stalledNow, ...facts } = snapshot;
    summary.push({ scope, ...facts });
    if (isRow(quality)) pool.push({ scope, ...quality });
    if (isRow(latest)) priority.push({ scope, ...latest, previousAutomaticAt });
    if (isRow(state)) cache.push({ scope, ...state });
    details[scope] = { failedSources, probeHealth, errors, available, failingAccounts, stalledNow };
  }
  return { summary: table(summary), pool: table(pool), priority: table(priority),
    cache: table(cache), details: tables(details) };
}

export function formatPatrolBrief(input: Row): string {
  const { snapshots, ...rest } = input;
  const output = fields(rest);
  if (snapshots !== undefined) output.snapshots = isRow(snapshots) ? scopes(snapshots) : snapshots;
  // Keep a single JSON document and never split strings containing punctuation.
  return JSON.stringify(output).replace(/"(?:[^"\\]|\\.)*"|,\[|,\{/g,
    value => value.startsWith(",") ? ",\n" + value.slice(1) : value);
}
