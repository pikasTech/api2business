import {expect,test} from "bun:test";
import {beijingWindow,followup} from "./patrol-followup";

const window={start:"2026-12-12T09:54:12Z",end:"2026-12-12T11:54:12Z"};
test("北京时间与报告结束日零点按同一窗口换算",()=>{
  expect(beijingWindow(window)).toEqual({
    start:"2026-12-12T17:54:12.000+08:00",end:"2026-12-12T19:54:12.000+08:00",midnight:"2026-12-11T16:00:00.000Z"
  });
  expect(()=>beijingWindow({...window,end:window.start})).toThrow();
});
test("覆盖缺口保留业务状态，单域读取失败不影响其他域",async()=>{
  const client={
    observationGet:async()=>({ok:true,id:"report",window}),
    idleProbeCoverage:async(_:number,scope:string)=>{
      if(scope==="failed") throw new Error("timeout");
      return {scope,ok:false,missingCount:2,actionableMissingCount:0};
    }
  } as unknown as Parameters<typeof followup>[0];
  const config={} as Parameters<typeof followup>[1];
  const result=await followup(client,config,"report",["failed","codex"],r=>r);
  expect(result.errors["coverage.failed"]).toBe("timeout");
  expect(result.errors["coverage.codex"]).toBeUndefined();
  expect(result.results["coverage.codex"]).toMatchObject({ok:false,missingCount:2,actionableMissingCount:0});
  await expect(followup(client,config,"other",["codex"],r=>r)).rejects.toThrow("报告 ID");
});
