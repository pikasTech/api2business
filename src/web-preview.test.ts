import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from 'vite'
import { Writable } from 'node:stream'
import { gunzipSync } from 'node:zlib'
import { readFileSync } from 'node:fs'

test('resolved preview keeps page cache policy separate from hash assets and API proxy', async () => {
  const temp = mkdtempSync(join(tmpdir(), 'api2business-preview-'))
  const save = [process.env.API2BUSINESS_CONFIG_PATH, process.env.API2BUSINESS_RUNTIME_ID]
  try {
    process.env.API2BUSINESS_CONFIG_PATH = new URL('../config/api2business.example.yaml', import.meta.url).pathname
    process.env.API2BUSINESS_RUNTIME_ID = 'compose'
    const { default: config } = await import('../vite.config')
    const resolved = await resolveConfig({ ...config, configFile: false, envDir: false }, 'serve', 'production', 'production', true)
    expect(resolved.server.headers?.['Cache-Control']).toContain('no-store')
    expect(resolved.preview.headers).toEqual({})
    expect(resolved.preview.host).toEqual('127.0.0.1')
    const api = resolved.preview.proxy?.['/api']
    if (typeof api !== 'object' || !api.bypass || !api.configure) throw Error('missing API timing')
    const req = {headers:{"x-api2business-proxy-at":"0"}}, unknown = {}
    const response = {headers:{'server-timing':'app;dur=2, cache;desc=memory'}}
    let receive!: (res:unknown, req:unknown) => void
    Reflect.apply(api.configure, {}, [{on:(name:string, fn:typeof receive)=>{if(name==='proxyRes') receive=fn}}])
    Reflect.apply(api.bypass, {}, [req])
    expect(Number(req.headers["x-api2business-proxy-at"])).toBeGreaterThan(0)
    receive(response,unknown)
    expect(response.headers['server-timing']).toEqual('app;dur=2, cache;desc=memory')
    receive(response, req)
    expect(response.headers['server-timing']).toMatch(/^app;dur=2, cache;desc=memory, proxy;dur=\d+\.\d$/)
    receive(response, req)
    expect(response.headers['server-timing'].split('proxy;')).toHaveLength(2)
    mkdirSync(join(temp, 'dist/assets'), {recursive:true})
    writeFileSync(join(temp, 'dist/assets/app-hash.js'), '')
    const template = readFileSync(new URL('../static/ranking.html',import.meta.url), 'utf8')
      .replace('</head>', '<script data-page="ranking"></script><script data-cold="1">coldOnly()</script>' +
        '<script type="module" data-rescue="/assets/spare.js" src="/assets/app-hash.js"></script>' +
        '<link rel="modulepreload" href="/assets/missing.js"></head>')
    writeFileSync(join(temp, 'dist/ranking.html'), template)
    writeFileSync(join(temp, 'dist/upstream-scheduling-v2.html'), 'dashboard')
    const plugin = resolved.plugins.find(p => p.name === 'api2business-built-pages')
    const configure = plugin?.configurePreviewServer
    if (typeof configure !== 'function') throw Error('missing built-pages middleware')
    let handle!: (req: any, res: any, next: () => void) => void
    const today = new Date().toISOString().slice(0,10)
    const previous = globalThis.fetch
    let reads = 0
    try {
      globalThis.fetch = Object.assign(async (_url: string, init?:RequestInit) => {
        reads++
        if (new Headers(init?.headers).get('cookie') !== 'api2business_session=one') return new Response(null,{status:401})
        return Response.json({ok:true,ranking:{activeUsers:17,endDate:today,startDate:today,excludeInternal:true,
          totals:{},rows:[],trend:{timezone:'UTC',days:7,endDate:today,points:Array(7).fill({profitCny:0,selfCostCny:0})}}},
          {headers:{'x-api2business-cache':'hit'}})
      }, {preconnect:previous.preconnect}) as typeof fetch
      await Reflect.apply(configure, {}, [{config:{root:temp},middlewares:{use:(fn:typeof handle) => {handle=fn}}}])
    } finally { globalThis.fetch = previous }
    async function visit(sid:string, encoding:string) {
      const headers = new Headers()
      const chunks:Buffer[] = []
      const body = await new Promise<string>((done,fail) => {
        const response = Object.assign(new Writable({write(data,_enc,callback) {chunks.push(Buffer.from(data)); callback()}}),
          {setHeader:(k:string,v:string)=>headers.set(k,v)})
        response.on('error',fail)
        response.on('finish',()=> {
          const content = Buffer.concat(chunks)
          done((headers.has('content-encoding') ? gunzipSync(content) : content).toString())
        })
        handle({url:'/ranking',method:'GET',headers:{cookie:sid ? 'api2business_session='+sid : '', 'accept-encoding':encoding}},
          response, ()=>done('static'))
      })
      return {headers,body}
    }
    const [guest, filled, plain, expired] = await Promise.all([visit('', 'gzip'),visit('one','gzip, br'),visit('one','gzip;q=0'),visit('two','gzip')])
    expect(guest.body).toBe('static')
    expect(expired.body).toBe('static')
    expect(expired.headers.get('server-timing')).toStartWith('html_skip')
    expect(filled.headers.get('cache-control')).toContain('private, no-store')
    expect(filled.headers.get('vary')).toBe('Cookie, Accept-Encoding')
    expect(filled.headers.get('content-encoding')).toBe('gzip')
    expect(filled.headers.get('server-timing')).toContain('html_render')
    expect(filled.headers.get('link')).toBe('</assets/app-hash.js>; rel=modulepreload; crossorigin')
    expect(guest.headers.get('link')).toEqual(filled.headers.get('link'))
    expect(filled.headers.get('x-accel-buffering')).toBe('no')
    expect(filled.body).not.toContain('coldOnly()')
    expect(filled.body).toContain('elementtiming="usage-total">17</strong>')
    expect(plain.headers.has('content-encoding')).toBeFalse()
    expect(plain.body).toEqual(filled.body)
    expect(reads).toBe(3)
    const get = (url:string) => {
      const req = {url,method:'GET'}
      const headers = new Headers()
      handle(req, { setHeader: (k:string,v:string) => headers.set(k,v),
        writeHead: (_:number,h:{Location:string}) => headers.set('Location',h.Location), end:()=>{} }, ()=>{})
      return {url:req.url,cache:headers.get('cache-control'),location:headers.get('location')}
    }
    expect(get('/ranking?days=30')).toMatchObject({url:'/ranking.html?days=30',cache:expect.stringContaining('no-store')})
    expect(get('/assets/app-hash.js').cache).toContain('immutable')
    expect(get('/assets/missing.js').cache).toContain('no-store')
    expect(get('/api/ranking?days=30').cache).toBeNull()
    expect(get('/health').cache).toBeNull()
    expect(get('/?scope=codex')).toMatchObject({url:'/upstream-scheduling-v2.html?scope=codex',location:null,cache:expect.stringContaining('no-store')})
  } finally {
    for (const [i,key] of ['API2BUSINESS_CONFIG_PATH','API2BUSINESS_RUNTIME_ID'].entries()) {
      if (save[i] === undefined) delete process.env[key]
      else process.env[key] = save[i]
    }
    rmSync(temp,{recursive:true,force:true})
  }
})
