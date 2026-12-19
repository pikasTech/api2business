import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { parseDocument, isMap, stringify } from 'yaml'
import { loadConfig } from '../../../../src/config'

export function configureWebProfiles(path: string, confirm: boolean) {
  const template = Bun.YAML.parse(readFileSync(new URL('../../../../config/api2business.example.yaml', import.meta.url), 'utf8')) as {
    webProbe: { smokeProfiles: Record<string, { path: string, readySelector: string, additionalViewports?: string[] }> }
  }
  const input = readFileSync(path, 'utf8')
  const document = parseDocument(input)
  const profiles = document.getIn(['webProbe', 'smokeProfiles'])
  if (document.errors.length || !isMap(profiles) || !profiles.range) throw new Error('webProbe.smokeProfiles must be a YAML mapping')
  const changes = []
  // The retired standalone page moved into ranking. Keep local paths and selectors.
  if (!template.webProbe.smokeProfiles.profit && profiles.getIn(['profit','path']) === '/profit'
    && profiles.getIn(['profit','readySelector']) === '#profit-window[data-ready="true"]') {
    profiles.delete('profit')
    changes.push({ name:'profit', action:'remove-retired-page' })
  }
  for (const [name, profile] of Object.entries(template.webProbe.smokeProfiles)) {
    if (!profiles.has(name)) {
      profiles.set(name, document.createNode(profile))
      changes.push({ name, action: 'add' })
    } else if (profiles.getIn([name, 'path']) === profile.path && profiles.getIn([name, 'readySelector']) !== profile.readySelector) {
      profiles.setIn([name, 'readySelector'], profile.readySelector)
      changes.push({ name, action: 'readySelector' })
    }
    if (profile.additionalViewports && profiles.getIn([name,'path']) === profile.path && !profiles.hasIn([name,'additionalViewports'])) {
      profiles.setIn([name, 'additionalViewports'], document.createNode(profile.additionalViewports))
      changes.push({ name, action: 'additionalViewports' })
    }
  }
  if (confirm && changes.length) {
    // Limit serialization to this subtree. Keep unrelated YAML byte-for-byte intact.
    const [start, end] = profiles.range
    const indent = ' '.repeat(start - input.lastIndexOf('\n', start - 1) - 1)
    const text = stringify(profiles, { lineWidth: 0 }).trimEnd().split('\n').join('\n' + indent)
    const next = input.slice(0, start) + text + (input[end - 1] === '\n' ? '\n' : '') + input.slice(end)
    const temp = path + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, next, { flag: 'wx', mode: statSync(path).mode & 0o777 })
      loadConfig(temp)
      if (JSON.stringify(parseDocument(next).toJS()) !== JSON.stringify(document.toJS())) throw new Error('Unexpected change outside WebProbe profiles')
      if (readFileSync(path, 'utf8') !== input) throw new Error('Configuration changed during preview, please retry')
      renameSync(temp, path)
    } finally { rmSync(temp, { force: true }) }
  }
  return { ok: true, applied: confirm && changes.length > 0, changes, valuesPrinted: false }
}
