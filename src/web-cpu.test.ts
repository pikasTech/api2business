import { test, expect } from "bun:test";
import { aggregateProfile } from "./web-cpu";

test("operator CPU feedback reports only code locations, never raw samples or dynamic names", () => {
  const local = { sourceURL:"/home/private/src/upstream-valuation.ts", line:25,name:"normalizeUpstreamWallet" };
  const top = aggregateProfile({traces:[
    {timestamp:20, frames:[{sourceURL:"/node_modules/private/src/hidden.ts"},local]},
    {timestamp:20.9, frames:[local,local]},
    {timestamp:21.5, frames:[{sourceURL:"/private/src/operations-store.ts", name:"private@example",line:4294967295}]},
    {timestamp:22.3, frames:[{sourceURL:"https://private.example"}]},
  ]});
  expect(top).toMatchObject({samples:4,applicationSamples:3});
  expect(top.top).toEqual([
    {file:"upstream-valuation.ts",function:"normalizeUpstreamWallet",line:25,hits:2},
    {file:"operations-store.ts",function:"(anonymous)",line:0,hits:1},
  ]);
  expect(top.seconds.map(s=>s.samples)).toEqual([2,1,1]);
  expect(JSON.stringify(top)).not.toContain("private");
  expect(()=>aggregateProfile({})).toThrow("format");
});
