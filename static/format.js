const decimals = new Map()
export function decimal(digits, minimum = digits) {
  const key = digits + '/' + minimum
  if (!decimals.has(key)) decimals.set(key, new Intl.NumberFormat('zh-CN', {
    maximumFractionDigits: digits, minimumFractionDigits: minimum,
  }))
  return decimals.get(key)
}

const clocks = new Map()
export function fullTime(date, timeZone = 'Asia/Shanghai') {
  if (!clocks.has(timeZone)) clocks.set(timeZone, new Intl.DateTimeFormat('zh-CN', {
    timeZone, year:'numeric', month:'numeric', day:'numeric', hour:'numeric', minute:'numeric', second:'numeric', hour12:false,
  }))
  return clocks.get(timeZone).format(date)
}

let clock
export function time(value) {
  if (!value) return '—'
  clock ??= new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })
  return clock.format(new Date(value))
}

const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/gu, char => entities[char])
}

// Missing samples must never be reported as complete after rounding.
export function coveragePercent(value, missing = 0) {
  if (value == null || !Number.isFinite(Number(value))) return '未知'
  const percent = Number(value)
  if ((percent < 100 || missing > 0) && percent >= 99.995) return '不足 100%'
  if (percent > 0 && percent < 0.005) return '不足 0.01%'
  return decimal(2, 0).format(percent) + '%'
}
