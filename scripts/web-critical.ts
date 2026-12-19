import Beasties from 'beasties'

// Reserve the geometry of dynamic elements that can arrive before the full CSS.
const dynamicStyles = new Map([
  // The static document contains one placeholder. Authenticated HTML already
  // has real scope buttons before the async stylesheet or entry can run.
  ['upstream-scheduling-v2.html', /(?:^\.profile-tab\b|(?:\.score-profile-switch|#v2-scope-switch|\.workspace) \.profile-tab|\.pool-quality-score\[|\.v2-write-state\[|\.state-badge\[)/],
  ['upstreams.html', /\.upstream-(?:id-cell|groups|row|table|balance|cost-cell|url-link|status)/],
  ['ranking.html', /\.ranking-(?:user|rank|number|recharge|table)/],
  ['observability.html', /\.perf-row/],
])
export const criticalStyles = (dist: string, name: string, html: string) => new Beasties({
  path: dist, publicPath: '/', remote: false, fonts: false, preload: 'swap',
  mergeStylesheets: false, reduceInlineStyles: false, pruneSource: false,
  allowRules: [/\.usd-/, /\.profit-(?:positive|negative)/, /\.is-active/,
    ...(html.includes('table-wrap') ? [/\.table-scroll/] : []),
    ...(dynamicStyles.has(name) ? [dynamicStyles.get(name)!] : [])],
  logLevel: 'warn',
}).process(html)
