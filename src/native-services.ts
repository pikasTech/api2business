import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import type { AppConfig, NativeServiceId } from "./config";
import { readSecret } from "./secrets";

const nativeComponents: NativeServiceId[] = ["api", "worker", "web"];
export const COMPOSE_UP_TIMEOUT_MS = 600_000;
export const COMPOSE_READ_TIMEOUT_MS = 120_000;

export function composeArgs(config: AppConfig, action: string, component?: NativeServiceId, noBuild = false): string[] {
  const n = config.runtime.native;
  const args = ["compose", "--project-name", n.composeProject, "--file", resolve(config.rootDirectory, n.composeFile), "--env-file", resolve(config.rootDirectory, n.composeEnvFile), action];
  if (action === "up") {
    args.push("--detach", "--wait", noBuild ? "--no-build" : "--build");
    if (component) args.push("--no-deps");
  }
  if (action === "ps") args.push("--all", "--format","json");
  if (component) args.push(component);
  else args.push(...nativeComponents);
  return args;
}

// Docker Compose v2 emits JSON Lines. Older releases returned an array.
// Only retain service state, never command lines, labels or environment values.
export function composeStatus(output: string, component?: NativeServiceId): Record<string,unknown> {
  const raw = output.trim();
  let rows: unknown[];
  try {
    rows = !raw ? [] : raw.startsWith("[") ? JSON.parse(raw) :
      raw.split(/\r?\n/u).filter(line=>line.trim()).map(line=>JSON.parse(line));
  } catch { throw new Error("Compose 状态输出不是有效 JSON"); }
  const services = new Map<string, Record<string,unknown>[]>();
  for (const value of rows) {
    const row = value as Record<string,unknown> | null;
    if (typeof row?.Service !== "string" || typeof row.State !== "string")
      throw new Error("Compose 状态记录缺少 Service 或 State");
    const instances = services.get(row.Service) ?? [];
    const health = typeof row.Health === "string" && row.Health ? row.Health : null;
    const running = row.State === "running";
    instances.push({state:row.State,health,ok:running && (!health || health === "healthy"),
      exitCode: !running && typeof row.ExitCode === "number" ? row.ExitCode : null});
    services.set(row.Service,instances);
  }
  const results = (component ? [component] : nativeComponents).map(name=>{
    const rows = services.get(name) ?? [];
    const detail = rows.find(row=>!row.ok) ?? rows[0] ?? {ok:false,state:"missing",health:null,exitCode:null};
    return {component:name,...detail,ok:detail.ok === true,instances:rows.length,action:"status",mutation:false,valuesPrinted:false};
  });
  if (component) return results[0]!;
  return {ok:results.every(row=>row.ok),component:"all",action:"status",components:results,mutation:false,valuesPrinted:false};
}

function composeRun(config: AppConfig, action: string, component?: NativeServiceId, tail = 40, noBuild = false): Record<string, unknown> {
  if (action === "up" && !noBuild) {
    const ledgerDirectory = dirname(config.operations.accountImportLedgerPath);
    mkdirSync(ledgerDirectory, { recursive: true, mode: 0o700 });
    chmodSync(ledgerDirectory, 0o700);
    mkdirSync(config.operations.accountImportArchiveDirectory, { recursive: true, mode: 0o700 });
    chmodSync(config.operations.accountImportArchiveDirectory, 0o700);
    const probeSecretDirectory = dirname(resolve(config.rootDirectory, config.sub2api.idleProbe.isolation.secretFile));
    mkdirSync(probeSecretDirectory, { recursive: true, mode: 0o700 });
    chmodSync(probeSecretDirectory, 0o700);
    const envPath = resolve(config.rootDirectory, config.runtime.native.composeEnvFile);
    mkdirSync(resolve(envPath, ".."), { recursive: true, mode: 0o700 });
    const lines = Object.entries(config.runtime.native.env).map(([key, ref]) => `${key}=${readSecret(config, ref).replace(/\\/gu, "\\\\").replace(/\n/gu, "\\n")}`);
    lines.push(`${config.temporal.addressEnv}=${config.runtime.native.temporalAddress}`);
    // Keep the configured host Secret root available at the same absolute path
    // inside Compose containers so YAML SecretRef values remain authoritative.
    lines.push(`API2BUSINESS_SECRET_ROOT=${config.runtime.secretsRoot}`);
    // Pin the state root explicitly: without it Compose falls back to the image
    // default and a rebuild can silently relocate the application database.
    lines.push(`API2BUSINESS_STATE_ROOT=${config.runtime.stateRoot}`);
    writeFileSync(envPath, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    chmodSync(envPath, 0o600);
  }
  const args = composeArgs(config, action, component, noBuild);
  if (action === "logs") args.push("--tail", String(tail));
  const result = spawnSync("docker", args, {
    cwd: config.rootDirectory,
    encoding: "utf8",
    timeout: action === "up" ? COMPOSE_UP_TIMEOUT_MS : COMPOSE_READ_TIMEOUT_MS,
    env: { ...process.env, API2BUSINESS_SECRET_ROOT: config.runtime.secretsRoot },
  });
  if (result.error || result.status !== 0) {
    const stage = (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal ?? ("exit="+result.status);
    const detail = (result.stderr || result.stdout || "").trim().slice(-1200);
    throw new Error(`docker compose ${action} ${stage} ${detail}`.trim(), {cause:result.error});
  }
  if (action === "ps") return composeStatus(result.stdout,component);
  if (action === "up") {
    const status = composeRun(config,"ps",component);
    return {...status,action:"start",mutation:true};
  }
  return { ok: true, component: component ?? "all", action, output: result.stdout.trim(), mutation: action === "up" || action === "stop" || action === "down", valuesPrinted: false };
}

function paths(config: AppConfig, component: NativeServiceId): { stateDir: string; pid: string; log: string } {
  const service = config.runtime.native.services[component];
  const stateDir = resolve(config.rootDirectory, config.runtime.native.stateDir);
  return { stateDir, pid: resolve(stateDir, service.pidFile), log: resolve(stateDir, service.logFile) };
}

function processId(path: string): number | null {
  if (!existsSync(path)) return null;
  const pid = Number(readFileSync(path, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

function running(pid: number | null): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export function nativeComponentRequiresTemporalAddress(
  config: AppConfig,
  component: NativeServiceId,
): boolean {
  return config.runtime.native.services[component].envKeys.includes(config.temporal.addressEnv);
}

function nativeEnvironment(
  config: AppConfig,
  component: NativeServiceId,
): Record<string, string> {
  const env: Record<string, string> = { ...process.env } as Record<string, string>;
  for (const targetKey of Object.keys(config.runtime.native.env)) delete env[targetKey];
  delete env[config.temporal.addressEnv];
  const envKeys = new Set(config.runtime.native.services[component].envKeys);
  for (const targetKey of envKeys) {
    const ref = config.runtime.native.env[targetKey];
    if (ref) env[targetKey] = readSecret(config, ref);
  }
  if (nativeComponentRequiresTemporalAddress(config, component)) {
    env[config.temporal.addressEnv] = config.runtime.native.temporalAddress;
  }
  env.API2BUSINESS_CONFIG_PATH = config.configPath;
  env.API2BUSINESS_RUNTIME_ID = "native";
  return env;
}

export function nativeStatus(config: AppConfig, component: NativeServiceId): Record<string, unknown> {
  if (config.runtime.native.mode === "docker-compose") return composeRun(config, "ps", component);
  const target = paths(config, component);
  const pid = processId(target.pid);
  const active = running(pid);
  return {
    ok: active,
    component,
    state: active ? "running" : "stopped",
    pid: active ? pid : null,
    pidFile: target.pid,
    logFile: target.log,
    valuesPrinted: false,
  };
}

export function nativeStart(
  config: AppConfig,
  component: NativeServiceId,
  preparedEnvironment?: Record<string, string>,
  noBuild = false,
): Record<string, unknown> {
  if (config.runtime.native.mode === "docker-compose") return composeRun(config, "up", component, 40, noBuild);
  if (noBuild) throw new Error('--no-build requires the docker-compose runtime');
  const current = nativeStatus(config, component);
  if (current.state === "running") return { ...current, mutation: false, reason: "already-running" };
  const env = preparedEnvironment ?? nativeEnvironment(config, component);
  const service = config.runtime.native.services[component];
  const target = paths(config, component);
  mkdirSync(target.stateDir, { recursive: true });
  rmSync(target.pid, { force: true });
  const log = openSync(target.log, "a", 0o600);
  try {
    const child = spawn(service.command[0]!, service.command.slice(1), {
      cwd: config.rootDirectory,
      env,
      detached: true,
      stdio: ["ignore", log, log],
    });
    if (!child.pid) throw new Error(`native ${component} did not return a pid`);
    writeFileSync(target.pid, `${child.pid}\n`, { encoding: "utf8", mode: 0o600 });
    child.unref();
    return { ok: true, component, state: "starting", pid: child.pid, pidFile: target.pid, logFile: target.log, mutation: true, valuesPrinted: false };
  } finally {
    closeSync(log);
  }
}

export function nativeStop(config: AppConfig, component: NativeServiceId): Record<string, unknown> {
  if (config.runtime.native.mode === "docker-compose") return composeRun(config, "stop", component);
  const target = paths(config, component);
  const pid = processId(target.pid);
  if (!running(pid)) {
    rmSync(target.pid, { force: true });
    return { ok: true, component, state: "stopped", mutation: false, reason: "already-stopped", valuesPrinted: false };
  }
  process.kill(pid!, "SIGTERM");
  rmSync(target.pid, { force: true });
  return { ok: true, component, state: "stopping", pid, mutation: true, valuesPrinted: false };
}

export function nativeLogs(config: AppConfig, component: NativeServiceId, tail: number): Record<string, unknown> {
  if (config.runtime.native.mode === "docker-compose") return composeRun(config, "logs", component, tail);
  const target = paths(config, component);
  const lines = existsSync(target.log) ? readFileSync(target.log, "utf8").split(/\r?\n/u).filter(Boolean).slice(-tail) : [];
  return { ok: true, component, logFile: target.log, lines, lineCount: lines.length, mutation: false, valuesPrinted: false };
}

export function boundedNativeLogs(value: Record<string, unknown>, previewLines = 12): Record<string, unknown> {
  const lines = Array.isArray(value.lines)
    ? value.lines.map(String)
    : typeof value.output === "string"
      ? value.output.split(/\r?\n/u).filter(Boolean)
      : [];
  const preview = lines.slice(-previewLines).map((line) => line.length <= 240 ? line : `${line.slice(0, 239)}…`);
  const { lines: _lines, output: _output, ...metadata } = value;
  return {
    ...metadata,
    preview,
    previewLineCount: preview.length,
    lineCount: typeof value.lineCount === "number" ? value.lineCount : lines.length,
    outputBytes: Buffer.byteLength(lines.join("\n"), "utf8"),
    omittedLines: Math.max(0, lines.length - preview.length),
    disclosure: "Human log output is bounded; use --json or the log file for complete raw lines.",
    ...(typeof value.logFile === "string" ? { next: `sed -n '$(( $(wc -l < ${value.logFile}) - ${previewLines} + 1 )),$p' ${value.logFile}` } : {}),
  };
}

export function nativeAll(
  config: AppConfig,
  action: "start" | "stop" | "status" | "logs",
  tail = 40,
  noBuild = false,
): Record<string, unknown> {
  if (config.runtime.native.mode === "docker-compose" && (action === "start" || action === "status"))
    return composeRun(config, action === "start" ? "up" : "ps", undefined,tail,noBuild);
  const components = action === "stop" ? [...nativeComponents].reverse() : nativeComponents;
  const results = components.map((component) =>
    action === "start" ? nativeStart(config, component, undefined, noBuild)
      : action === "stop" ? nativeStop(config, component)
        : action === "status" ? nativeStatus(config, component)
          : nativeLogs(config, component, tail)
  );
  return {
    ok: results.every((result) => result.ok === true),
    component: "all",
    action,
    components: results,
    mutation: action === "start" || action === "stop"
      ? results.some((result) => result.mutation === true)
      : false,
    valuesPrinted: false,
  };
}
