// Real Codex, local synthetic provider, isolated history. No account required.
import {mkdtempSync,writeFileSync,readdirSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import assert from 'node:assert/strict'
import {snapshot,locate,routed} from '../lib/desktop.mjs'
import {summarize} from '../lib/quota.mjs'
import {Queue} from '../lib/queue.mjs'
import {Rpc} from '../lib/codex.mjs'
import {Store} from '../lib/store.mjs'

const folder = mkdtempSync(join(tmpdir(),'magpie-codex-local-'))
process.env.CODEX_HOME=folder
const desktop=process.argv.includes('--desktop')
const idle=process.argv.includes('--idle')
const fallback=process.argv.includes('--fallback')
const auto=process.argv.includes('--auto')
let reject=true, count=0,continued=false
const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  if (!new URL(req.url).pathname.endsWith('/responses')) return new Response('not found',{status:404})
  const input=await req.json()
  count++
  if (count===2) continued=input.input.some(m=>m.role==='user' && m.content?.some(c=>c.text==='继续'))
  if (reject) return Response.json({error:{type:'usage_limit_reached',code:'usage_limit_reached',message:'The usage limit has been reached',resets_at:Math.floor(Date.now()/1000)+3600}},{status:429})
  const item={type:'message',id:'msg_test',role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text:'RESUME_OK',annotations:[]}]}
  const response={id:'resp_mock',object:'response',model:input.model,created_at:Math.floor(Date.now()/1000)}
  const stream=[{type:'response.created',response:{...response,status:'in_progress',output:[]}},
    {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
    {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:'RESUME_OK'},
    {type:'response.output_item.done',output_index:0,item},
    {type:'response.completed',response:{...response,status:'completed',output:[item],usage:{input_tokens:42,output_tokens:4,total_tokens:46}}}]
  return new Response(stream.map(x=>'event: '+x.type+'\ndata: '+JSON.stringify(x)+'\n\n').join(''),{headers:{'Content-Type':'text/event-stream'}})
}})
const config=[
  'model_provider = "fake"','model = "gpt-5.2"','approval_policy = "on-request"','sandbox_mode = "read-only"',
  '[model_providers.fake]','name = "Mock"','wire_api = "responses"','base_url = "http://127.0.0.1:'+server.port+'/v1"',
  'request_max_retries = 0','stream_max_retries = 0','requires_openai_auth = false','[analytics]','enabled = false',
  '[windows]','sandbox = "elevated"'
].join('\n')
writeFileSync(join(folder,'config.toml'),config)
const store=new Store(join(folder,'queue'))
const reset=Date.now()+3600000
let offset=0
const now=()=>Date.now()+offset
const api={now,locate:id=>locate(id,folder),provider:()=>routed(server.port,folder),
  quota:async()=>summarize([{provider:'codex',pin:'local-test',readAt:new Date(now()).toISOString(),
    windows:[{name:'5 hours',remaining:reject && count>0 ? 0 : 80,resetsAt:new Date(reset+offset).toISOString()}]}],now())}
// In desktop mode keep the original server alive, owning the failed turn.
let releaseWriter,owner
if(idle || fallback)api.writerFree=()=>false
if(desktop)api.rpc=(file,onEvent,onClose)=>{
  const rpc=new Rpc(file,onEvent,onClose)
  if(!releaseWriter){
    owner=rpc
    releaseWriter=rpc.close.bind(rpc)
    rpc.close=()=>{}
  }
  return rpc
}
async function until(q,expected) {
  const deadline=Date.now()+70000
  do {
    await q.tick()
    const job=q.s.jobs[0]
    if (job.state===expected) return job
    if (['review','skipped','cancelled'].includes(job.state)) throw Error(job.state+' '+job.note)
    await Bun.sleep(300)
  }while(Date.now()<deadline)
  throw Error('Timed out waiting for '+expected+': '+q.s.jobs[0].note)
}
try {
  const q=new Queue(store,server.port,api)
  q.set(true,2,desktop||idle||fallback||auto)
  const messages=[]
  let mail
  if(process.argv.includes('--mail')){
    const {Mail}=await import('../../magpie-codex-mail/lib/engine.mjs')
    let state={enabled:true,attachments:true,replies:true,watch:{},items:[]}
    mail=new Mail({load:()=>state,save:s=>{state=s}},{locate:api.locate,now,revision:()=>1,resume:()=>q,request:async p=>{
      if(p.op==='info')return {identity:'local',cursor:[1,0]}
      if(p.op==='send'){messages.push(p.job);return {ok:true,attachments:0}}
      return {answers:[],cursor:[1,1]}
    }})
    globalThis[Symbol.for('magpie.codex.mail.v1')]=mail
    await mail.config()
  }
  q.newTask(folder,'Reply with OK.')
  const first=await until(q,'waiting')
  await Bun.sleep(1000)
  await q.tick()
  assert.equal(first.state,'waiting');assert.equal(count,1)
  const file=locate(first.thread,folder)
  assert.ok(file,'missing rollout in '+readdirSync(folder).join(','))
  const s=snapshot(file)
  console.log('Rollout',s.main,s.provider,s.status,s.kind)
  assert.ok(s.main && s.kind && s.turn===first.turn)
  reject=false;offset=3616000
  const reopened=new Queue(store,server.port,api)
  let submitted
  if(fallback){
    const pending=await until(reopened,'submitted')
    while(reopened.live.size)await Bun.sleep(100)
    assert.ok(pending.queuedId)
    const probe=new Rpc(q.api.file())
    try{
      await probe.init()
      const list=await probe.call('thread/queue/list',{threadId:first.thread,limit:5})
      assert.equal(list.data.length,1)
      assert.equal(list.data[0].input[0].text,'继续')
      assert.equal(list.data[0].id,pending.queuedId)
    }finally{probe.close()}
    offset+=31000
  }
  if(auto){
    await Bun.sleep(5500)
    if(process.platform==='win32')assert.equal(reopened.api.writerFree(first.thread),true)
  }
  if(desktop||idle){
    submitted=(await until(reopened,'submitted')).submissionId
    assert.ok(submitted)
    if(idle){
      await Bun.sleep(1200)
      assert.equal(count,1)
      owner=new Rpc(q.api.file())
      releaseWriter=owner.close.bind(owner)
      await owner.init()
      // Simulate the user reopening this chat, independently of the plugin.
      await owner.call('thread/resume',{threadId:first.thread,cwd:folder,excludeTurns:true})
    }
    console.log('Native queue accepted continuation',idle?'before reopening':'with writer open')
  }
  const second=await until(reopened,'done')
  if(mail){
    // Deliberately scan late, with no gateway observation for either turn.
    for(let i=0;i<5;i++){await mail.tick();await Bun.sleep(100)}
    assert.equal(messages.filter(m=>m.kind==='done'&&m.thread===second.thread&&m.turn===second.turn&&m.body.includes('RESUME_OK')).length,1)
    assert.equal(messages.filter(m=>m.kind==='error'&&m.turn===first.turn).length,1)
    assert.equal(messages.length,2)
    console.log('PASS | one error and one exact completion without gateway hooks')
  }
  await Bun.sleep(2000)
  assert.equal(count,2);assert.notEqual(first.turn,second.turn)
  assert.equal(snapshot(file).turn,second.turn)
  assert.equal(snapshot(file).status,'done')
  assert.equal(first.thread,second.thread)
  assert.equal(second.attempts,1)
  if(auto||fallback){
    assert.equal(continued,true)
    const check=new Rpc(q.api.file())
    try{
      await check.init()
      const result=await check.call('thread/queue/list',{threadId:first.thread,limit:5})
      assert.equal(result.data.length,0)
    }finally{check.close()}
    console.log('PASS | smart background continuation, empty desktop queue')
  }
  if(desktop||idle){
    assert.equal(snapshot(file).userClientId,submitted)
    assert.equal(continued,true)
    const follow=await owner.call('turn/start',{threadId:first.thread,input:[{type:'text',text:'User correction',text_elements:[]}]})
    const deadline=Date.now()+20000
    while(Date.now()<deadline && (snapshot(file).turn!==follow.turn.id || snapshot(file).status!=='done'))await Bun.sleep(200)
    assert.equal(snapshot(file).turn,follow.turn.id)
    assert.equal(snapshot(file).status,'done')
    assert.equal(count,3)
    console.log('PASS | owner consumed exactly one 继续 and accepted a manual correction in the same chat')
  }
  console.log('PASS | real Codex, queued after 429, simulated restart + reset, same thread, distinct turns, no real model calls')
}finally{
  delete globalThis[Symbol.for('magpie.codex.mail.v1')]
  releaseWriter?.()
  store.close()
  server.stop(true)
  await Bun.sleep(5400)
  try {rmSync(folder,{recursive:true,force:true,maxRetries:3,retryDelay:200})} catch { console.log('Temporary mock files remain in',folder) }
}
