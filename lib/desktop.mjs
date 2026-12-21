import {join,basename,relative,isAbsolute} from 'node:path'
import {existsSync, readdirSync, readFileSync, openSync, readSync, closeSync, fstatSync,realpathSync} from 'node:fs'
import {homedir} from 'node:os'
import {Database} from 'bun:sqlite'
import {quotaError,overload} from './quota.mjs'

export const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i
export const home = process.env.CODEX_HOME || join(homedir(), '.codex')
// Windows rejects even a one-byte read across a live writer's range lock.
// This is only a hint. Never create, modify or take the lock ourselves.
// Released writers remove their per-thread file. Only trust a missing file
// if this Codex home actually contains the writer coordination marker.
export function writerFree(id,dir=process.env.CODEX_HOME || home) {
  if(process.platform!=='win32' || !UUID.test(id))return null
  const locks=join(dir,'thread-writer-locks')
  let fd
  try {
    fd=openSync(join(locks,id+'.lock'),'r')
    if(fstatSync(fd).size===0 && readSync(fd,Buffer.alloc(1),0,1,0)===0)return true
    return null
  }catch(e){
    if(e.code==='EBUSY')return false
    if(e.code==='ENOENT' && existsSync(join(locks,'.coordination.lock')))return true
    return null
  }
  finally{if(fd!==undefined)closeSync(fd)}
}
export function routed(port, dir=home) {
  try {
    const c = Bun.TOML.parse(readFileSync(join(dir,'config.toml'),'utf8').replace(/^\uFEFF/,''))
    const provider = c.model_provider || 'openai'
    const base = provider === 'openai' ? c.openai_base_url : c.model_providers?.[provider]?.base_url
    const url = new URL(base)
    if (['127.0.0.1','localhost','[::1]'].includes(url.hostname) &&
      ['http:','https:'].includes(url.protocol) && Number(url.port) === port) return provider
  } catch {}
  return null
}

// A UUIDv7 gives the rollout's creation date. Allow UTC/local dates on both
// sides of midnight. Archived conversations are intentionally not searched.
export function locate(id,dir=home) {
  if (!UUID.test(id)) return null
  let db
  try {
    const file=readdirSync(dir).filter(n=>/^state_\d+\.sqlite$/.test(n)).sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
    if(file){
      db=new Database(join(dir,file),{readonly:true})
      db.exec('PRAGMA busy_timeout=80')
      const cols=new Set(db.query('PRAGMA table_info(threads)').all().map(x=>x.name))
      if(cols.has('rollout_path')){
        const row=db.query('SELECT rollout_path'+(cols.has('archived')?', archived':'')+' FROM threads WHERE id=?').get(id)
        if(row){
          if(row.archived || !row.rollout_path)return null
          const plain=p=>process.platform==='win32' && p.startsWith('\\\\?\\')?p.slice(4):p
          let root,path
          try {root=plain(realpathSync.native(join(dir,'sessions')));path=plain(realpathSync.native(row.rollout_path))}catch{return null}
          const rel=relative(root,path)
          if(!rel || rel==='..' || rel.startsWith('..'+(process.platform==='win32'?'\\':'/')) || isAbsolute(rel))return null
          if(!new RegExp('-'+id+'(?:_[\\da-f-]{36})?\\.jsonl$','i').test(basename(path)))return null
          return path
        }
      }
    }
  }catch(e){
    // Avoid following stale history when Codex temporarily locks its index.
    if(e?.code!=='ENOENT')throw e
  }finally{db?.close()}
  const t = parseInt(id.replaceAll('-','').slice(0,12),16)
  for (const shift of [0,1,-1]) {
    const date = new Date(t + shift * 86400000)
    const folder = join(dir,'sessions',...date.toISOString().slice(0,10).split('-'))
    if (!existsSync(folder)) continue
    const file = readdirSync(folder).find(f => f.toLowerCase().endsWith('-'+id.toLowerCase()+'.jsonl'))
    if (file) return join(folder,file)
  }
  return null
}

// Never infer a failure from assistant text, a stopped turn or the HTTP
// status of an individual upstream attempt. Discard all conversation text.
function consume(s, line, onPrevious) {
  if (!line.includes('"session_meta"') && !line.includes('"turn_context"') && !line.includes('"event_msg"')) return
  const {type, payload:x, timestamp} = JSON.parse(line)
  if (type === 'session_meta') {
    s.id = x.id
    s.provider = x.model_provider
    s.cwd = x.cwd
    s.main = ['vscode','cli','exec','appServer'].includes(x.source) && !x.parent_thread_id && !x.attached_to_thread_id
  } else if (type === 'turn_context' && x.turn_id === s.turn) {
    s.model = x.model
    s.readOnly = x.sandbox_policy?.type === 'read-only'
  } else if (type === 'event_msg') {
    if (x.type === 'task_started' || x.type === 'turn_started') {
      if(s.turn && x.turn_id!==s.turn && s.userClientId)onPrevious?.(s)
      s.turn = x.turn_id
      s.status = 'active'
      s.started = Date.parse(timestamp)
      s.kind = null
      s.overloaded = false
      s.finished = null
      s.userClientId = null
      s.inputIds = []
      s.progress = false
      s.model = null
      s.readOnly = true
    } else if (x.type==='item_completed' && x.turn_id===s.turn && x.item?.type==='UserMessage' &&
        UUID.test(x.item.client_id)) {
      // Link an externally queued input to its actual turn, never its body.
      s.userClientId??=x.item.client_id
      s.inputIds??=[]
      s.inputIds.push(x.item.client_id)
    } else if (x.type==='item_completed' && x.turn_id===s.turn && x.item?.status==='completed' &&
        ['CommandExecution','FileChange','McpToolCall'].includes(x.item.type)) {
      s.progress=true
    } else if (x.type === 'turn_aborted' || x.type === 'task_aborted') {
      s.status = 'stopped'
      s.kind = null
    } else if (x.type === 'task_complete' || x.type === 'turn_complete') {
      s.status = x.error ? 'failed' : 'done'
      s.kind = x.turn_id && x.turn_id === s.turn ? quotaError(x.error) : null
      s.overloaded = x.turn_id === s.turn && overload(x.error)
      s.finished = Date.parse(timestamp)
    }
  }
}

export function snapshot(file, prior, onPrevious) {
  const fd = openSync(file, 'r')
  try {
    const size = fstatSync(fd).size
    const s = prior && prior.file===file && prior.offset <= size ? {...prior} : {offset:0,file}
    const buf = Buffer.allocUnsafe(Math.min(128*1024, size-s.offset))
    let pos=s.offset, rest=Buffer.alloc(0)
    while (pos < size) {
      const n = readSync(fd,buf,0,Math.min(buf.length,size-pos),pos)
      if (!n) break
      pos += n
      const data = rest.length ? Buffer.concat([rest,buf.subarray(0,n)]) : buf.subarray(0,n)
      let start=0, end
      while ((end=data.indexOf(10,start)) >= 0) {
        if (end>start) consume(s, data.toString('utf8',start,end),onPrevious)
        start=end+1
      }
      rest=Buffer.from(data.subarray(start))
      s.offset=pos-rest.length
    }
    s.partial=s.offset!==size
    return s
  } finally { closeSync(fd) }
}

export function canResume(s,job) {
  return !!s && !s.partial && s.main && s.id===job.thread && s.turn===job.turn &&
    s.status==='failed' && (!!s.kind || (job.kind==='mixed' && s.overloaded)) && s.provider===job.provider && s.cwd===job.cwd
}

// A mixed route may report overload instead of the quota error. Check only
// the final route of this exact turn. Do not retain any account or log data.
export function lastRouteLimited(file, thread, started, finished) {
  if (!file || !UUID.test(thread) || !started || !finished) return false
  let fd
  try {
    fd=openSync(file,'r')
    const size=fstatSync(fd).size
    const buf=Buffer.alloc(Math.min(size,2*1024*1024))
    readSync(fd,buf,0,buf.length,size-buf.length)
    let route, limited=false, end=0
    for (const line of buf.toString('utf8').split('\n').reverse()) {
      if (!line.includes(thread)) continue
      const id=line.match(/"route_id"\s*:\s*"?(\d+)/)?.[1]
      const r=JSON.parse(line)
      if (r.agent!=='codex' || r.session!==thread || r.subagent) continue
      const t=Date.parse(r.t)
      if (t>finished+1000) continue
      if (!id || !(t>=started-1000)) break
      if (route && route!==id) break
      route=id
      if (![429,529,503,502,500].includes(r.status)) return false
      end=Math.max(end,t+(Number(r.ms)||0))
      if (r.provider==='codex' && r.status===429 && r.err_type==='usage_limit_reached') limited=true
    }
    return limited && Math.abs(end-finished)<15000
  } catch { return false }
  finally { if (fd!==undefined) closeSync(fd) }
}
