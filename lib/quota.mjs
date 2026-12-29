import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import { createHash } from 'node:crypto'
const FIVE = /^(?:5\s*(?:h|hrs?|hours?|小时|小時)|300\s*(?:m|min(?:ute)?s?))$/i
const WEEK = /^(?:7\s*(?:d|days?|天)|1\s*(?:w|week|周)|week(?:ly)?|每周)$/i
const pct = n => Number.isFinite(n) && n >= 0 && n <= 100
const accountKey = value => typeof value==='string' && value.trim()
  ? createHash('sha256').update(value.trim()).digest('hex').slice(0,24) : null
const timestamp = value => {
  const n=typeof value==='string' && /^\d{10,13}$/.test(value)?Number(value):value
  if(Number.isFinite(n))return n>=1e12?n:n>=1e9?n*1000:null
  return typeof n==='string'?Date.parse(n)||null:null
}

function windowInfo(w) {
  if (!w || (!pct(w.remaining) && !pct(w.used))) return null
  const left = pct(w.remaining) ? w.remaining : 100 - w.used
  if (pct(w.used) && (w.used === 100) !== (left === 0)) return null
  return {left, reset: timestamp(w.resetsAt)}
}

// Opaque local correlation only. Account selection always belongs to Magpie.
export function summarize(payload, now = Date.now()) {
  const source = Array.isArray(payload) ? payload : payload?.data
  const cards = (Array.isArray(source) ? source : []).filter(c => (c?.agent==='codex' ? c.on===true : c?.provider==='codex' && c.on!==false) &&
    c.disabled !== true && c.enabled !== false && (!c.kind || c.kind === 'subscription'))
  const accounts = cards.map(c => {
    const windows = Array.isArray(c.windows) ? c.windows : []
    const five = windowInfo(windows.find(w => FIVE.test(w.name?.trim())))
    const w = windows.find(w => WEEK.test(w.name?.trim()))
    const week = windowInfo(w)
    const read = timestamp(c.readAt) || 0
    const id=accountKey(c.pin) || accountKey(c.user)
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

// The current enabled set owns the schedule. Preserve an elapsed deadline
// only for the same account: a fresh window has a new future reset time.
export const GRACE=2000
export function plan(q,failedAt,kind,previous=[]) {
  const accounts=q.accounts.filter(a=>a.id)
  if(kind!=='usage' && !previous.length && !accounts.some(a=>a.valid && a.five?.left===0))return []
  return accounts.flatMap(a=>{
    const prior=previous.find(b=>b.id===a.id)
    if(!a.valid || !a.five.reset || (a.week?.left===0 && !a.week.reset))return prior?[prior]:[]
    if(prior && prior.reset>failedAt && q.at>=prior.reset && a.ready &&
       a.five.reset>prior.reset && a.read>=prior.reset)return [prior]
    // A stale sample at the boundary is not evidence for a new deadline.
    if(prior && a.read<prior.reset && q.at>=prior.reset)return [prior]
    const reset=Math.max(a.five.reset,a.week?.left===0?a.week.reset:0)
    return reset>failedAt?[{id:a.id,reset}]:[]
  })
}

export function deadline(job) {
  return job.barriers?.length?Math.min(...job.barriers.map(b=>b.reset)):0
}

export function released(job,q,now) {
  return !!(q && now-q.at<=100000 && job.barriers?.some(b=>
    now>=b.reset+GRACE && q.at>=b.reset && q.accounts.some(a=>a.id===b.id &&
      a.ready && a.read>=b.reset && a.read<=now && now-a.read<180000 && a.five.reset>now)))
}

// The quota HTTP endpoint includes disabled subscriptions without an enabled
// flag. The account CLI returns the switch (on) separately from the single
// active login. Never infer enabled status from balance or account ordering.
const run=promisify(execFile)
export async function getQuota() {
  const command=Bun.which(process.platform==='win32'?'magpie.com':'magpie')
  if(!command)throw Error('未找到 Magpie 账号命令')
  const {stdout}=await run(command,['accounts','codex','--json'],{
    windowsHide:true,timeout:20000,maxBuffer:2*1024*1024,encoding:'utf8'
  })
  const rows=JSON.parse(stdout.replace(/^\uFEFF/,''))
  if(!Array.isArray(rows) || rows.some(c=>c?.agent!=='codex' || typeof c.on!=='boolean'))
    throw Error('无法核实 Magpie 账号开关')
  return summarize(rows)
}
