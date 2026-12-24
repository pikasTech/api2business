import {test,expect} from "bun:test";
import {gallery,drawing} from "./pelican";
import {parsePelican} from "./pelican-config";
import {ProbeIsolationService} from "./probe-isolation";
const cfg={groupId:42,groupName:"不降智",effort:"high",model:"model",timeoutMs:1000,keep:2};
test("channel and fallback mismatch fail before any key access",async()=>{
  expect(()=>parsePelican({...cfg,groupName:"混池"})).toThrow();
  for(const delta of [{name:"混池"},{fallback_group_id:1},{fallback_group_id_on_invalid_request:1},{status:"disabled"}]){
    const service=new ProbeIsolationService({} as any,{request:async()=>({id:42,name:cfg.groupName,status:"active",platform:"openai",...delta})} as any);
    await expect(service.galleryChannel(cfg)).rejects.toThrow("channel_mismatch");
  }
});
test("concurrent ticks claim one hourly sample, separate fingerprint failure, bounded history",async()=>{
  let drawings=0;
  const g=gallery(":memory:",cfg,async()=>async body=>{
    if(body.tool_choice) return new Response(null,{status:503});
    drawings++;
    const output=[{type:"message",content:[{type:"output_text",text:'<svg xmlns="http://www.w3.org/2000/svg"><path/></svg>'}]}];
    return new Response("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output}})+"\n\n");
  });
  await Promise.all([g.collect(0),g.collect(1)]);
  expect(drawings).toBe(1);
  expect(g.report().samples[0]).toMatchObject({status:"ready",attempts:[{status:"ready"}],fingerprint:{confidence:null,completed:0}});
  await g.collect(3600000);
  await g.collect(7200000);
  expect(g.report().samples.map(e=>e.slot)).toEqual([7200000,3600000]);
});
test("reject active or external markup",()=>{
  for(const part of ['<script/>','<image href="https://example.org"/>','<path onload="a"/>','<foreignObject/>'])
    expect(()=>drawing("<svg>"+part+"</svg>")).toThrow();
});
test("XML comments and quoted local gradients are valid in generated drawings",()=>{
  const svg = `<svg xmlns="http://www.w3.org/2000/svg"><!-- wheel </svg> --><path fill="url( '#paint' )"/></svg>`;
  expect(drawing(svg)).toBe(svg.replace("<!-- wheel </svg> -->",""));
  for (const part of ['<x:script/>','<path fill="url( https://example.org )"/>','<!ENTITY x "z">','<path onclick="x"/>'])
    expect(()=>drawing("<svg><!-- drawing -->"+part+"</svg>")).toThrow();
});
test("support escaped XML, nested SVG and common missing namespaces",()=>{
  const svg=drawing("示例\n&lt;svg&gt;&lt;svg&gt;&lt;use xlink:href=&quot;#wing&quot;/&gt;&lt;/svg&gt;&lt;/svg&gt;");
  expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
  expect(svg).toContain("xmlns:xlink=");
  expect(svg.endsWith("</svg></svg>")).toBe(true);
  expect(()=>drawing("&lt;svg&gt;&lt;script/&gt;&lt;/svg&gt;")).toThrow();
});
test("manual draw keeps the hour, original output stays private, startup can recover without a request",async()=>{
  const {Database}=await import("bun:sqlite");
  const {mkdtempSync,rmSync}=await import("node:fs");
  const dir=mkdtempSync("/tmp/iq-recovery-");
  try{
    const path=dir+"/samples.sqlite";
    const g=gallery(path,cfg,async()=>async body=>{
      if(body.tool_choice) return new Response(null,{status:503});
      const output=[{type:"message",content:[{type:"output_text",text:"private <svg><script/></svg>"}]}];
      return new Response("data: "+JSON.stringify({type:"response.completed",response:{status:"completed",output}})+"\n\n");
    });
    await g.collect(2);
    await g.collect(88,true);
    expect(g.report().samples.map(e=>e.slot)).toEqual([88,0]);
    expect(JSON.stringify(g.report())).not.toContain("private");
    const db=new Database(path);
    expect(db.query("SELECT COUNT(*) AS n FROM drawing_outputs").get()).toEqual({n:2});
    db.run("UPDATE drawing_outputs SET answer=? WHERE slot=0",["private <svg><!--wing--><path/></svg>"]);
    g.recover();
    expect(g.report().samples[0].status).toBe("invalid_svg");
    expect(g.report().samples[1]).toMatchObject({status:"ready",fingerprint:{completed:0}});
    expect(JSON.stringify(g.report())).not.toContain("private");
    const old=g.report().samples[1];
    await expect(g.resumeFingerprint(0)).rejects.toThrow();
    await expect(g.resumeFingerprint(88)).rejects.toThrow();
    db.run("UPDATE samples SET data=json_remove(data,'$.fingerprint') WHERE slot=0");
    await g.resumeFingerprint(0);
    expect(g.report().samples[1]).toMatchObject({status:"ready",startedAt:old.startedAt,svg:old.svg,fingerprint:{completed:0}});
    await g.collect(7200000);
    expect(db.query("SELECT COUNT(*) AS n FROM drawing_outputs").get()).toEqual({n:1});
    db.close();
  }finally{rmSync(dir,{recursive:true});}
});

test("failed, incomplete and missing terminals can still deliver a complete drawing once",async()=>{
  for(const terminal of ["response.failed","response.incomplete","error","eof"]){
    let requests=0;
    const g=gallery(":memory:",cfg,async()=>async body=>{
      if(body.tool_choice) return new Response(null,{status:503});
      requests++;
      const events=[
        {type:"response.reasoning_text.delta",delta:"<svg>private</svg>"},
        {type:"response.output_text.delta",delta:"<sv"},
        {type:"response.output_text.delta",delta:"g><path/></svg>"},
      ];
      if(terminal!=="eof") events.push({type:terminal,delta:""});
      return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""));
    });
    await g.collect(2);
    g.recover();
    await g.collect(4);
    expect(requests).toBe(1);
    expect(g.report().samples[0]).toMatchObject({status:"ready",svg:drawing("<svg><path/></svg>"),
      recoveredFrom:terminal==="eof"?"missing_terminal":terminal==="response.incomplete"?"stream_incomplete":"stream_failed"});
  }
});

test("incomplete or unsafe stream stays private and can be rechecked offline",async()=>{
  const {Database}=await import("bun:sqlite");
  const {mkdtempSync,rmSync}=await import("node:fs");
  const dir=mkdtempSync("/tmp/iq-disconnect-");
  try{
    const path=dir+"/samples.sqlite";
    const g=gallery(path,cfg,async()=>async body=>{
      if(body.tool_choice) return new Response(null,{status:503});
      const text="<svg><script/></svg>";
      const events=[
        {type:"response.output_text.delta",delta:"<svg>"},
        {type:"response.output_text.done",text},
        {type:"response.output_item.done",item:{type:"message",content:[{type:"output_text",text}]}},
        {type:"response.failed"}
      ];
      return new Response(events.map(e=>"data: "+JSON.stringify(e)+"\n\n").join(""));
    });
    await g.collect(0);
    using db=new Database(path);
    expect(db.query("SELECT answer FROM drawing_outputs").get()).toEqual({answer:"<svg><script/></svg>"});
    g.recover();
    expect(g.report().samples[0].status).toBe("stream_failed");
    expect(JSON.stringify(g.report())).not.toContain("script");
    db.run("UPDATE drawing_outputs SET answer='<svg><path/>'");
    g.recover();
    expect(g.report().samples[0].status).toBe("stream_failed");
    db.run("UPDATE drawing_outputs SET answer='<svg><path/></svg>'");
    g.recover();
    expect(g.report().samples[0]).toMatchObject({status:"ready",recoveredFrom:"stream_failed",fingerprint:{completed:0}});
  }finally{rmSync(dir,{recursive:true});}
});

test("closed root is checkpointed before a dropped socket, even split across deltas",async()=>{
  const {readDrawing}=await import("./pelican-stream");
  let stored="";
  let disconnect!:()=>void;
  const response=new Response(new ReadableStream<Uint8Array>({
    start(controller){
      disconnect=()=>controller.error(new Error("network lost"));
      for(const delta of ["<svg><path/></s","vg>"]){
        controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify({type:"response.output_text.delta",delta})+"\n\n"));
      }
    },
  }));
  const result=await readDrawing(response,text=>{
    stored=text;
    expect(response.body?.locked).toBe(true);
    // Simulate transport loss immediately after the checkpoint.
    disconnect();
  });
  expect(result.failure).toBe("stream_disconnected");
  expect(stored).toBe("<svg><path/></svg>");
});
