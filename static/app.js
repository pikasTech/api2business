import './web-performance.js'
import { navigation } from './navigation.js'
import { escapeHtml } from './format.js'

globalThis.__a2bStarted = true
const page = document.body.dataset.page
export const refreshIntervals = new Set([0, 30, 60, 120, 300])
export const $ = (selector) => document.querySelector(selector)

/**
 * @param {string} url
 * @param {RequestInit & {refresh?:boolean, redirectOnUnauthorized?:boolean}} [options]
 */
export async function requestJson(url, options = {}, timeoutMs = 20000) {
  const refresh = options.refresh === true
  const redirectOnUnauthorized = options.redirectOnUnauthorized !== false
  const { refresh: _refresh, redirectOnUnauthorized: _redirectOnUnauthorized, ...fetchOptions } = options
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    const early = (fetchOptions.method ?? 'GET') === 'GET' && !fetchOptions.headers
      ? globalThis.__a2bFirstRead?.(url, refresh, controller.signal) : null
    response = await (early ?? fetch(url, {
      ...fetchOptions,
      signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        ...(refresh ? { 'x-api2business-refresh': '1' } : {}),
        ...(fetchOptions.headers ?? {}),
      },
    }))
    if (response.status === 401 && page !== 'login' && redirectOnUnauthorized) {
      location.assign('/login')
      throw new Error('登录状态已失效')
    }
    let data
    try {
      const first = await globalThis.__a2bFirstJson?.get(response)
      if (first?.error) throw first.error
      data = first ? first.data : await response.json()
    }
    catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') throw error
      if (error?.name === 'TypeError') throw new TypeError('读取响应正文时连接中断', { cause: error })
      throw new Error(`HTTP ${response.status}，响应不是有效 JSON`, { cause: error })
    }
    if ((fetchOptions.method ?? 'GET') === 'GET') globalThis.__a2bView?.read(url, response, data)
    if (!refresh && (fetchOptions.method ?? 'GET') === 'GET' && response.headers.get('x-api2business-cache') === 'miss'
        && !url.startsWith('/api/ranking') && response.ok && data?.ok === false) {
      return requestJson(url, { ...options, refresh: true }, timeoutMs)
    }
    if (!response.ok || !data?.ok) throw new Error(data?.error ?? `HTTP ${response.status}`)
    return data
  } catch (error) {
    if ((fetchOptions.method ?? 'GET') === 'GET') globalThis.__a2bView?.failure?.(response, error, controller.signal.aborted, url)
    if (controller.signal.aborted) throw new Error(`请求超时（${timeoutMs / 1000} 秒）`, { cause: error })
    throw error
  } finally {
    clearTimeout(timer)
  }
}

// Batch all reads before writes. Some tables live inside collapsed panels,
// change width after a refresh, or become cards at narrow breakpoints.
function bindTableNavigation(wraps) {
  function pageStep(wrap, table, direction) {
    const width = wrap.clientWidth
    const headers = table.tHead?.rows[0]?.cells
    if (!headers?.length) return Math.max(48, width - Math.min(140, width / 2)) * direction
    let x = 0, pinned = 0
    const stops = []
    for (const cell of headers) {
      const size = cell.getBoundingClientRect().width
      const style = getComputedStyle(cell)
      if (style.position === 'sticky' && style.left !== 'auto') pinned = Math.max(pinned, parseFloat(style.left) + size)
      else if (size > 0) stops.push(x)
      x += size
    }
    const distance = Math.max(width - pinned, 48)
    const offset = wrap.scrollLeft + pinned
    // Prefer a whole-column boundary. An oversized column still has to
    // scroll by one viewport at a time so no content can be skipped.
    const steps = stops.map(left => (left - offset) * direction)
      .filter(delta => delta > 1 && delta <= distance + 1)
    return direction * (steps.length ? Math.max(...steps) : distance)
  }
  const links = new Map()
  const pending = new Set()
  let frame = 0
  function redraw() {
    frame = 0
    const changes = []
    for (const wrap of pending) {
      const width = wrap.clientWidth
      const end = wrap.scrollWidth - width
      const visible = width > 0 && end > 1 && ['auto', 'scroll'].includes(getComputedStyle(wrap).overflowX)
      changes.push([links.get(wrap), visible, Math.max(0, Math.min(end, wrap.scrollLeft)), end, width])
    }
    pending.clear()
    for (const [controls, visible, offset, end, width] of changes) {
      if (controls.hidden === visible) controls.hidden = !visible
      if (!visible) continue
      controls.firstElementChild.disabled = offset <= 1
      controls.lastElementChild.disabled = offset >= end - 1
      controls.style.setProperty('--from', (100 * offset / (width + end)).toFixed(2) + '%')
      controls.style.setProperty('--span', (100 * width / (width + end)).toFixed(2) + '%')
    }
  }
  function queue(wrap) {
    pending.add(wrap)
    if (!frame) frame = requestAnimationFrame(redraw)
  }
  const observer = typeof ResizeObserver === 'function' && new ResizeObserver(entries => {
    for (const { target } of entries) queue(links.has(target) ? target : target.parentElement)
  })
  for (const wrap of wraps) {
    const table = wrap.querySelector(':scope > table')
    if (!table) continue
    const section = wrap.closest('section')
    const label = section?.getAttribute('aria-label') || section?.querySelector('h2')?.textContent || '数据表格'
    wrap.tabIndex = 0
    wrap.setAttribute('role', 'region')
    wrap.setAttribute('aria-label', label)
    const controls = document.createElement('div')
    controls.className = 'table-scroll'
    controls.hidden = true
    controls.setAttribute('role', 'group')
    controls.setAttribute('aria-label', label + '横向滚动')
    controls.innerHTML = '<button type="button" aria-label="查看左侧列">←</button><span>左右滑动查看更多</span><i aria-hidden="true"></i><button type="button" aria-label="查看右侧列">→</button>'
    controls.addEventListener('click', event => {
      if (!(event.target instanceof HTMLButtonElement)) return
      const direction = event.target === controls.firstElementChild ? -1 : 1
      wrap.scrollBy({ left: pageStep(wrap, table, direction) })
    })
    links.set(wrap, controls)
    wrap.before(controls)
    wrap.addEventListener('scroll', () => queue(wrap), { passive: true })
    if (observer) {
      observer.observe(wrap)
      observer.observe(table)
    } else queue(wrap)
  }
  if (!observer && links.size) window.addEventListener('resize', () => links.forEach((_, wrap) => queue(wrap)))
}

// Manual activation avoids fetching another platform on every arrow key.
// Native button Enter/Space dispatches exactly the same click as a pointer.
function moveTabFocus(event) {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.isComposing) return
  const tab = event.target.closest?.('[role="tab"]')
  const list = tab?.closest('[role="tablist"]')
  if (!list || !['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
  const tabs = Array.from(list.querySelectorAll('[role="tab"]:not(:disabled):not([hidden]):not([aria-disabled="true"])'))
  const index = tabs.indexOf(tab)
  if (index === -1) return
  event.preventDefault()
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1
    : (index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
  const target = /** @type {HTMLElement} */ (tabs[next])
  for (const item of tabs) item.setAttribute('tabindex', item === target ? '0' : '-1')
  target.focus()
}

async function shell() {
  const mount = $('[data-shell]')
  if (!mount) return
  document.addEventListener('keydown', moveTabFocus)
  for (const list of document.querySelectorAll('[role="tablist"]')) {
    list.addEventListener('focusout', event => {
      const next = /** @type {FocusEvent} */ (event).relatedTarget
      if (next instanceof Node && list.contains(next)) return
      for (const tab of list.querySelectorAll('[role="tab"]')) {
        tab.setAttribute('tabindex', tab.getAttribute('aria-selected') === 'true' ? '0' : '-1')
      }
    })
  }
  if (!mount.firstElementChild) mount.innerHTML = navigation(page)
  if (/Mac|iPhone|iPad/.test(navigator.platform)) $('#open-pages kbd').textContent = '⌘ K'
  const directory = $('#page-directory')
  const sections = directory.querySelector('section')
  const top = document.createElement('button')
  top.type = 'button'
  top.textContent = '返回页首'
  top.onclick = () => {
    directory.close()
    const heading = document.querySelector('main h1')
    if (heading instanceof HTMLElement) { heading.tabIndex = -1; heading.focus({ preventScroll: true }) }
    window.scrollTo({ top: 0 })
  }
  const targets = [top]
  for (const section of document.querySelectorAll('main > section, main > details')) {
    if (!(section instanceof HTMLElement)) continue
    if (globalThis.__a2bPerformanceOnly && section.id !== 'web-performance') continue
    const title = section.getAttribute('aria-label') || section.querySelector('h2,summary')?.textContent.trim()
    if (!title) continue
    const button = document.createElement('button')
    button.textContent = title
    button.type = 'button'
    button.onclick = () => {
      directory.close()
      if (section instanceof HTMLDetailsElement) section.open = true
      section.tabIndex = -1
      section.focus({ preventScroll: true })
      section.scrollIntoView({ block: 'start' })
    }
    targets.push(button)
  }
  sections.querySelector('nav').append(...targets)
  const search = $('#directory-search')
  const entries = Array.from(directory.querySelectorAll('nav > *'))
  const filter = () => {
    const term = search.value.trim().toLowerCase().replace(/\s+/gu, '')
    for (const entry of entries) {
      const label = (entry.textContent + ' ' + (entry.getAttribute('href') ?? '')).replace(/\s+/gu, '').toLowerCase()
      entry.hidden = !label.includes(term)
    }
    sections.hidden = !targets.some(target => !target.hidden)
    $('#directory-empty').hidden = entries.some(entry => !entry.hidden)
  }
  search.oninput = filter
  search.onkeydown = event => {
    if (event.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return
    const first = entries.find(entry => !entry.hidden)
    if (!first) return
    event.preventDefault()
    if (event.key === 'Enter') first.click()
    else first.focus()
  }
  const openDirectory = (keyboard = false) => {
    search.value = ''
    filter()
    directory.showModal()
    if (keyboard) search.focus()
  }
  $('#open-pages').onclick = () => openDirectory()
  directory.addEventListener('click', event => {
    if (event.target !== directory) return
    const box = directory.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) directory.close()
  })
  document.addEventListener('keydown', event => {
    if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' || event.altKey || event.shiftKey) return
    if (document.querySelector('dialog[open]:not(#page-directory)')) return
    event.preventDefault()
    if (directory.open) directory.close()
    else openDirectory(true)
  })
  bindTableNavigation(document.querySelectorAll('main .table-wrap'))
  const primaryNav = mount.querySelector('.primary-nav')
  const activeLink = primaryNav?.querySelector('a[aria-current="page"]')
  if (primaryNav && activeLink) {
    const revealActive = () => {
      if (primaryNav.scrollWidth <= primaryNav.clientWidth) return
      const box = primaryNav.getBoundingClientRect()
      const tab = activeLink.getBoundingClientRect()
      if (tab.left < box.left || tab.right > box.right) {
        primaryNav.scrollLeft += (tab.left + tab.right - box.left - box.right) / 2
      }
    }
    if (typeof ResizeObserver === 'function') new ResizeObserver(revealActive).observe(primaryNav)
    else window.addEventListener('resize', revealActive)
    requestAnimationFrame(revealActive)
    document.fonts?.ready.then(revealActive)
  }
  $('#logout').addEventListener('click', async () => {
    $('#logout').disabled = true
    try {
      await requestJson('/api/logout', { method: 'POST', body: '{}' })
      location.assign('/login')
    } catch (error) {
      $('#logout').disabled = false
      $('#logout').textContent = '退出失败，重试'
      $('#logout').title = error instanceof Error ? error.message : String(error)
      console.error('退出失败', error)
    }
  })
}

// A real page entry provides the initializer. The browser loads shared
// imports and the active page in parallel without dispatching from a bundle.
export async function boot(initialize) {
  try {
    await shell()
    if (initialize) await initialize()
    document.body.dataset.boot = 'ready'
    document.getElementById('form-loading')?.remove()
    if (page === 'account-import' || page === 'login') globalThis.__a2bView?.finish()
  } catch (error) {
    globalThis.__a2bView?.finish('error')
    document.body.dataset.boot = 'failed'
    const target = $('.workspace') ?? $('main')
    if (target) target.insertAdjacentHTML('afterbegin', `<div class="fatal-state" role="alert">${escapeHtml(error instanceof Error ? error.message : String(error))} <a href="${escapeHtml(location.href)}">重新加载</a></div>`)
  }
}
