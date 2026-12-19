import { expect, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { criticalStyles } from './web-critical'

const root = fileURLToPath(new URL('../static/', import.meta.url))

test('preloaded scheduling HTML reserves the final tab geometry even though the static shell has no tabs', async () => {
  const name = 'upstream-scheduling-v2.html'
  const source = (await Bun.file(root + name).text()).replace(/styles\.css\?v=[^"]+/, 'styles.css')
  expect(source).not.toContain('class="profile-tab')
  const result = await criticalStyles(root,name,source)
  const css = result.match(/<style[^>]*>([\s\S]*?)<\/style>/)?.[1] ?? ''
  expect(css).toMatch(/\.profile-tab\s*\{[^}]*font:/)
  expect(css).toMatch(/\.score-profile-switch \.profile-tab\s*\{[^}]*height:\s*34px/)
  expect(css).toMatch(/\.score-profile-switch \.profile-tab\s*\{[^}]*flex:\s*1 1 25%[^}]*height:\s*42px/)
  expect(css).toContain('#v2-scope-switch .profile-tab')
  expect(css).toMatch(/\.pool-quality-score\[data-grade=/)
  expect(css).toMatch(/\.v2-write-state\[data-state=[^]*?warning/)
  expect(css).not.toContain('.oauth-compact-head .profile-tab')
  expect(result).toContain('rel="preload"')
})
