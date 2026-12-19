// A failed response can contain credentials or a complete upstream HTML page.
// Only the operation, originating HTTP status and decoding stage are public.
export class RemoteResponseError extends Error {
  constructor(public readonly status: number, public readonly reason: "invalid JSON" | "response read failed" | "expected JSON object", operation: string) {
    super(`${operation} returned HTTP ${status}: ${reason}`);
    this.name = "RemoteResponseError";
  }
}

export async function readResponseObject<T = Record<string,unknown>>(response: Response,operation: string): Promise<T> {
  let payload: unknown;
  try { payload = await response.json(); }
  catch (cause) {
    throw new RemoteResponseError(response.status,cause instanceof SyntaxError ? "invalid JSON" : "response read failed",operation);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new RemoteResponseError(response.status,"expected JSON object",operation);
  return payload as T;
}

export function responseErrorDetail(payload: unknown): string {
  if (!payload || typeof payload !== "object") return "";
  const row = payload as Record<string,unknown>;
  const nested = row.error && typeof row.error === "object" ? row.error as Record<string,unknown> : null;
  const rawCode = nested?.code ?? row.code;
  const code = typeof rawCode === "string" && /^[\w.-]{1,90}$/u.test(rawCode) ? rawCode : null;
  const reason = typeof row.error === "string" ? row.error : nested?.message ?? row.message;
  return [code,typeof reason === "string" ? reason : null].filter(Boolean).join(" ")
    .replace(/(?:Bearer\s+|sk-|cfk_|rt\.\d+\.|password=|token=|Cookie:\s*)\S+/giu, "[redacted]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu,"[redacted]").replace(/\s+/gu," ").slice(0,400);
}
