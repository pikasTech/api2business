import { test, expect } from "bun:test";
import { runInNewContext } from "node:vm";

const code = await Bun.file(new URL("asset-recovery.js", import.meta.url)).text();
const rescue = "/assets/rescue-778899aabbccdde0.js";

function scene(page = "quota-monitor", readyState = "interactive") {
  const calls: any[] = [], appended: any[] = [], notices: any[] = [];
  const events: Record<string, Function> = {};
  const on = (kind: string, handler: Function) => {events[kind] = handler};
  // Window receives the document load. Resource loads reach the document
  // in the capture phase only.
  const onDocument = (kind:string, handler:Function, capture?:boolean) => {
    if (kind === "load") {
      if (capture) events.linkLoad = handler;
    } else on(kind,handler);
  };
  const context: any = {
    addEventListener: on, navigator: {webdriver: true}, innerWidth:390, crypto,
    performance: {now:()=>15, getEntriesByType:()=>[{responseEnd:10}]},
    location: {href:"https://site.test/path?email=private"},
    fetch: async (url:string, init:any) => {calls.push([url,JSON.parse(init.body)]); return {ok:true}},
    document: {
      addEventListener: onDocument, readyState, visibilityState:"visible",
      head: {append: (node: any)=>appended.push(node)}, body: {dataset: {page, build:"testabcd"}},
      querySelector: ()=>({prepend:(node:any)=>notices.push(node)}), getElementById:()=>null,
      createElement: (tagName:string)=>({tagName, append:()=>{}, setAttribute:()=>{}}),
    },
  };
  runInNewContext(code,context);
  const fail = (path = rescue) => events.error!({target:{tagName:"SCRIPT",dataset:{rescue:path}}});
  return {context,calls,events,fail,appended,notices};
}

test("a failed entry can load just one local standalone copy without restarting the document",()=>{
  const {events,context,fail,appended,calls} = scene("quota-monitor","loading");
  fail("https://remote.test/file.js");
  fail("/assets/wrong.js");
  fail();
  fail();
  expect(appended).toEqual([]);
  events.DOMContentLoaded!();
  expect(appended).toHaveLength(1);
  expect(appended[0]).toMatchObject({type:"module",src:rescue});
  expect(context.__a2bAssets.assetRetryMs).toBe(15);
  context.__a2bStarted = true;
  context.__a2bView = {};
  events.pagehide!();
  expect(calls).toEqual([]);
  const running = scene();
  running.context.__a2bStarted = true;
  running.fail();
  expect(running.appended).toHaveLength(0);
});

test("even when both downloads fail the page offers retry and sends one sanitized failure",()=>{
  for (const page of ["quota-monitor", "login"]) {
    const {events,fail,appended,calls,notices} = scene(page);
    fail();
    appended[0].onerror();
    events.pagehide!();
    expect(notices[0].textContent).toContain("未能下载");
    expect(calls).toHaveLength(page === "login"?0:1);
    expect(JSON.stringify(calls)).not.toContain("private");
    if (page !== "login") expect(calls[0][1]).toMatchObject({page,final:true,outcome:"error",metrics:{assetRetryMs:15,jsErrors:1,errorMs:15}});
  }
  const left = scene();
  left.events.pagehide!();
  expect(left.calls[0][1]).toMatchObject({outcome:"left",metrics:{leftMs:15}});
});

test("an interrupted full stylesheet can retry only its static asset, with forms preserved in place",()=>{
  const {events,context,appended,calls,notices} = scene();
  const link = {tagName:"LINK",getAttribute:(key:string)=>key === "href" ? "/assets/styles-abc2.css" : "style"};
  events.error!({target:link});
  events.error!({target:link});
  expect(appended).toHaveLength(1);
  expect(appended[0].href).toBe("/assets/styles-abc2.css?retry=1");
  appended[0].onerror();
  expect(notices).toHaveLength(1);
  expect(context.__a2bAssets).toMatchObject({styleRetries:1,styleErrors:1});
  let prevented = 0;
  const input = {value:"draft",method:"post",hasAttribute:()=>false,append:()=>{}};
  const event = {target:input,preventDefault:()=>{prevented++}};
  events.submit!(event);
  events.submit!({...event,defaultPrevented:true});
  input.method = "dialog";
  events.submit!(event);
  expect(prevented).toBe(1);
  expect(input.value).toBe("draft");
  expect(calls).toEqual([]);
});

test("stylesheet availability ignores arbitrary links and records the first local load only", () => {
  const {events,context} = scene();
  const link = (href:string) => events.linkLoad!({target:{tagName:"LINK",getAttribute:()=>href}});
  link("/assets/not-ours.css?email=private");
  link("https://remote.test/private.css");
  link("/assets/node.js");
  expect(context.__a2bAssets.styleReadyMs).toBeUndefined();
  link("/assets/page-Nr_123.css?retry=1");
  context.performance.now = () => 1100;
  link("/assets/page-Nr_123.css");
  expect(context.__a2bAssets.styleReadyMs).toBe(15);
});
