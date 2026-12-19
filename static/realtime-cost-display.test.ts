import { expect, test } from "bun:test";

test("实时成本图表按数据范围显示，不使用 0.3 上限", async () => {
  const v2 = await Bun.file(new URL("./upstream-scheduling-v2.js", import.meta.url)).text();
  const displays = await Promise.all(["./upstreams.js","./oauth-cost.js"].map(path => Bun.file(new URL(path, import.meta.url)).text()));
  expect(v2).not.toContain("yMax: 0.3");
  for (const display of displays) expect(display).not.toContain("yMax: 0.3");
});
