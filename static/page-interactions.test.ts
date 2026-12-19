import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { quotaGroup, quotaMemberships } from './quota-grouping.js'
import { quotaAccountAvailable, quotaAvailabilityTotals } from './quota-availability.js'
import { finiteChartValue } from './history-chart.js'
import { sortTableRows } from './table-sort.js'

const app = await Bun.file(new URL('app.js',import.meta.url)).text()
const selection = (from:string,to:string) => app.slice(app.indexOf(from),app.indexOf(to)).replaceAll('export ', '')
const noop = () => {}
function harness() {
  const elements = new Map<string,any>()
  const $ = (id:string) => {
    if (!elements.has(id)) elements.set(id,{
      innerHTML:'',textContent:'',dataset:{},disabled:false,
      addEventListener(name:string,fn:Function) { Object.assign(this,{['on'+name]:fn}) },
      classList:{add:noop, remove:noop}, setAttribute:noop, toggleAttribute:noop, removeAttribute:noop, showModal:noop,
    })
    return elements.get(id)
  }
  return { $, document:{querySelectorAll:()=>[],body:{dataset:{}}}, location:{search:''}, URLSearchParams,
    number:String, cny:String, escapeHtml:String, time:String, compact:String, clearTimeout:noop, setTimeout:noop }
}

test('quota retrieval overlaps independent reads, skips raw billing cache and does not erase the last good rows on error', async () => {
  const env = harness()
  const urls:string[] = []
  let fail = false
  let cards = 0
  const read = runInNewContext(selection('let quotaMonitorRows', 'function creditLabel') + `
    renderQuotaGroupHistory = () => {}
    readQuotaMonitor`, {
    ...env, classifyQuota:quotaGroup, classifyMemberships:quotaMemberships,
    quotaAccountAvailable, quotaAvailabilityTotals, finiteChartValue, sortTableRows, updateTableSortHeaders:noop,
    requestJson:async(url:string) => {
      urls.push(url)
      if (url.includes('summary')) return {totalRemainingCny:30,walletDistribution:[{wallet:'https://demo.test',remainingCny:30,remainingUsd:60}]}
      if (url.includes('monitor-usage')) {
        if (fail) throw new Error('test read failure')
        return {accounts:[{id:1,baseUrl:'https://demo.test',groupNames:['GPT']}],rows:[{accountId:1,status:'active',schedulable:true,usageBuckets:[{sampledAt:new Date().toISOString(), apiAmountUsd:2}]}]}
      }
      throw new Error('unexpected directory request')
    },
  })
  Object.defineProperty(env.$('#quota-group-cards'), 'innerHTML', { set:()=>{ cards++ } })
  await read()
  expect(urls).toEqual(['/api/upstreams/quota-monitor-usage','/api/upstreams/quota-summary'])
  const html = env.$('#quota-monitor-body').innerHTML
  expect(html).toContain('demo.test')
  expect(html).toContain('<td>30</td><td>1</td>')
  fail = true
  await expect(read()).rejects.toThrow('test read failure')
  expect(env.$('#quota-monitor-body').innerHTML).toBe(html)
  expect(cards).toBe(1)
})

test('draw acknowledgement survives a failed follow-up read and retry never redraws', async () => {
  const env = harness()
  let draws = 0, reads = 0
  const open = runInNewContext(selection('function creditLabel', 'export function cny')+'\nlotteryPage',{
    ...env,requestJson:async (url:string) => {
      if (url.endsWith('draw')) { draws++;return {record:{winnerDisplayName:'winner'}} }
      if (++reads===2) throw new Error('offline')
      return {remainingDraws:1, eligibleUserCount:1}
    },
  })
  await open()
  await env.$('#draw-button').onclick()
  expect(env.$('#winner-name').textContent).toBe('winner')
  expect(env.$('#draw-button').disabled).toBeTrue()
  expect(env.$('#draw-status').textContent).toContain('已抽奖')
  await env.$('#lottery-refresh').onclick()
  expect(env.$('#draw-button').disabled).toBeFalse()
  expect(draws).toBe(1)
})

test('an older 30-day result cannot replace a subsequent 7-day selection', async () => {
  const env = harness()
  const pending = new Map<number, (v:any)=>void>()
  const displayed:number[] = []
  const select = runInNewContext(selection('const rankingRefreshIntervals','let quotaMonitorRows') + `
    rankingResponse = read
    renderRanking = render
    scheduleRankingRefresh = () => {}
    changeRankingFilters`, {
    ...env,
    read: (_:string, days:number)=>new Promise(resolve=>pending.set(days,resolve)),
    render: (snapshot:any)=>displayed.push(snapshot.ranking.days),
  })
  const slow = select(30,true)
  const fast = select(7,true)
  pending.get(7)!({ranking:{days:7}})
  await fast
  pending.get(30)!({ranking:{days:30}})
  await slow
  expect(displayed).toEqual([7])
  expect(env.$('#ranking-refresh').disabled).toBeFalse()
})

test('BugTeam keeps last selected window even if the previous request fails late', async () => {
  const source = await Bun.file(new URL('bugteam-cost.js',import.meta.url)).text()
  const env = harness()
  let rejectOld:Function
  const first = new Promise((_,reject)=>{rejectOld=reject})
  const rendered:number[] = []
  const calls = [first, Promise.resolve(24)]
  const scope = {...env, requestSummary:()=>calls.shift(), render:(value:number)=>rendered.push(value)}
  const run = runInNewContext(source.slice(source.indexOf('function autoLoad'),source.indexOf("document.querySelectorAll('[data-history-hours]')")) + `
    let selectedHours=6, refreshTimer
    hours => { selectedHours=hours; return load() }`,scope)
  const old = run(6)
  await run(24)
  rejectOld!(Error('obsolete'))
  await old
  expect(rendered).toEqual([24])
  expect(env.document.body.dataset).toEqual({hours:'24'})
  expect(env.$('#bugteam-state').textContent).not.toContain('不可用')
})

test('submitting login disables only submit, allows visibility toggle and safely retries after failure', async () => {
  const env = harness()
  const form = env.$('#login-form')
  const submit = env.$('button[type=submit]')
  form.querySelector = env.$
  let attempts = 0
  const login = runInNewContext(selection('async function loginPage', 'let externalCutoffRows')+'\nloginPage', {
    ...env, Error, requestJson:async () => { attempts++;throw Error('校验失败') },
  })
  await login()
  env.$('#password').type = 'password'
  const first = form.onsubmit({preventDefault:noop})
  expect(submit.disabled).toBeTrue()
  env.$('#toggle-password').onclick()
  expect(env.$('#password').type).toBe('text')
  await form.onsubmit({preventDefault:noop})
  await first
  expect(attempts).toBe(1)
  expect(submit.disabled).toBeFalse()
  expect(env.$('#login-error').textContent).toBe('校验失败')
})

test('a late cash save retains the next edited entry, updates both lists and blocks a duplicate submission', async () => {
  const env = harness()
  const form = env.$('#cash-form')
  form.querySelector = env.$
  let writes = 0, reads = 0, reset = 0
  form.reset = () => { reset++ }
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish=resolve })
  const load = runInNewContext(selection('let cashPage =', 'function renderProcurement')+'\noperationsPage',{
    ...env, localStorage:{removeItem:noop}, operatingDay:()=> '2026-12-19',
    requestJson:async (url:string, options:any) => {
      if (options.method === 'POST') { writes++; return pending }
      reads++
      return url.includes('/ledger') ? {summary:{},records:[]} : {records:[]}
    },
  })
  await load()
  env.$('#cash-description').value='第一笔'
  form.onsubmit({preventDefault:noop})
  form.onsubmit({preventDefault:noop})
  env.$('#cash-description').value='第二笔'
  finish()
  await Bun.sleep(0)
  expect({reads,writes,reset}).toEqual({reads:4,writes:1,reset:0})
  expect(env.$('#cash-description').value).toEqual('第二笔')
  expect(env.$('#operations-state').textContent).toContain('记录已保存')
})

test('first scheduling visit overlaps scope and snapshot without showing an unverified scope', async () => {
  const source = await Bun.file(new URL('upstream-scheduling-v2.js',import.meta.url)).text()
  const env = harness()
  const calls:string[] = []
  const renders:string[] = []
  let finish!:(v:any)=>void
  const scopes=new Promise(resolve=>{finish=resolve})
  const run = runInNewContext(source.replace(/^import .*$/gm,'').replace('export async function','async function') + `
    requestJson=read;renderScopeSwitch=clearAutoRefresh=scheduleAutoRefresh=updateScopeDeepLink=()=>{};
    renderSnapshot = d => append(d.scope)
    loadScopes`, {
      ...env,document:{...env.document,querySelector:env.$}, append:(s:string)=>renders.push(s),
      read:async(url:string)=>{
        calls.push(url)
        return url.endsWith('/scopes') ? scopes : {scope:'codex',ok:true}
      },
  })
  const reading=run()
  expect(calls.map(x=>x.split('/').pop())).toEqual(['scopes','snapshot'])
  expect(renders).toEqual([])
  finish({defaultScope:'codex',scopes:[{name:'codex',enabled:true}]})
  await reading
  expect(renders).toEqual(['codex'])
  expect(calls).toHaveLength(2)
})
