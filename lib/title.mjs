import {readFileSync,openSync,readSync,fstatSync,closeSync,readdirSync} from 'node:fs'
import {join,basename} from 'node:path'
import {homedir} from 'node:os'
import {Database} from 'bun:sqlite'
import {UUID} from './desktop.mjs'

function safeName(value,max) {
  if(typeof value!=='string')return ''
  const name=value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').replace(/\s+/g,' ').trim()
  if(!name || UUID.test(name) || /^(?:会话\s*)?[a-f\d]{8,}$/i.test(name) ||
     /\bMP-[a-f\d]{32}\b|\bsk-[\w-]{12,}|(?:password|api[_ -]?key|token|授权码|密码)\s*[:=：]\s*\S+/i.test(name))return ''
  const chars=[...name]
  return chars.length>max?chars.slice(0,max-1).join('')+'…':name
}

// Read only the Codex sidebar's title and the rollout's working directory.
// Never display threads.title because it can contain the full first prompt.
export function threadLabel(thread,cwd,home=process.env.CODEX_HOME||join(homedir(),'.codex')) {
  let name='',dir=cwd
  if(UUID.test(thread)) {
    let db
    try {
      const file=readdirSync(home).filter(n=>/^state_\d+\.sqlite$/.test(n))
        .sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))[0]
      if(file) {
        db=new Database(join(home,file),{readonly:true})
        db.exec('PRAGMA busy_timeout=80')
        const columns=new Set(db.query('PRAGMA table_info(threads)').all().map(c=>c.name))
        const titleColumn=columns.has('name')?'name':columns.has('title')?'title':null
        const cwdColumn=columns.has('cwd')?'cwd':null
        const row=db.query('SELECT '+(titleColumn||"''")+','+(cwdColumn||"''")+' FROM threads WHERE id=?').get(thread)
        name=safeName(row?.[titleColumn||''] ?? row?.name ?? row?.title,96)
        dir||=row?.cwd
      }
    }catch{}finally{db?.close()}
    if(!name) {
      let fd
      try {
        fd=openSync(join(home,'session_index.jsonl'),'r')
        const size=fstatSync(fd).size,bytes=Buffer.alloc(Math.min(size,2*1024*1024))
        const n=readSync(fd,bytes,0,bytes.length,size-bytes.length)
        for(const line of bytes.toString('utf8',0,n).split('\n').reverse()) {
          if(!line.includes(thread))continue
          try { const entry=JSON.parse(line);if(entry.id===thread){name=safeName(entry.thread_name,96);break} }catch{}
        }
      }catch{}finally{if(fd!==undefined)closeSync(fd)}
    }
  }
  const folder=safeName(basename(String(dir||'').replaceAll('\\','/')),64)||'Codex'
  return folder+' · '+(name||'未命名聊天')
}
