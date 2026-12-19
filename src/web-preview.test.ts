import { expect, test } from 'bun:test'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resolveConfig } from 'vite'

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
    writeFileSync(join(temp, 'dist/ranking.html'), '')
    const plugin = resolved.plugins.find(p => p.name === 'api2business-built-pages')
    const configure = plugin?.configurePreviewServer
    if (typeof configure !== 'function') throw Error('missing built-pages middleware')
    let handle!: (req: any, res: any, next: () => void) => void
    await Reflect.apply(configure, {}, [{config:{root:temp},middlewares:{use:(fn:typeof handle) => {handle=fn}}}])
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
    expect(get('/?scope=codex').location).toBe('/upstream-scheduling-v2?scope=codex')
  } finally {
    for (const [i,key] of ['API2BUSINESS_CONFIG_PATH','API2BUSINESS_RUNTIME_ID'].entries()) {
      if (save[i] === undefined) delete process.env[key]
      else process.env[key] = save[i]
    }
    rmSync(temp,{recursive:true,force:true})
  }
})
