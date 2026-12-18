const $ = id=>document.getElementById(id)
document.documentElement.classList.toggle('dark', new URLSearchParams(location.search).get('theme')==='dark')
const key = document.querySelector('meta[name=instance]').content
const labels = {watch:'跟踪中',queued:'等待启动',submitted:'待桌面确认',waiting:'等待刷新',starting:'核对会话',running:'执行中',stopping:'正在停止',review:'需检查',skipped:'已跳过',cancelled:'已取消',done:'已完成'}
let current, mode, promptError='', busy=false, saving=false, names=new Map()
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
  $('read').textContent='更新于 '+date(s.at)+' · '+(s.ready??0)+' 个账号显示有余量'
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
    body.append(element('span',j.busy?'等待会话释放':labels[j.state],'pill'+(attention?' warm':'')),element('span','  '+(j.source==='plugin'?'插件':j.source==='mail'?'回信':'桌面')+' · '+date(j.updated),'muted'),element('div',j.cwd?lastFolder(j.cwd):'Codex','name'))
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
async function api(action='status',payload={}) {
  if (busy && action==='status') return
  busy=true
  if (action!=='status') promptError=''
  if (action==='settings') saving=true
  try {
    const r=await fetch('/'+action,{method:'POST',headers:{'Content-Type':'application/json','X-Resume-UI':key},body:JSON.stringify(payload)})
    if(r.status===403){report('本机服务已重启，请重新打开页面。');return}
    const data=await r.json()
    if (!r.ok) throw new Error(data.error)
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
function form(action) {
  mode=action
  $('add').hidden=false
  $('path').hidden=$('message').hidden=mode==='attach'
  $('session').hidden=mode==='create'
  $('hint').textContent=mode==='create'?'沿用 Codex 当前路由。等待期间任务说明会保存在本机队列中，执行时只允许工作区写入。':'仅接管正在执行或因用量限制失败的会话。已经手动继续的旧轮次将自动跳过。'
  $(mode==='create'?'cwd':'thread').focus()
}
$('new').onclick=()=>form('create')
$('track').onclick=()=>form('attach')
$('close').onclick=()=>{ $('add').hidden=true;promptError='';report('') }
$('add').onsubmit=async e=>{
  e.preventDefault()
  $('submit').disabled=true
  const ok=await api(mode,mode==='create'?{cwd:$('cwd').value.trim(),text:$('text').value}:{thread:$('thread').value.trim()})
  $('submit').disabled=false
  if(ok){$('add').hidden=true;$('text').value='';$('thread').value=''}
}
api()
setInterval(()=>{ if (!document.hidden) api() },4000)
