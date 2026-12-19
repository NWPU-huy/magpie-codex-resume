import {openSync,readSync,fstatSync,closeSync,readdirSync} from 'node:fs'
import {join,basename} from 'node:path'
import {homedir} from 'node:os'
import {Database} from 'bun:sqlite'
import {UUID,home as codexHome} from './desktop.mjs'

function safeName(value,max) {
  if(typeof value!=='string')return ''
  const name=value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim()
  if(!name || UUID.test(name) || /^(?:会话\s*)?[a-f\d]{8,}$/i.test(name) ||
     /\bMP-[a-f\d]{32}\b|\bsk-[\w-]{12,}|(?:password|api[_ -]?key|token|授权码|密码)\s*[:=：]\s*\S+/i.test(name))return ''
  const chars=[...name]
  return chars.length>max?chars.slice(0,max-1).join('')+'…':name
}

function sidebarNames(home) {
  const names=new Map()
  let fd
  try {
    fd=openSync(join(home,'session_index.jsonl'),'r')
    const size=fstatSync(fd).size,bytes=Buffer.alloc(Math.min(size,2*1024*1024))
    const n=readSync(fd,bytes,0,bytes.length,size-bytes.length)
    for(const line of bytes.toString('utf8',0,n).split('\n')){
      try {
        const entry=JSON.parse(line)
        if(UUID.test(entry.id))names.set(entry.id,safeName(entry.thread_name,96))
      }catch{}
    }
  }catch{}finally{if(fd!==undefined)closeSync(fd)}
  return names
}

function indexFile(home) {
  return readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n))
    .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
}
const folderName=cwd=>safeName(basename(String(cwd||'').replaceAll('\\','/')),64)||'Codex'

// Only load sidebar metadata here. A single rollout can be hundreds of MB;
// check the selected conversation, never scan every conversation on a search.
export function sessionChoices(query='',home=codexHome) {
  if(typeof query!=='string' || query.length>256)throw Error('搜索内容过长')
  const file=indexFile(home)
  if(!file)throw Error('找不到本机会话索引，可粘贴完整会话 ID')
  const db=new Database(join(home,file),{readonly:true})
  try {
    db.exec('PRAGMA busy_timeout=80')
    const cols=new Set(db.query('PRAGMA table_info(threads)').all().map(c=>c.name))
    const fields=['id',cols.has('name')?'name':"'' AS name",cols.has('cwd')?'cwd':"'' AS cwd"]
    const updated=cols.has('updated_at_ms')?'updated_at_ms':cols.has('updated_at')?'updated_at*1000':'0'
    const where=['id IS NOT NULL']
    if(cols.has('archived'))where.push('archived=0')
    if(cols.has('source'))where.push("source IN ('vscode','cli','exec','appServer')")
    if(cols.has('rollout_path'))where.push("rollout_path IS NOT NULL AND rollout_path<>''")
    for(const key of ['parent_thread_id','attached_thread_parent_id','attached_to_thread_id']){
      if(cols.has(key))where.push(key+' IS NULL')
    }
    const rows=db.query('SELECT '+fields.join(',')+', '+updated+' AS updated FROM threads WHERE '+where.join(' AND ')+' ORDER BY updated DESC, id DESC').all()
    const needle=query.trim().toLowerCase(),items=[]
    let fallback
    for(const row of rows){
      if(!UUID.test(row.id))continue
      const name=safeName(row.name,96) || (fallback??=sidebarNames(home)).get(row.id) || '未命名聊天'
      const folder=folderName(row.cwd)
      if(needle && !(folder+' · '+name+' '+row.id).toLowerCase().includes(needle))continue
      if(items.length===30)return {items,more:true}
      items.push({thread:row.id,name,folder,updated:row.updated})
    }
    return {items,more:false}
  }finally{db.close()}
}

// Read only the Codex sidebar's title and the rollout's working directory.
// Never display threads.title because it can contain the full first prompt.
export function threadLabel(thread,cwd,home=process.env.CODEX_HOME||join(homedir(),'.codex')) {
  let name='',dir=cwd
  if(UUID.test(thread)) {
    let db
    try {
      const file=indexFile(home)
      if(file) {
        db=new Database(join(home,file),{readonly:true})
        db.exec('PRAGMA busy_timeout=80')
        const columns=new Set(db.query('PRAGMA table_info(threads)').all().map(c=>c.name))
        const titleColumn=columns.has('name')?'name':null
        const cwdColumn=columns.has('cwd')?'cwd':null
        const row=db.query('SELECT '+(titleColumn||"''")+','+(cwdColumn||"''")+' FROM threads WHERE id=?').get(thread)
        name=safeName(row?.[titleColumn||''] ?? row?.name ?? row?.title,96)
        dir||=row?.cwd
      }
    }catch{}finally{db?.close()}
    if(!name)name=sidebarNames(home).get(thread)
  }
  return folderName(dir)+' · '+(name||'未命名聊天')
}
