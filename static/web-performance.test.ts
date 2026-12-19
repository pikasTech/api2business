import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
const warm = await Bun.file(new URL('first-request.js',import.meta.url)).text()
const rum = await Bun.file(new URL('web-performance.js',import.meta.url)).text()
const app = await Bun.file(new URL('app.js',import.meta.url)).text()
const fetchCode = app.slice(app.indexOf("export async function requestJson"),app.indexOf("async function shell")).replace("export ","")

function start(page:string, search='', status=200) {
  const calls:any[]=[]
  const redirects:string[]=[]
  const context:any = {
    URLSearchParams, AbortController, setTimeout, clearTimeout, page,
    location:{search, assign:(value:string)=>redirects.push(value)},
    document:{currentScript:{dataset:{page}}},
    fetch:async(url:string, options:any)=>{
      calls.push({url, refresh:options.headers['x-api2business-refresh']==='1', method:options.method??'GET'})
      return Response.json({ok:status===200},{status})
    }
  }
  runInNewContext(warm,context)
  return {calls, context, redirects, request: runInNewContext(fetchCode+'\nrequestJson', context)}
}

test('the first ranking response is consumed once and manual actions never take the early request',async()=>{
  const {calls,request}=start('ranking','?days=30&excludeInternal=false&page=2')
  const url='/api/ranking?days=30&excludeInternal=false'
  expect(calls.map(r=>r.url)).toEqual([url])
  await request(url,{refresh:true})
  await request(url)
  expect(calls.map(r=>r.refresh)).toEqual([false,true])
  await request(url)
  expect(calls).toHaveLength(3)
  expect(start('ranking','?days=87').calls).toHaveLength(0)
  expect(start('ranking','?excludeInternal=bad').calls).toHaveLength(0)
  expect(start('login').calls).toHaveLength(0)
  const unauthorized=start('ranking','',401)
  await expect(unauthorized.request('/api/ranking?days=7&excludeInternal=true')).rejects.toThrow('登录状态已失效')
  expect(unauthorized.redirects).toEqual(['/login'])
  expect(unauthorized.calls).toHaveLength(1)
})

test('all ten data screens use only their actual first GETs with matching refresh policy and no duplicate fetch',async()=>{
  const expected: Record<string, string[]> = {
    'upstream-scheduling-v2':['/api/v2/upstream-scheduling/scopes','/api/v2/upstream-scheduling/snapshot?scope=grok'],
    'oauth-cost':['/api/oauth/runtime-summary?profile=codex','/api/operations/oauth-cost?profile=codex&page=1&archivedPage=1'],
    'bugteam-cost':['/api/bugteam/cost-monitor?hours=6','/api/bugteam/purchase/options'],
    upstreams:['/api/upstreams/quota-summary','/api/upstreams/options','/api/upstreams?page=1'],
    'account-import':['/api/account-import/options'],
    operations:['/api/operations/ledger?page=1','/api/operations/audits?page=1'],
    'quota-monitor':['/api/upstreams/quota-summary','/api/upstreams/quota-monitor-usage'],
    observability:['/api/observability/reports/test'], ranking:['/api/ranking?days=7&excludeInternal=true'], lottery:['/api/lottery?view=summary'],
  }
  for(const [page,urls] of Object.entries(expected)){
    const {calls,request}=start(page,'?scope=grok&report=test')
    for(const url of urls) await request(url, {refresh:page==='operations'||page==='lottery'})
    expect(calls.map(r=>r.url)).toEqual(urls)
    expect(calls.every(r=>r.method==='GET')).toBeTrue()
  }
})

function journey(page='ranking',visible=true, extras:Record<string,unknown>={}) {
  const reports:any[]=[]
  const frames:Function[]=[]
  const events:Record<string,Function>={}
  const marks:string[]=[]
  const on=(key:string,fn:Function)=>{events[key]=fn}
  const href = 'https://test.demo/api/ranking?excludeInternal=true&name=private'
  const context:any = {innerWidth:390, navigator:{webdriver:true}, crypto, URL, queueMicrotask,
    document:{body:{dataset:{page}},readyState:'loading',visibilityState:visible?'visible':'hidden',addEventListener:on,
      querySelector:()=>({outerHTML:'<script src="/assets/app-test_ab0.js"></script>'})},
    location:{origin:'https://test.demo',href:'https://test.demo/ranking'},addEventListener:on,
    performance:{mark:(name:string)=>marks.push(name),now:()=>204,getEntriesByName:(name:string)=>name==='a2b:summary-view'?[{startTime:176}]:[],
      getEntriesByType:(key:string)=>key==='navigation'?[{requestStart:1,responseStart:43,responseEnd:54}]:
        [{name:href,startTime:65,requestStart:70,responseStart:147,responseEnd:149,duration:84,transferSize:1213}]},
    fetch:async(url:string,init:any)=>{reports.push(JSON.parse(init.body));return {ok:true}},
    requestAnimationFrame:(fn:Function)=>frames.push(fn),
  }
  Object.assign(context,extras)
  runInNewContext(rum.replace('export ',''),context)
  return {view:context.__a2bView, frames, marks, reports, events, href}
}

test('first business paint is separate from shell, reports request and server time without exposing a URL or billing values',()=>{
  const {view,frames,reports,events,marks,href}=journey()
  view.read(href, new Response('',{headers:{'server-timing':'app;dur=30.5, cache_read;dur=5.1, proxy;dur=42.5, proxy_send;dur=1.3, to_handler;dur=10, loop_max;dur=3',
    'x-api2business-cache':'hit','x-api2business-cache-layer':'memory'}}),{username:'private'})
  view.finish()
  view.finish('error')
  expect(reports).toEqual([])
  frames.shift()!()
  expect(reports).toEqual([])
  frames.shift()!()
  expect(reports[0]).toMatchObject({outcome:'ready',viewport:'mobile',cache:'memory',source:'probe',revision:'test_ab0',
    metrics:{summaryMs:176, firstViewMs:204,toHandlerMs:10,proxySendMs:1.3,returnWaitMs:2,loopMaxMs:3,proxyMs:42.5,proxyWaitMs:12,edgeWaitMs:34.5,apiDispatchMs:5,ttfbMs:42,serverMs:30.5,cacheReadMs:5.1,apiWaitMs:77,downloadMs:2,afterApiMs:55}})
  expect(JSON.stringify(reports)).not.toContain('private')
  expect(marks).toEqual(['a2b:module','a2b:data-dom','a2b:first-view'])
  events.pagehide()
  events.pagehide()
  expect(reports).toHaveLength(2)
  expect(reports[1]).toMatchObject({id:reports[0].id, final:true})
})

test('background visits and unauthenticated login do not send samples, and leaving early never reports success',()=>{
  const hidden=journey('ranking',false)
  hidden.events.pagehide()
  expect(hidden.reports).toHaveLength(0)
  const left=journey()
  left.events.pagehide()
  expect(left.reports[0]).toMatchObject({outcome:'left',final:true})
  const login=journey('login')
  login.view.finish()
  login.frames.shift()!()
  login.frames.shift()!()
  expect(login.reports).toHaveLength(0)
  login.view.login()
  expect(login.reports[0]).toMatchObject({page:'login',outcome:'ready'})
})

test('the separate scheduling reader claims the initial response and reports its own server timing',async()=>{
  const {calls,context}=start('upstream-scheduling-v2','?scope=deepseek')
  const seen:string[]=[]
  context.__a2bView={read:(url:string)=>seen.push(url)}
  const module=await Bun.file(new URL('upstream-scheduling-v2.js',import.meta.url)).text()
  const fn=module.slice(module.indexOf("async function requestJson"),module.indexOf("function renderScopeSwitch"))
  const read=runInNewContext(fn+'\nrequestJson',context)
  const urls=calls.map(r=>r.url)
  for(const url of urls) await read(url)
  expect(calls.map(r=>r.url)).toEqual(urls)
  expect(seen).toEqual(urls)
  await read(urls[1],{refresh:true})
  expect(calls).toHaveLength(3)
  expect(calls[2].refresh).toBeTrue()
})

test('inlined ranking and regular rendering share one JSON body, including a handoff while parsing',async()=>{
  for (const late of [false,true]) {
    const {calls,context,request}=start('login')
    const data={ok:true,ranking:{activeUsers:5}}
    let parse=0
    let finish!:Function
    const response=new Response()
    const consumed=new Promise(resolve=>{finish=resolve})
    response.json=async()=>{parse++; await consumed; return data}
    context.document.currentScript.dataset.page="ranking"
    context.fetch=async (url:string)=>{calls.push(url);return response}
    runInNewContext(warm,context)
    const renders:any[]=[]
    const early=context.__a2bOnSummary((...args:any[])=>renders.push(args))
    await Bun.sleep(1)
    const main=late?request(calls[0]):null
    finish()
    await early
    expect(await (main??request(calls[0]))).toEqual(data)
    expect(renders).toEqual(late?[]:[[data.ranking,7,true]])
    expect(calls).toHaveLength(1)
    expect(parse).toBe(1)
  }
})

test('interrupted initial read retries once within its own deadline, never on refresh, HTTP failure or offline',async()=>{
  for (const [page,online,expected] of [['account-import',true,2],['account-import',false,1],['lottery',true,2],['observability',true,1]] as const) {
    const {context,calls,request}=start('login')
    context.navigator={onLine:online}
    context.document.currentScript.dataset.page=page
    context.fetch=async (url:string)=>{calls.push(url);throw new TypeError('network changed')}
    runInNewContext(warm,context)
    await expect(request(calls[0],{refresh:page==='lottery'})).rejects.toThrow('network changed')
    expect(calls).toHaveLength(expected)
    expect(context.__a2bReadRetries??0).toBe(expected-1)
  }
  const denied=start('account-import','',403)
  await expect(denied.request('/api/account-import/options')).rejects.toThrow('403')
  expect(denied.calls).toHaveLength(1)
})

test('server-filled usage hands one authenticated payload to the module and never suppresses a manual refresh', async () => {
  const { calls, context, request } = start('login')
  context.page = 'ranking'
  context.document.currentScript.dataset = { page: 'ranking', filled: '1' }
  const url = '/api/ranking?days=7&excludeInternal=true'
  const payload = {ok:true,ranking:{activeUsers:5}}
  let removed = 0
  context.Response = Response
  context.document.getElementById = () => ({textContent:JSON.stringify({path:url, payload, layer:'memory',timing:'app;dur=1'}), remove:()=>removed++})
  runInNewContext(warm,context)
  expect(calls).toHaveLength(0)
  expect(await request(url)).toEqual(payload)
  expect(removed).toBe(1)
  expect(calls).toHaveLength(0)
  await request(url, {refresh:true})
  await request(url)
  expect(calls.map(r=>r.refresh)).toEqual([true,false])
})

test('in-document summary never invents a second browser request or an API duration',()=>{
  const {view,frames,reports,events,href}=journey()
  view.read(href, new Response('',{headers:{'server-timing':'app;dur=8.5, cache_read;dur=4',
    'x-api2business-document':'1','x-api2business-cache':'hit','x-api2business-cache-layer':'persistent'}}),{ok:true})
  view.finish()
  frames.shift()!(); frames.shift()!()
  expect(reports[0]).toMatchObject({outcome:'ready',cache:'persistent',metrics:{inDocument:1,afterDocumentMs:150,serverMs:8.5,cacheReadMs:4}})
  expect(reports[0].metrics.apiStartMs).toBeUndefined()
  expect(reports[0].metrics.apiMs).toBeUndefined()
  view.detail('probeCosts')
  events.pagehide()
  expect(reports[1].metrics.probeCostsMs).toBe(204)
})

test('the performance deep link reads only its own metrics and never creates a business report', async () => {
  for (const frozen of [false,true]) {
    const {calls,context,request} = start('login')
    context.location.hash = '#web-performance'
    context.document.documentElement = {dataset:{}}
    context.document.currentScript.dataset.page = 'observability'
    if (frozen) context.location.search = '?report=123'
    runInNewContext(warm,context)
    const expected=frozen?'/api/observability/reports/123':'/api/observability/web-performance'
    await request(expected)
    expect(calls.map(r=>r.url)).toEqual([expected])
    expect(Boolean(context.__a2bPerformanceOnly)).toBe(!frozen)
  }
})

test('actual Element Timing is distinct from the estimated summary, ignores other elements and exposes no read error details', () => {
  class Observer {
    static supportedEntryTypes = ['element']
    observe() {}
    disconnect() {}
    takeRecords() { return [{identifier:'other', renderTime:4}, {identifier:'usage-total',renderTime:66}, {identifier:'usage-total',renderTime:90}] }
  }
  const {view,frames,reports}=journey('ranking',true,{__a2bFilled:true, PerformanceObserver:Observer})
  view.failure(null, new TypeError('secret'))
  view.failure(null, new Error('secret'), true)
  view.failure(new Response('secret',{status:502}), new Error('secret'))
  view.failure(new Response('secret'), new Error('secret'))
  view.finish()
  view.failure(null,new TypeError('too late'))
  frames.shift()!(); frames.shift()!()
  expect(reports[0].metrics).toMatchObject({summaryPaintMs:66,summaryMs:176,networkErrors:1,readTimeouts:1,httpErrors:1,responseErrors:1})
  expect(JSON.stringify(reports)).not.toContain('secret')
})
