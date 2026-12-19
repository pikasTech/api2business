import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { screenshotLabel } from "./web-capture-profile";
import { viewportList, rankingScreenshotDays, ensureManifestParent, parseWebProbeOutput, retainScreenshotCopies } from "./web-screenshot";

test("web-probe output keeps the terminal JSON after progress lines", () => {
  expect(parseWebProbeOutput([
    "[web-probe] waiting for business selector",
    "{",
    '  "ok": true,',
    '  "action": "screenshot",',
    '  "valuesPrinted": false',
    "}",
  ].join("\n"))).toEqual({ ok: true, action: "screenshot", valuesPrinted: false });
  expect(parseWebProbeOutput("[web-probe] no terminal result")).toBeNull();
});

test("screenshot copies are kept per scope and ignore deleted probe directories", () => {
  const copied: string[] = [];
  const probe = {
    reviewScreenshot: { localPath: "/tmp/web-probe-api2business.hwpod.com-upstream-scheduling-v2-1920x1080.png" },
    screenshot: { localPath: "/tmp/web-probe-api2business.hwpod.com-upstream-scheduling-v2-1920x1080.png" },
    mobile: { localPath: "/tmp/web-probe-screenshot-nc01-v03-1/web-probe-api2business.hwpod.com-upstream-scheduling-v2-390x844.png" },
    manifest: { localPath: "/tmp/web-probe-screenshot-summary.json" },
    outside: { localPath: "/root/secret.png" },
  };
  const retained = retainScreenshotCopies(probe, {
    profile: "upstream-scheduling-v2",
    scope: "claude",
    directory: "/tmp/api2business-web-screenshots",
    copyFile: (from, to) => copied.push(`${from} -> ${to}`),
  });
  expect(copied).toEqual([
    "/tmp/web-probe-api2business.hwpod.com-upstream-scheduling-v2-1920x1080.png -> /tmp/api2business-web-screenshots/upstream-scheduling-v2-claude-1920x1080.png",
    "/tmp/web-probe-screenshot-nc01-v03-1/web-probe-api2business.hwpod.com-upstream-scheduling-v2-390x844.png -> /tmp/api2business-web-screenshots/upstream-scheduling-v2-claude-390x844.png",
  ]);
  expect(retained.retainedScreenshots).toEqual([
    "/tmp/api2business-web-screenshots/upstream-scheduling-v2-claude-1920x1080.png",
    "/tmp/api2business-web-screenshots/upstream-scheduling-v2-claude-390x844.png",
  ]);
  expect(retained.probe.reviewScreenshot).toMatchObject({
    localPath: "/tmp/api2business-web-screenshots/upstream-scheduling-v2-claude-1920x1080.png",
  });
  expect(retained.probe.manifest).toMatchObject({ localPath: "/tmp/web-probe-screenshot-summary.json" });
  expect(retained.probe.outside).toMatchObject({ localPath: "/root/secret.png" });
});

test("single screenshots carry the viewport, element or round even if WebProbe omitted the size", () => {
  const retained = (viewport:string, round:number, element:boolean) => retainScreenshotCopies({
    viewport, screenshot:{localPath:"/tmp/web-probe-example.png"},
  }, {
    profile:screenshotLabel("ranking",30,round,element),scope:null,directory:"/tmp/captures",copyFile:()=>{},
  }).retainedScreenshots[0];
  expect(retained("390x844",1,false)).toBe("/tmp/captures/ranking-30d-default-390x844.png");
  expect(retained("1920x1080",1,true)).toBe("/tmp/captures/ranking-30d-element-default-1920x1080.png");
  expect(retained("390x844",2,false)).toBe("/tmp/captures/ranking-30d-r2-default-390x844.png");
});

test("manifest parent is created by the product screenshot command", () => {
  const root = mkdtempSync("/tmp/api2business-web-screenshot-");
  const manifest = join(root, "nested", "events.json");
  try {
    ensureManifestParent(manifest);
    expect(existsSync(join(root, "nested"))).toBe(true);
    expect(() => ensureManifestParent("relative/events.json")).toThrow("absolute file path");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ranking captures only supported windows and burst filenames have one extension", () => {
  expect(rankingScreenshotDays("ranking",7)).toBe(7);
  expect(rankingScreenshotDays("ranking",30)).toBe(30);
  expect(()=>rankingScreenshotDays("ranking",0)).toThrow("--days");
  expect(()=>rankingScreenshotDays("other",7)).toThrow("--days");
  const result = retainScreenshotCopies({screenshot:{localPath:"/tmp/chart-burst-01.png"}},
    {directory:"/tmp",profile:"ranking-30d",scope:null,copyFile:()=>{}});
  expect(result.retainedScreenshots).toEqual(["/tmp/ranking-30d-default-chart-burst-01.png"]);
});

test('additional desktop widths preserve both original capture sizes and skip duplicate views', () => {
  expect(viewportList('1440x1000','390x844',['1920x1080','960x600','1440x1000'])).toBe('1440x1000,1920x1080,960x600,390x844');
  expect(viewportList('1920x1080','390x844')).toBe('1920x1080,390x844');
  expect(() => viewportList('1920x1080','390x844',['960'])).toThrow('additionalViewports');
});
