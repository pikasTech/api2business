import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export type ApiKeyCutoffTrigger = "manual" | "account-import" | "bugteam-import" | "public-recovery" | "external-error";

export interface ApiKeyCutoffEvent {
  id: string;
  operationId: string;
  occurredAt: string;
  action: "cutoff" | "restore";
  beforeCount: number;
  afterCount: number;
  trigger: ApiKeyCutoffTrigger;
  durationSeconds: number;
  restoreReason?: string;
  result: "success";
  mode?: "live" | "dryrun";
  accountIds?: number[];
  requestId?: string;
  matchedKeyword?: string;
  reason?: string;
  beforeSchedulable?: boolean;
}

type BadLine = {line: number; reason: "invalid_json" | "invalid_event"};
const triggers: ApiKeyCutoffTrigger[] = ["manual","account-import","bugteam-import","public-recovery","external-error"];

function validEvent(row: Partial<ApiKeyCutoffEvent> | null): row is ApiKeyCutoffEvent {
  return !!row && typeof row.id === "string" && !!row.id && typeof row.operationId === "string" && !!row.operationId
    && typeof row.occurredAt === "string" && Number.isFinite(Date.parse(row.occurredAt))
    && (row.action === "cutoff" || row.action === "restore") && row.result === "success"
    && row.trigger !== undefined && triggers.includes(row.trigger)
    && [row.beforeCount,row.afterCount,row.durationSeconds].every(n => Number.isSafeInteger(n) && Number(n) >= 0)
    && (row.accountIds === undefined || Array.isArray(row.accountIds) && row.accountIds.every(id=>Number.isSafeInteger(id) && id>0))
    && (row.beforeSchedulable === undefined || typeof row.beforeSchedulable === "boolean");
}

export function readApiKeyCutoffHistory(path: string, limit = 100) {
  let content = "";
  try { content = readFileSync(path, "utf8"); }
  catch (cause) {
    const code = (cause as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error("API Key 调度记录读取失败 ("+(code ?? "IO")+")",{cause});
  }
  const events: ApiKeyCutoffEvent[] = [];
  let invalidCount = 0;
  const invalidLines: BadLine[] = [];
  const invalid = (line: number,reason: BadLine["reason"]) => {
    invalidCount++;
    if (invalidLines.length < 8) invalidLines.push({line,reason});
  };
  let lineNumber = 0;
  for (const line of content.split(/\r?\n/u)) {
    lineNumber++;
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); }
    catch { invalid(lineNumber,"invalid_json"); continue; }
    if (!validEvent(event)) { invalid(lineNumber,"invalid_event"); continue; }
    events.push(event);
  }
  return {events:events.slice(-limit), partial:invalidCount>0, invalidCount, invalidLines};
}

export function readApiKeyCutoffEvents(path: string, limit = 100): ApiKeyCutoffEvent[] {
  const {events,partial,invalidCount,invalidLines} = readApiKeyCutoffHistory(path,limit);
  if (partial) console.warn(JSON.stringify({component:"api-key-cutoff-ledger", invalidCount,invalidLines}));
  return events;
}

export function recordApiKeyCutoffEvent(path: string, event: ApiKeyCutoffEvent): void {
  if (readApiKeyCutoffEvents(path, Infinity).some((row) => row.id === event.id)) return;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  appendFileSync(path, `${JSON.stringify(event)}\n`, { encoding: "utf8", mode: 0o600 });
  chmodSync(path, 0o600);
}
