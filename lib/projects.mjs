import {realpathSync,statSync} from 'node:fs'
import {isAbsolute,normalize} from 'node:path'
import {UUID} from './desktop.mjs'

function canonical(path) {
  if(typeof path!=='string' || !isAbsolute(path) || /^[/\\]{2}(?!\?\\[a-z]:\\)/i.test(path))return
  try {
    if(!statSync(path).isDirectory())return
    const full=normalize(realpathSync.native(path)).replace(/^\\\\\?\\/,'')
    return process.platform==='win32'?full.toLowerCase():full
  }catch{}
}
function choices(p) {
  if(!UUID.test(p?.id) || !Array.isArray(p.roots) || typeof p.name!=='string')return []
  const name=p.name.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g,' ').trim().slice(0,80)
  if(!name)return []
  const out=[]
  for(const {path} of p.roots){
    const root=canonical(path)
    if(root && !out.some(x=>x.root===root))out.push({id:p.id,name,cwd:path,root})
  }
  return out
}

export async function availableProjects(rpc){
  const rows=[],seen=new Set()
  let cursor
  do{
    const page=await rpc.call('project/list',{limit:100,...(cursor?{cursor}:{})})
    for(const project of page.data)for(const row of choices(project)){
      const key=JSON.stringify([row.id,row.root])
      if(!seen.has(key)){rows.push(row);seen.add(key)}
    }
    if(cursor && cursor===page.nextCursor)break
    cursor=page.nextCursor
  }while(cursor && rows.length<200)
  return rows.slice(0,200)
}

// Re-read the original project by its app-server ID immediately before
// thread/start. No mail-supplied directory is accepted.
export async function checkProject(rpc,job){
  const target=job.project
  const result=await rpc.call('project/read',{projectId:target.id})
  if(!choices(result.project).some(p=>p.id===target.id && p.name===target.name &&
      p.root===target.root && p.cwd===job.cwd))throw Error('原会话所属项目已变化，请重新查询项目')
}
export function matchesProject(thread,project){
  return thread.projectId===project.id && canonical(thread.cwd)===project.root
}
