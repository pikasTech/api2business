import { selectedCurves } from './ranking-curves.js'
import { ledgerCards } from './cards-operations.js'
import { lotteryCards } from './cards-lottery.js'
import { quotaAssets } from './cards-quota-monitor.js'
import {scopeLabel} from './scheduling-summary.js'
import {quotaDashboard} from '../src/quota-dashboard'
import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { quotaGroup, quotaMemberships } from './quota-grouping.js'
import { quotaAccountAvailable, quotaAvailabilityTotals } from './quota-availability.js'
import { finiteChartValue } from './history-chart.js'
import { sortTableRows } from './table-sort.js'

async function pageCode(name:string, from:string, to='\nboot(') {
  const script = await Bun.file(new URL(name+'.js', import.meta.url)).text()
  const start = script.indexOf(from), end = script.indexOf(to,start)
  if (start < 0 || end <= start) throw Error('missing initializer for '+name)
  return script.slice(start,end).replaceAll('export ', '')
}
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
  return { $, ledgerCards, lotteryCards, quotaAssets, document:{querySelectorAll:()=>[],body:{dataset:{}}}, location:{search:''}, URLSearchParams,
    number:String, cny:String, escapeHtml:String, time:String, compact:String, clearTimeout:noop, setTimeout:noop }
}

test('quota retrieval overlaps independent reads, skips raw billing cache and does not erase the last good rows on error', async () => {
  const env = harness()
  const urls:string[] = []
  let fail = false
  let cards = 0
  const read = runInNewContext(await pageCode('quota-monitor','let quotaMonitorRows') + `
    renderQuotaGroupHistory = () => {}
    readQuotaMonitor`, {
    ...env, classifyQuota:quotaGroup, classifyMemberships:quotaMemberships,
    quotaAccountAvailable, quotaAvailabilityTotals, finiteChartValue, sortTableRows, updateTableSortHeaders:noop,
    requestJson:async(url:string) => {
      urls.push(url)
      if (url.includes('summary')) return {totalRemainingCny:30,walletDistribution:[{wallet:'https://demo.test',remainingCny:30,remainingUsd:60}]}
      if (url.includes('monitor-usage')) {
        if (fail) throw new Error('test read failure')
        return quotaDashboard({accounts:[{id:1,baseUrl:'https://demo.test',groupNames:['GPT']}],rows:[{accountId:1,status:'active',schedulable:true,usageBuckets:[{sampledAt:new Date().toISOString(), apiAmountUsd:2}]}]})
      }
      throw new Error('unexpected directory request')
    },
  })
  Object.defineProperty(env.$('#quota-group-cards'), 'innerHTML', { set:()=>{ cards++ } })
  await read()
  expect(urls).toEqual(['/api/upstreams/quota-monitor-usage?view=dashboard','/api/upstreams/quota-summary'])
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
  const open = runInNewContext(await pageCode('lottery','function creditLabel')+'\nlotteryPage',{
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
  const select = runInNewContext(await pageCode('ranking','const rankingRefreshStorageKey') + `
    rankingResponse = read
    renderRanking = render
    scheduleRankingRefresh = () => {}
    changeRankingFilters`, {
    selectedCurves,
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
  const login = runInNewContext(await pageCode('login','async function loginPage')+'\nloginPage', {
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

test('ledger releases its initial space on empty or error, without clearing the last good rows', async () => {
  const env = harness()
  const pending = env.$('#cash-pending')
  const rows = env.$('#cash-body')
  rows.innerHTML = 'pending'
  pending.remove = () => { if (rows.innerHTML === 'pending') rows.innerHTML = '' }
  let fail = true
  const load = runInNewContext(await pageCode('operations','let cashPage =', 'async function loadOperations')+'\nreadOperationPage',{
    ...env, renderPager:noop, requestJson:async () => {
      if (fail) throw Error('offline')
      return { summary:{}, records:[] }
    },
  })
  await expect(load('cash',1)).rejects.toThrow('offline')
  expect(rows.innerHTML).toBe('')
  expect(env.$('#cash-page').textContent).toContain('读取失败')
  fail = false
  await load('cash',1)
  expect(rows.innerHTML).toContain('暂无经营记录')
  rows.innerHTML = 'retained'
  fail = true
  await expect(load('cash',2)).rejects.toThrow('offline')
  expect(rows.innerHTML).toBe('retained')
})

test('a late cash save retains the next edited entry, updates both lists and blocks a duplicate submission', async () => {
  const env = harness()
  const form = env.$('#cash-form')
  form.querySelector = env.$
  let writes = 0, reads = 0, reset = 0
  form.reset = () => { reset++ }
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish=resolve })
  const load = runInNewContext(await pageCode('operations','let cashPage =', 'function renderProcurement')+'\noperationsPage',{
    ...env, renderPager:noop, localStorage:{removeItem:noop}, operatingDay:()=> '2026-12-19',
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

test('one scheduling response verifies its active scope and disabled links still open a valid platform', async () => {
  const source = await Bun.file(new URL('upstream-scheduling-v2.js',import.meta.url)).text()
  for (const disabled of [true,false]) {
    const env = harness()
    if (disabled) env.location.search = '?scope=test'
    const calls:string[] = []
    const renders:string[] = []
    let finish!:(v:any)=>void
    const pending=new Promise(resolve=>{finish=resolve})
    const directory={defaultScope:'codex',scopes:[{name:'codex',enabled:true},{name:'test',enabled:false}]}
    const run = runInNewContext(source.replace(/^import .*$/gm,'').replace('export async function','async function') + `
      requestJson=read;renderScopeSwitch=clearAutoRefresh=scheduleAutoRefresh=updateScopeDeepLink=()=>{};
      renderSnapshot = d => append(d.scope)
      loadScopes`, {
        ...env,scopeLabel,document:{...env.document,querySelector:env.$}, append:(s:string)=>renders.push(s),
        read:async(url:string)=>{
          calls.push(url)
          if (calls.length === 1) return pending
          return url.endsWith('/scopes') ? directory : {scope:'codex',ok:true,directory}
        },
    })
    const reading=run()
    expect(calls.map(x=>x.split('/').pop())).toEqual(['snapshot?view=dashboard'+(disabled?'&scope=test':'')])
    expect(renders).toEqual([])
    finish({scope:disabled?'test':'codex',ok:true,directory})
    await reading
    expect(renders).toEqual(['codex'])
    expect(calls).toHaveLength(disabled?2:1)
  }
})

async function editingView(amount: string) {
  const env = harness()
  const $ = env.$
  const dialog = $('#upstream-edit-dialog')
  dialog.open = true
  dialog.close = () => { dialog.open = false }
  $('#upstream-edit-rate').value = '0.1'
  $('#upstream-edit-suffix').value = 'first'
  $('#upstream-edit-recharge').value = amount
  const source = await Bun.file(new URL('upstreams.js', import.meta.url)).text()
  const jobs = source.slice(source.indexOf('  const jobView ='), source.indexOf('  await Promise.all([load(), initialSummary'))
  const writes: any[] = []
  let finish!: () => void
  const patch = new Promise<void>(resolve => { finish = resolve })
  const scope = {
    ...env, editDialog: dialog, editView: {id: 11, rechargeKey:'first-payment'}, editing:new Set(),
    resetJobLog:noop, appendJobLog:noop, jobStatusLogger:()=>noop,
    load:noop, loadQuotaSummary:noop, upstreamOperationId:(key:string) => key,
    requestJson:async (url:string, init:any) => {
      writes.push({url, key:init.headers['Idempotency-Key'], payload:JSON.parse(init.body)})
      return {workflowId:init.method}
    },
    waitUpstreamJob:async (workflow:string) => {
      if (workflow === 'PATCH') await patch
      return {account:{}, accounting:{amountCny:Number(amount)}}
    },
  }
  runInNewContext(jobs, scope)
  const submit = () => $('#upstream-edit-form').onsubmit({preventDefault:noop})
  const pending = submit()
  return { $, dialog, scope, submit, pending, finish, writes }
}

test('reusing the upstream dialog cannot redirect or resize a pending recharge or replace the new draft', async () => {
  const { $, dialog, scope, submit, pending, finish, writes } = await editingView('50')
  await submit()
  expect(writes).toHaveLength(1)
  scope.editView = {id:22, rechargeKey:'second-payment'}
  $('#upstream-edit-recharge').value = '100'
  $('#upstream-edit-state').textContent = '正在编辑账号 22'
  finish()
  await pending
  expect(writes).toHaveLength(2)
  expect(writes[1]).toEqual({url:'/api/upstreams/11/recharge',key:'first-payment',payload:{amountCny:50}})
  expect(dialog.open).toBeTrue()
  expect($('#upstream-edit-state').textContent).toBe('正在编辑账号 22')
  expect($('#upstream-edit-recharge').value).toBe('100')
  expect($('#upstream-job-feedback').textContent).toContain('#11')
})

test('an amount entered after the save stays in the dialog and does not trigger a new purchase', async () => {
  const { $, dialog, pending, finish, writes } = await editingView('')
  $('#upstream-edit-recharge').value = '150'
  finish()
  await pending
  expect(writes).toHaveLength(1)
  expect(dialog.open).toBeTrue()
  expect($('#upstream-edit-recharge').value).toBe('150')
  expect($('#upstream-edit-state').textContent).toContain('尚未提交')
})

test('new Codex upstream displays the current tail priority and restores manual drafts outside the pool', async () => {
  const { $ } = harness()
  const source = await pageCode('upstreams', 'const bindEntryPriority =', 'const loadOptions =')
  const picker = $('#upstream-create-groups')
  let groups = [727]
  picker.querySelectorAll = () => groups.map(value => ({value:String(value)}))
  const policy = {priority:9, candyEntry:{priority:312,required:4,windowSize:5,retentionHours:8,platform:'openai',groupIds:[2,727]}}
  runInNewContext(source + '\nbindEntryPriority(policy)', {$,policy})
  const field = $('#upstream-create-priority')
  const note = $('#upstream-create-policy')
  expect(field).toMatchObject({value:'312',readOnly:true})
  expect(note.hidden).toBeFalse()
  expect(note.textContent).toContain('4 次')
  groups = [6]
  picker.onchange()
  expect(field).toMatchObject({value:'9',readOnly:false})
  expect(note.hidden).toBeTrue()
  field.value = '15'
  groups = [6,2]
  picker.onchange()
  expect(field.value).toBe('312')
  groups = [6]
  picker.onchange()
  expect(field.value).toBe('15')
})

test('new edits during creation stay visible alongside the completed job in the same dialog', async () => {
  const env = harness()
  const $ = env.$
  const source = await Bun.file(new URL('upstreams.js', import.meta.url)).text()
  const jobs = source.slice(source.indexOf('  const jobView ='), source.indexOf('  await Promise.all([load(), initialSummary'))
  const state = {
    ...env, createDialog:{open:true,close:()=>{throw new Error('draft closed')}}, createChanges:0, createOperationId:'first',
    document:{querySelectorAll:()=>[{value:'2'}]}, jobStatusLogger:()=>noop, appendJobLog:noop, load:noop, loadQuotaSummary:noop,
    requestJson:async()=>({workflowId:'created'}), waitUpstreamJob:async()=>({account:{id:47}}),
  }
  $('#upstream-create-recharge').value = ''
  runInNewContext(jobs,state)
  const pending = $('#upstream-create-form').onsubmit({preventDefault:noop})
  state.createChanges++
  $('#upstream-create-api-key').value = 'next-draft'
  await pending
  expect($('#upstream-create-state').textContent).toContain('#47')
  expect($('#upstream-create-state').textContent).toContain('尚未提交')
  expect($('#upstream-create-api-key').value).toBe('next-draft')
  expect($('#upstream-create-submit').disabled).toBeFalse()
  expect(state.createOperationId).toBeNull()
})

test('BugTeam keeps a visible supply notice on failures, distinguishes zero stock and restores a live quote', async () => {
  const env = harness()
  const $ = env.$
  $('#bugteam-availability').querySelector = (sel:string) => $('notice-' + sel)
  $('#bugteam-error').querySelector = () => $('reason')
  const init = await pageCode('bugteam-cost','function updatePurchaseQuote()', 'async function loadPurchaseOptions')
  const render = runInNewContext(init + `
    let selectedHours=6, currentAvailable=null, currentUnitPrice=null, purchaseRunning=false, purchaseOptions={}
    render`,{...env,carryForwardEmptySamples:(items:unknown[])=>items,durationRange:()=>'-'})
  const failed = {history:[],lastError:{sampledAt:'12:34:56',message:'HTTP 522 <timeout>'}}
  render(failed)
  expect($('#bugteam-purchase-submit').disabled).toBeTrue()
  expect($('.bugteam-cost-metrics').hidden).toBeTrue()
  expect($('#bugteam-sample-state').textContent).toContain('HTTP 522')
  expect($('notice-h2').textContent).toContain('暂不可用')
  expect($('notice-p').textContent).toContain('12:34:56')
  expect($('reason').textContent).toBe('HTTP 522 <timeout>')
  const data = {history:[],sampling:{intervalSeconds:30},product:'product',latest:{available:0,status:'empty',unitPriceCny:null}}
  render(data)
  expect($('#bugteam-availability').hidden).toBeTrue()
  expect($('#bugteam-error').hidden).toBeTrue()
  expect($('.bugteam-cost-metrics').hidden).toBeFalse()
  expect($('#bugteam-state').textContent).toBe('库存为空')
  expect($('#bugteam-purchase-submit').disabled).toBeTrue()
  render({...data,latest:{available:6,status:'ok',unitPriceCny:42}})
  expect($('#bugteam-purchase-submit').disabled).toBeFalse()
  expect($('#bugteam-purchase-quote').textContent).toBe('¥42')
  render(failed)
  expect($('#bugteam-purchase-quote').textContent).toBe('—')
  expect($('#bugteam-availability').hidden).toBeFalse()
  expect($('#bugteam-purchase-submit').disabled).toBeTrue()
})

test('late BugTeam defaults respect work already entered in the order form', async () => {
  const env = harness()
  const priority = env.$('#bugteam-purchase-priority'), cap = env.$('#bugteam-purchase-capacity'), rate = env.$('#bugteam-purchase-rate-multiplier')
  priority.value = '8'
  cap.defaultValue='16'; cap.value='21'
  rate.defaultValue='1000'; rate.value='1000'
  const setup = await pageCode('bugteam-cost','async function loadPurchaseOptions()', 'function renderPurchaseJob')
  await runInNewContext(setup+'\nlet purchaseOptions\nloadPurchaseOptions()', {
    ...env, requestJson:async()=>({groups:[],defaults:{priority:1,capacity:16,rateMultiplier:900}}), updatePurchaseQuote:noop,
  })
  expect([priority.value,cap.value,rate.value]).toEqual(['8','21',900])
})

test('network loss never automatically regenerates a report, only the failed section is retried on click', async()=>{
  const code = await pageCode('observability','let activeSections = 0','const performanceOnly')
  for (const frozen of [false,true]) {
    const env = harness()
    const heading = env.$('observability-state')
    const probe = env.$('ob-probe-state')
    const refresh = env.$('ob-refresh')
    let reports = 0, costs = 0
    // Await the rendered control, independent of how many cross-realm microtasks run.
    const rendered = new Promise<{textContent:string, onclick:()=>void}>(resolve => { heading.append = resolve })
    env.$('ob-cards').replaceChildren = noop
    let finish!:Function
    const waiting = new Promise(resolve=>{finish=resolve})
    const start = runInNewContext(code+'\nload',{
      ...env,URL,location:{href:'https://example.test/observability'+(frozen?'?report=stored':'')},
      document:{createElement:()=>({isConnected:true})},button:env.$,
      loadReport:async()=>{
        reports++
        if(reports===1) throw TypeError('Failed to fetch')
        await Promise.resolve()
        heading.textContent='done'
      },
      loadProbe:async()=>{costs++;await waiting},
    })
    const task = start()
    const retry = await rendered
    expect(reports).toBe(1)
    expect(heading.textContent).toContain('网络连接中断')
    expect(retry.textContent).toBe(frozen?'重读原报告':'重新生成报告')
    const completed = new Promise<void>(resolve => {
      heading.removeAttribute = (name:string) => { if (name === 'aria-busy') resolve() }
    })
    retry.onclick()
    retry.onclick()
    await completed
    expect([reports,costs]).toEqual([2,1])
    expect(heading.dataset.ready).toBe('true')
    expect(refresh.disabled).toBeTrue()
    finish()
    await task
    expect(probe.dataset.ready).toBe('true')
    expect(refresh.disabled).toBeFalse()
  }
})

test('refreshing an existing report keeps the successful section and distinguishes a cost retry',async()=>{
  const env = harness()
  const main = env.$('observability-state'), probe = env.$('ob-probe-state')
  probe.dataset.ready = 'true'
  let retry:any
  probe.append = (element:any) => {retry = element}
  const actions:string[]=[]
  const start = runInNewContext((await pageCode('observability','let activeSections = 0','const performanceOnly'))+'\nload',{
    ...env, URL,location:{href:'https://example.test/observability'},
    document:{createElement:()=>({isConnected:true})},button:env.$,
    loadReport:async()=>{actions.push('report');main.textContent='confirmed'},
    loadProbe:async(fresh:boolean)=>{actions.push(String(fresh));if(actions.length===2)throw Error('HTTP 503')},
  })
  await start(true)
  expect(probe.textContent).toContain('保留原数据')
  expect(retry.textContent).toBe('重读探活成本')
  retry.onclick()
  await Bun.sleep(0)
  expect(actions).toEqual(['report','true','true'])
  expect(main.textContent).toBe('confirmed')
})

test('cutoff history warns on partial data and retains good rows through malformed or failed reads',async()=>{
  const env=harness()
  let input:any={events:[{trigger:'manual',occurredAt:'known',durationSeconds:600,result:'success'},
    {trigger:'external-error',occurredAt:'do-not-mix'}],partial:true,invalidCount:10,invalidLines:[{line:3},{line:8}]}
  const load=runInNewContext(await pageCode('oauth-cost','let oauthCutoffLogs','async function cutoffOauthApiKeys')+
    '\nloadOauthCutoffHistory',{...env,requestJson:async()=>input})
  const body=env.$('#oauth-cutoff-log-body'),state=env.$('#oauth-log-state')
  await load()
  expect(body.innerHTML).toContain('known')
  expect(body.innerHTML).not.toContain('do-not-mix')
  expect(state.textContent).toContain('10 条')
  expect(state.textContent).toContain('3、8 等')
  for (input of [{events:[],partial:true,invalidCount:1},null,{}, {events:'oops'}]) {
    await load()
    expect(body.innerHTML).toContain('known')
    expect(state.textContent).toContain('记录读取失败')
    expect(state.textContent).toContain('仍显示上次结果')
  }
  input={events:[]}
  await load()
  expect(state.textContent).toBe('')
  expect(body.innerHTML).toContain('暂无')
})
