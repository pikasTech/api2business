// Shared by the multi-page build and unbundled development. No user or session state.
export function navigation(page) {
  const links = [
    ['upstream-scheduling-v2', '/upstream-scheduling-v2', '上游调度 V2'],
    ['quota-monitor', '/quota-monitor', '额度监控'],
    ['observability', '/observability', '巡检与 SLO'],
    ['ranking', '/ranking', '用户用量'],
    ['lottery', '/lottery', '额度抽奖'],
    ['operations', '/operations', '经营管理'],
    ['oauth-cost', '/oauth-cost', 'OAuth 实时成本'],
    ['bugteam-cost', '/bugteam-cost', 'BugTeam 实时成本'],
    ['account-import', '/account-import', '账号导入'],
    ['upstreams', '/upstreams', '上游管理'],
  ]
  // Narrow windows show three or four complete links. The directory
  // always contains the full names, including a direct telemetry shortcut.
  const short = { 'bugteam-cost':'BugTeam', 'oauth-cost':'OAuth 成本' }
  const navLinks = (entries, compact = false) => entries.map(([id, href, label]) => {
    const display = compact && short[id] ? `<span class="full-nav">${label}</span><span class="compact-nav">${short[id]}</span>` : label
    return `<a href="${href}" aria-label="${label}"${page === id ? ' aria-current="page"' : ''}>${display}</a>`
  }).join('')
  return `<header class="topbar">
    <a class="brand" href="/" aria-label="Api2Business 首页"><span class="brand-mark" aria-hidden="true"></span><b>Api2Business</b></a>
    <nav class="primary-nav" aria-label="主导航">${navLinks(links,true)}</nav>
    <div class="topbar-actions">
      <button id="open-pages" type="button" aria-haspopup="dialog" aria-controls="page-directory" aria-keyshortcuts="Control+k Meta+k" title="全部页面与本页目录 (Ctrl/⌘ K)">
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true"><rect x="1" y="1" width="5" height="5" rx="1"/><rect x="10" y="1" width="5" height="5" rx="1"/><rect x="1" y="10" width="5" height="5" rx="1"/><rect x="10" y="10" width="5" height="5" rx="1"/></svg>目录<kbd aria-hidden="true">Ctrl K</kbd>
      </button>
      <button id="logout" class="text-command" type="button">退出</button>
    </div>
  </header>
  <dialog id="page-directory" aria-labelledby="directory-title">
    <header><h2 id="directory-title">全部页面</h2><form method="dialog"><button class="text-command" aria-label="关闭目录">关闭</button></form></header>
    <input id="directory-search" type="search" autocomplete="off" placeholder="查找页面或本页内容" aria-label="查找页面或本页内容">
    <nav aria-label="全部页面">${navLinks(links)}<a href="/observability#web-performance" id="directory-performance">网页首屏性能</a></nav>
    <p id="directory-empty" hidden role="status">未找到匹配项，请换个关键词</p>
    <section hidden><h3>本页直达</h3><nav aria-label="本页直达"></nav></section>
  </dialog>`
}
