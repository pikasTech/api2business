export function emit(value: Record<string, unknown>, json: boolean): void {
  if (value.ok === false) process.exitCode = 1;
  if (json) {
    console.log(JSON.stringify(value, null, 2));
    return;
  }
  console.log("API2BUSINESS RESULT");
  console.log("FIELD                 VALUE");
  console.log("--------------------  ------------------------------------------------------------");
  for (const [key, item] of Object.entries(value)) {
    const rendered = item === null || item === undefined ? "-" : typeof item === "object" ? JSON.stringify(item) : String(item);
    console.log(`${key.padEnd(20)}  ${rendered}`);
  }
}
