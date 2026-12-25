// Only project diagnostic categories. Transport errors can contain a URL or response body.
export function failureInfo(error:unknown) {
  const name = error instanceof Error ? error.name : "";
  const code = error instanceof Error && "code" in error ? error.code : null;
  return {
    type:/^(?:Error|TypeError|RangeError|SyntaxError|SQLiteError|AbortError|TimeoutError|SystemError)$/.test(name) ? name : "unknown",
    code:typeof code === "string" && /^(SQLITE_[A-Z_]+|E[A-Z]+)$/.test(code) ? code : undefined,
  };
}
