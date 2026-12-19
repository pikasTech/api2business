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
  return {calls, redirects, request: runInNewContext(fetchCode+'\nrequestJson', context)}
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
    observability:['/api/observability/reports/test'], ranking:['/api/ranking?days=7&excludeInternal=true'], lottery:['/api/lottery'],
  }
  for(const [page,urls] of Object.entries(expected)){
    const {calls,request}=start(page,'?scope=grok&report=test')
    for(const url of urls) await request(url, {refresh:page==='operations'||page==='lottery'})
    expect(calls.map(r=>r.url)).toEqual(urls)
    expect(calls.every(r=>r.method==='GET')).toBeTrue()
  }
})

function journey(page='ranking',visible=true) {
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
    performance:{mark:(name:string)=>marks.push(name),now:()=>204,getEntriesByName:()=>[],
      getEntriesByType:(key:string)=>key==='navigation'?[{requestStart:1,responseStart:43,responseEnd:54}]:
        [{name:href,startTime:65,requestStart:70,responseStart:147,responseEnd:149,duration:84,transferSize:1213}]},
    fetch:async(url:string,init:any)=>{reports.push(JSON.parse(init.body));return {ok:true}},
    requestAnimationFrame:(fn:Function)=>frames.push(fn),
  }
  runInNewContext(rum.replace('export ',''),context)
  return {view:context.__a2bView, frames, marks, reports, events, href}
}

test('first business paint is separate from shell, reports request and server time without exposing a URL or billing values',()=>{
  const {view,frames,reports,events,marks,href}=journey()
  view.read(href, new Response('',{headers:{'server-timing':'app;dur=30.5, cache_read;dur=5.1',
    'x-api2business-cache':'hit','x-api2business-cache-layer':'memory'}}),{username:'private'})
  view.finish()
  view.finish('error')
  expect(reports).toEqual([])
  frames.shift()!()
  expect(reports).toEqual([])
  frames.shift()!()
  expect(reports[0]).toMatchObject({outcome:'ready',viewport:'mobile',cache:'memory',source:'probe',revision:'test_ab0',
    metrics:{firstViewMs:204,ttfbMs:42,serverMs:30.5,cacheReadMs:5.1,apiWaitMs:77,downloadMs:2,afterApiMs:55}})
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
