// Keep the failing stage in the caller. Never log an unbounded upstream response.
export function boundedErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error))
    .replace(/sk-[A-Za-z0-9_-]+/gu, "[REDACTED]")
    .replace(/Bearer\s+[^\s,;]+/giu, "Bearer [REDACTED]")
    .replace(/((?:authorization|api[_-]?key|token|password)["']?\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu, "$1[REDACTED]")
    .replace(/(:\/\/)[^/\s@]+@/gu, "$1[REDACTED]@")
    .slice(0, 500);
}
