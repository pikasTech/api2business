import { expect, test } from 'bun:test'
import { readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { parse } from 'yaml'
import { configureWebProfiles } from './configure-web-profiles'

test('all pages have smoke paths and updating them preserves other YAML and local viewports', () => {
  const root = new URL('../../../../', import.meta.url)
  const input = readFileSync(new URL('config/api2business.example.yaml', root), 'utf8')
  const template = parse(input).webProbe.smokeProfiles
  expect(template.home.path).toBe('/')
  expect(template.home.readySelector).toBe(template['upstream-scheduling-v2'].readySelector)
  for (const file of readdirSync(new URL('static/',root))) {
    if (!file.endsWith('.html') || file === 'index.html') continue
    const name = file.slice(0,-5)
    expect(template[name].additionalViewports).toContain('960x600')
    expect(template[name].path).toBe('/' + name)
    expect(template[name].readySelector).not.toBe('body')
  }
  const path = new URL('config/' + randomUUID() + '.yaml', root).pathname
  try {
    const modified = input.replace('    lottery:\n','    local-lottery:\n')
      .replace('      additionalViewports: ["1920x1080", "960x600"]\n', '')
      .replace(/(    upstream-scheduling-v2:\n(?:      .*\n)*?      additionalViewports: )\["960x600"\]/, '$1["900x600"]')
      .replace('width: 1440', 'width: 1300').replace('#cash-page[data-ready=true]', '#retired-element')
    writeFileSync(path, modified)
    expect(configureWebProfiles(path, false).changes.length).toBe(3)
    expect(readFileSync(path,'utf8')).toBe(modified)
    expect(configureWebProfiles(path, true).applied).toBeTrue()
    const result = readFileSync(path,'utf8')
    expect(result.split('\nsub2api:')[1]).toBe(modified.split('\nsub2api:')[1])
    expect(parse(result).webProbe.smokeProfiles.ranking.additionalViewports).toEqual(['1920x1080','960x600'])
    expect(parse(result).webProbe.smokeProfiles['upstream-scheduling-v2'].additionalViewports).toEqual(['900x600'])
    expect(parse(result).webProbe.smokeProfiles.ranking.viewport.width).toBe(1300)
    expect(configureWebProfiles(path, false).changes).toEqual([])
  } finally { rmSync(path, {force:true}) }
})

test('retired profit capture is removed without touching custom routes or selectors', () => {
  const root = new URL('../../../../', import.meta.url)
  const input = readFileSync(new URL('config/api2business.example.yaml', root),'utf8')
  const path = new URL('config/' + randomUUID() + '.yaml',root).pathname
  try {
    const selector='#profit-window[data-ready="true"]'
    for (const [route,ready] of [['/profit',selector],['/custom',selector],['/profit','#local']]) {
      const modified = input.replace('    ranking:\n', `    profit:\n      path: ${route}\n      readySelector: '${ready}'\n    ranking:\n`)
      writeFileSync(path,modified)
      const changes = route === '/profit' && ready === selector ? [{name:'profit',action:'remove-retired-page'}] : []
      expect(configureWebProfiles(path,false).changes).toEqual(changes)
      expect(readFileSync(path,'utf8')).toBe(modified)
      expect(configureWebProfiles(path,true).changes).toEqual(changes)
      const result=parse(readFileSync(path,'utf8')).webProbe.smokeProfiles.profit
      expect(result).toEqual(changes.length ? undefined : {path:route,readySelector:ready})
      expect(configureWebProfiles(path,false).changes).toEqual([])
    }
  } finally { rmSync(path,{force:true}) }
})
