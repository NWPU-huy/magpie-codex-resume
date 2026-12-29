import {readFileSync,statSync} from 'node:fs'
import {join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {active} from './lib/runtime.mjs'
import {Queue} from './lib/queue.mjs'
import {Store} from './lib/store.mjs'
import {threadLabel,sessionChoices} from './lib/title.mjs'
import {UUID} from './lib/desktop.mjs'

const assets = new Map([['/',['dashboard.html','text/html']],['/app.js',['app.js','text/javascript']],['/style.css',['style.css','text/css']]])
const session=randomBytes(24).toString('hex')
function serve(port) {
  const authority='127.0.0.1:'+port
  const policy="default-src 'none'; script-src 'self' http://"+authority+"; style-src 'self' http://"+authority+"; connect-src 'self' http://"+authority+"; frame-ancestors http://wails.localhost wails: http://localhost:* http://127.0.0.1:*; form-action 'none'; base-uri 'none'"
  return Bun.serve({hostname:'127.0.0.1',port,maxRequestBodySize:100000,
    async fetch(req) {
      const queue=active.current
      if (!queue) return new Response(null,{status:503})
      const path=new URL(req.url).pathname
      const origin=req.headers.get('origin')
      const headers={'Cache-Control':'no-store','Content-Security-Policy':policy,'X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}
      if(req.headers.get('host')!==authority || (origin && origin!=='null' && origin!=='http://'+authority)) return new Response(null,{status:403})
      if (origin==='null') Object.assign(headers,{'Access-Control-Allow-Origin':'null','Access-Control-Allow-Headers':'Content-Type, X-Resume-UI','Access-Control-Allow-Methods':'GET, POST'})
      if (req.method==='OPTIONS') return new Response(null,{status:204,headers})
      if (req.method==='GET' && path==='/name') {
        const u=new URL(req.url),thread=u.searchParams.get('thread'),cwd=u.searchParams.get('cwd')
        if(req.headers.get('X-Resume-UI')!==session || !thread || !UUID.test(thread) || thread.length>64 || cwd.length>1024)
          return new Response(null,{status:403,headers})
        const name=threadLabel(thread,cwd)
        return Response.json({name},{headers:{...headers,'Content-Type':'application/json'}})
      }
      if (req.method==='GET' && assets.has(path)) {
        const [file,mime]=assets.get(path)
        const data=readFileSync(join(import.meta.dir,'page',file),'utf8').replace('__INSTANCE__',session)
        return new Response(data,{headers:{...headers,'Content-Type':mime+'; charset=utf-8'}})
      }
      // A sandboxed Magpie iframe has an opaque origin. Only the loaded UI
      // receives the random instance value, and every API call must present it.
      if (req.method!=='POST' || req.headers.get('X-Resume-UI')!==session || req.headers.get('content-type')!=='application/json') return new Response(null,{status:403,headers})
      try {
        const p=await req.json()
        switch(path) {
          case '/status': break
          case '/settings': queue.set(p.enabled,p.parallel,p.desktopResume); break
          case '/create': queue.newTask(p.cwd,p.text); break
          case '/sessions': {
            const list=sessionChoices(p.query)
            for(const item of list.items)item.tracking=queue.tracking(item.thread)
            return Response.json(list,{headers})
          }
          case '/preview': {
            const state=queue.preview(p.thread)
            return Response.json({...state,name:threadLabel(p.thread.toLowerCase())},{headers})
          }
          case '/attach': queue.attach(p.thread,null,p.turn); break
          case '/cancel': await queue.cancel(p.id); break
          case '/refresh': queue.nextPoll=0; break
          case '/clear': queue.clear(); break
          default: return new Response(null,{status:404,headers})
        }
        return Response.json(queue.view(),{headers})
      } catch (e) {
        const error=/[\u4e00-\u9fff]/.test(e.message) && !e.code ? e.message : '无法完成操作，请检查输入和本地服务'
        return Response.json({error},{status:400,headers})
      }
    }
  })
}

let timer,server
export default {id:'magpie-codex-resume', async server(input,options={}) {
  if (timer) return {}
  const dir=input.directory
  const port=Number(options.port || 3497)
  if (!Number.isInteger(port) || port<1024 || port>65535) throw new Error('续跑面板端口无效')
  // Magpie can start temporary hosts for CLI commands. Only the actual gateway
  // host may own the queue. Retrying allows a retiring host to release its port.
  const start=()=>{
    if(server) return
    let gateway
    try { gateway=JSON.parse(readFileSync(join(dir,'gateway.json'),'utf8')) } catch {return}
    if (Number(gateway.pid)!==process.ppid) return
    const gp=Number(gateway.addr?.split(':').at(-1))
    if (!gp || gp===port) return
    let db
    try {
      db=new Store(join(dir,'codex-resume'))
      // Bind before recovery so a second host cannot change the owner's jobs.
      server=serve(port)
      // Check the switch file's timestamp only, never read login secrets.
      const accountRevision=()=>{
        try{return statSync(join(dir,'logins.json')).mtimeMs}catch{return null}
      }
      const queue=active.current=new Queue(db,gp,{usage:join(dir,'usage.jsonl'),accountRevision})
      globalThis[Symbol.for('magpie.codex.resume.v1')]=queue
      clearInterval(timer)
      const poll=()=>queue.tick().catch(()=>{queue.issue='本机队列检查失败，稍后重试'})
      timer=setInterval(poll,3000)
      void poll()
    } catch (e) {
      server?.stop(true); server=null; db?.close()
      if (e.code!=='EADDRINUSE') console.error('[codex-resume] 无法启动本地服务',e.code || e.name)
    }
  }
  timer=setInterval(start,4000)
  start()
  return {}
}}
