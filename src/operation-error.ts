import { responseErrorDetail } from "./http-response-body";

// Keep the failing stage in the caller. Never log an unbounded upstream response.
export function boundedErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : error && typeof error === "object"
    ? responseErrorDetail(error) || "未提供错误详情"
    : String(error);
  return message
    .replace(/sk-[A-Za-z0-9_-]+/gu, "[REDACTED]")
    .replace(/Bearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/((?:authorization|api[_-]?key|token|password)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1[REDACTED]")
    .replace(/(:\/\/)[^/\s@]+@/gu, "$1[REDACTED]@")
    .replace(/(?:Cookie:\s*|cfk_|rt\.\d+\.)[^\r\n]+/giu, "[REDACTED]")
    .replace(/[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}/gu,"[REDACTED]")
    .slice(0, 500);
}
