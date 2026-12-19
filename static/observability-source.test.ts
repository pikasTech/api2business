import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'

const code = await Bun.file(new URL('observability.js',import.meta.url)).text()
const panel = code.slice(code.indexOf('const perfPanel ='),code.indexOf("if (location.hash === '#web-performance')"))
const row = (source:string, revision:string) => ({
  source,page:source === 'browser'?'ranking':'operations',viewport:'mobile',revision,
  visits:1,ready:1,errors:0,abandoned:0,timings:{firstViewMs:{count:1,p50:710,p95:710}},
})
const range = {start:'2026-03-10T00:00:00.000Z',end:'2026-03-11T00:00:00.000Z'}
function harness() {
  const elements:Record<string,any>={}
  function $(id:string) {
    return elements[id]??={
      value:id==='perf-metric'?'firstViewMs':'',textContent:'',innerHTML:'',dataset:{},disabled:false,
      setAttribute(key:string,value:string){this[key]=value},
      removeAttribute(key:string){delete this[key]},
      replaceChildren(...options:any[]){this.innerHTML='';this.value=options[0]?.value??''},
      addEventListener(){},querySelector(){return null},querySelectorAll(){return []},
      classList:{toggle(){}},
    }
  }
  const reads:Array<{url:string,resolve:(v:unknown)=>void,reject:(e:Error)=>void}>=[]
  const outcomes:string[]=[]
  const control = runInNewContext(panel+'\n;({loadPerformance,selectSource,renderPerformance})',{
    $,button:$,selectBox:$,number:String,time:String,escape:String,URLSearchParams,performanceOnly:true,
    Option:class {constructor(public text:string, public value:string){}},
    document:{body:{dataset:{build:'abcdef01'}}},
    __a2bView:{finish:(outcome='ready')=>outcomes.push(outcome)},
    requestJson:(url:string)=>new Promise((resolve,reject)=>reads.push({url,resolve,reject})),
  })
  return {$,reads,outcomes,...control}
}
test('first read, source changes and refresh use separate rows in one server-time window',async()=>{
  const {$,reads,outcomes,loadPerformance,selectSource,renderPerformance}=harness()
  const pending=loadPerformance()
  expect(reads.map((r:any)=>r.url)).toEqual(['/api/observability/web-performance?source=browser'])
  selectSource('probe')
  selectSource('browser')
  expect(reads).toHaveLength(1)
  reads[0].resolve({window:range,rows:[row('browser','11111111')]})
  await pending
  await Bun.sleep(0)
  expect(outcomes).toEqual(['ready'])
  expect($('perf-state').dataset.source).toBe('browser')
  expect($('perf-rows').innerHTML).toContain('用户用量')
  expect(reads).toHaveLength(2)
  const params=new URL(reads[1].url,'https://test.invalid').searchParams
  expect(Object.fromEntries(params)).toEqual({source:'probe',...range})
  reads[1].resolve({window:range,rows:Array.from({length:34},(_,i)=>row('probe',String(i).padStart(8,'0')))})
  await Bun.sleep(0)
  expect($('perf-rows').innerHTML).not.toContain('经营管理')
  selectSource('probe')
  await Bun.sleep(0)
  expect($('perf-rows').innerHTML).not.toContain('用户用量')
  expect($('perf-state').textContent).toContain('34 次访问')
  expect($('perf-rows').innerHTML.match(/<details/gu)).toHaveLength(30)
  expect($('perf-more').hidden).toBeFalse()
  renderPerformance(true)
  expect($('perf-rows').innerHTML.match(/<details/gu)).toHaveLength(34)
  expect($('perf-more').hidden).toBeTrue()
  expect(reads).toHaveLength(2)
  const refresh=loadPerformance(true)
  expect(reads[2].url).toBe('/api/observability/web-performance?source=probe')
  reads[2].reject(Error('test interruption'))
  await refresh
  expect($('perf-state').textContent).toContain('保留截至')
  expect($('perf-rows').innerHTML).toContain('经营管理')
  const update=loadPerformance(true)
  reads[3].resolve({window:{...range,end:'later'},rows:[row('probe','99999999')]})
  await update
  selectSource('browser')
  await Bun.sleep(0)
  expect($('perf-rows').innerHTML).toBe('')
  expect(reads[4].url).toContain('end=later')
  reads[4].resolve({window:{...range,end:'later'},rows:[]})
  await Bun.sleep(0)
  expect($('perf-state').textContent).toContain('暂无实际访问样本')
  expect(reads).toHaveLength(5)
})
test('late failures cannot replace a live selection and a failed tab is retryable',async()=>{
  const {$,reads,outcomes,loadPerformance,selectSource}=harness()
  const first=loadPerformance()
  selectSource('probe')
  reads[0].reject(Error('failed browser group'))
  await first
  await Bun.sleep(0)
  expect($('perf-reload').disabled).toBeTrue()
  expect($('perf-state').textContent).not.toContain('failed browser group')
  reads[1].resolve({window:range,rows:[row('probe','abab2244')]})
  await Bun.sleep(0)
  expect(outcomes).toEqual(['ready'])
  selectSource('browser')
  await Bun.sleep(0)
  expect(reads).toHaveLength(3)
  expect($('perf-rows').innerHTML).toBe('')
  reads[2].reject(Error('missing'))
  await Bun.sleep(0)
  expect($('perf-state').textContent).toContain('missing')
  selectSource('browser')
  await Bun.sleep(0)
  expect(reads).toHaveLength(4)
  reads[3].resolve({window:range,rows:[row('browser','00010001')]})
  await Bun.sleep(0)
  expect($('perf-reload').disabled).toBeFalse()
  expect($('perf-state').dataset).toMatchObject({ready:'true',source:'browser'})
})
test('mobile table placeholders style only top-level probe rows',async()=>{
  const styles=await Bun.file(new URL('styles.css',import.meta.url)).text()
  expect(styles).toContain('.probe-cache-table > tbody > tr:not(.probe-main-row)')
  expect(styles).not.toContain('.probe-cache-table tbody > tr:not(.probe-main-row)')
  expect(styles).not.toContain('.probe-cache-table th:nth-child')
  expect(styles).not.toContain('.perf-row:not([open]) { content-visibility')
})
