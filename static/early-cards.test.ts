import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { fileURLToPath } from 'node:url'

const first = await Bun.file(new URL('first-request.js',import.meta.url)).text()
const cases = [
  ['operations', '#ops-income', {summary:{incomeCny:55.21,expenseCny:18,grossProfitCny:37.21}}, '¥55.21'],
  ['upstreams', '#quota-ring-ratio', {totalRemainingCny:0,knownWallets:3}, '¥0.00'],
  ['oauth-cost', '#oauth-api-key-schedulable', {apiKeySchedulableCount:13}, '13'],
  ['lottery', '#lottery-remaining', {remainingDraws:0,prizeAmountUsd:200,eligibleUserCount:3,nextGrantAt:'2026-12-20T00:00:00Z'}, '0'],
  ['quota-monitor', '#quota-monitor-state', {totalRemainingCny:23.5}, '上游总资产 ¥23.50'],
] as const

async function preview(page:string) {
  const built = await Bun.build({
    entrypoints:[fileURLToPath(new URL('cards-'+page+'.js', import.meta.url))],
    target:'browser',format:'iife',minify:true,splitting:false,
  })
  expect(built.success).toBeTrue()
  return built.outputs[0]!.text()
}

function visit(page:string, value:any, status=200) {
  const nodes = new Map<string,any>(), marks:string[]=[], reads:string[]=[]
  const select = (name:string) => {
    if (!nodes.has(name)) nodes.set(name,{
      textContent:'—',dataset:{},replaceChildren(child:any) { Object.assign(this,{firstElementChild:child,textContent:child.textContent}) },
    })
    return nodes.get(name)
  }
  let finish!: () => void
  const pause = new Promise<void>(resolve => {finish=resolve})
  let count = 0
  const context:any = {
    document:{createElement:()=>({style:{},setAttribute(key:string,v:string){Object.assign(this,{[key]:v})}}),
      currentScript:{dataset:{page},hasAttribute:(name:string)=>name==='data-cards'},querySelector:select,body:{dataset:{}}},
    location:{search:''},URLSearchParams,AbortController,setTimeout,clearTimeout,
    performance:{mark:(name:string)=>marks.push(name)},requestAnimationFrame:(fn:Function)=>fn(),
    fetch:async(url:string)=>{
      reads.push(url)
      const main = reads.length===1
      return {ok:status===200,status,json:async()=>{
        if (main) count++
        await pause
        return value
      }}
    },
  }
  runInNewContext(first,context)
  return {context,finish,marks,select,reads,nodes,decodes:()=>count}
}

for (const [page,key,body,text] of cases) {
  test(page+' renders a verified primary result once before the page bundle, without enabling actions', async()=>{
    const script = await preview(page)
    const result = {ok:true,...body}
    const {context,finish,marks,select,reads,decodes,nodes} = visit(page,result)
    runInNewContext(script,context)
    expect(nodes.size).toBe(0)
    finish()
    await Bun.sleep(0)
    expect(select(key).textContent).toContain(text)
    expect(select(key).firstElementChild.elementtiming).toBe('primary-total')
    expect(select(key).firstElementChild.style.cssText).toContain('display:block')
    expect(marks).toEqual(['a2b:summary-dom','a2b:summary-view'])
    expect(nodes.has('#draw-button')).toBeFalse()
    expect(nodes.has('#cash-body')).toBeFalse()
    const url = reads[0]
    const refresh = page==='operations' || page==='lottery'
    const response = await context.__a2bFirstRead(url,refresh,new AbortController().signal)
    expect((await context.__a2bFirstJson.get(response)).data).toEqual(result)
    expect(context.__a2bFirstRead(url,refresh,new AbortController().signal)).toBeUndefined()
    expect(decodes()).toBe(1)
    expect(reads.filter(read=>read===url)).toHaveLength(1)
  })
}

test('rejected, superseded or unverified reads never paint dashboard cards',async()=>{
  const script=await preview('operations')
  for (const [status,ok,taken] of [[401,true,false],[200,false,false],[200,true,true]] as const) {
    const {context,finish,marks,nodes,reads}=visit('operations',{ok,summary:{incomeCny:65}},status)
    runInNewContext(script,context)
    const claimed = taken ? context.__a2bFirstRead(reads[0],true,new AbortController().signal) : undefined
    // Taking ownership suppresses the preview while the body is in flight.
    // The consumer receives the response only after its stream is complete.
    expect(nodes.size).toBe(0)
    finish()
    if (claimed) expect((await claimed).status).toBe(200)
    await Bun.sleep(0)
    expect(nodes.size).toBe(0)
    expect(marks).toEqual([])
  }
})

test('missing quota is not a zero or an Element Timing sample',async()=>{
  const script=await preview('quota-monitor')
  const {context,finish,marks,select}=visit('quota-monitor',{ok:true,totalRemainingCny:null})
  runInNewContext(script,context)
  finish()
  await Bun.sleep(0)
  expect(select('#quota-monitor-state').textContent).toContain('上游总资产 —')
  expect(marks).toEqual([])
})

test('only the initial OAuth runtime read can mark a delayed value after the cost table is ready',async()=>{
  const text = await Bun.file(new URL('display-values.js',import.meta.url)).text()
  const src = text.slice(text.indexOf('export function markSummary')).replaceAll('export ','')
  for (const [phase,initial,expected] of [['ready',true,true],['ready',false,false],['error',true,false]] as const) {
    const {context,finish,marks,select} = visit('oauth-cost',{ok:true,apiKeySchedulableCount:0})
    context.document.body.dataset.firstView = phase
    const node = select('#oauth-api-key-schedulable')
    const paint = runInNewContext(src+'\ncardNumber',context)
    paint(node,0,'0',initial)
    expect(marks).toEqual(expected?['a2b:summary-dom','a2b:summary-view']:[])
    expect(node.firstElementChild?.elementtiming==='primary-total').toBe(expected)
    finish()
  }
})

test('only an authenticated document with a real score or count records the first summary, once', async()=>{
  const output = await Bun.build({
    entrypoints:[fileURLToPath(new URL('first-mark.js',import.meta.url))],
    target:'browser',format:'iife',minify:true,splitting:false,
  })
  expect(output.success).toBeTrue()
  const script=await output.outputs[0]!.text()
  for (const [filled,kind] of [[false,'usage-total'],[true,null],[true,'quality-score'],[true,'usage-total']] as const) {
    const marks:string[]=[]
    const frames:Function[]=[]
    const context={
      __a2bFilled:filled,
      document:{querySelector:(s:string)=>kind && s.includes(kind) ? {} : null},
      requestAnimationFrame:(fn:Function)=>frames.push(fn),
      performance:{mark:(name:string)=>marks.push(name)},
    }
    runInNewContext(script,context)
    runInNewContext(script,context)
    expect(marks).toEqual(filled && kind ? ['a2b:summary-dom'] : [])
    if (filled && kind) {
      frames.shift()!();frames.shift()!()
      expect(marks).toEqual(['a2b:summary-dom','a2b:summary-view'])
    }
    expect(frames).toHaveLength(0)
  }
})
