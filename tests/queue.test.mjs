import {test,expect,afterEach} from 'bun:test'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {mkdtempSync,mkdirSync,rmSync,writeFileSync,appendFileSync,realpathSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {Store} from '../lib/store.mjs'
import {Queue} from '../lib/queue.mjs'
import {availableProjects} from '../lib/projects.mjs'
import {rpcError} from '../lib/codex.mjs'
import {catalog,modelId} from '../lib/models.mjs'
import {quotaError,summarize,plan,released,GRACE} from '../lib/quota.mjs'
import {snapshot,routed,lastRouteLimited,locate} from '../lib/desktop.mjs'
import {onRequest} from '../observe.hooks.mjs'
import {active} from '../lib/runtime.mjs'
import {Database} from 'bun:sqlite'
import {threadLabel,sessionChoices} from '../lib/title.mjs'

const BASE=Date.parse('2026-01-02T01:00:00Z'), H=3600000
const iso=t=>new Date(t).toISOString()
const err={codexErrorInfo:'usageLimitExceeded',message:'The usage limit has been reached'}
function card(user,left,reset,at=BASE,week=80){
  return {user,readAt:iso(at),provider:'codex',windows:[{name:'5 hours',remaining:left,resetsAt:iso(reset)},
    {name:'7 days',remaining:week,resetsAt:iso(BASE+80*H)}]}
}
const dirs=[],stores=[]
function dir(){ const d=mkdtempSync(join(tmpdir(),'magpie-queue-test-'));dirs.push(d);return d }
afterEach(()=>{active.current=null;delete globalThis[Symbol.for('magpie.codex.mail.v1')];for(const s of stores.splice(0))s.close();for(const d of dirs.splice(0))rmSync(d,{recursive:true,force:true})})
function fixture() {
  const path=dir(), store=new Store(path), sent=[], threads=new Map(), events=new Map()
  stores.push(store)
  const f={store,path,sent,threads,calls:[],native:[],adds:0,now:BASE,cards:[card('locked',20,BASE+2*H),card('pool',0,BASE+H)]}
  const api={now:()=>f.now,locate:id=>id,snapshot:id=>threads.get(id),writerFree:()=>!!f.free,provider:()=> 'openai',file:()=> 'codex',
    quota:async()=>summarize(f.cards,f.now),rpc:(file,event)=>({init:async()=>{},close:()=>{},call:async(method,p)=>{
      f.calls.push(method)
      const s=threads.get(p.threadId)
      if(method==='thread/turns/list')return {data:[{id:s.turn,status:s.status==='done'?'completed':s.status==='active'?'inProgress':s.status,error:err}]}
      if(method==='thread/resume' && f.busy)throw rpcError(method,{code:-32600,message:'thread '+p.threadId+' already has an active writer'})
      if(method==='thread/queue/list' && f.noQueue)throw Error('unsupported')
      if(method==='thread/queue/list')return {data:[...f.native]}
      if(method==='thread/queue/add'){
        const item={id:randomUUID(),clientUserMessageId:p.clientUserMessageId,input:p.input}
        f.native.push(item);f.adds++
        if(f.lostAck)throw Error('lost acknowledgement')
        return {queuedSubmission:item}
      }
      if(method==='thread/queue/delete'){
        if(f.onDelete)return f.onDelete(p)
        const index=f.native.findIndex(x=>x.id===p.queuedSubmissionId)
        if(index<0)return {deleted:false}
        f.native.splice(index,1)
        return {deleted:true}
      }
      if(method==='thread/resume')return {thread:{id:p.threadId},modelProvider:'openai',model:s.model}
      if(method==='thread/start')return {thread:{id:randomUUID()},modelProvider:'openai'}
      if(method==='turn/start') {
        sent.push(p)
        const turn={id:randomUUID()}
        events.set(p.threadId,{event,turn});event('turn/started',{threadId:p.threadId,turn})
        return {turn}
      }
      if(method==='turn/interrupt')return f.finish(p.threadId,'interrupted')
      throw Error(method)
    }})}
  f.finish=(threadId,status='completed')=>{
    const {event,turn}=events.get(threadId)
    const s=threads.get(threadId)
    if(s) Object.assign(s,{status,turn:turn.id,kind:'usage',finished:f.now})
    event('turn/completed',{threadId,turn:{...turn,status,error:status==='failed'?err:null}})
  }
  f.setup=()=>f.q=new Queue(store,3425,api);f.setup()
  f.add=(state='failed')=>{
    const id=randomUUID()
    threads.set(id,{id,main:true,cwd:path,turn:randomUUID(),status:state,provider:'openai',kind:state==='failed'?'usage':null,finished:f.now,started:f.now-1000,model:'my-pool/model'})
    f.q.attach(id);return id
  }
  f.tick=async()=>{await f.q.tick();await Bun.sleep(1)}
  f.refresh=()=>{f.now+=H+20000; f.cards=[card('locked',20,f.now+2*H,f.now),card('pool',100,f.now+5*H,f.now)]; f.q.nextPoll=0}
  return f
}

test('only real project roots can be selected, with pagination and duplicate filtering',async()=>{
  const path=dir(),p={id:randomUUID(),name:'同名',roots:[{path},{path},{path:join(path,'gone')}]}
  const second={...p,id:randomUUID()}
  const result=await availableProjects({call:async(method,{cursor})=>cursor?{data:[p,second]}:{data:[p],nextCursor:'next'}})
  expect(result.map(x=>x.id)).toEqual([p.id,second.id])
  expect(result[0].cwd).toBe(path)
})
test('mail-created chats bind the project, check identity again, and never run in a changed project',async()=>{
  for(const mode of ['ok','changed','device','wrong project','expired']){
    const f=fixture(),id=randomUUID()
    const project={id,name:'示例',roots:[{path:f.path}]}
    const [row]=await availableProjects({call:async()=>({data:[project]})})
    const bridge=globalThis[Symbol.for('magpie.codex.mail.v1')]={s:{},user:{},projectAllowed:()=>true}
    const start=f.q.api.rpc
    f.q.api.rpc=(...args)=>{
      const rpc=start(...args),call=rpc.call
      rpc.call=async (method,p)=>{
        if(method==='project/read')return {project}
        if(method==='thread/start'){
          expect(p.projectId).toBe(id)
          expect(p.cwd).toBe(f.path)
          const r=await call(method,p)
          Object.assign(r.thread,{cwd:f.path,projectId:mode==='wrong project'?randomUUID():id})
          return r
        }
        if(method==='thread/name/set'){expect(p.name).toBe('任务');return {}}
        return call(method,p)
      }
      return rpc
    }
    const submit=()=>f.q.projectTask(row,'任务','do work','receipt','scope',f.now+H,'PC')
    expect(submit()).toBe(submit())
    if(mode==='changed')project.name='new'
    if(mode==='expired')f.now+=H
    if(mode==='device')bridge.projectAllowed=()=>false
    await f.tick();await f.tick()
    expect(f.q.s.jobs).toHaveLength(1)
    expect(f.sent.length).toBe(mode==='ok'?1:0)
    if(mode==='ok'){
      expect(f.sent[0].input[0].text).toBe('do work')
      f.finish(f.q.s.jobs[0].thread)
      expect(f.q.mailStatus('receipt').state).toBe('done')
    }
  }
})
test('pending email instructions expire on settings changes, repeat receipts do not enqueue twice',async()=>{
  const f=fixture(),thread=randomUUID(),turn=randomUUID()
  const key=Symbol.for('magpie.codex.mail.v1')
  const bridge=globalThis[key]={s:{replyScope:'one'},repliesOn:()=>true}
  try {
    f.threads.set(thread,{id:thread,main:true,cwd:f.path,turn,status:'done',provider:'openai'})
    const reply=()=>f.q.mailFollowup(thread,turn,'next','receipt','one',f.now+H)
    expect(reply()).toBe('queued')
    expect(reply()).toBe('queued')
    expect(f.q.s.jobs).toHaveLength(1)
    bridge.s.replyScope='two'
    await f.tick()
    expect(f.q.s.jobs[0].state).toBe('skipped')
    expect(f.q.s.jobs[0].text).toBeUndefined()
    expect(f.sent).toHaveLength(0)
  }finally{delete globalThis[key]}
})

test('catalog selects explicit gateway routes only, never credentials, auto routes or arbitrary endpoints',()=>{
  const data=['a/b','a/b','z/m:2','not-qualified','auto/m','a/..','http://site','p/sk-abc','x/y\nq'].map(id=>({id}))
  data.push({id:'p/none',tool_call:false},{id:'p/off',disabled:true},{id:'p/image',type:'image'})
  expect(catalog({data})).toEqual(['a/b','z/m:2'])
  expect(modelId('../fake')).toBeFalse()
})
test('explicit model waits for the writer, verifies the gateway again and never falls through to desktop input',async()=>{
  globalThis[Symbol.for('magpie.codex.mail.v1')]={s:{replyScope:'test'},repliesOn:()=>true,desktopOn:()=>true}
  for(const mode of ['ok','removed','wrong','offline','changed','codex']){
    const f=fixture(),thread=randomUUID(),turn=randomUUID()
    const model=mode==='codex'?'codex/new':'other/new'
    f.cards=[];f.busy=true
    f.threads.set(thread,{id:thread,main:true,cwd:f.path,turn,status:'done',provider:'openai',model:'old/model'})
    f.q.api.models=async()=>[model]
    const submit=()=>f.q.mailFollowup(thread,turn,'next','receipt','test',BASE+H,undefined,model)
    expect(submit()).toBe('queued')
    await f.tick()
    expect(f.adds+f.sent.length).toBe(0)
    if(mode==='codex'){expect(f.calls).toHaveLength(0);continue}
    expect(f.q.mailStatus('receipt',thread,turn).state).toBe('busy')
    f.setup();f.busy=false;f.now+=31000
    f.q.api.models=async()=>{if(mode==='offline')throw Error('offline');return mode==='removed'?[]:[model]}
    const rpc=f.q.api.rpc
    f.q.api.rpc=(...args)=>{
      const r=rpc(...args),call=r.call
      r.call=async (method,p)=>{
        if(method==='thread/resume'){
          expect(p.model).toBe(model)
          expect(p.modelProvider).toBeUndefined()
          return {thread:{id:thread},modelProvider:'openai',model:mode==='wrong'?'old/model':model}
        }
        return call(method,p)
      }
      return r
    }
    if(mode==='changed')f.threads.get(thread).turn=randomUUID()
    await f.tick();await f.tick()
    expect(f.adds).toBe(0)
    expect(f.sent.length).toBe(mode==='ok'?1:0)
    if(mode==='ok'){
      expect(f.sent[0].model).toBe(model)
      expect(f.sent[0].input[0].text).toBe('next')
      f.finish(thread,'failed')
      expect(f.q.s.jobs[0].state).toBe('review')
    }else expect(f.q.s.jobs[0].state).toBe(mode==='changed'?'skipped':mode==='offline'?'queued':'review')
  }
})
test('writer lock defers email reply and survives restart, new turns and expiry prevent replay',async()=>{
  const key=Symbol.for('magpie.codex.mail.v1')
  globalThis[key]={s:{replyScope:'test'},repliesOn:()=>true}
  try{
    for(const mode of ['retry','manual','expire','cancel']){
      const f=fixture(),thread=randomUUID(),turn=randomUUID()
      f.threads.set(thread,{id:thread,main:true,cwd:f.path,turn,status:'done',provider:'openai'})
      f.busy=true
      f.q.mailFollowup(thread,turn,'once','receipt','test',BASE+H)
      await f.tick()
      expect(f.q.mailStatus('receipt',thread,turn).state).toBe('busy')
      expect(f.q.view().jobs[0].next).toBe(BASE+30000)
      f.setup()
      f.busy=false
      f.now+=25000
      await f.tick()
      expect(f.sent).toHaveLength(0)
      const j=f.q.s.jobs[0]
      expect(j.text).toBe('once')
      if(mode==='manual'){
        Object.assign(f.threads.get(thread),{turn:randomUUID(),status:'active'})
        f.q.observe(thread)
      }
      if(mode==='expire')f.now+=H
      if(mode==='cancel')await f.q.cancel(j.id)
      f.now+=6000
      await f.tick();await f.tick()
      expect(j.text).toBeUndefined()
      expect(f.sent).toHaveLength(mode==='retry'?1:0)
      if(mode==='retry'){
        expect(f.sent[0].input[0].text).toBe('once')
        f.finish(thread)
        expect(f.q.mailStatus('receipt',thread,turn).state).toBe('done')
      }
    }
  }finally{delete globalThis[key]}
})

test('unknown refusals and ambiguous sends must never be retried as writer contention',()=>{
  const error={code:-32600,message:'thread x already has an active writer'}
  expect(rpcError('thread/resume',error).code).toBe('CODEX_WRITER_BUSY')
  for(const method of ['turn/start','thread/start','thread/turns/list'])expect(rpcError(method,error).code).toBeUndefined()
  expect(rpcError('thread/resume',{...error,message:'unsupported'}).code).toBeUndefined()
})

function nativeMail(){
  const f=fixture(),thread=randomUUID(),turn=randomUUID()
  f.busy=true;f.native=[];f.adds=0
  f.mail=globalThis[Symbol.for('magpie.codex.mail.v1')]={s:{replyScope:'a'},user:{},repliesOn:()=>true,desktopOn:()=>true}
  f.session={id:thread,main:true,cwd:f.path,turn,status:'done',provider:'openai'}
  f.threads.set(thread,f.session)
  f.q.mailFollowup(thread,turn,'user reply','unique','a',BASE+H)
  return f
}
test('an open owner receives a single native mail input, restart waits for its exact client ID',async()=>{
  for(const lost of [false,true]){
    const f=nativeMail()
    f.lostAck=lost
    await f.tick()
    expect(f.native[0].input[0].text).toBe('user reply')
    expect(f.q.s.jobs[0].state).toBe('submitted')
    f.setup();f.now+=20000;await f.tick()
    const j=f.q.s.jobs[0]
    expect(j.state).toBe('submitted')
    const item=f.native.shift()
    expect(item.clientUserMessageId).toBe(j.id)
    Object.assign(f.session,{turn:randomUUID(),userClientId:item.clientUserMessageId,status:'active',started:f.now})
    f.q.observe(j.thread);await f.tick()
    expect(j.state).toBe('watch')
    expect(j.text).toBeUndefined()
    f.session.status='done';f.now+=6000;await f.tick()
    expect(f.q.mailStatus('unique',j.thread,j.turn).state).toBe('done')
    expect(f.adds).toBe(1);expect(f.sent).toHaveLength(0)
  }
})
test('cancel, disable and conflicts withdraw only our input; a timeout checks without resending',async()=>{
  for(const mode of ['cancel','disable','conflict','timeout','missing']){
    const f=nativeMail();await f.tick()
    const j=f.q.s.jobs[0]
    const other={clientUserMessageId:randomUUID(),id:randomUUID()}
    f.native.unshift(other)
    if(mode==='cancel')await f.q.cancel(j.id)
    if(mode==='disable')f.mail.desktopOn=()=>false
    if(mode==='conflict')Object.assign(f.session,{turn:randomUUID(),userClientId:randomUUID()})
    if(mode==='missing')f.native.pop()
    f.now+=91000;await f.tick()
    if(mode==='timeout'){
      expect(f.native).toHaveLength(2)
      expect(f.native[1].clientUserMessageId).toBe(j.id)
    }else expect(f.native).toEqual([other])
    expect(j.state).toBe(mode==='timeout'?'submitted':mode==='missing'?'review':'cancelled')
    f.now+=60000;await f.tick()
    expect(f.adds).toBe(1)
    expect(f.sent).toHaveLength(0)
  }
})
test('quota recovery gives the open desktop owner one 继续 as original-thread user input',async()=>{
  const f=fixture(),thread=f.add()
  f.busy=true
  f.native=[];f.adds=0
  const original=f.threads.get(thread),oldTurn=original.turn
  await f.tick()
  f.refresh()
  await f.tick();await f.tick()
  expect(f.q.s.jobs[0].state).toBe('submitted')
  expect(f.q.s.jobs[0].source).toBe('desktop')
  expect(f.native).toHaveLength(1)
  expect(f.native[0].input).toEqual([{type:'text',text:'继续',text_elements:[]}])
  const clientUserId=f.native[0].clientUserMessageId
  expect(clientUserId).toBe(f.q.s.jobs[0].submissionId)
  f.now+=20000
  f.native.shift()
  Object.assign(original,{userClientId:clientUserId,turn:randomUUID(),status:'active',started:f.now,kind:null})
  f.q.observe(thread)
  await f.tick();await f.tick()
  expect(f.q.s.jobs[0].state).toBe('watch')
  expect(f.q.s.jobs[0].attempts).toBe(1)
  expect(f.q.s.jobs[0].turn).not.toBe(oldTurn)
  original.status='done';f.now+=6000
  await f.tick()
  expect(f.q.s.jobs[0].state).toBe('done')
  expect(f.adds).toBe(1)
})
test('disabling native desktop queue preserves the regular pooled continuation',async()=>{
  const f=fixture();f.add()
  f.q.set(true,2,false)
  await f.tick();f.refresh()
  await f.tick();await Bun.sleep(5);await f.tick()
  expect(['starting','running']).toContain(f.q.s.jobs[0].state)
  expect(f.sent).toHaveLength(1)
  expect(f.sent[0].input[0].text).toContain('继续')
  expect(f.native||[]).toHaveLength(0)
})
test('a desktop chat consumes its single input within the grace period across a restart',async()=>{
  const f=fixture(),thread=f.add(),turn=randomUUID(),followed=[]
  globalThis[Symbol.for('magpie.codex.mail.v1')]={followTurn:(...args)=>followed.push(args)}
  await f.tick();f.refresh();await f.tick()
  expect(f.native[0].input[0].text).toBe('继续')
  expect(followed).toHaveLength(0)
  f.setup();f.now+=29000;await f.tick()
  expect(f.q.s.jobs[0].state).toBe('submitted')
  expect(f.native).toHaveLength(1)
  const {clientUserMessageId}=f.native.shift()
  Object.assign(f.threads.get(thread),{turn,userClientId:clientUserMessageId,status:'done',finished:f.now})
  await f.tick();await f.tick()
  expect(f.q.s.jobs[0].state).toBe('done')
  expect(followed).toEqual([[thread,turn]])
  expect(f.calls).not.toContain('thread/resume')
  expect(f.calls).not.toContain('turn/start')
  expect(f.adds).toBe(1)
})
test('unowned threads go directly to the background for both reply and quota without a queue entry',async()=>{
  for(const mail of [true,false]){
    const f=mail?nativeMail():fixture()
    f.free=true;f.busy=false
    if(!mail){f.add();await f.tick();f.refresh()}
    await f.tick()
    const j=f.q.s.jobs[0]
    expect(f.calls).toContain('thread/resume')
    expect(f.sent.map(x=>x.input[0].text)).toEqual([mail?'user reply':'继续'])
    expect(f.adds).toBe(0)
    expect(j.attempts).toBe(mail?0:1)
    f.finish(j.thread)
    expect(j.state).toBe('done')
  }
})
test('after exactly 30s only a confirmed withdrawal allows a single background start across restarts',async()=>{
  for(const mail of [true,false]){
    const f=mail?nativeMail():fixture()
    f.busy=false
    if(!mail){f.add();await f.tick();f.refresh()}
    await f.tick()
    f.now+=29999;await f.tick()
    expect(f.calls).not.toContain('thread/queue/delete')
    expect(f.native).toHaveLength(1)
    f.setup();f.now+=1;await f.tick()
    expect(f.native).toHaveLength(0)
    expect(f.q.s.jobs[0].afterWithdraw).toBeTrue()
    f.setup();await f.tick();await f.tick()
    expect(f.sent.map(x=>x.input[0].text)).toEqual([mail?'user reply':'继续'])
    expect(f.adds).toBe(1)
    const j=f.q.s.jobs[0]
    expect(j.attempts).toBe(mail?0:1)
    expect(j.afterWithdraw).toBeUndefined()
    f.finish(j.thread);f.setup();f.now+=60000;await f.tick()
    expect(f.sent).toHaveLength(1)
    expect(f.q.s.jobs[0].state).toBe('done')
  }
})
test('a desktop consuming during withdrawal or an ambiguous delete must not cause another send',async()=>{
  for(const mode of ['consumed','missing','timeout','modified','replaced','cancel','newer','manual input']){
    const f=nativeMail();f.busy=false
    await f.tick()
    const j=f.q.s.jobs[0]
    if(mode==='modified')f.native[0].input[0].text='edited'
    if(mode==='replaced')f.native[0].id=randomUUID()
    f.onDelete=async()=>{
      const item=f.native.shift()
      if(mode==='consumed')Object.assign(f.session,{turn:randomUUID(),userClientId:item.clientUserMessageId,status:'done'})
      if(mode==='timeout')throw Error('unknown result')
      if(mode==='cancel')await f.q.cancel(j.id)
      if(mode==='newer')f.session.turn=randomUUID()
      if(mode==='manual input')f.native.push({id:randomUUID()})
      return {deleted:['cancel','newer','manual input'].includes(mode)}
    }
    f.now+=30000;await f.tick();await f.tick();f.setup();f.now+=61000;await f.tick()
    expect(f.calls).not.toContain('thread/resume')
    expect(f.sent).toHaveLength(0)
    expect(f.adds).toBe(1)
    if(['modified','replaced','manual input'].includes(mode))expect(f.native).toHaveLength(1)
    if(mode==='consumed')expect(j.state).toBe('done')
  }
})
test('cancel never removes a manually edited answer, and handoff rechecks quota and settings',async()=>{
  const edited=nativeMail();await edited.tick()
  edited.native[0].input[0].text='local change'
  await edited.q.cancel(edited.q.s.jobs[0].id);await edited.tick()
  expect(edited.native[0].input[0].text).toBe('local change')
  expect(edited.calls).not.toContain('thread/queue/delete')
  for(const mode of ['expired','disabled','quota','route','paused']){
    const f=nativeMail()
    f.busy=false;await f.tick()
    f.now+=31000;await f.tick()
    expect(f.native).toHaveLength(0)
    if(mode==='expired')f.now+=H
    if(mode==='disabled')f.mail.s.replyScope='different'
    if(mode==='quota')f.cards=[card('pool',0,BASE+H,f.now)]
    if(mode==='route')f.q.api.provider=()=>null
    if(mode==='paused')f.q.set(false,2)
    await f.tick();await f.tick()
    expect(f.sent).toHaveLength(0)
    expect(f.adds).toBe(1)
  }
})
test('a racing writer triggers only native delivery, a busy writer after withdrawal preserves one pending copy',async()=>{
  const f=nativeMail();f.free=true;await f.tick()
  expect(f.adds).toBe(1)
  const first=f.native[0]
  f.free=false;f.now+=31000;await f.tick();await f.tick()
  expect(f.native).toHaveLength(1)
  expect(f.native[0].clientUserMessageId).not.toBe(first.clientUserMessageId)
  expect(f.native[0].input).toEqual(first.input)
  f.now+=31000;await f.tick();await f.tick()
  expect(f.adds).toBe(2)
  expect(f.sent).toHaveLength(0)
  f.busy=false;f.free=true;await f.tick();await f.tick()
  expect(f.sent).toHaveLength(1)
  expect(f.native).toHaveLength(0)
})
test('active asynchronous answers stay native, respect local answers and never take the live writer',async()=>{
  for(const mode of ['answer','closed','finish']){
    const f=nativeMail()
    f.q.s.jobs=[];f.free=false;f.busy=false;f.session.status='active'
    const {id,turn}=f.session
    f.q.attach(id)
    f.mail.questionOpen=()=>true
    expect(f.q.mailFollowup(id,turn,'answer','new','a',BASE+H,'q')).toBe('queued')
    await f.tick();f.now+=61000;await f.tick()
    expect(f.native).toHaveLength(1)
    expect(f.calls).not.toContain('thread/resume')
    const j=f.q.s.jobs[1]
    if(mode==='answer')f.session.inputIds=[f.native.shift().clientUserMessageId]
    if(mode==='closed')f.mail.questionOpen=()=>false
    if(mode==='finish')f.session.status='done'
    await f.tick();await f.tick()
    expect(f.native).toHaveLength(0)
    expect(j.state).toBe(mode==='answer'?'watch':mode==='closed'?'cancelled':'running')
    expect(f.sent).toHaveLength(mode==='finish'?1:0)
  }
})
test('manual adjustment before the first poll preserves the exact previous completion and never replays it',async()=>{
  const f=fixture(),thread=f.add(),turn=randomUUID(),next=randomUUID(),followed=[]
  globalThis[Symbol.for('magpie.codex.mail.v1')]={followTurn:(...args)=>followed.push(args)}
  await f.tick();f.refresh();await f.tick()
  const item=f.native.shift(),file=join(f.path,'rapid.jsonl')
  const log=(type,payload)=>JSON.stringify({type,payload,timestamp:iso(f.now)})+'\n'
  writeFileSync(file,log('session_meta',{id:thread,source:'vscode',cwd:f.path,model_provider:'openai'})+
    log('event_msg',{type:'task_started',turn_id:turn})+
    log('event_msg',{type:'item_completed',turn_id:turn,item:{type:'UserMessage',client_id:item.clientUserMessageId}})+
    log('event_msg',{type:'task_complete',turn_id:turn})+log('event_msg',{type:'task_started',turn_id:next}))
  f.q.api.locate=()=>file
  f.q.api.snapshot=snapshot
  await f.tick();await f.tick()
  expect(followed).toEqual([[thread,turn]])
  expect(f.q.s.jobs.map(j=>[j.state,j.turn])).toEqual([['done',turn],['watch',next]])
  expect(f.adds).toBe(1)
  expect(f.sent).toHaveLength(0)
})
test('desktop mode waits behind existing input or an unsupported queue and never takes over',async()=>{
  for(const unsupported of [true,false]){
    const f=fixture();f.add()
    f.noQueue=unsupported
    if(!unsupported)f.native.push({id:randomUUID()})
    await f.tick();f.refresh();await f.tick()
    expect(f.q.s.jobs[0].state).toBe('waiting')
    expect(f.adds).toBe(0)
    f.noQueue=false;f.native=[];f.now+=31000
    await f.tick()
    expect(f.adds).toBe(1)
    expect(f.calls).not.toContain('thread/resume')
    expect(f.sent).toHaveLength(0)
  }
})
test('a confirmed background retry registers the exact new turn with mail even without a hook',async()=>{
  const f=fixture(),thread=f.add(),followed=[]
  globalThis[Symbol.for('magpie.codex.mail.v1')]={followTurn:(...args)=>followed.push(args)}
  f.q.set(true,2,false)
  await f.tick();f.refresh();await f.tick()
  const turn=f.q.s.jobs[0].turn
  expect(followed[0]).toEqual([thread,turn])
  f.finish(thread)
  expect(followed.at(-1)).toEqual([thread,turn])
  expect(f.q.s.jobs[0].state).toBe('done')
})
test('native mail delivery never jumps an existing queued desktop message',async()=>{
  const f=nativeMail()
  f.native.push({id:randomUUID(),clientUserMessageId:randomUUID()})
  await f.tick()
  expect(f.adds).toBe(0)
  expect(f.q.s.jobs[0].state).toBe('queued')
})

test('only explicit usage failures or corroborated 429s count',()=>{
  for(const code of ['serverOverloaded','server_overloaded','unauthorized','sessionBudgetExceeded','contextWindowExceeded','apiKeySpendLimitExceeded'])
    expect(quotaError({codexErrorInfo:code,message:'429'})).toBeNull()
  expect(quotaError({message:'429 tokens per minute'})).toBeNull()
  expect(quotaError({message:'ChatGPT: The usage limit has been reached'})).toBe('usage')
  expect(quotaError({codex_error_info:'usage_limit_exceeded'})).toBe('usage')
  expect(quotaError({codexErrorInfo:'rateLimitExceeded'})).toBe('rate')
  expect(quotaError({message:'用量已满'})).toBe('usage')
})
test('stale, signed-out, disabled, erroneous or weekly-exhausted cards do not release a task',()=>{
  const pool=card('a',0,BASE+H)
  const job={barriers:plan(summarize([pool],BASE),BASE,'usage')}
  const now=BASE+H+20000
  const fresh=card('a',99,BASE+6*H,now)
  for(const c of [pool,{...fresh,status:'banned'},{...fresh,disabled:true},{...fresh,error:'blocked'},{...fresh,readAt:iso(BASE)},card('a',50,BASE+6*H,now,0),card('other',50,BASE+6*H,now)]) {
    expect(released(job,summarize({data:[c]},now),now)).toBeFalse()
  }
  expect(released(job,summarize([fresh],now),now)).toBeTrue()
  expect(summarize({},now).ready).toBe(0)
  expect(plan(summarize([card('b',0,BASE+H,BASE,0)],BASE),BASE,'usage')[0].reset).toBe(BASE+80*H)
})
test('ignores a phantom balance and resumes exactly once on a real window change',async()=>{
  const f=fixture(), id=f.add();f.q.set(true,2,false);await f.tick();await f.tick();expect(f.sent).toHaveLength(0)
  f.setup();await f.tick();expect(f.sent).toHaveLength(0)
  f.now+=H+20000;f.cards=[card('locked',20,BASE+2*H,f.now),card('pool',0,BASE+H,BASE)];await f.tick();expect(f.sent).toHaveLength(0)
  f.cards[1]=card('pool',80,f.now+5*H,f.now);f.q.nextPoll=0;await f.tick();expect(f.sent).toHaveLength(1)
  expect(f.sent[0].threadId).toBe(id);expect(f.sent[0].input[0].text).toContain('继续')
  await f.tick();f.finish(id);await f.tick();expect(f.q.s.jobs[0].state).toBe('done');expect(f.sent).toHaveLength(1)
})
test('gateway observes only local main sessions without mutating or persisting messages',async()=>{
  const f=fixture(),id=f.add('active');f.q.s.jobs=[];active.current=f.q
  const ctx={session:id,agent:'codex',origin:'local'}
  for(const extra of [{agent:'other'},{kind:'subagent'},{origin:'remote'},{origin:'gateway-key'},{origin:undefined},{session:'../x'}]) onRequest({},{...ctx,...extra})
  expect(f.q.incoming.size).toBe(0)
  const body={input:'PRIVATE'};expect(onRequest(body,ctx)).toBeUndefined();onRequest(body,ctx)
  expect(f.q.incoming.size).toBe(1);await f.tick();expect(f.q.s.jobs[0].state).toBe('watch')
  expect(body).toEqual({input:'PRIVATE'});expect(JSON.stringify(f.store.load())).not.toContain('PRIVATE')
  Object.assign(f.threads.get(id),{status:'failed',kind:'usage'});f.now+=6000;await f.tick();expect(f.q.s.jobs[0].state).toBe('waiting')
})
test('pause, explicit cancel, newer desktop turn and aborted task all block dispatch',async()=>{
  const f=fixture();f.add();const b=f.add(),c=f.add();await f.tick();f.q.set(false,2);f.refresh();await f.tick();expect(f.sent.length).toBe(0)
  await f.q.cancel(f.q.s.jobs[0].id);f.threads.get(b).turn=randomUUID();f.threads.get(c).status='stopped'
  f.q.set(true,2);f.now+=22000;await f.tick();expect(f.sent.length).toBe(0)
  expect(f.q.s.jobs.map(x=>x.state)).toEqual(['cancelled','skipped','skipped'])
})
test('concurrency ceiling and 15-second spacing survive simultaneous resets',async()=>{
  const f=fixture(),id=f.add();f.q.set(true,2,false);f.add();f.add();await f.tick();f.refresh();await f.tick();await f.tick();expect(f.sent.length).toBe(1)
  f.now+=16000;await f.tick();expect(f.sent.length).toBe(2);f.now+=16000;await f.tick();expect(f.sent.length).toBe(2)
  f.finish(id);await f.tick();expect(f.sent.length).toBe(3)
})
test('plugin tasks wait before their first send and do not replay after a crash',async()=>{
  const f=fixture();f.cards.shift();f.q.newTask(f.path,'example');await f.tick();expect(f.sent.length).toBe(0)
  f.refresh();await f.tick();expect(f.sent[0].input[0].text).toBe('example');expect(JSON.stringify(f.store.load())).not.toContain('example')
  f.setup();f.now+=16000;await f.tick();expect(f.q.s.jobs[0].state).toBe('review');expect(f.sent.length).toBe(1)
})
test('three unproductive quota retries stop the thread',async()=>{
  const f=fixture(),id=f.add();f.q.set(true,2,false);await f.tick()
  for(let i=0;i<3;i++){
    f.refresh();await f.tick();expect(f.sent.length).toBe(i+1)
    f.cards=[card('pool',0,f.now+H,f.now)];f.q.q=null;f.finish(id,'failed');await f.tick()
  }
  expect(f.q.s.jobs[0].state).toBe('review');f.refresh();await f.tick();expect(f.sent.length).toBe(3)
})
test('incremental rollout parser ignores quoted errors, partial writes and user interruptions',()=>{
  const file=join(dir(),'roll.jsonl'),id=randomUUID(),turn_id=randomUUID()
  const line=(type,payload)=>JSON.stringify({type,timestamp:iso(BASE),payload})+'\n'
  writeFileSync(file,line('session_meta',{id,source:'vscode',cwd:'D:/x',model_provider:'openai'})+line('event_msg',{type:'task_started',turn_id})+line('response_item',{type:'message',text:'usage_limit_exceeded'}))
  let s=snapshot(file);expect(s.status).toBe('active')
  const final=line('event_msg',{type:'task_complete',turn_id,error:{codex_error_info:'usage_limit_exceeded'}})
  appendFileSync(file,final.slice(0,45));s=snapshot(file,s);expect(s.partial).toBeTrue()
  appendFileSync(file,final.slice(45));s=snapshot(file,s);expect(s.kind).toBe('usage')
  appendFileSync(file,line('event_msg',{type:'turn_aborted',turn_id}));expect(snapshot(file,s).status).toBe('stopped')
})
test('uses current Codex rollout after rotation and resets the cached offset',()=>{
  const root=dir(),id=randomUUID(),oldTurn=randomUUID(),newTurn=randomUUID(),folder=join(root,'sessions','2026','12','18')
  mkdirSync(folder,{recursive:true})
  const old=join(folder,'rollout-2026-12-18T00-00-00-'+id+'.jsonl')
  const next=join(folder,'rollout-2026-12-18T01-00-00-'+id+'_'+randomUUID()+'.jsonl')
  const line=(type,payload)=>JSON.stringify({type,timestamp:iso(BASE),payload})+'\n'
  const session=line('session_meta',{id,source:'vscode',cwd:root,model_provider:'openai'})
  writeFileSync(old,session+line('event_msg',{type:'task_started',turn_id:oldTurn})+line('event_msg',{type:'turn_aborted',turn_id:oldTurn}))
  writeFileSync(next,session+line('event_msg',{type:'task_started',turn_id:newTurn})+line('event_msg',{type:'task_complete',turn_id:newTurn,error:err}))
  const db=new Database(join(root,'state_5.sqlite'),{create:true})
  try{
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,archived INTEGER)')
    db.query('INSERT INTO threads VALUES(?,?,?)').run(id,old,0)
    const prior=snapshot(locate(id,root));expect(prior.status).toBe('stopped')
    db.query('UPDATE threads SET rollout_path=?').run(next)
    expect(locate(id,root)).toBe(realpathSync.native(next))
    const current=snapshot(locate(id,root),prior)
    expect(current.status).toBe('failed');expect(current.turn).toBe(newTurn);expect(current.kind).toBe('usage')
    db.query('UPDATE threads SET archived=1').run()
    expect(locate(id,root)).toBeNull()
  }finally{db.close()}
})
test('route must be the local Magpie gateway',()=>{
  const d=dir();writeFileSync(join(d,'config.toml'),'openai_base_url="http://127.0.0.1:3425/backend-api/codex"')
  expect(routed(3425,d)).toBe('openai');expect(routed(3000,d)).toBeNull()
})

test('task card title combines work folder and sidebar name without exposing UUID or prompt',()=>{
  const path=dir(),thread=randomUUID(),db=new Database(join(path,'state_1.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT,name TEXT,cwd TEXT)')
  db.query('INSERT INTO threads VALUES (?,?,?)').run(thread,'PCB1 layout','D:/work/PCB1')
  db.close()
  expect(threadLabel(thread,'D:/work-folder',path)).toBe('work-folder · PCB1 layout')
  expect(threadLabel(randomUUID(),'D:/job-4','missing-folder')).toBe('job-4 · 未命名聊天')
})

test('session picker filters archives and subagents, searches duplicate names and never returns prompts',()=>{
  const path=dir(),a=randomUUID(),b=randomUUID(),c=randomUUID(),db=new Database(join(path,'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT, name TEXT, title TEXT, cwd TEXT, updated_at_ms INTEGER, archived INTEGER, source TEXT, attached_thread_parent_id TEXT)')
  const add=(id,name,cwd,at,archived=0,source='vscode',parent=null)=>db.query('INSERT INTO threads VALUES (?,?,?,?,?,?,?,?)')
    .run(id,name,'private prompt',cwd,at,archived,source,parent)
  add(a,'周报','D:/private-path/文档',1)
  add(b,'周报','D:/private-path/Slides',2)
  add(c,null,'D:/private-path/旧项目',3)
  add(randomUUID(),'周报','D:/archive',4,1)
  add(randomUUID(),'周报','D:/child',5,0,'subagent')
  add(randomUUID(),'周报','D:/child',6,0,'vscode',b)
  add(randomUUID(),'token: abcdefghijk','D:/other',7)
  db.close()
  writeFileSync(join(path,'session_index.jsonl'),JSON.stringify({id:c,thread_name:'论文修订'})+'\n')
  expect(sessionChoices('周报',path).items.map(x=>x.thread)).toEqual([b,a])
  expect(sessionChoices('slideS',path).items[0].thread).toBe(b)
  expect(sessionChoices('文档 · 周报',path).items[0].thread).toBe(a)
  expect(sessionChoices(c.toUpperCase(),path).items[0].name).toBe('论文修订')
  const all=sessionChoices('',path)
  expect(all.items).toHaveLength(4)
  expect(JSON.stringify(all)).not.toMatch(/private|token:|abcdefghijk/)
  expect(sessionChoices('abc%',path).items).toHaveLength(0)
})
test('session picker searches beyond the initial page and supports a legacy index without exposing title',()=>{
  const path=dir(),db=new Database(join(path,'state_1.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,updated_at INTEGER)')
  for(let i=0;i<35;i++)db.query('INSERT INTO threads VALUES (?,?,?,?)').run(randomUUID(),'private prompt','/projects/job'+i,i+1)
  db.close()
  const page=sessionChoices('',path)
  expect(page.more).toBeTrue()
  expect(page.items).toHaveLength(30)
  const result=sessionChoices('job0',path)
  expect(result.items[0]).toMatchObject({name:'未命名聊天',updated:1000,folder:'job0'})
  expect(result.more).toBeFalse()
  expect(threadLabel(result.items[0].thread,undefined,path)).toBe('job0 · 未命名聊天')
})
test('preview is read only; only the confirmed turn may be attached and duplicate attachment is harmless',()=>{
  const f=fixture(),thread=randomUUID(),turn=randomUUID()
  const s={id:thread,main:true,cwd:f.path,turn,provider:'openai',status:'active'}
  f.threads.set(thread,s)
  const preview=f.q.preview(thread)
  expect(preview).toMatchObject({eligible:true,turn})
  expect(f.q.s.jobs).toHaveLength(0)
  s.turn=randomUUID()
  expect(()=>f.q.attach(thread,null,preview.turn)).toThrow('已变化')
  expect(f.q.s.jobs).toHaveLength(0)
  for(const status of ['done','stopped','failed']){
    s.status=status
    expect(f.q.preview(thread).eligible).toBeFalse()
    expect(()=>f.q.attach(thread,null,s.turn)).toThrow()
  }
  s.kind='usage';s.finished=f.now
  expect(f.q.preview(thread).eligible).toBeTrue()
  f.q.attach(thread,null,s.turn);f.q.attach(thread,null,s.turn)
  expect(f.q.s.jobs).toHaveLength(1)
  expect(f.q.tracking(thread)).toBe('waiting')
  expect(f.q.preview(thread).eligible).toBeFalse()
  expect(f.sent).toHaveLength(0)
})
test('mixed overload is eligible only with a quota failure on the same final route',()=>{
  const f=fixture(),id=randomUUID(),file=join(f.path,'usage.jsonl')
  const add=(route_id,status,extra={})=>appendFileSync(file,JSON.stringify({agent:'codex',session:id,provider:'codex',t:iso(BASE-1500),ms:1300,route_id,status,...extra})+'\n')
  const check=()=>lastRouteLimited(file,id,BASE-6000,BASE)
  add(1,529);expect(check()).toBeFalse()
  add(1,429,{err_type:'usage_limit_reached',handed_on:true})
  add(1,529);expect(check()).toBeTrue()
  add(2,200,{session:randomUUID()});expect(check()).toBeTrue()
  add(3,529);expect(check()).toBeFalse()
  add(3,429,{err_type:'usage_limit_reached'});add(3,200);expect(check()).toBeFalse()
  expect(lastRouteLimited(file,id,BASE+20000,BASE+26000)).toBeFalse()
})
test('a new desktop request supersedes the pending job and is itself tracked',async()=>{
  const f=fixture(),id=f.add();await f.tick()
  f.now+=5000;Object.assign(f.threads.get(id),{status:'active',turn:randomUUID(),kind:null,started:f.now})
  f.q.observe(id);await f.tick();f.refresh();await f.tick()
  expect(f.sent).toHaveLength(0);expect(f.q.s.jobs.map(j=>j.state)).toEqual(['skipped','watch'])
})
test('quota failure with only phantom positive cards still waits for a fresh window',async()=>{
  const f=fixture();f.q.set(true,2,false);f.cards=[card('a',93,BASE+H)];f.add();await f.tick()
  f.now+=20000;await f.tick();expect(f.sent).toHaveLength(0)
  f.now+=H;f.cards=[card('a',93,BASE+H,f.now)];await f.tick();expect(f.sent).toHaveLength(0)
  f.now+=61000;f.cards=[card('a',95,BASE+6*H,f.now)];await f.tick();expect(f.sent).toHaveLength(1)
})
test('a failed quota fetch never grants an automatic retry',async()=>{
  const f=fixture();f.add();await f.tick();f.refresh()
  f.q.api.quota=async()=>{throw new Error('offline')};await f.tick()
  expect(f.sent).toHaveLength(0);expect(f.q.s.jobs[0].state).toBe('waiting');expect(f.q.issue).toBeTruthy()
})
function login(user,on,left,reset,at=BASE,active=false){
  const {provider,...c}=card(user,left,reset,at)
  return {...c,agent:'codex',on,active}
}
test('account switches are distinct from active login, only the earliest enabled window can trigger a retry',async()=>{
  const f=fixture()
  f.cards=[login('off',false,0,BASE+H),login('a',true,0,BASE+3*H,BASE,true),login('b',true,25,BASE+2*H)]
  f.add();await f.tick()
  expect(f.q.view().accounts).toHaveLength(2)
  expect(f.q.view().jobs[0].next).toBe(BASE+2*H+GRACE)
  f.now+=H+10000
  f.cards=[login('off',false,100,f.now+5*H,f.now),login('a',true,0,BASE+3*H,f.now,true),login('b',true,25,BASE+2*H,f.now)]
  await f.tick();expect(f.adds).toBe(0)
  f.now=BASE+2*H+GRACE
  f.cards=[login('a',true,0,BASE+3*H,f.now,true),login('b',true,100,f.now+5*H,f.now)]
  await f.tick();await f.tick();expect(f.adds).toBe(1)
})
test('changing enabled accounts moves the deadline later or earlier, including across a restart',async()=>{
  for(const earlier of [false,true]){
    const f=fixture(),original=BASE+(earlier?3:1)*H,target=BASE+(earlier?1:3)*H
    let revision=1
    f.q.api.accountRevision=()=>revision
    f.cards=[login('old',true,0,original),login('new',false,20,target)]
    f.add();await f.tick()
    expect(f.q.view().jobs[0].next).toBe(original+GRACE)
    f.now+=3000;revision++
    f.cards[0].on=false;f.cards[1].on=true
    await f.tick();expect(f.q.view().jobs[0].next).toBe(target+GRACE)
    f.setup()
    f.now=BASE+H+GRACE-1
    f.cards=[login('old',false,100,f.now+5*H,f.now),login('new',true,0,target,f.now)]
    await f.tick();expect(f.adds).toBe(0)
    f.now=target+GRACE
    f.cards=[login('new',true,98,f.now+5*H,f.now)]
    f.q.nextPoll=0;await f.tick();await f.tick();expect(f.adds).toBe(1)
  }
})
test('all off clears the old plan; re-enabling the same account follows its latest five-hour reset',async()=>{
  const f=fixture()
  f.cards=[login('account',true,0,BASE+H)]
  f.add();await f.tick()
  f.now+=H+5000;f.cards=[login('account',false,100,f.now+5*H,f.now)]
  await f.tick()
  expect(f.q.s.jobs[0].barriers).toEqual([])
  expect(f.q.view().jobs[0].next).toBeNull()
  f.cards[0].on=true;f.q.nextPoll=0;await f.tick()
  expect(f.adds).toBe(0)
  expect(f.q.view().jobs[0].next).toBe(f.now+5*H+GRACE)
})
test('a change during Codex startup cancels the pending send and forces fresh switch checks',async()=>{
  for(const desktop of [false,true]){
    const f=fixture()
    f.q.set(true,2,desktop)
    let revision=1
    f.q.api.accountRevision=()=>revision
    f.add();await f.tick();f.refresh()
    const rpc=f.q.api.rpc
    f.q.api.rpc=(...args)=>({...rpc(...args),init:async()=>{revision++}})
    await f.tick();expect(f.adds+f.sent.length).toBe(0)
    expect(f.q.s.jobs[0].state).toBe('waiting')
    f.cards=[login('other',true,100,f.now+H,f.now)]
    await f.tick();expect(f.q.view().jobs[0].next).toBe(f.now+H+GRACE)
  }
})
test('a changed reset on an enabled account replaces the original time before dispatch',async()=>{
  const f=fixture();f.cards=[login('a',true,0,BASE+H)]
  f.add();await f.tick();f.now+=90000
  f.cards=[login('a',true,0,BASE+2*H,f.now)]
  await f.tick()
  expect(f.q.view().jobs[0].next).toBe(BASE+2*H+GRACE)
  f.now=BASE+H+GRACE;f.cards=[login('a',true,20,BASE+2*H,f.now)]
  await f.tick();expect(f.adds).toBe(0)
})
test('stop interrupts only the background turn, no requeue',async()=>{
  const f=fixture();f.q.newTask(f.path,'a');await f.tick();await f.q.cancel(f.q.s.jobs[0].id)
  expect(f.q.s.jobs[0].state).toBe('cancelled');expect(f.q.live.size).toBe(0)
  f.refresh();await f.tick();expect(f.sent).toHaveLength(1)
})
