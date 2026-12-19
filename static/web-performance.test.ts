import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
const warm = await Bun.file(new URL('first-request.js',import.meta.url)).text()
const handoff = await Bun.file(new URL('first-handoff.js',import.meta.url)).text()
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
    'upstream-scheduling-v2':['/api/v2/upstream-scheduling/snapshot?view=dashboard&scope=grok'],
    'oauth-cost':['/api/oauth/runtime-summary?profile=codex','/api/operations/oauth-cost?profile=codex&page=1&archivedPage=1'],
    'bugteam-cost':['/api/bugteam/cost-monitor?hours=6','/api/bugteam/purchase/options'],
    upstreams:['/api/upstreams/quota-summary','/api/upstreams/options','/api/upstreams?page=1'],
    'account-import':['/api/account-import/options'],
    operations:['/api/operations/ledger?page=1','/api/operations/audits?page=1'],
    'quota-monitor':['/api/upstreams/quota-summary','/api/upstreams/quota-monitor-usage?view=dashboard'],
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
  return {view:context.__a2bView, frames, marks, reports, events, href, context}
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
  await read(urls[0],{refresh:true})
  expect(calls).toHaveLength(2)
  expect(calls[1].refresh).toBeTrue()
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
  runInNewContext(handoff,context)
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
  expect(reports[1].metrics.probeCostsMs).toBeUndefined()
})

test('slow probe-cost data is sent separately on the same visit, never replacing the primary read',()=>{
  const header = (time:number)=>new Response('',{headers:{'server-timing':'app;dur='+time+', ops_max;dur=42.5, broker_query_max;dur=81, broker_queue_max;dur=2'}})
  const {view,frames,reports,events,href}=journey('observability')
  view.read(href, header(21))
  view.finish()
  frames.shift()!(); frames.shift()!()
  expect(reports).toHaveLength(1)
  view.read('/api/observability/probe-costs?days=7', header(112))
  view.detail('probeCosts')
  view.detail('probeCosts', true)
  expect(reports).toHaveLength(2)
  expect(reports[1]).toMatchObject({id:reports[0].id, final:false, metrics:{firstViewMs:204,probeCostsMs:204,
    serverMs:21,probeServerMs:112,probeQueryMaxMs:81,probeOperationsMaxMs:42.5,probeQueueMaxMs:2}})
  expect(reports[1].metrics.probeErrorMs).toBeUndefined()
  events.pagehide()
  expect(reports).toHaveLength(3)
  expect(reports[2].final).toBeTrue()
  const immediate=journey('observability')
  immediate.view.read('/api/observability/probe-costs?days=7',header(33))
  immediate.view.failure(null, new TypeError('local'),'','/api/observability/probe-costs?days=7')
  immediate.view.detail('probeCosts',true)
  immediate.view.finish()
  immediate.frames.shift()!(); immediate.frames.shift()!()
  expect(immediate.reports).toHaveLength(1)
  const data=immediate.reports[0].metrics
  expect(data).toMatchObject({probeErrorMs:204,probeServerMs:33})
  expect(data.networkErrors).toBeUndefined()
  expect(data.serverMs).toBeUndefined()
})

test('late element timestamps supplement once and initial script sizes count distinct files without URLs',()=>{
  const entry = {name:'https://test.demo/assets/ranking-abc.js', transferSize:1100,decodedBodySize:3100,startTime:12,requestStart:47,responseStart:137,responseEnd:181}
  const when=journey('ranking',true,{
    __a2bElementObserver: {disconnect(){}, takeRecords(){return []}},
    performance:{mark(){},now:()=>204,getEntriesByName:()=>[],getEntriesByType:(key:string)=>key==='navigation'?
      [{responseEnd:110,transferSize:4100,decodedBodySize:9300}]:[entry,entry,{...entry,startTime:120,requestStart:122,responseStart:126,responseEnd:140},
      {...entry,name:'https://separate.demo/assets/not-this.js'},
      {...entry,name:'https://test.demo/assets/late.js',responseEnd:280},
      {...entry,name:'https://test.demo/assets/cached.js',transferSize:0,responseEnd:195}]},
  })
  when.view.finish()
  when.frames.shift()!(); when.frames.shift()!()
  expect(when.reports[0].metrics).toMatchObject({documentTransferBytes:4100,documentDecodedBytes:9300,scriptTransferBytes:1100,
    scriptDecodedBytes:6200,scriptCount:2,lastScriptEndMs:195,moduleStartWaitMs:9,
    firstScriptStartMs:12,scriptQueueMaxMs:35,scriptWaitMaxMs:90,scriptDownloadMaxMs:44,scriptDuplicateTransfers:1})
  expect(JSON.stringify(when.reports[0])).not.toContain('ranking-abc')
  when.context.__a2bElementPaint=86
  when.view.detail('cardPaint')
  when.view.detail('cardPaint')
  expect(when.reports).toHaveLength(2)
  expect(when.reports[1]).toMatchObject({id:when.reports[0].id, final:false, metrics:{summaryPaintMs:86}})
})

test('the performance deep link reads only its own metrics and never creates a business report', async () => {
  for (const frozen of [false,true]) {
    const {calls,context,request} = start('login')
    context.location.hash = '#web-performance'
    context.document.documentElement = {dataset:{}}
    context.document.currentScript.dataset.page = 'observability'
    if (frozen) context.location.search = '?report=123'
    runInNewContext(warm,context)
    const expected=frozen?'/api/observability/reports/123':'/api/observability/web-performance?source=browser'
    await request(expected)
    expect(calls.map(r=>r.url)).toEqual([expected])
    expect(Boolean(context.__a2bPerformanceOnly)).toBe(!frozen)
  }
})

test('a late report script can reuse the cost read, without duplicate or speculative requests', async () => {
  const report = '/api/observability/report'
  const costs = '/api/observability/probe-costs?days=7'
  const early = start('observability')
  await Bun.sleep(0)
  expect(early.calls.map(r=>r.url)).toEqual([report,costs])
  await Promise.all([early.request(report),early.request(costs)])
  expect(early.calls).toHaveLength(2)
  const fast = start('observability')
  await Promise.all([fast.request(report),fast.request(costs)])
  expect(fast.calls.map(r=>r.url)).toEqual([report,costs])
  for (const [q,code] of [['?end=custom',200],['?probeDays=2',200],['',401],['',502]] as const) {
    const other = start('observability',q,code)
    await Bun.sleep(0)
    expect(other.calls.map(r=>r.url)).toEqual([report])
  }
})

test('actual Element Timing is distinct from the estimated summary, ignores other elements and exposes no read error details', () => {
  class Observer {
    static supportedEntryTypes = ['element']
    observe() {}
    disconnect() {}
    takeRecords() { return [{identifier:'other', renderTime:4}, {identifier:'usage-total',renderTime:66}, {identifier:'usage-total',renderTime:90}] }
  }
  const {view,frames,reports}=journey('ranking',true,{__a2bFilled:true, __a2bElementObserver:new Observer()})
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

test('performance list distinguishes single visits and renders only the requested breakdown, once', async()=>{
  const text = await Bun.file(new URL('observability.js',import.meta.url)).text()
  const src = text.slice(text.indexOf('const pageNames ='), text.indexOf('async function loadPerformance'))
  const measurement = (count:number,p50:number,p95=p50)=>({count,p50,p95})
  const base = {source:'browser',viewport:'mobile',revision:'aaaaaaaa',ready:1,visits:1,errors:0,abandoned:0}
  const rows = [
    {...base,page:'ranking',timings:{firstViewMs:measurement(1,930),summaryPaintMs:measurement(1,360),scriptTransferBytes:measurement(1,8192)}},
    {...base,page:'operations',visits:4,ready:4,timings:{firstViewMs:measurement(4,800,1950)}},
    {...base,page:'account-import',source:'probe',timings:{firstViewMs:measurement(1,9999)}},
  ]
  const metric = { value:'firstViewMs' }
  const state:any={}
  const panels:any[]=[]
  const list:any={
    querySelectorAll(selector:string){ return selector==='details'?panels:[] },
    set innerHTML(html:string){
      this.html=html
      panels.length=0
      for(const row of html.matchAll(/<details class="perf-row"/gu))panels.push({
        open:false, childElementCount:1, content:'',
        addEventListener(event:string,fn:Function){this[event]=fn},
        insertAdjacentHTML(where:string,body:string){this.content+=body; this.childElementCount++},
      })
    },
  }
  const render = runInNewContext(src+'\nrenderPerformance',{
    perfData:{rows,window:{end:'now'}},perfSource:'browser', escape:String,time:String,number:String,
    selectBox:(id:string)=>id==='perf-metric'?metric:{value:''}, $:(id:string)=>id==='perf-state'?state:list,
  })
  render()
  expect(panels).toHaveLength(2)
  expect(list.html.indexOf('经营管理')).toBeLessThan(list.html.indexOf('用户用量'))
  expect(list.html).toContain('单次样本')
  expect(list.html).not.toContain('账号导入')
  expect(list.html).not.toContain('<table>')
  metric.value='summaryPaintMs'
  render()
  expect(panels).toHaveLength(1)
  expect(list.html).toContain('360 ms')
  expect(list.html).not.toContain('P95')
  panels[0].open=true
  panels[0].toggle()
  panels[0].toggle()
  expect(panels[0].content.match(/<table>/gu)).toHaveLength(1)
  expect(panels[0].content).toContain('8 KiB')
})

test('network recovery and older scores are visible once and separated from genuine failures',()=>{
  const {view,frames,reports,events}=journey('upstream-scheduling-v2',true,{__a2bAssets:{assetRetryMs:100}})
  view.detail('previousSnapshot')
  view.finish()
  frames.shift()!(); frames.shift()!()
  expect(reports[0]).toMatchObject({outcome:'ready',metrics:{previousSnapshot:1,assetRetryMs:100,assetRecoveryMs:104,headerMs:43,documentDownloadMs:11}})
  expect(reports[0].metrics.jsErrors).toBeUndefined()
  events.pagehide()
  expect(reports[1].id).toBe(reports[0].id)
  const normal=journey('upstream-scheduling-v2')
  normal.view.finish()
  normal.view.detail('previousSnapshot')
  normal.frames.shift()!(); normal.frames.shift()!()
  expect(normal.reports[0].metrics.previousSnapshot).toBeUndefined()
})

test('only completed ranking selections report, without mixing background refresh phases into the first visit',()=>{
  const {view,frames,reports,events}=journey('ranking')
  const url='/api/ranking?days=30&excludeInternal=true'
  view.detail('alternateDaily')
  expect(view.ranking('month',()=>true)).toBeUndefined()
  view.finish()
  const paint=()=>{frames.shift()!();frames.shift()!()}
  paint()
  expect(reports[0].metrics.alternateDaily).toBe(1)
  view.ranking('month',()=>false)({ok:true})
  paint()
  expect(reports).toHaveLength(1)
  const data={ok:true,ranking:{note:'private'}}
  view.ranking('month',()=>true)(data)
  paint()
  view.ranking('month',()=>true)(data)
  expect(frames).toHaveLength(0)
  view.ranking('week',()=>true)(null)
  paint()
  const refreshed=view.ranking('auto',()=>true)
  view.read(url,new Response('',{headers:{'server-timing':'app;dur=55, rates_max;dur=31, broker_query_max;dur=12, broker_queue_max;dur=2'}}),data)
  refreshed(data)
  paint()
  const latest=reports.at(-1)
  expect(latest).toMatchObject({outcome:'ready',id:reports[0].id,metrics:{firstViewMs:204,weekErrorMs:0,monthViewMs:0,autoViewMs:0,autoRatesMaxMs:31,autoServerMs:55,autoQueryMaxMs:12,autoQueueMaxMs:2}})
  expect(latest.metrics.ratesMaxMs).toBeUndefined()
  expect(latest.metrics.weekViewMs).toBeUndefined()
  expect(JSON.stringify(reports)).not.toContain('private')
  events.pagehide()
  expect(view.ranking('auto',()=>true)).toBeUndefined()
  expect(journey('lottery').view.ranking('month',()=>true)).toBeUndefined()
})

test('layout notices are distinct from JS failures and anonymous region attribution never sends DOM data',()=>{
  const text='private username and stack'
  const {events,view,frames,reports}=journey()
  events.error({message:'ResizeObserver loop completed with undelivered notifications.'})
  view.finish()
  frames.shift()!(); frames.shift()!()
  expect(reports[0].metrics.resizeWarnings).toBe(1)
  expect(reports[0].metrics.jsErrors).toBeUndefined()
  events.error({message:text,filename:'https://test.demo/key',error:new Error(text)})
  events.unhandledrejection({reason:text})
  events.pagehide()
  expect(reports.at(-1).metrics).toMatchObject({runtimeErrors:1,rejections:1,jsErrors:2,firstScriptErrorMs:204})
  expect(JSON.stringify(reports)).not.toContain('private')
  expect(JSON.stringify(reports)).not.toContain('test.demo')
  const region = runInNewContext(rum.slice(rum.indexOf('function shiftRegion'),rum.indexOf('const metricsFor'))+'\nshiftRegion')
  expect(region({sources:[{node:{private:text,closest:(selector:string)=>selector.startsWith('table')}}]})).toBe('shiftTable')
  expect(region({sources:[]})).toBe('shiftOther')
})

test('temporary telemetry delivery failures can retry once with the same id, never replay a retired sample',async()=>{
  for (const [status,finish] of [[502,false],[503,true],[400,false],[401,false],[0,false]] as const) {
    const beacons:any[]=[],timers:Function[]=[],warnings:string[]=[]
    const {events,view,frames}=journey('ranking',true,{
      setTimeout:(f:Function)=>timers.push(f),console:{warn:(s:string)=>warnings.push(s)},
      fetch:async(url:string,init:any)=>{
        expect(url).toBe('/api/observability/web-performance')
        beacons.push(JSON.parse(init.body))
        if(!status) throw TypeError('no network')
        return {ok:false,status}
      },
    })
    view.finish(); frames.shift()!(); frames.shift()!()
    await Bun.sleep(0)
    expect(beacons).toHaveLength(1)
    if (finish) events.pagehide()
    for(const f of timers.splice(0)) f()
    await Bun.sleep(0)
    expect(beacons).toHaveLength(status===400 || status===401 ?1:2)
    expect(new Set(beacons.map(b=>b.id)).size).toBe(1)
    if(status===502 || !status) expect(beacons[1].metrics.beaconRetries).toBe(1)
    if(finish) expect(beacons[1].final).toBeTrue()
    if(status===401) expect(warnings).toHaveLength(0)
    expect(timers).toHaveLength(0)
  }
})

test('other dashboards report buffered real card paints, not placeholder text or the time their scripts started', () => {
  for (const page of ['operations', 'upstreams', 'oauth-cost', 'lottery', 'quota-monitor', 'observability', 'bugteam-cost']) {
    const options: object[] = []
    class Observer {
      static supportedEntryTypes = ['element']
      observe(value: object) { options.push(value) }
      disconnect() {}
      takeRecords() { return [{identifier:'quality-score', renderTime:4}, {identifier:'primary-total',renderTime:77}] }
    }
    const {view,frames,reports}=journey(page,true,{PerformanceObserver:Observer})
    view.finish()
    frames.shift()!(); frames.shift()!()
    expect(options).toEqual([{type:'element',buffered:true}])
    expect(reports[0].metrics).toMatchObject({elementSupported:1, summaryPaintMs:77})
  }
})

test('late card estimates supplement the same visit only once without claiming actual Element Timing', async()=>{
  let painted=false
  const timers:Function[]=[]
  const visit=journey('operations',true,{
    setTimeout:(fn:Function)=>timers.push(fn),
    performance:{mark(){},now:()=>204,getEntriesByName:(name:string) => {
      if(name==='a2b:summary-dom')return [{startTime:90}]
      if(name==='a2b:summary-view' && painted)return [{startTime:216}]
      return []
    },getEntriesByType:(key:string)=>key==='navigation'?[{responseEnd:110}]:[]},
  })
  visit.view.finish()
  visit.frames.shift()!();visit.frames.shift()!()
  expect(visit.reports[0].metrics).toMatchObject({cardsBeforeEndMs:20,summaryDomMs:90})
  expect(visit.reports[0].metrics.summaryMs).toBeUndefined()
  painted=true
  visit.view.detail('cardEstimate')
  await Promise.resolve()
  visit.view.detail('cardEstimate')
  expect(visit.reports).toHaveLength(1)
  expect(timers).toHaveLength(1)
  timers.shift()!()
  expect(visit.reports).toHaveLength(2)
  expect(visit.reports[1]).toMatchObject({id:visit.reports[0].id,metrics:{summaryMs:216}})
  expect(visit.reports[1].metrics.summaryPaintMs).toBeUndefined()
  visit.view.detail('cardEstimate')
  await Promise.resolve()
  expect(visit.reports).toHaveLength(2)
})

test('endpoint details reuse the selected report and keep historical groups, coverage gaps and omitted errors clear',async()=>{
  const text = await Bun.file(new URL('observability.js',import.meta.url)).text()
  const render = text.slice(text.indexOf('function httpEvidence('),text.indexOf("$('ob-http').addEventListener"))
  const escape = text.slice(text.indexOf('const escape ='),text.indexOf('const number ='))
  const rows = {dataset:{} as Record<string,string>,innerHTML:''}
  let open = false
  const report = {api2business: {
    coverage:{windowSeconds:7200,coveredSeconds:7165.03,failedWrites:0,unlocatedFailedWrites:2},
    failed:3, httpFailures:[{completed_at:'now',path:'/api/operations/:operation',status:500,duration_ms:50}],
    pathBreakdown:[{path:'/api/operations/ledger',requests:2,failed:1,latency_p50_ms:120,latency_p95_ms:235,latency_max_ms:250},
      {path:'<img src=x>',requests:1,failed:0}],
  }}
  const app:any = {$:(id:string)=>id==='ob-http'?{hasAttribute:()=>open}:rows,report,
    number:(v:number,n:number)=>v==null?'未知':Number(v.toFixed(n)).toString(), time:String}
  runInNewContext(escape + render + 'renderHttpEvidence()',app)
  expect(rows.innerHTML).toBe('')
  open = true
  app.renderHttpEvidence()
  expect(rows.dataset.ready).toBe('true')
  for (const s of ['34.97 秒','2 次未确定时间','2 条 5xx 未列出','HTTP 500','/api/operations/:operation',
    '/api/operations/ledger','P95 235 ms','最大 250 ms','&lt;img','P95 未知']) expect(rows.innerHTML).toContain(s)
  expect(rows.innerHTML).not.toContain('<img')
  expect(app.httpEvidence({})).toContain('没有分接口耗时数据')
  expect(app.httpEvidence({})).toContain('观测缺口 未知')
})

test('layout attribution handles removed nodes and later significant shifts without sending DOM details',async()=>{
  const metrics: Record<string,number> = {}
  let supplements = 0
  const timers:Function[]=[]
  const metricsFor = runInNewContext(rum.slice(rum.indexOf('function shiftRegion'),rum.indexOf('// The vital observers'))+'\nmetricsFor',
    { metrics, firstSent:true, ended:false, setTimeout:(fn:Function)=>timers.push(fn), safe:(fn:Function)=>fn, publish:()=>supplements++ })
  const movement = (startTime:number,value:number,key:string) => ({startTime,value,
    sources:[{node:null},{node:{}},{node:{parentElement:{textContent:'private',closest:(selector:string)=>selector.includes(key)}}}]})
  const minor = movement(125,0.008,'table')
  const visual = movement(980,0.173,'.usage-profit')
  const ignored = {...movement(911,0.44,'button'),hadRecentInput:true}
  metricsFor({value:0.008,entries:[minor]},'cls')
  await Promise.resolve()
  expect(metrics.shiftTable).toBe(1)
  expect(metrics.largeShiftMs).toBeUndefined()
  metricsFor({value:0.208,entries:[minor,ignored,visual,movement(1200,0.027,'svg')]},'cls')
  await Promise.resolve()
  metricsFor({value:0.212,entries:[movement(2000,0.212,'header')]},'cls')
  await Promise.resolve()
  expect(metrics).toEqual({shiftStartMs:125,shiftTable:1,cls:0.212,largeShiftMs:980,largeShiftValue:0.173,largeShiftCards:1})
  expect(supplements).toBe(0)
  expect(timers).toHaveLength(1)
  timers.shift()!()
  expect(supplements).toBe(1)
})

test('direct performance view opens before layout without touching the regular report or starting a second read',async()=>{
  const early = await Bun.file(new URL('early-observability.js',import.meta.url)).text()
  for (const direct of [false,true]) {
    const panel = {open:false,setAttribute(name:string){if (name==='open') this.open = true}}
    const title = {textContent:'巡检与 SLO'}
    const doc = { title:'report', querySelector:(key:string)=>key==='main h1'?title:{},
      getElementById:(key:string)=>key==='web-performance'?panel:{} }
    runInNewContext(early,{document:doc,__a2bPerformanceOnly:direct})
    expect(panel.open).toBe(direct)
    expect(title.textContent).toBe(direct?'网页首屏性能':'巡检与 SLO')
  }
})

test('an immediate report flushes late metrics and cancels the queued supplement, including on exit', () => {
  for (const exit of [true,false]) {
    const timers = new Map<number,Function>()
    let ready=false
    const {view,events,frames,reports}=journey('observability',true,{
      setTimeout:(fn:Function)=>{ timers.set(42, fn); return 42 },
      clearTimeout:(key:number)=>timers.delete(key),
      performance:{mark(){},now:()=>351,getEntriesByName:(name:string)=>ready && name==='a2b:summary-view'?[{startTime:330}]:[],
        getEntriesByType:()=>[]},
    })
    view.finish(); frames.shift()!(); frames.shift()!()
    ready=true
    view.detail('cardEstimate')
    expect(timers.size).toBe(1)
    if (exit) events.pagehide()
    else view.detail('probeCosts')
    expect(timers.size).toBe(0)
    expect(reports).toHaveLength(2)
    expect(reports[1]).toMatchObject({id:reports[0].id, final:exit, metrics:{summaryMs:330}})
    if (!exit) expect(reports[1].metrics.probeCostsMs).toBe(351)
  }
})

test('pool switches separate runtime failures, historical queueing and execution without identifying a pool', () => {
  const timers = new Map<number,Function>()
  const {view, frames, context, events, reports} = journey('oauth-cost',true,{
    setTimeout:(fn:Function)=>{timers.set(1,fn); return 1}, clearTimeout:(id:number)=>timers.delete(id),
  })
  const paint=()=>{frames.shift()!();frames.shift()!()}
  const advance=(next:number)=>{context.performance.now=()=>next}
  const current=()=>true
  expect(view.switchView('scopeSwitch',current)).toBeUndefined()
  expect(view.switchView('poolSwitch',current)).toBeUndefined()
  const runtime=view.switchView('oauthRuntime',current)
  runtime({profile:'private'})
  paint()
  view.finish()
  advance(280)
  paint()
  expect(reports[0].metrics).toMatchObject({oauthRuntimeViewMs:204, firstViewMs:280})
  const switched = view.switchView('poolSwitch',current)
  view.switchView('poolSwitch',()=>false)({queryDurationMs:99})
  paint()
  const sample = view.switchView('poolRuntime',current)
  advance(291)
  sample(null)
  paint()
  advance(482)
  switched({profile:'private',queryDurationMs:180,queueDurationMs:11,ignored:'private'})
  paint()
  expect(reports).toHaveLength(1)
  expect(timers.size).toBe(1)
  events.pagehide()
  expect(timers.size).toBe(0)
  expect(reports[1]).toMatchObject({id:reports[0].id,outcome:'ready',final:true,metrics:{
    firstViewMs:280,poolRuntimeErrorMs:11,poolSwitchViewMs:202,poolSwitchQueryMs:180,poolSwitchQueueMs:11,
  }})
  expect(JSON.stringify(reports)).not.toContain('private')
  expect(view.switchView('poolSwitch',current)).toBeUndefined()
})

test('only the current visible scheduling selection records a switch', () => {
  const {view, frames, events, reports, context} = journey('upstream-scheduling-v2', true, {
    setTimeout:()=>1,clearTimeout:()=>{},
  })
  const paint=()=>{frames.shift()!();frames.shift()!()}
  view.finish()
  paint()
  expect(view.switchView('poolSwitch',()=>true)).toBeUndefined()
  view.switchView('scopeSwitch',()=>false)(null)
  paint()
  const visible=view.switchView('scopeSwitch',()=>true)
  context.performance.now=()=>297
  visible({queryDurationMs:79, scope:'information-not-reported'})
  paint()
  events.pagehide()
  expect(reports.at(-1).metrics.scopeSwitchViewMs).toBe(93)
  expect(reports.at(-1).metrics.scopeSwitchErrorMs).toBeUndefined()
  expect(reports.at(-1).metrics.poolSwitchQueryMs).toBeUndefined()
  expect(JSON.stringify(reports)).not.toContain('information-not-reported')
})

test('initial parallel reads share the successful bodies after an interrupted HTTP 200 without repeating a completed GET', async () => {
  for (const interrupted of [0,1]) {
    const {context,calls,request}=start('login')
    const decoded:string[]=[],signals:AbortSignal[]=[]
    context.document.currentScript.dataset.page='quota-monitor'
    context.fetch=async (url:string,options:any) => {
      const current=calls.length
      calls.push(url)
      signals.push(options.signal)
      return {ok:true,headers:new Headers(), json:async()=>{
        decoded.push(url)
        if (current===interrupted) throw new TypeError('network changed after headers')
        return {ok:true,url}
      }}
    }
    runInNewContext(warm,context)
    const urls=calls.slice()
    const rows=await Promise.all(urls.map(url=>request(url)))
    expect(rows.map(row=>row.url)).toEqual(urls)
    expect(calls).toEqual([...urls,urls[interrupted]])
    expect(decoded).toEqual(calls)
    expect(signals[2]).toBe(signals[interrupted])
    expect(context.__a2bReadRetries).toBe(1)
    expect(context.__a2bBodyInterruptions).toBe(1)
  }
})

test('one shared retry allowance covers headers and body. Abort, malformed input, a generated report and manual writes stay single attempts',async()=>{
  for (const mode of ['both','aborted','malformed','offline','report','unauthorized','post','refresh']) {
    const {context,calls,request,redirects}=start('login')
    const page=mode==='report'?'observability':'account-import'
    context.page=page
    context.document.currentScript.dataset.page=page
    context.navigator={onLine:mode!=='offline'}
    context.fetch=async (url:string,opt:any)=>{
      calls.push({url,opt})
      if(mode==='both'&&calls.length===1) throw new TypeError('header')
      if(mode==='unauthorized'&&calls.length===2) return Response.json({ok:false},{status:401})
      return {ok:true,status:200,headers:new Headers(),json:async()=>{
        if(mode==='malformed') throw new SyntaxError('invalid JSON')
        if(mode==='aborted') throw Object.assign(new Error('cancel'),{name:'AbortError'})
        throw new TypeError('interrupted body')
      }}
    }
    if(!['post','refresh'].includes(mode)) runInNewContext(warm,context)
    const url=mode==='report'?'/api/observability/report':'/api/account-import/options'
    const options=mode==='post'?{method:'POST'}:mode==='refresh'?{refresh:true}:{}
    await expect(request(url,options)).rejects.toThrow()
    expect(calls.length).toBe(['both','unauthorized'].includes(mode)?2:1)
    expect(redirects.length).toBe(mode==='unauthorized'?1:0)
    if (mode==='both') expect(context.__a2bBodyInterruptions).toBe(1)
  }
})

test('an aborted early read can neither retry the interrupted body nor refresh the deadline',async()=>{
  const {context,calls}=start('login')
  context.document.currentScript.dataset.page='account-import'
  const ctl=new AbortController()
  context.fetch=async (url:string,opt:any)=>{
    calls.push(url)
    return {ok:true,status:200,json:async()=>{
      ctl.abort()
      expect(opt.signal.aborted).toBeTrue()
      throw new TypeError('late network change')
    }}
  }
  runInNewContext(warm,context)
  await expect(context.__a2bFirstRead(calls[0],false,ctl.signal)).rejects.toThrow('late network change')
  expect(calls).toHaveLength(1)
})

test('body interruption with successful headers is a network error, distinct from a malformed JSON response',()=>{
  const {view,frames,reports}=journey('quota-monitor',true,{__a2bBodyInterruptions:2,__a2bReadRetries:1})
  view.failure(new Response(),new TypeError('private body'))
  view.failure(new Response(),new SyntaxError('private body'))
  view.finish()
  frames.shift()!();frames.shift()!()
  expect(reports[0].metrics).toMatchObject({networkErrors:1,responseErrors:1,bodyInterruptions:2,readRetries:1})
  expect(JSON.stringify(reports)).not.toContain('private')
})

test('the first module boundary splits long tasks by blocked time, including buffered records and spanning tasks',()=>{
  class Observer {
    static supportedEntryTypes = ['longtask']
    constructor(readonly cb:Function){}
    observe(){this.cb({getEntries:()=>[{startTime:30,duration:80},{startTime:130,duration:100}]})}
    disconnect(){}
    takeRecords(){return [{startTime:260,duration:65}]}
  }
  const {view,frames,reports}=journey('ranking',true,{PerformanceObserver:Observer})
  view.finish()
  frames.shift()!();frames.shift()!()
  expect(reports[0].metrics).toMatchObject({moduleMs:204,beforeModuleBlockingMs:54,afterModuleBlockingMs:41,
    blockingMs:95,longestTaskMs:100})
})
