import { existsSync, readdirSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { quotaError, overload } from './quota.mjs'
import { UUID } from './desktop.mjs'
import {checkProject,matchesProject} from './projects.mjs'
import { version } from '../package.json'

export const VERSION=version

// Only a refusal at thread/resume is known to precede any user input.
// Never classify a turn/start error or a generic -32600 as retryable.
export function rpcError(method,error) {
  if (method==='thread/resume' && error.code===-32600 && /\balready has an active writer\b/i.test(error.message||'')) {
    return Object.assign(new Error('原会话仍被其他 Codex 进程占用'),{code:'CODEX_WRITER_BUSY'})
  }
  return new Error('Codex 拒绝了 ' + method + ' (' + error.code + ')')
}

export function executable() {
  const cmd = Bun.which('codex')
  if (cmd && isAbsolute(cmd) && (process.platform !== 'win32' || cmd.endsWith('.exe') || cmd.endsWith('.EXE'))) return cmd
  if (process.platform === 'win32') {
    const root = join(process.env.ProgramFiles || 'C:/Program Files','WindowsApps')
    try {
      const packages = readdirSync(root).filter(n=>/^OpenAI\.Codex_[\d.]+_(x64|arm64)__2p2nqsd0c76g0$/.test(n))
      for (const pkg of packages.sort((a,b)=>b.localeCompare(a,'en',{numeric:true}))) {
        const path = join(root,pkg,'app','resources','codex.exe')
        if (existsSync(path)) return path
      }
    } catch {}
  }
  return null
}

// Use an independent stdio channel per live job. Nothing listens on a Codex TCP port.
export class Rpc {
  pending = new Map()
  serial = 0
  constructor(file, event = ()=>{}, closed = ()=>{}) {
    if (!file) throw new Error('未找到 Codex CLI')
    const env = Object.fromEntries(Object.entries(process.env).filter(([k])=> !/^(MAGPIE_|CODEX_(THREAD_ID|SESSION_ID|TOOL_CALL_ID|APP_TOOLS_PIPE_PATH|INTERNAL_ORIGINATOR_OVERRIDE|CI$))/i.test(k)))
    this.child = spawn(file,['app-server','--stdio'],{env,windowsHide:true,stdio:['pipe','pipe','ignore']})
    const stop = () => {
      if (this.ended) return
      this.ended = true
      for (const p of this.pending.values()) p.reject(new Error('Codex 后台连接已关闭'))
      this.pending.clear()
      closed()
    }
    this.child.once('error',stop)
    this.child.once('close',stop)
    this.child.stdin.on('error',stop)
    this.lines = createInterface({input:this.child.stdout,crlfDelay:Infinity})
    this.lines.on('line',line=>{
      let m
      try { m = JSON.parse(line) } catch { return }
      if (m.method) {
        if (m.id != null) {
          // Only questions owned by this live RPC can receive a mail answer.
          // All permission and authentication requests remain local.
          if (m.method==='item/tool/requestUserInput' &&
              event('mail/question',{...m.params,requestId:m.id})===true) return
          this.send({id:m.id,error:{code:-32601,message:'Interactive request needs a local Codex client'}})
          event('needsLocal',{...m.params,requestId:m.id,method:m.method})
        } else event(m.method,m.params || {})
      } else if (this.pending.has(m.id)) {
        const p = this.pending.get(m.id)
        this.pending.delete(m.id)
        if (m.error) p.reject(rpcError(p.method,m.error))
        else p.resolve(m.result)
      }
    })
  }
  send(obj) {
    if (!this.ended) this.child.stdin.write(JSON.stringify(obj)+'\n')
  }
  call(method,params) {
    if (this.ended) return Promise.reject(new Error('Codex 已断开'))
    const id=++this.serial
    let timer
    return new Promise((resolve,reject)=>{
      timer=setTimeout(()=>{ this.pending.delete(id); reject(new Error('Codex 响应超时，请核对会话')) },45000)
      this.pending.set(id,{method,resolve,reject})
      this.send({id,method,params})
    }).finally(()=>clearTimeout(timer))
  }
  async init() {
    await this.call('initialize',{clientInfo:{name:'magpie_codex_resume',version},capabilities:{experimentalApi:true}})
    this.send({method:'initialized',params:{}})
  }
  close() {
    if (this.ended) return
    this.child.stdin.end()
    setTimeout(()=>{ if (!this.ended) this.child.kill() },5000).unref()
  }
}

export async function latest(rpc, threadId) {
  const r=await rpc.call('thread/turns/list',{threadId,limit:1,sortDirection:'desc',itemsView:'notLoaded'})
  return r.data[0]
}

async function verifyTurn(rpc,job,activeOwner=false) {
  const last=await latest(rpc,job.thread)
  // A second app-server can report the owner's in-progress turn as interrupted.
  // This exception only permits queueing an answer to a verified live question.
  // Never use it for background thread/resume or for an older completed reply.
  const live=activeOwner && job.question && ['inProgress','interrupted'].includes(last?.status)
  const eligible=job.mailReply ? last?.status==='completed' || live :
    last?.status==='failed' && (quotaError(last.error) || (job.kind==='mixed' && overload(last.error)))
  if (last?.id!==job.turn || !eligible) throw new Error('原会话已变化或未确认轮次结果，已取消发送')
}

// A desktop owner can consume the native input now or when the chat opens.
// A successful add is only a receipt, never evidence that a turn started.
export async function desktopReady(rpc,job,allowActive=false) {
  // An older server may lack queue support. Nothing has been sent yet.
  const list=await rpc.call('thread/queue/list',{threadId:job.thread,limit:1}).catch(()=>null)
  if (!Array.isArray(list?.data) || list.data.length || list.nextCursor)return false
  await verifyTurn(rpc,job,allowActive)
  return true
}

// One job can span several quota windows. Match each delivery separately.
// Old pending mail submissions used the job ID itself.
export const submissionId=job=>job.submissionId || job.id

export async function submitDesktop(rpc,job) {
  const clientUserMessageId=submissionId(job)
  const {queuedSubmission:item}=await rpc.call('thread/queue/add',{
    threadId:job.thread,clientUserMessageId,
    input:[{type:'text',text:job.mailReply ? job.text : '继续',text_elements:[]}]
  })
  if(!item?.id || item.clientUserMessageId!==clientUserMessageId)throw new Error('Codex 未确认输入编号')
  return item.id
}

export async function queuedDesktop(rpc,job) {
  const threadId=job.thread
  const list=await rpc.call('thread/queue/list',{threadId,limit:50})
  const item=list.data.find(x=>x.id && x.clientUserMessageId===submissionId(job) && (!job.queuedId || x.id===job.queuedId))
  return {item,alone:list.data.length===1 && !list.nextCursor}
}
export async function withdrawDesktop(rpc,job,pending) {
  const threadId=job.thread
  const {item}=pending ?? await queuedDesktop(rpc,job)
  if(!item?.id)return false
  // A manually edited item belongs to the user. Preserve it on cancellation,
  // expiry and automatic handoff alike.
  const input=item.input
  if(input?.length!==1 || input[0].type!=='text' || input[0].text!==(job.mailReply?job.text:'继续') || input[0].text_elements?.length)
    throw new Error('排队输入已修改或无法核实')
  const result=await rpc.call('thread/queue/delete',{threadId,queuedSubmissionId:item.id})
  return result.deleted===true
}

export async function prepare(rpc,job) {
  const options = {cwd:job.cwd, sandbox:job.readOnly ? 'read-only' : 'workspace-write', approvalPolicy:'on-request'}
  if(job.model)options.model=job.model
  if (globalThis[Symbol.for('magpie.codex.mail.v1')]?.repliesOn?.()) {
    options.config={'features.default_mode_request_user_input':true}
  }
  let result
  if (job.thread) {
    const threadId=job.thread
    await verifyTurn(rpc,job)
    result=await rpc.call('thread/resume',{...options,threadId,excludeTurns:true})
  } else {
    if(job.project){
      await checkProject(rpc,job)
      options.projectId=job.project.id
    }
    if(job.selectedModel)options.allowProviderModelFallback=false
    result=await rpc.call('thread/start',{...options,historyMode:'paginated'})
  }
  const t=result.thread
  if (!UUID.test(t.id) || (job.thread && job.thread!==t.id) || t.parentThreadId || t.attachedToThreadId || t.ephemeral ||
      result.modelProvider!==job.provider || t.status?.type==='active' || (job.model && result.model!==job.model)) {
    throw new Error('会话、路由或模型已变化，请从桌面核对')
  }
  if(job.project){
    if(!matchesProject(t,job.project))throw Error('会话、项目或工作目录与选择不符，已停止发送')
    if(job.project.title)await rpc.call('thread/name/set',{threadId:t.id,name:job.project.title})
  }
  return t.id
}

export const CONTINUE = '请在原会话中继续上次因额度用尽而中断的任务。先核对已有结果和未完成步骤，避免重复执行已经完成的操作，尤其是发送、提交和删除。若任务已经完成，请只汇报结果。'
export function startTurn(rpc,threadId,text,model) {
  return rpc.call('turn/start',{threadId,...(model?{model}:{}),input:[{type:'text',text,text_elements:[]}]})
}
