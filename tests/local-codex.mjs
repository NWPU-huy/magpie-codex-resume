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
let releaseWriter
if(desktop)api.rpc=(file,onEvent,onClose)=>{
  const rpc=new Rpc(file,onEvent,onClose)
  if(!releaseWriter){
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
  if(desktop){
    submitted=(await until(reopened,'submitted')).submissionId
    assert.ok(submitted)
    console.log('Native queue accepted continuation while original writer is open')
  }
  const second=await until(reopened,'done')
  await Bun.sleep(2000)
  assert.equal(count,2);assert.notEqual(first.turn,second.turn)
  assert.equal(snapshot(file).turn,second.turn)
  assert.equal(snapshot(file).status,'done')
  assert.equal(first.thread,second.thread)
  assert.equal(second.attempts,1)
  if(desktop){
    assert.equal(snapshot(file).userClientId,submitted)
    assert.equal(continued,true)
    console.log('PASS | owner consumed exactly one 继续 in the same thread')
  }
  console.log('PASS | real Codex, queued after 429, simulated restart + reset, same thread, distinct turns, no real model calls')
}finally{
  releaseWriter?.()
  store.close()
  server.stop(true)
  await Bun.sleep(2200)
  try {rmSync(folder,{recursive:true,force:true,maxRetries:3,retryDelay:200})} catch { console.log('Temporary mock files remain in',folder) }
}
