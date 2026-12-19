import { expect, test } from "bun:test";
import { loadConfig } from "./config";
import { boundedNativeLogs, composeArgs, composeStatus, COMPOSE_READ_TIMEOUT_MS, COMPOSE_UP_TIMEOUT_MS, nativeComponentRequiresTemporalAddress } from "./native-services";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

test("native compose builds get a bounded build window without extending read commands", () => {
  expect(COMPOSE_UP_TIMEOUT_MS).toBe(600_000);
  expect(COMPOSE_READ_TIMEOUT_MS).toBe(120_000);
});

test("native services resolve Temporal whenever a component declares the address", () => {
  const config = loadConfig("config/api2business.example.yaml");

  expect(config.monitor.automaticRefresh.enabled).toBeTrue();
  expect(nativeComponentRequiresTemporalAddress(config, "api")).toBeTrue();
  expect(nativeComponentRequiresTemporalAddress(config, "worker")).toBeTrue();
  expect(nativeComponentRequiresTemporalAddress(config, "web")).toBeFalse();
});

test("native API and worker keep resolving Temporal when automation is disabled", () => {
  const config = structuredClone(loadConfig("config/api2business.example.yaml"));
  config.monitor.automaticRefresh.enabled = false;

  expect(nativeComponentRequiresTemporalAddress(config, "api")).toBeTrue();
  expect(nativeComponentRequiresTemporalAddress(config, "worker")).toBeTrue();
  expect(nativeComponentRequiresTemporalAddress(config, "web")).toBeFalse();
});

test("native state root is pinned instead of falling back to the Compose default", () => {
  const example = readFileSync("config/api2business.example.yaml", "utf8");
  const withoutStateRoot = join("config", ".state-root-default.test.yaml");
  writeFileSync(withoutStateRoot, example.replace(/^\s*stateRoot:.*\n/mu, ""), "utf8");

  try {
    expect(loadConfig("config/api2business.example.yaml").runtime.stateRoot).toBe("/var/lib/api2business");
    expect(loadConfig(withoutStateRoot).runtime.stateRoot).toBe("/var/lib/api2business");
  } finally {
    unlinkSync(withoutStateRoot);
  }
});

test("bounds native log output while retaining metadata and a raw drill-down", () => {
  const result = boundedNativeLogs({
    ok: true,
    component: "worker",
    logFile: "/tmp/api2business-worker.log",
    lines: Array.from({ length: 40 }, (_, index) => `line-${index + 1}`),
    lineCount: 40,
    mutation: false,
  });
  expect(result.preview).toHaveLength(12);
  expect(result.preview).toContain("line-40");
  expect((result.preview as string[]).every((line) => line.length <= 240)).toBe(true);
  expect(result.lineCount).toBe(40);
  expect(result.omittedLines).toBe(28);
  expect(result.outputBytes).toBeGreaterThan(100);
  expect(result.next).toContain("/tmp/api2business-worker.log");
  expect(result).not.toHaveProperty("lines");
});

test("bounds compose log output without dropping status metadata", () => {
  const result = boundedNativeLogs({
    ok: true,
    component: "all",
    action: "logs",
    output: Array.from({ length: 30 }, (_, index) => `compose-${index + 1}`).join("\n"),
  });
  expect(result.action).toBe("logs");
  expect(result.preview).toHaveLength(12);
  expect(result.lineCount).toBe(30);
  expect(result).not.toHaveProperty("output");
});

test("Compose status reads real state, handles missing services, and reports a failing replica",()=>{
  const api={Service:"api",State:"running",Health:"healthy",Command:"private"};
  const worker={Service:"worker",State:"running",Health:"healthy"};
  const web={Service:"web",State:"running",Health:""};
  const lines=[api,worker,web].map(row=>JSON.stringify(row)).join("\n");
  const ready=composeStatus(lines);
  expect(ready).toMatchObject({ok:true,components:[
    {component:"api",health:"healthy",state:"running"},
    {component:"worker",health:"healthy",state:"running"},
    {component:"web",health:null,state:"running"},
  ]});
  expect(JSON.stringify(ready)).not.toContain("private");
  expect(composeStatus("","web")).toMatchObject({ok:false,component:"web",state:"missing"});
  expect(composeStatus(JSON.stringify([api,web]))).toMatchObject({ok:false});
  for (const health of ["starting","unhealthy"]) {
    expect(composeStatus(JSON.stringify([{...worker,Health:health}]),"worker"))
      .toMatchObject({ok:false,component:"worker",health});
  }
  expect(composeStatus(JSON.stringify([api,{...api,State:"exited",ExitCode:137}]),"api"))
    .toMatchObject({ok:false,state:"exited",exitCode:137,instances:2});
  expect(()=>composeStatus("not-json")).toThrow("JSON");
  expect(()=>composeStatus('[{"State":"running"}]')).toThrow("Service");
});

test("CLI can start or inspect the whole product once without touching other services",()=>{
  const config=loadConfig("config/api2business.example.yaml");
  expect(composeArgs(config,"ps").slice(-6)).toEqual(["--all","--format","json","api","worker","web"]);
  expect(composeArgs(config,"up").slice(-6)).toEqual(["--detach","--wait","--build","api","worker","web"]);
  expect(composeArgs(config,"up","api",true).slice(-5)).toEqual(["--detach","--wait","--no-build","--no-deps","api"]);
});
