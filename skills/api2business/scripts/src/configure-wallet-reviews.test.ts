import { expect, test } from "bun:test";
import {readFileSync,writeFileSync} from "node:fs";
import {join} from "node:path";
import {withTestConfig} from "../../../../src/config-test-fixture";
import {loadConfig} from "../../../../src/config";
import {configureWalletReviews,configureUpstreamMargin} from "./configure-wallet-reviews";

test("review configuration previews, preserves unrelated YAML and supports clearing",()=>{
  withTestConfig((path,dir)=>{
    const original=readFileSync("config/api2business.example.yaml","utf8");
    const file=join(dir,"review.json");
    const rules=[{accountId:1,wallet:"https://a.example",models:["m"],since:"2026-01-01T00:00:00.000Z",
      price:{input:2,output:3,cacheRead:1},extras:[]}];
    writeFileSync(file,JSON.stringify(rules));
    for(const text of [original,original.replace("      walletReviews: []\n","")]){
      writeFileSync(path,text);
      expect(configureWalletReviews(path,file,false).applied).toBe(false);
      expect(readFileSync(path,"utf8")).toBe(text);
      expect(configureWalletReviews(path,file,true).applied).toBe(true);
      expect(loadConfig(path).operations.upstreamManagement.quotaMonitor.walletReviews).toEqual(rules);
      expect(configureWalletReviews(path,file,true).changed).toBe(false);
    }
    writeFileSync(file,"[]");
    expect(configureWalletReviews(path,file,true).accounts).toBe(0);
  });
});

test("margin policy is validated before replacement, with existing wallet rules and comments intact",()=>{
  withTestConfig((path,dir)=>{
    const original=readFileSync("config/api2business.example.yaml","utf8");
    const file=join(dir,"margin.json");
    const policy={mode:"enforce",minRequests:20,windowHours:24,recentHours:2,minLossCny:1} as const;
    for (const text of [original,original.replace(/^      upstreamMargin:.*\n/m,"")]) {
      writeFileSync(path,text);
      for(const bad of [{mode:"automatic"},{windowHours:2},{minRequests:0},{minLossCny:-1},{recentHours:0},{bogus:true}]) {
        writeFileSync(file,JSON.stringify({...policy,...bad}));
        expect(()=>configureUpstreamMargin(path,file,true)).toThrow("upstreamMargin");
      }
      writeFileSync(file,JSON.stringify(policy));
      expect(configureUpstreamMargin(path,file,false).applied).toBeFalse();
      expect(readFileSync(path,"utf8")).toBe(text);
      expect(configureUpstreamMargin(path,file,true).applied).toBeTrue();
      expect(configureUpstreamMargin(path,file,true).changed).toBeFalse();
      expect(loadConfig(path).operations.upstreamManagement.quotaMonitor.upstreamMargin).toEqual(policy);
      expect(readFileSync(path,"utf8").replace(/^      upstreamMargin:.*\n/m,"")).toBe(original.replace(/^      upstreamMargin:.*\n/m,""));
    }
  });
});
