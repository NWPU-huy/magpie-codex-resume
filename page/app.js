const $ = id=>document.getElementById(id)
document.documentElement.classList.toggle('dark', new URLSearchParams(location.search).get('theme')==='dark')
const key = document.querySelector('meta[name=instance]').content
const labels = {watch:'跟踪中',queued:'等待启动',submitted:'待桌面确认',waiting:'等待刷新',starting:'核对会话',running:'执行中',stopping:'正在停止',review:'需检查',skipped:'已跳过',cancelled:'已取消',done:'已完成'}
let current, promptError='', busy=false, saving=false, names=new Map()
const date = n=>n?new Date(n).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}):'—'
function element(tag,text,css='') {
  const el=document.createElement(tag)
  el.textContent=text
  el.className=css
  return el
}
function report(message) {
  $('alert').hidden=!message
  $('alert').textContent=message
}
function render(s) {
  current=s
  $('toggle').disabled=false
  $('toggle').textContent=s.enabled?'暂停自动发送':'开启自动发送'
  $('toggle').className=s.enabled?'':'primary'
  $('parallel').value=String(s.parallel)
  $('desktop').checked=s.desktopResume!==false
  $('desktop').disabled=saving
  $('accounts').textContent=s.accounts.length
  $('empty').textContent=s.empty??'—'
  $('pending').textContent=s.jobs.filter(j=>['waiting','queued','submitted'].includes(j.state)).length
  $('running').textContent=s.jobs.filter(j=>['running','starting','stopping'].includes(j.state)).length+' / '+s.parallel
  const resets=s.accounts.filter(a=>a.valid && a.five?.reset>s.at).map(a=>a.five.reset)
  $('read').textContent='更新于 '+date(s.at)+' · '+(s.ready??0)+' 个账号显示有余量'+
    (resets.length?' · 最早五小时刷新 '+date(Math.min(...resets)):'')
  $('last').textContent=s.lastHook?'最近收到主会话请求 '+date(s.lastHook):'等待本机 Codex 请求'
  report(promptError || s.issue || (!s.codex?'未找到 Codex CLI，请检查安装路径。':!s.route?'请先在 Magpie 里连接 Codex。':!s.enabled?'已暂停自动发送，继续记录本机任务状态。':''))
  $('cards').replaceChildren(...s.accounts.map(({five,week,valid},i)=>{
    const row=element('div','','row')
    row.append(element('span','窗口 '+(i+1)),element('span',valid?'5 小时剩余 '+five.left+'%':'读数无效'),element('span',valid&&week?'周剩余 '+week.left+'%':'—'),element('span','重置 '+date(five?.reset)))
    return row
  }))
  const jobs=s.jobs.filter(j=>j.state!=='done' || j.source!=='desktop' || j.attempts)
  for(const j of jobs) if(j.thread && !names.has(j.thread)) void lookupName(j)
  const rows=jobs.map(j=>{
    const row=element('article','','job'),body=element('div','','body')
    const attention=['review','waiting','queued'].includes(j.state)
    const state=j.busy?'等待投递':j.afterWithdraw && ['waiting','queued'].includes(j.state)?'等待后台':labels[j.state]
    body.append(element('span',state,'pill'+(attention?' warm':'')),element('span','  '+(j.source==='plugin'?'插件':j.source==='mail'?'回信':'桌面')+' · '+date(j.updated),'muted'),element('div',j.cwd?lastFolder(j.cwd):'Codex','name'))
    if(j.thread) body.append(element('div',names.get(j.thread)||'正在读取工作文件夹和聊天名称…','info'))
    body.append(element('div',j.note+(j.next?' · 预计复查 '+date(j.next):'')+(j.attempts?' · 已续跑 '+j.attempts+' 次':''),'muted'))
    row.append(body)
    if(['waiting','watch','queued','starting','running','submitted'].includes(j.state)) {
      const btn=element('button',j.state==='running'?'停止执行':j.state==='watch'?'取消跟踪':j.state==='submitted'?'尝试撤回':'取消排队')
      btn.onclick=()=>api('cancel',{id:j.id})
      row.append(btn)
    }
    return row
  })
  if(!rows.length) {
    const empty=element('div','还没有需要续跑的任务')
    empty.id='blank'
    empty.append(element('p','本机 Codex 经 Magpie 发出请求后会自动跟踪，也可以手动接管已有会话。','muted'))
    rows.push(empty)
  }
  $('jobs').replaceChildren(...rows)
}
function lastFolder(path) { return path.replaceAll('\\','/').replace(/\/+$/,'').split('/').at(-1)||'Codex' }
async function lookupName(j) {
  if(names.has(j.thread))return
  names.set(j.thread,'')
  const fallback=(j.cwd?lastFolder(j.cwd):'Codex')+' · 未命名聊天'
  try {
    const r=await fetch('/name?thread='+encodeURIComponent(j.thread)+'&cwd='+encodeURIComponent(j.cwd||''),{headers:{'X-Resume-UI':key}})
    const data=await r.json();names.set(j.thread,data.name||fallback)
  }catch{names.set(j.thread,fallback)}
  if(current)render(current)
}
async function request(action,payload) {
  const r=await fetch('/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Resume-UI':key},body:JSON.stringify(payload)})
  if(r.status===403)throw Error('本机服务已重启，请重新打开页面。')
  const data=await r.json()
  if(!r.ok)throw Error(data.error)
  return data
}
async function api(action='status',payload={}) {
  if (busy && action==='status') return
  busy=true
  if (action!=='status') promptError=''
  if (action==='settings') saving=true
  try {
    const data=await request(action,payload)
    render(data)
    return true
  } catch(e) { report(promptError=e.message==='Failed to fetch'?'本机服务连接中断，请重新打开页面。':e.message) }
  finally { busy=false;if(action==='settings')saving=false }
}
$('toggle').onclick=()=>api('settings',{enabled:!current.enabled,parallel:current.parallel,desktopResume:current.desktopResume!==false})
$('parallel').onchange=()=>api('settings',{enabled:current.enabled,parallel:Number($('parallel').value),desktopResume:current.desktopResume!==false})
$('desktop').onchange=()=>api('settings',{enabled:current.enabled,parallel:current.parallel,desktopResume:$('desktop').checked})
$('refresh').onclick=()=>api('refresh')
$('clear').onclick=()=>api('clear')
let generation=0,searchTimer
function closePicker(){
  generation++
  clearTimeout(searchTimer)
  $('picker').hidden=true
  $('choices').replaceChildren()
  $('thread').value=''
  $('confirm').onclick=null
}
async function inspectChoice(thread,title){
  const seq=++generation
  $('browse').hidden=true
  $('selection').hidden=false
  $('chosen').textContent=title
  $('chosen-id').value=thread
  $('copy').textContent='复制 ID'
  $('eligibility').textContent='正在核对原会话…'
  $('confirm').disabled=true
  $('back').focus()
  try{
    const state=await request('preview',{thread})
    if(seq!==generation)return
    $('chosen').textContent=state.name||title
    $('eligibility').textContent=state.note+(state.eligible && !current?.enabled?' 当前已暂停自动发送。':'')
    if(!state.eligible)return
    $('confirm').disabled=false
    $('confirm').onclick=async()=>{
      if(seq!==generation)return
      $('confirm').disabled=true
      const ok=await api('attach',{thread,turn:state.turn})
      if(seq!==generation)return
      if(ok){closePicker();$('track').focus()}
      else $('eligibility').textContent=promptError||'接管失败，请重新选择'
    }
  }catch(e){if(seq===generation)$('eligibility').textContent=e.message}
}
function searchChoices(delay=0){
  const seq=++generation,query=$('thread').value.trim()
  clearTimeout(searchTimer)
  $('choices').replaceChildren()
  $('matches').textContent='正在读取本机会话…'
  searchTimer=setTimeout(async()=>{
    const exact=/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(query)
    try{
      const {items,more}=await request('sessions',{query})
      if(seq!==generation)return
      const rows=items.map(item=>{
        const row=element('button','','choice')
        const body=element('span','','body')
        body.append(element('strong',item.name),element('small',item.folder+' · '+date(item.updated)+' · '+item.thread.slice(0,8)))
        row.append(body,element('span',item.tracking?'已在队列':'查看 ›',item.tracking?'pill':'select-link'))
        row.onclick=()=>inspectChoice(item.thread,item.name)
        return row
      })
      $('choices').replaceChildren(...rows)
      $('matches').textContent=rows.length?(more?'按最近更新显示前 30 条，可输入关键词缩小范围。':'找到 '+rows.length+' 个本机主会话'):'未找到匹配的本机主会话，请换个关键词或粘贴完整 ID。'
      if(rows.length || !exact)return
    }catch(e){
      if(seq!==generation)return
      $('matches').textContent=e.message
      if(!exact)return
    }
    const check=element('button','按完整 ID 核对会话','link')
    check.onclick=()=>inspectChoice(query.toLowerCase(),'按 ID 核对')
    $('choices').append(check)
  },delay)
}
function browse(){
  $('add').hidden=$('selection').hidden=true
  $('picker').hidden=$('browse').hidden=false
  $('thread').focus()
  searchChoices()
}
$('copy').onclick=async()=>{
  const field=$('chosen-id'),seq=generation
  try{
    await navigator.clipboard.writeText(field.value)
    if(seq===generation)$('copy').textContent='已复制'
  }catch{
    if(seq!==generation)return
    field.focus();field.select()
    $('copy').textContent='按 Ctrl+C'
  }
}
$('new').onclick=()=>{closePicker();$('add').hidden=false;$('cwd').focus()}
$('track').onclick=$('back').onclick=browse
$('thread').oninput=()=>searchChoices(180)
$('reload').onclick=()=>searchChoices()
$('dismiss').onclick=()=>{closePicker();$('track').focus()}
$('close').onclick=()=>{ $('add').hidden=true;promptError='';report('') }
$('add').onsubmit=async e=>{
  e.preventDefault()
  $('submit').disabled=true
  const ok=await api('create',{cwd:$('cwd').value.trim(),text:$('text').value})
  $('submit').disabled=false
  if(ok){$('add').hidden=true;$('text').value=''}
}
api()
setInterval(()=>{ if (!document.hidden) api() },4000)
