import { createHash } from 'node:crypto'
const FIVE = /^(?:5\s*(?:h|hrs?|hours?|小时|小時)|300\s*(?:m|min(?:ute)?s?))$/i
const WEEK = /^(?:7\s*(?:d|days?|天)|1\s*(?:w|week|周)|week(?:ly)?|每周)$/i
const pct = n => Number.isFinite(n) && n >= 0 && n <= 100
function windowInfo(w) {
  if (!w || (!pct(w.remaining) && !pct(w.used))) return null
  const left = pct(w.remaining) ? w.remaining : 100 - w.used
  if (pct(w.used) && (w.used === 100) !== (left === 0)) return null
  return {left, reset: Date.parse(w.resetsAt) || null}
}

// Opaque local correlation only. Account selection always belongs to Magpie.
export function summarize(payload, now = Date.now()) {
  const source = Array.isArray(payload) ? payload : payload?.data
  const cards = (Array.isArray(source) ? source : []).filter(c => c?.provider === 'codex' &&
    c.disabled !== true && c.enabled !== false && (!c.kind || c.kind === 'subscription'))
  const accounts = cards.map(c => {
    const windows = Array.isArray(c.windows) ? c.windows : []
    const five = windowInfo(windows.find(w => FIVE.test(w.name?.trim())))
    const w = windows.find(w => WEEK.test(w.name?.trim()))
    const week = windowInfo(w)
    const read = Date.parse(c.readAt) || 0
    const key = c.pin || c.user
    const id = key ? createHash('sha256').update(key).digest('hex').slice(0,24) : null
    const valid = !c.error && !c.signedOut && !c.needsLogin && !c.blocked && !c.suspended &&
      !/banned|suspended|disabled|signed.out|blocked|revoked/i.test(c.status || '') &&
      !!five && (!w || !!week) && now - read >= -60000 && now - read < 180000
    const ready = valid && five.left > 0 && (!five.reset || five.reset>now) && (!week || week.left > 0)
    return {id, five, week, read, valid, ready}
  })
  const ready = accounts.filter(c => c.ready).length
  const empty = accounts.filter(c => c.valid && c.five.left === 0).length
  return {ready, empty, accounts, at: now}
}

export function overload(error) {
  return ['serverOverloaded','server_overloaded'].includes(error?.codexErrorInfo ?? error?.codex_error_info)
}

export function quotaError(error) {
  const code = error?.codexErrorInfo ?? error?.codex_error_info ?? error?.code
  if (typeof code === 'string') {
    if (/^(usageLimitExceeded|usage_limit_exceeded|usage_limit_reached)$/i.test(code)) return 'usage'
    if (!/^(other|rateLimitExceeded|rate_limit_exceeded|internalServerError|internal_server_error|http_connection_failed|response_too_many_failed_attempts)$/i.test(code)) return null
  }
  const message = typeof error === 'string' ? error : error?.message || ''
  if (/billing|spend.limit|credits?|context.window|budget|overload|at capacity|per.minute|余额|上下文|费用|繁忙|unauthorized|suspended|deactivated|forbidden/i.test(message)) return null
  if (/usage[_ ]limit(?: has been)?[_ ](?:reached|exceeded)|hit your usage limit|quota (?:exceeded|exhausted)|out of quota|(?:用量|额度|限额).{0,10}(?:达到|用尽|耗尽|已满|上限)|达到.{0,4}(?:用量|限额)/i.test(message)) return 'usage'
  if (/^rate_?limit_?exceeded$/i.test(code) || /\b429\b/.test(message) ||
    (code && typeof code === 'object' && Object.values(code).some(x => x?.httpStatusCode === 429 || x?.http_status_code === 429))) return 'rate'
  return null
}

// A failed pooled request always wins over a positive cached balance. Keep the
// original barrier through polling and restarts. Never send a per-account probe.
export function plan(q, failedAt, kind) {
  const usable = q.accounts.filter(a => a.valid && a.id && a.five.reset > failedAt)
  const exhausted = usable.filter(a => !a.five.left)
  const candidates = exhausted.length ? exhausted : kind === 'usage' ? usable : []
  return candidates.flatMap(a => {
    if (a.week?.left === 0 && !a.week.reset) return []
    const reset = Math.max(a.five.reset, a.week?.left === 0 ? a.week.reset : 0)
    return [{id:a.id, reset}]
  })
}

export function released(job,q,now) {
  return job.barriers?.some(b => now >= b.reset + 15000 && q.accounts.some(a =>
    a.id === b.id && a.ready && a.read >= b.reset && a.five.reset !== b.reset &&
    (!a.five.reset || a.five.reset > now)))
}

export async function getQuota(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/v1/magpie/quotas', {
    redirect: 'error', signal: AbortSignal.timeout(20000), cache: 'no-store',
    headers: process.env.MAGPIE_LOCAL_KEY ? { Authorization: 'Bearer ' + process.env.MAGPIE_LOCAL_KEY } : {}
  })
  if (!response.ok) throw new Error('本机额度查询失败，HTTP ' + response.status)
  return summarize(await response.json())
}
