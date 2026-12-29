import {randomUUID} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {statSync} from 'node:fs'
import {availableProjects} from './projects.mjs'
import {getModels,modelId} from './models.mjs'
import {locate, snapshot, canResume, UUID, routed, lastRouteLimited,writerFree} from './desktop.mjs'
import {getQuota,plan,released,quotaError,overload,GRACE,deadline} from './quota.mjs'
import {executable,Rpc,prepare,startTurn,CONTINUE,desktopReady,submitDesktop,queuedDesktop,withdrawDesktop,submissionId,VERSION} from './codex.mjs'

export const LIMIT=3
const MIN=60000
const DESKTOP_GRACE=30000
const OPEN=['watch','queued','waiting','starting','running','stopping','submitted']
const NEXT=['queued','waiting']
const ACTIVE=['starting','running','stopping']
const done = j => !OPEN.includes(j.state)
const mailbox=()=>globalThis[Symbol.for('magpie.codex.mail.v1')]
const scopeChanged=j=>!!mailbox() && mailbox().s.replyScope!==j.replyScope
const isCurrent=(s,j)=>j.mailReply ? s && !s.partial && s.main && s.id===j.thread && s.turn===j.turn &&
  s.provider===j.provider && s.cwd===j.cwd && (s.status==='done' || (j.question && s.status==='active')) : canResume(s,j)
const answered=j=>j.question && mailbox()?.questionOpen?.(j.thread,j.turn,j.question)===false
function clearDelivery(j) {
  for(const key of ['submittedAt','queuedId','submissionId','queueCheckedAt','afterWithdraw','withdraw','waitForOwner'])delete j[key]
}
const publicError = err => /^(?:Codex |原会话|会话、|未找到 Codex|本机额度)/.test(err.message) ? err.message : '无法读取本地数据，请检查路径或权限'

export class Queue {
  smartDelivery=true
  constructor(store,port,api={}) {
    this.store=store
    this.port=port
    this.s=store.load()
    this.s.desktopResume ??= true
    this.cache=new Map()
    this.live=new Map()
    this.withdrawing=new Set()
    this.incoming=new Map()
    this.api={now:Date.now,locate,snapshot,writerFree,provider:()=>routed(port),file:executable,
      quota:getQuota,accountRevision:()=>null,models:()=>getModels(port),rpc:(file,onEvent,onClose)=>new Rpc(file,onEvent,onClose),...api}
    this.nextPoll=0
    this.lastHook=0
    this.q=null
    this.issue=''
    for (const j of this.s.jobs) if (ACTIVE.includes(j.state)) {
      // It is impossible to know whether a write made it across the pipe during
      // a crash. Never replay a potentially delivered message on restart.
      this.change(j,'review','服务重启，上一条消息可能已送达。请在原会话核对')
    }
    this.save()
  }
  save() {
    const retain=this.s.jobs.filter(done).sort((a,b)=>b.updated-a.updated).slice(0,40)
    this.s.jobs=this.s.jobs.filter(j=>!done(j)||retain.includes(j))
    this.store.write(this.s)
  }
  clear() {
    this.s.jobs=this.s.jobs.filter(j=>!done(j))
    this.save()
  }
  change(j,state,note) {
    j.state=state; j.note=note; j.updated=this.api.now()
    if (!NEXT.includes(state) && state!=='starting') {delete j.writerRetryAt;delete j.writerChecks;delete j.catalogRetryAt}
    if (done(j)) { delete j.text; delete j.barriers; this.cache.delete(j.id) }
  }
  set(enabled,parallel,desktopResume=this.s.desktopResume) {
    if (typeof enabled!=='boolean' || !Number.isInteger(parallel) || parallel<1 || parallel>6) throw new Error('并发范围为 1–6')
    if (typeof desktopResume!=='boolean') throw new Error('桌面续跑设置无效')
    this.s.enabled=enabled; this.s.parallel=parallel; this.s.desktopResume=desktopResume
    this.save()
  }
  desktopAllowed(j) {
    // queue/add has no model field. Never silently substitute the owner's
    // model for a deliberate choice or change settings on a live desktop.
    if(j.selectedModel)return false
    if (j.mailReply) return !!mailbox()?.desktopOn?.() && !scopeChanged(j)
    return this.s.desktopResume && !!j.kind && j.attempts<LIMIT
  }
  notifyTurn(j,turn) {
    if(!UUID.test(j.thread) || !UUID.test(turn))return
    // Background turns may be labelled "magpie" instead of "codex" at the gateway.
    try {
      const mail=mailbox()
      if(mail?.followTurn)mail.followTurn(j.thread,turn)
      else mail?.watch?.(j.thread)
    } catch {this.issue='邮件跟踪登记失败，请在邮件面板核对简报'}
  }
  submissionCancelled(j,now) {
    if (j.withdraw || !this.s.enabled) return true
    if (!j.mailReply) return !this.desktopAllowed(j)
    return now>=j.expires || scopeChanged(j) || (mailbox()?.user && !this.desktopAllowed(j))
  }
  observe(thread) {
    if (!UUID.test(thread)) return
    this.lastHook=this.api.now()
    if (this.incoming.size<256) this.incoming.set(thread,this.lastHook)
  }
  read(j,onPrevious) {
    const file=this.api.locate(j.thread)
    if (!file) return null
    const s=this.api.snapshot(file,this.cache.get(j.id),onPrevious)
    this.cache.set(j.id,s)
    return s
  }
  failure(s) {
    if (s.status!=='failed') return null
    if (s.kind) return s.kind
    return s.overloaded && lastRouteLimited(this.api.usage,s.id,s.started,s.finished) ? 'mixed' : null
  }
  async projectList(){
    const rpc=this.api.rpc(this.api.file(),()=>{},()=>{})
    try{await rpc.init();return await availableProjects(rpc)}finally{rpc.close()}
  }
  async modelList(){
    if(!this.api.provider())throw Error('请先让 Codex 连接本机 Magpie 网关')
    return this.api.models()
  }
  projectTask(project,title,text,receipt,replyScope,expires,device,model){
    const old=this.s.jobs.find(x=>x.receipt===receipt)
    if(old)return old.id
    if(!UUID.test(project?.id) || !project.root || !receipt || !replyScope || !Number.isFinite(expires) ||
        this.api.now()>=expires || !mailbox()?.projectAllowed?.(device,replyScope))throw Error('项目清单已失效')
    if(model!==undefined && !modelId(model))throw Error('无效的模型选择')
    return this.newTask(project.cwd,text,{...(model?{model,selectedModel:model}:{}),project:{id:project.id,name:project.name,root:project.root,title},
      receipt,replyScope,expires,device,source:'mail'})
  }
  newTask(cwd,text,extra={}) {
    if (typeof cwd!=='string'||!isAbsolute(cwd)||!statSync(cwd,{throwIfNoEntry:false})?.isDirectory()) throw new Error('请填写本机已存在的绝对目录')
    if (typeof text!=='string'||!text.trim()||text.length>16000) throw new Error('任务内容应为 1–16000 字')
    const provider=this.api.provider()
    if (!provider) throw new Error('请先让 Codex 连接本机 Magpie 网关')
    if (this.s.jobs.filter(j=>!done(j)).length>=128) throw new Error('队列已满')
    const j={id:randomUUID(),cwd,provider,text:text.trim(),attempts:0,source:'plugin',...extra}
    this.change(j,'queued','等待分配执行名额')
    this.s.jobs.push(j); this.nextPoll=0; this.save()
    return j.id
  }
  mailFollowup(thread,turn,text,receipt,replyScope,expires,question,model) {
    if(model!==undefined && (!modelId(model) || question))return 'invalid'
    if (!UUID.test(thread) || !UUID.test(turn) || typeof text!=='string' || !text.trim() || text.length>10000 ||
        !replyScope || !Number.isFinite(expires) || expires<=this.api.now()) return 'invalid'
    if (this.s.jobs.some(j=>j.receipt===receipt)) return 'queued'
    const j={id:randomUUID(),thread,turn,source:'mail',text,mailReply:true,receipt,replyScope,expires,attempts:0}
    const s=this.read(j)
    this.cache.delete(j.id)
    if (!s || !s.main || s.turn!==turn || s.id!==thread || !s.cwd || !s.provider) return 'stale'
    if (s.partial) return 'defer'
    if (question && typeof question==='string')j.question=question
    if (s.status==='active') {
      if(!j.question || !this.desktopAllowed(j) || !mailbox()?.questionOpen?.(thread,turn,question))return 'defer'
    }else if(s.status!=='done')return 'stale'
    // An existing observer does not own the desktop writer. Keep it alive
    // until the answer is consumed, in case the original turn fails first.
    if (this.s.jobs.some(x=>x.thread===thread && !done(x) && !(j.question && x.state==='watch' && x.turn===turn)) ||
        this.s.jobs.filter(x=>!done(x)).length>=128) return 'defer'
    Object.assign(j,{cwd:s.cwd,provider:s.provider,model:model||s.model,readOnly:s.readOnly})
    if(model)j.selectedModel=model
    this.change(j,'queued','已收到邮件回复，等待发送')
    this.s.jobs.push(j); this.nextPoll=0; this.save()
    return 'queued'
  }
  mailStatus(receipt,thread,turn) {
    // 0.1.0 notification records have only the original turn, not a receipt.
    const j=this.s.jobs.find(x=>x.source==='mail' && (x.thread===thread || (receipt && !thread)) &&
      (receipt ? x.receipt===receipt : x.turn===turn && x.mailReply))
    if (!j)return
    const state=j.writerRetryAt && NEXT.includes(j.state)?'busy':j.state
    return {state,note:j.note}
  }
  tracking(thread) {
    return this.s.jobs.find(j=>j.thread===thread && !done(j))?.state
  }
  preview(thread) {
    if(typeof thread!=='string'||!UUID.test(thread))throw Error('请选择会话或粘贴完整的 Codex 会话 ID')
    thread=thread.toLowerCase()
    if(this.tracking(thread))return {eligible:false,note:'已在任务队列中，无需重复接管'}
    const file=this.api.locate(thread)
    const s=file && this.api.snapshot(file)
    if(!s || s.partial || !s.turn)throw Error('找不到完整的本地会话，请刷新列表后重试')
    if(!s.main || s.id!==thread || !UUID.test(s.turn) || !s.cwd || !s.provider)throw Error('仅支持本机 Codex 主会话')
    const kind=this.failure(s)
    if(s.status!=='active' && !kind){
      const note=s.status==='done'?'本轮已正常完成，无需续跑':s.status==='stopped'?'本轮已手动停止，不会自动续跑':'本轮不是额度错误，不会自动续跑'
      return {eligible:false,note}
    }
    if(this.api.provider()!==s.provider)return {eligible:false,note:'原会话与当前 Magpie 路由不同，请先核对路由'}
    return {eligible:true,turn:s.turn,note:s.status==='active'?'正在运行。接管后先跟踪本轮，只有额度不足才会安排续跑。':'本轮遇到额度限制。接管后将核对额度，确认恢复后自动继续。'}
  }
  attach(thread,seen=null,expectedTurn=null) {
    const auto=seen!==null
    if (typeof thread!=='string'||!UUID.test(thread)) throw new Error('请粘贴完整的 Codex 会话 ID')
    thread=thread.toLowerCase()
    const jobs=this.s.jobs.filter(j=>j.thread===thread)
    if (jobs.some(j=>!done(j))) {
      if(jobs.some(j=>j.state==='submitted'))return true
      const prior=jobs.find(j=>j.state==='watch' || j.state==='waiting' || (j.state==='queued' && j.mailReply))
      if (!prior || !auto) return true
      const latest=this.read(prior)
      if (!latest || latest.partial) return false
      if (latest.turn===prior.turn) return true
      this.change(prior,'skipped',prior.mailReply?'检测到新一轮，取消旧回信':'检测到新一轮，取消上一轮续跑')
      this.save()
    }
    const j={id:randomUUID(),thread,attempts:0,source:'desktop'}
    const s=this.read(j)
    if (!s || s.partial || !s.turn) {
      this.cache.delete(j.id)
      if (auto) return false
      throw new Error('找不到完整的本地会话，请检查 ID 或稍后重试')
    }
    this.cache.delete(j.id)
    if (!s.main || s.id!==thread || !s.cwd || !s.provider || !UUID.test(s.turn)) throw new Error('仅支持本机 Codex 主任务')
    if(!auto && expectedTurn!==null && (expectedTurn!==s.turn || this.api.provider()!==s.provider))
      throw Error('会话轮次或路由已变化，请重新选择')
    if (auto && ((s.status!=='active' && (!s.finished || s.finished<seen-3000)) || jobs.some(old=>old.turn===s.turn))) return true
    if (auto && jobs.some(old=>old.state==='review' && old.updated>=s.started)) return true
    const kind=this.failure(s)
    if (s.status!=='active' && !kind) throw new Error('该会话未运行，最后一轮也没有额度错误')
    if (this.s.jobs.filter(j=>!done(j)).length>=128) throw new Error('队列已满')
    Object.assign(j,{turn:s.turn,cwd:s.cwd,provider:s.provider,model:s.model,readOnly:s.readOnly})
    this.cache.set(j.id,s)
    this.s.jobs.push(j)
    if (s.status==='active') this.change(j,'watch','桌面执行中，仅跟踪本轮结果')
    else this.fail(j,kind,s.finished)
    this.save()
    return true
  }
  fail(j,kind,at) {
    delete j.waitOnly
    if(j.selectedModel && !j.selectedModel.startsWith('codex/'))
      return this.change(j,'review','所选供应商返回限制，请核对供应商额度，未按 Codex 窗口重发')
    if (!kind) return this.change(j,'review','非额度错误，已停止自动续跑')
    if (j.attempts>=LIMIT) return this.change(j,'review','连续三次续跑仍未取得进展，请核对号池')
    j.kind=kind; j.failedAt=at || this.api.now(); j.barriers=[]
    delete j.confirmedLimit
    this.change(j,'waiting','号池返回限额，等待读取刷新时间')
    this.nextPoll=0
    // A fresh pre-failure reading is useful if the gateway goes down during reset.
    if (this.q && Math.abs(this.q.at-j.failedAt)<2*MIN) j.barriers=plan(this.q,j.failedAt,kind)
  }
  inspect(j) {
    const s=this.read(j)
    if (!s || s.id!==j.thread || !s.main) return this.change(j,'review','会话已归档、移动或无法读取')
    if (s.partial) return
    if (s.turn!==j.turn) return this.change(j,'skipped','已出现新一轮，取消旧的续跑')
    if (j.state==='watch') {
      if (s.status==='active') return
      const kind=this.failure(s)
      if (kind) {
        if (s.progress) j.attempts=0
        j.model=s.model; j.readOnly=s.readOnly
        this.fail(j,kind,s.finished)
      } else this.change(j,s.status==='done'?'done':'skipped',s.status==='done'?'桌面任务已完成':'手动停止或非额度错误，不续跑')
    } else if (!canResume(s,j)) this.change(j,'skipped','原会话已变化，取消旧的续跑')
  }
  readSubmission(j) {
    // The user may already have sent an adjustment before our next poll.
    let previous
    const s=this.read(j,prior=>{
      if(prior.main && prior.id===j.thread && this.matchesInput(prior,j))
        previous={turn:prior.turn,status:prior.status}
    })
    if(!s?.main || s.id!==j.thread)return s
    if(previous || (!s.partial && this.matchesInput(s,j))){
      const mail=!!j.mailReply
      if(j.question)for(const old of this.s.jobs){
        if(old!==j && old.thread===j.thread && old.state==='watch' && old.turn===j.turn)
          this.change(old,'skipped','回信已被原会话接收，转由回信任务跟踪')
      }
      if (!mail) j.attempts++
      j.turn=previous?.turn||s.turn
      this.notifyTurn(j,j.turn)
      clearDelivery(j)
      delete j.text;delete j.mailReply;delete j.question;delete j.barriers
      if(previous){
        this.change(j,previous.status==='done'?'done':'skipped','桌面已收到输入，用户已开始下一轮')
        this.observe(j.thread)
        return s
      }
      this.change(j,'watch',mail?'原会话已收到回信，桌面端正在执行':'原会话已收到“继续”，桌面端正在执行')
      this.inspect(j)
    }
    return s
  }
  matchesInput(s,j){
    const id=submissionId(j)
    return (s.turn!==j.turn || !!j.question) && (s.userClientId===id || s.inputIds?.includes(id))
  }
  checkSubmission(j,now) {
    if(this.live.has(j.id) || this.withdrawing.has(j.id))return
    const s=this.readSubmission(j)
    if(j.state!=='submitted')return
    const changed=s && !s.partial && s.turn!==j.turn
    const cancelled=this.submissionCancelled(j,now) || (s && !s.partial && !changed && (!isCurrent(s,j) || answered(j)))
    const conflict=changed && (s.userClientId || s.status!=='active' || now-s.started>5000)
    if(!cancelled && !conflict){
      if(now-(j.queueCheckedAt||j.submittedAt)<DESKTOP_GRACE)return
      if(!isCurrent(s,j) || s.status==='active')return
      if(j.waitForOwner && !this.api.writerFree(j.thread) && now-j.submittedAt<5*MIN)return
    }
    this.withdrawing.add(j.id)
    j.note=cancelled||conflict?'核对桌面队列，尝试撤回尚未执行的本条输入':'桌面尚未接收，核对能否转到后台'
    void this.reconcileSubmission(j,!!(cancelled || conflict)).catch(()=>{
      this.change(j,'review','未能核实桌面队列，输入可能仍待执行。请核对原会话，不会重发')
    }).finally(()=>{this.withdrawing.delete(j.id);this.save()})
  }
  async reconcileSubmission(j,cancelled) {
    const rpc=this.api.rpc(this.api.file(),()=>{},()=>{})
    try {
      await rpc.init()
      if(cancelled || this.submissionCancelled(j,this.api.now())) {
        if(await withdrawDesktop(rpc,j))return this.change(j,'cancelled','已从原会话撤回尚未执行的输入')
      }else{
        const pending=await queuedDesktop(rpc,j)
        const {item,alone}=pending
        if(item){
          const s=this.readSubmission(j)
          if(j.state!=='submitted')return
          if(!alone || !isCurrent(s,j) || s.status==='active' || this.api.provider()!==j.provider ||
              (j.mailReply && !mailbox()?.repliesOn?.())){
            j.queueCheckedAt=this.api.now()
            j.note=alone?'等待原轮次和投递条件确认':'队列中还有其他输入，保留顺序等待桌面接收'
            return
          }
          if(this.submissionCancelled(j,this.api.now()) || answered(j))return
          // The server must explicitly confirm deletion of this exact item.
          // A missing item could already have been consumed by the desktop.
          if(await withdrawDesktop(rpc,j,pending)){
            const latest=this.readSubmission(j)
            if(j.state!=='submitted')return
            if(this.submissionCancelled(j,this.api.now()) || answered(j))
              return this.change(j,'cancelled','已从原会话撤回尚未执行的输入')
            if(!isCurrent(latest,j) || latest.status==='active' || this.api.provider()!==j.provider)
              return this.change(j,'skipped','已撤回输入，原会话或路由已变化，不转后台')
            clearDelivery(j)
            j.afterWithdraw=true
            this.change(j,j.mailReply?'queued':'waiting','桌面未接收，已确认撤回，等待后台名额')
            this.nextPoll=0
            return
          }
        }
      }
      this.readSubmission(j)
      if(j.state!=='submitted')return
      this.change(j,'review','桌面执行结果尚未确认，请核对原会话。不会重复发送')
    }finally{rpc.close()}
  }
  eligible(j,now) {
    const q=this.q
    if(j.project){
      if(!mailbox()?.user)return false
      if(now>=j.expires || !mailbox().projectAllowed?.(j.device,j.replyScope)){
        this.change(j,'cancelled','项目清单已失效或电脑设置已更改')
        return false
      }
    }
    if(j.writerRetryAt && now<j.writerRetryAt && NEXT.includes(j.state))return false
    if(j.catalogRetryAt && now<j.catalogRetryAt)return false
    if (j.mailReply) {
      if (scopeChanged(j)) {this.change(j,'skipped','邮件设置已更改，取消旧回信');return false}
      if (now>=j.expires) {this.change(j,'skipped','回信已过期');return false}
      if (!mailbox()?.repliesOn?.()) return false
      if(j.question){
        const open=mailbox().questionOpen?.(j.thread,j.turn,j.question)
        if(open===false)this.change(j,'skipped','原问题已关闭，取消邮件回答')
        if(!open)return false
        if(!this.desktopAllowed(j) && this.read(j)?.status==='active')return false
      }
    }
    if(j.state==='queued' && j.selectedModel && !j.selectedModel.startsWith('codex/'))return true
    if (j.mailReply && !j.selectedModel) {
      // A deliberate user reply starts one normal pooled request. Stale
      // quota snapshots alone cannot demonstrate a failed pool.
      if (!q || !q.accounts.some(x=>x.valid))return true
    }
    if (!q || now-q.at>100000 || this.issue) return false
    if (j.state==='queued') return q.ready>0
    if(j.barriers?.length)j.confirmedLimit=true
    j.barriers=plan(q,j.failedAt,j.confirmedLimit?'usage':j.kind,j.barriers)
    if(j.barriers.length)j.confirmedLimit=true
    if(!j.barriers.length){
      if(j.kind!=='usage' && !j.confirmedLimit && q.ready && !q.empty)this.change(j,'review','未确认五小时窗口用尽，已停止自动发送')
      else j.note=q.accounts.length?'暂无可信刷新时间，等待新读数':'没有开启的 Codex 账号，等待启用'
      return false
    }
    j.note='按当前开启账号的最早可用窗口续跑'
    return released(j,q,now)
  }
  async tick() {
    if (this.busy) return
    this.busy=true
    try {
      const now=this.api.now()
      const before=JSON.stringify(this.s)
      for (const [id,at] of [...this.incoming]) {
        try { if (this.attach(id,at) || now-at>MIN) this.incoming.delete(id) }
        catch { this.incoming.delete(id) }
      }
      for(const j of this.s.jobs)if(j.state==='submitted'){
        try{this.checkSubmission(j,now)}catch{this.issue='无法核实桌面输入是否生效，稍后复查'}
      }
      for (const j of this.s.jobs) if (['watch','waiting'].includes(j.state) && (!this.cache.has(j.id) || this.incoming.has(j.thread) || now>=(this.cache.get(j.id).nextRead || 0))) {
        try { this.inspect(j) } catch(e) {
          if(e?.code==='SQLITE_BUSY' || e?.code==='SQLITE_LOCKED')this.issue='Codex 会话索引忙，稍后重试'
          else this.change(j,'review','本地记录格式不完整，已停止自动发送')
        }
        const cached=this.cache.get(j.id)
        if (cached) cached.nextRead=now+(j.state==='watch'?5000:20000)
      }
      if (before!==JSON.stringify(this.s)) this.save()
      const jobs=this.s.jobs.filter(j=>NEXT.includes(j.state)).sort((a,b)=>a.updated-b.updated)
      const revision=this.api.accountRevision()
      const due=jobs.some(j=>j.state==='waiting' && deadline(j)>0 && deadline(j)+GRACE<=now &&
        deadline(j)>(this.q?.at||0))
      if(now>=this.nextPoll || revision!==this.revision || (due && !this.issue)){
        this.revision=revision
        try{
          this.q=await this.api.quota()
          this.issue=''
        }catch{
          this.issue='无法读取 Magpie 账号开关及额度，稍后重查'
          this.q=null
        }
        const checked=this.api.now()
        const near=jobs.some(j=>j.state==='waiting' && deadline(j)>0 && checked>=deadline(j)-MIN)
        this.nextPoll=checked+(near?10000:jobs.length?MIN:3*MIN)
        if(this.api.accountRevision()!==revision){this.q=null;this.nextPoll=0;return}
      }
      const prev=JSON.stringify(this.s)
      const ready=jobs.filter(j=>NEXT.includes(j.state) && this.eligible(j,this.api.now()))
      if (prev!==JSON.stringify(this.s)) this.save()
      if (!this.s.enabled || !ready.length || this.live.size>=this.s.parallel || now<this.s.cooldown) return
      const j=ready[0]
      if (j.thread && !isCurrent(this.read(j),j)) {
        this.change(j,'skipped','原会话已变化，取消旧输入');this.save();return
      }
      if (this.api.provider()!==j.provider || !this.api.file()) {
        this.change(j,'review','请核对 Codex 可执行文件和本机 Magpie 路由'); this.save(); return
      }
      this.s.cooldown=this.api.now()+15000
      void this.run(j).catch(()=>{this.issue='队列写入失败，暂停自动发送';this.s.enabled=false})
    } finally { this.busy=false }
  }
  async run(j) {
    const previous=j.state
    this.change(j,'starting','核对会话和路由')
    this.save()
    const context={}
    this.live.set(j.id,context)
    const finish=(state,note,kind)=>{
      if (this.live.get(j.id)!==context) return
      mailbox()?.end?.(j.thread,context.turn)
      this.live.delete(j.id)
      context.rpc?.close()
      if (j.state==='stopping') this.change(j,'cancelled','已请求停止，请到原会话核对')
      else if (kind) this.fail(j,kind,this.api.now())
      else this.change(j,state,note)
      this.save()
    }
    try {
      if(j.selectedModel){
        let available
        try{available=await this.modelList()}catch{
          j.catalogRetryAt=this.api.now()+MIN
          return finish(previous,'模型清单暂不可用，一分钟后复查，未切换模型')
        }
        delete j.catalogRetryAt
        if(!this.live.has(j.id) || !this.s.enabled || j.state==='stopping')
          return finish(previous,'暂停发送，保留队列')
        if(!modelId(j.selectedModel) || j.selectedModel!==j.model || !available.includes(j.model))
          return finish('review','所选供应商或模型已不在本机清单中，未发送，请重新选择')
      }
      const onEvent=(method,p)=>{
        if (this.live.get(j.id)!==context || p.threadId!==j.thread) return
        if (method==='turn/started' && context.sentAt) {
          context.turn=p.turn?.id
          this.notifyTurn(j,context.turn)
        }
        if (method==='mail/question' && p.turnId===context.turn && j.state==='running') {
          try {
            const accepted=mailbox()?.ask?.(p,(answers)=>{
              if (context.turn!==p.turnId || this.live.get(j.id)!==context || j.state!=='running') return false
              if (answers) context.rpc.send({id:p.requestId,result:{answers}})
              else {
                context.attention=true
                context.rpc.send({id:p.requestId,error:{code:-32603,message:'Mail input unavailable'}})
              }
              j.note=answers?'已收到邮件回复，继续执行':'请在桌面处理提问'
              this.save()
              return true
            })
            if (accepted) { j.note='等待邮件回复'; this.save(); return true }
          } catch {}
        }
        if (method==='serverRequest/resolved') mailbox()?.resolved?.(p.threadId,p.requestId)
        if (method==='needsLocal') {
          mailbox()?.localNotice?.(j.thread,context.turn,p.requestId)
          context.attention=true; j.note='需要本机交互，后台不会代答或授权'; this.save()
        }
        if (method==='item/completed' && ['commandExecution','fileChange','mcpToolCall'].includes(p.item?.type) && p.item.status==='completed') context.progress=true
        if (method==='turn/completed' && context.sentAt && context.turn===p.turn?.id) {
          j.turn=context.turn
          this.notifyTurn(j,context.turn)
          if (context.progress) j.attempts=0
          if (context.attention) finish('review','遇到交互请求，请打开原会话处理')
          else if (p.turn.status==='completed') finish('done','任务已完成，结果保存在原会话')
          else {
            const mixed=overload(p.turn.error) && lastRouteLimited(this.api.usage,j.thread,context.sentAt,this.api.now())
            finish('review','任务停止或出现非额度错误，未自动重发',p.turn.status==='failed' && (quotaError(p.turn.error) || (mixed && 'mixed')))
          }
        }
      }
      const rpc=context.rpc=this.api.rpc(this.api.file(),onEvent,()=>j.state==='submitted'
        ?finish('submitted','桌面投递状态待核对，不重复发送')
        :finish('review','Codex 已断开，请核对执行结果'))
      await rpc.init()
      // Only a read-only hint can choose the fast path. Codex arbitrates ownership.
      const smart=!!j.thread && this.desktopAllowed(j)
      const active=!!j.question && this.read(j)?.status==='active'
      const free=smart?this.api.writerFree(j.thread):null
      let desktop=smart && !j.afterWithdraw && (active || !free)
      const queueBusy=()=>Object.assign(new Error('桌面输入队列未就绪'),{code:'DESKTOP_QUEUE_BUSY'})
      if(active && (!desktop || free!==false))throw queueBusy()
      const checkQueue=smart || j.afterWithdraw || (j.thread && j.selectedModel)
      if(checkQueue && !await desktopReady(rpc,j,active))throw queueBusy()
      let thread=j.thread
      if(!desktop){
        try {
          thread=await prepare(rpc,j)
        }catch(e){
          // A window may open between the read-only probe and resume.
          // Only an explicit pre-send writer refusal permits the native path.
          if(!smart || e.code!=='CODEX_WRITER_BUSY')throw e
          desktop=true
          j.waitForOwner=!!j.afterWithdraw
          if(!await desktopReady(rpc,j))throw queueBusy()
        }
      }
      if(checkQueue && !desktop && !await desktopReady(rpc,j))throw queueBusy()
      if (!this.live.has(j.id)) return
      if (!this.s.enabled || j.state==='stopping') {
        finish(previous,'暂停发送，保留队列'); return
      }
      if (j.thread && !isCurrent(this.read(j),j)) {
        finish('skipped','桌面已继续或会话已变化'); return
      }
      if (j.mailReply && (!mailbox()?.repliesOn?.() || scopeChanged(j) || this.api.now()>=j.expires ||
        (j.question && !mailbox().questionOpen?.(j.thread,j.turn,j.question)))) {finish('cancelled','邮件回复已关闭、已处理或过期');return}
      if (this.api.provider()!==j.provider) {finish('review','路由已变化，未发送');return}
      if(j.project && (this.api.now()>=j.expires || !mailbox()?.projectAllowed?.(j.device,j.replyScope))){
        finish('cancelled','项目清单已失效或电脑设置已更改');return
      }
      if(j.thread && smart!==this.desktopAllowed(j)){finish(previous,'投递方式已改变，等待重新核对');return}
      if(previous==='waiting' && (this.issue || this.api.accountRevision()!==this.revision || !released(j,this.q,this.api.now()))){
        this.nextPoll=0
        finish(previous,'发送前额度读数已失效，等待重新核对');return
      }
      if (desktop) {
        if(active && this.api.writerFree(j.thread)!==false)throw queueBusy()
        // Commit the never-replay state before the first byte leaves the process.
        if(!j.mailReply || j.afterWithdraw)j.submissionId=randomUUID()
        delete j.afterWithdraw
        delete j.queueCheckedAt
        j.submittedAt=this.api.now()
        this.change(j,'submitted',j.mailReply?'正在向原会话提交回信':'正在向原会话发送“继续”')
        this.save()
        j.queuedId=await submitDesktop(rpc,j)
        j.submittedAt=this.api.now()
        finish('submitted',active?'回信已进入原轮次引导队列，不抢占正在运行的任务':j.waitForOwner?'桌面仍占用会话，已重新排队等待接收':'已投递桌面，30 秒未接收将尝试撤回并转后台')
        return
      }
      const text=j.text || (smart?'继续':CONTINUE)
      delete j.project
      clearDelivery(j)
      delete j.question
      delete j.mailReply
      j.thread=thread
      if (previous==='waiting') j.attempts++
      delete j.text
      delete j.barriers
      this.change(j,'running','正在后台执行原会话')
      this.save()
      context.sentAt=this.api.now()
      const result=await startTurn(rpc,thread,text,j.selectedModel)
      if (this.live.has(j.id)) {
        context.turn=j.turn=result.turn.id
        this.notifyTurn(j,context.turn)
        this.save()
        if (j.state==='stopping') await rpc.call('turn/interrupt',{threadId:j.thread,turnId:j.turn})
      }
    } catch (e) {
      if (j.state==='submitted') {
        finish('submitted','投递结果待核对，不重复发送')
      } else if (['CODEX_WRITER_BUSY','DESKTOP_QUEUE_BUSY'].includes(e.code) && j.state==='starting' && j.thread && !context.sentAt) {
        j.writerChecks=(j.writerChecks||0)+1
        j.writerRetryAt=this.api.now()+Math.min(5*MIN,30000*2**Math.min(4,j.writerChecks-1))
        finish(previous,e.code==='DESKTOP_QUEUE_BUSY'?'桌面队列已有输入或暂不可用，保留顺序稍后复查':'原会话仍被 Codex 占用，尚未发送。释放后自动重试')
      } else finish('review',publicError(e))
    }
  }
  async cancel(id) {
    const j=this.s.jobs.find(x=>x.id===id)
    if (!j || done(j)) return
    if(j.state==='submitted'){
      j.withdraw=true;j.note='已请求撤回，已经开始的桌面任务不受影响'
      this.save()
      return
    }
    const ctx=this.live.get(id)
    if (ctx) {
      this.change(j,'stopping','正在停止后台任务'); this.save()
      if (ctx.turn) await ctx.rpc.call('turn/interrupt',{threadId:j.thread,turnId:ctx.turn})
    } else {
      this.change(j,'cancelled','已取消跟踪或排队，不影响桌面任务'); this.save()
    }
  }
  view() {
    const q=this.q
    return {version:VERSION,enabled:this.s.enabled,desktopResume:this.s.desktopResume,parallel:this.s.parallel,issue:this.issue,lastHook:this.lastHook,
      route:!!this.api.provider(),codex:!!this.api.file(),at:q?.at,ready:q?.ready,empty:q?.empty,
      accounts:q?.accounts.map(({five,week,valid})=>({five,week,valid}))||[],
      jobs:this.s.jobs.map(j=>{
        const {id,thread,cwd,state,source,note,attempts,updated,writerRetryAt,afterWithdraw}=j
        const earliest=state==='waiting' && deadline(j)?deadline(j)+GRACE:0
        const next=Math.max(writerRetryAt||0,j.catalogRetryAt||0,earliest)
        return {id,thread,cwd,state,source,note:j.selectedModel?j.selectedModel+' · '+note:note,attempts,updated,afterWithdraw:!!afterWithdraw,busy:!!writerRetryAt && NEXT.includes(state),next:next>this.api.now()?next:null}
      }).sort((a,b)=>b.updated-a.updated)}
  }
}
