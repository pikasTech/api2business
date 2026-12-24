import {test,expect} from "bun:test";
import {gallery} from "./pelican";
import {parsePelican} from "./pelican-config";
import {retryDelay} from "./pelican-retry";

const cfg={groupId:42,groupName:"不降智",effort:"high",model:"model",timeoutMs:1000,keep:2,retryDelaysMs:[10,30]};
function events(...values:unknown[]){
  return new Response(values.map(value=>"data: "+JSON.stringify(value)+"\n\n").join(""));
}
const delta={type:"response.output_text.delta",delta:"<svg><path/></svg>"};
const success=()=>events(delta,{type:"response.completed",response:{status:"completed",output:[]}});

test("one slot, two backoffs, independent fingerprint, same drawing request",async()=>{
  let binds=0,fp=0;
  const inputs:unknown[]=[];
  const g=gallery(":memory:",cfg,async()=>{
    binds++;
    return async body=>{
      if(body.tool_choice){fp++;return new Response(null,{status:503});}
      inputs.push(body);
      if(inputs.length===1)return new Response(null,{status:400});
      if(inputs.length===2)return events({type:"response.failed"});
      return success();
    };
  });
  const first=g.collect(0);
  await Bun.sleep(0);
  const queued=g.report().samples[0];
  expect(queued.status).toBe("drawing");
  expect(queued.retryAt).toBeNumber();
  await Promise.all([first,g.collect(1)]);
  await g.collect(2);
  expect(g.report().samples).toHaveLength(1);
  const row=g.report().samples[0];
  expect(row.status).toBe("ready");
  expect(row.retryAt).toBeUndefined();
  expect(row.attempts?.map(a=>a.status)).toEqual(["http_400","stream_failed","ready"]);
  expect(row.durationMs!).toBeGreaterThanOrEqual(38);
  expect(inputs).toEqual([inputs[0],inputs[0],inputs[0]]);
  expect(binds).toBe(3);
  expect(fp).toBe(1);
});

test("bounded failures, no retry after success, forbidden response or hour boundary",async()=>{
  for(const [code,expected,now] of [[400,3,0],[503,3,0],[403,1,0],[401,1,0],[400,1,3599999],[200,1,0]]){
    let draws=0;
    const g=gallery(":memory:",{...cfg,retryDelaysMs:[1,2]},async()=>async body=>{
      if(body.tool_choice)return new Response(null,{status:503});
      draws++;
      return code===200?events(delta,{type:"response.failed"}):new Response(null,{status:code});
    });
    await g.collect(now);
    await g.collect(now);
    expect(draws).toBe(expected);
    expect(g.report().samples[0].status).toBe(code===200?"ready":"http_"+code);
  }
});

test("a failed channel recheck cannot replay the first request or send fingerprints",async()=>{
  let binds=0,requests=0;
  const g=gallery(":memory:",cfg,async()=>{
    if(++binds>1)throw Error("channel changed");
    return async()=>{requests++;return new Response(null,{status:400});};
  });
  await g.collect(0);
  await g.collect(600000);
  expect(g.report().samples[0].status).toBe("retry_binding_failed");
  expect(requests).toBe(1);
});

test("retry settings, server limits and transport classification",()=>{
  for(const retryDelaysMs of [[1,2,3],[-1],[0],[20,10],["1"],null]){
    expect(()=>parsePelican({...cfg,retryDelaysMs})).toThrow();
  }
  expect(parsePelican(cfg)).toEqual(cfg);
  for(const status of ["transport","timeout","http_400","http_429","http_502","stream_disconnected","missing_terminal"]){
    expect(retryDelay(status,10000)).toBe(10000);
    expect(retryDelay(status,undefined)).toBeUndefined();
  }
  expect(retryDelay("http_429",10000,new Headers({"retry-after":"45"}))).toBe(45000);
  expect(retryDelay("http_400",10000,new Headers({"x-should-retry":"false"}))).toBeUndefined();
});

test("a local checkpoint failure never retries the drawing or exposes SQLite text",async()=>{
  const {Database}=await import("bun:sqlite");
  const {mkdtempSync,rmSync}=await import("node:fs");
  const dir=mkdtempSync("/tmp/iq-write-");
  try{
    let drawings=0;
    const path=dir+"/samples.sqlite";
    const g=gallery(path,cfg,async()=>async body=>{
      if(body.tool_choice)return new Response(null,{status:503});
      drawings++;
      return success();
    });
    using db=new Database(path);
    db.exec("CREATE TRIGGER reject_output BEFORE INSERT ON drawing_outputs BEGIN SELECT RAISE(ABORT,'private'); END");
    await g.collect(0);
    expect(drawings).toBe(1);
    expect(g.report().samples[0]).toMatchObject({status:"drawing_store_failed",attempts:[{status:"drawing_store_failed"}]});
    expect(JSON.stringify(g.report())).not.toContain("private");
  }finally{rmSync(dir,{recursive:true});}
});
