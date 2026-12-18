import {withDesktop} from './thread-view.mjs'
import {identity,sourcePicker,externalConsent} from './sources.mjs'
import {esc,renderMessage} from './prose.mjs'
import {icon} from './icons.mjs'
import {usage,usageLink,link,choice,themeIcon} from './entry.mjs'

export const person=(s,id)=>s.people.find(p=>p.id===id)
export const direct=p=>p.kind==='audit'?'report':'dm:'+p.id
export const group=s=>s.room.kind==='group'
export const session=s=>s.active.find(x=>x.room===s.room.id)
export const recent=s=>s.rooms.find(x=>x.kind==='group')?.id||'hall'
const htmlTime=(at,full=false)=>`<time datetime="${new Date(at).toISOString()}">${esc(new Intl.DateTimeFormat('zh-CN',
  {hour:'2-digit',minute:'2-digit',...(full?{year:'numeric',month:'short',day:'numeric'}:{})}).format(at))}</time>`
const face=(p,size='')=>`<span aria-hidden="true" class="face f${Number(p.avatar)%16} ${size}"></span>`
export const field=(title,name,max,value='',multi=false)=>`<label class="field">${esc(title)}
  ${multi?`<textarea required name="${name}" maxlength="${max}" rows="4">${esc(value)}</textarea>`:
    `<input required name="${name}" maxlength="${max}" value="${esc(value)}">`}</label>`
const action=(act,id='')=>`type="button" data-act="${act}" data-id="${esc(id)}"`
export const button=(act,label,symbol='',cls='bare',id='',extra='')=>`<button ${action(act,id)} class="${cls}" ${extra}>${symbol?icon(symbol):''}${esc(label)}</button>`
export const ib=(act,label,symbol,id='',cls='')=>`<button ${action(act,id)} aria-label="${esc(label)}" title="${esc(label)}" class="icon ${cls}">${icon(symbol)}</button>`
export const line=(act,title,note,symbol,id='')=>`<button ${action(act,id)} class="line">${icon(symbol)}<div><b>${esc(title)}</b>${note?`<small>${esc(note)}</small>`:''}</div>${icon('ChevronRight',16)}</button>`
export const note=text=>`<p class="hint">${esc(text)}</p>`
const chapter=(title,body)=>`<section class="chapter"><h3>${esc(title)}</h3>${body}</section>`
const empty=message=>`<p class="hint">${esc(message)}</p>`
export const assigned=()=>({mode:'smart',selected:[],invite:true,debate:true,cross:false,text:'',quote:null,excerpt:false})
const modes=[['host','只问主持','用量较少'],['smart','按议题邀请','根据问题在本机挑选'],['all','七席一起','所有常设席位'],['custom','自己选','可加入项目成员和来宾']]
const modeName=o=>o.mode==='custom'?'已选 '+o.selected.length+' 位':modes.find(m=>m[0]===o.mode)?.[1]
const lanes=[['topics','议题','MessagesSquare'],['members','私聊','UsersRound'],['projects','项目','Folders'],['records','决定','BookMarked']]
const openCount=s=>s.watching.filter(x=>x.state==='待处理'&&x.due<=Date.now()).length
function lane(s,[id,title,symbol],small=false){
  const current=id==='topics'&&group(s)||id==='members'&&!group(s)&&person(s,s.room.peer)?.kind!=='project'||id==='projects'&&person(s,s.room.peer)?.kind==='project'
  const count=id==='records'?openCount(s):0
  return button(id,title,symbol,small?'nav-small':'nav-item','',''+(current?'aria-current="page"':'')).replace('</button>',
    (count?small?'<span class="attention" aria-label="有到期事项"></span>':`<small>${count} 项到期</small>`:'')+'</button>')
}
export function rail(s){
  const groups=s.rooms.filter(r=>r.kind==='group')
  const rows=groups.map(r=>`<button ${action('room',r.id)} class="threadlink${s.room.id===r.id?' here':''}"
    title="${esc(r.title)}">${icon(r.running?'Activity':r.meeting?'Gavel':'MessageCircle',16)}<span>${esc(r.title)}</span></button>`).join('')
  const peers=s.rooms.filter(r=>r.kind==='private').slice(0,5).map(r=>person(s,r.peer)).filter(Boolean)
  return `<div class="brand"><img src="/assets/mark.svg" alt="" width="35" height="35"><strong>议事厅</strong>${ib('new','新议题','SquarePen')}</div>
    <nav aria-label="议事厅功能">${lanes.map(x=>lane(s,x)).join('')}
      <button ${action('room','report')} ${s.room.id==='report'?'aria-current="page"':''}>${icon('ShieldCheck')}独立复核</button>
    </nav><div class="navscroll">
      <div class="rail-label"><h3>最近议题</h3>${ib('new','创建议题','Plus')}</div>${rows}
      ${peers.length?`<h3>最近私聊</h3>${peers.map(p=>`<button ${action('room',direct(p))} class="rail-person${s.room.peer===p.id?' here':''}">${face(p,'sm')}<span>${esc(p.name)}</span></button>`).join('')}`:''}
    </div><div class="railfoot">${button('settings','账号与设置','Settings','rail-settings')}${ib('theme','切换明暗',themeIcon())}</div>`
}
export const dock=s=>[...lanes,['settings','设置','Settings']].map(x=>lane(s,x,true)).join('')
function header(s,focus){
  const r=s.room,peer=person(s,r.peer)
  const carry=!!s.companion
  return `<header class="topbar"><div class="tleft">${carry?'':focus?ib('focus','返回侧栏','PanelLeftOpen'):
    ib('focus','收起侧栏','PanelLeftClose','','wide')}
    ${carry?`<span class="topname carry-topic"><span>${esc(r.title)}</span></span>`:group(s)?`<button class="topname" ${action('topics')}><span>${esc(r.title)}</span>${icon('ChevronDown',16)}</button>`:
    `${ib('home','回到议题','ArrowLeft')}<button class="peername" ${action('profile',peer.id)}><b>${esc(peer.name)}</b><small>${r.kind==='report'?'独立复核':'私聊'} · AI</small></button>`}
    </div><div class="tright">
    ${group(s)?`<div class="seg" role="group" aria-label="讨论方式">${['群聊','会议'].map((name,i)=>button('mode',name,'','',String(i),'aria-pressed="'+String(r.meeting===!!i)+'"')).join('')}</div>
      ${r.meeting?ib('minutes','会议记录','NotebookPen','','narrow'):''}`:''}
    ${!carry&&peer?.source==='desktop'&&peer.bound?ib('desktop-read','刷新桌面记录','History')+ib('shortcut','打开原对话','ExternalLink',peer.id):''}
    ${carry?'':ib('handoff',s.handoff?.paired?'手机已连接':'手机接续','Smartphone','','wide'+(s.handoff?.enabled?' paired':''))}
    ${ib('more','更多操作','MoreHorizontal')}</div></header>`
}
function hello(s){
  if(group(s)){
    const chairs=s.people.filter(p=>p.kind==='seat').map(p=>`<button class="seat" ${action('profile',p.id)} title="${esc(p.description)}">${face(p,'lg')}<span>${esc(p.name)}</span></button>`).join('')
    return `<section class="welcome"><h1>${s.room.id!=='hall'?esc(s.room.title):s.room.meeting?'这次要定下什么？':'今天想商量什么？'}</h1>
      <div class="faces">${chairs}</div><p class="introline">${s.room.meeting?'先各自回答，再聊分歧。你可以随时叫停。':'选几位 AI 一起聊，或点头像单独问。'}</p></section>`
  }
  const p=person(s,s.room.peer)
  return `<section class="person-intro">${face(p,'hero-face')}<h1>${esc(p.name)}</h1>
    <p class="introline">${p.kind==='project'?esc(p.project):esc(p.description)}</p>
    <p class="hint">${p.source==='desktop'?'消息会进入这位成员的桌面原对话。':s.room.kind==='report'?'复核意见直接给你，主持看不到。':'只在这段私聊里讨论。'}</p>
    ${!s.companion&&p.source==='desktop'&&!p.bound?button('desktop-bind','绑定已有原对话','Link2','soft',p.id):''}
    ${button('profile','查看成员','UserRound','soft',p.id)}</section>`
}
const category={recovered:'原对话已核对',interject:'插话',rebuttal:'回应',moderate:'归纳',first:'',late:'停止后到达'}
const amended=(s,id)=>s.decisions.some(d=>d.amends===id)
const summary=progress=>progress.map(p=>p.name+' · '+p.status).join('　')
function message(s,m){
  const me=m.actor==='me'
  if(m.actor==='system')return `<div class="systemline">${esc(m.text)}${m.progress?`<small>${esc(summary(m.progress))}</small>`:''}${s.companion?'':(m.progress||[]).filter(x=>x.pending).map(x=>button('desktop-recheck','核对'+x.name+'的原记录','History','bare',m.id+'|'+x.id)).join('')}</div>`
  const quote=ib('quote','引用','Reply',m.id)
  const copy=ib('copy','复制','Copy',m.id)
  if(m.phase==='decision'){
    const old=amended(s,m.decision)
    return `<article class="decisionnote">${icon('Bookmark')}<div>
      <b>${old?'原决定 · 已更正':m.amends?'我的更正':'我的决定'}</b><p>${esc(m.text)}</p><small>${htmlTime(m.at,true)}</small>
      </div>${old?'':quote+ib('decision','更正决定','PencilLine',m.decision)}${copy}</article>`
  }
  const speaker=me?'我':m.name
  const phase=category[m.phase]||''
  return `<article class="message${me?' mine':''}${m.phase==='late'?' late':''}">
    ${me?'':`<button ${action('profile',m.actor)} aria-label="查看${esc(m.name)}">${face(m)}</button>`}
    <div class="msginner"><div class="author"><strong>${esc(speaker)}</strong>
      ${phase?`<span>${phase}</span>`:''}${m.stance?`<span>${esc(m.stance)}</span>`:''}${htmlTime(m.at)}</div>
    <div class="bubble">${m.excerpt?`<blockquote>${esc(m.excerpt)}</blockquote>`:''}${m.voice?(m.voice.removed?'录音已删除':button('play-recording',Math.ceil(m.voice.duration)+' 秒','AudioLines','sound-play',m.id)):(me?esc(m.text):renderMessage(m.text))}</div>
    <div class="bubble-actions">${m.desktopOnly?'':m.voice?(m.voice.removed||s.companion?'':ib('delete-recording','删除本机录音','Trash2',m.id)):((m.phase==='late'?'':quote)+copy)}${!s.companion&&!m.desktopOnly&&!m.voice&&s.room.kind==='private'&&m.phase!=='late'?ib('share','选段带回群聊','Forward',m.id):''}
    ${!s.companion&&!m.desktopOnly&&!me?ib('receipt','回复详情','Info',m.id):''}</div></div></article>`
}
function activity(s){
  if(s.readOnly)return '<div class="warning" role="alert">保存失败，已停止发言。请先导出需要保留的记录。</div>'
  const notice=s.block?`<div class="warning" role="alert">${s.block==='limit'?'已达到 ChatGPT 用量限制。':'请检查 ChatGPT 授权。'}
    ${s.companion?'请在电脑上检查。':link(usage,'管理用量','primary')+button('switch','重新登录')}</div>`:''
  const run=session(s)
  if(run)return notice+`<div class="activity" role="status"><div><b><span class="pulse"></span>${run.stopping?'正在停止':esc(run.stage)}</b>
    <small>${esc(summary(run.progress))}</small></div>${button('stop','叫停','CircleStop','stop',run.round,run.stopping?'disabled':'')}</div>`
  if(s.room.stopped)return notice+`<div class="paused"><span>已叫停</span>${button('resume','继续讨论','Play','soft')}</div>`
  if(s.active.length)return notice+`<div class="paused"><span>另一场讨论还在进行</span>${s.companion?'':button('room','返回','ArrowRight','soft',s.active[0].room)}</div>`
  return notice
}
function billing(s,o){
  const candidates=group(s)?s.people.filter(p=>o.mode==='custom'?o.selected.includes(p.id):
    o.mode==='host'?p.id==='host':p.kind==='seat'):[person(s,s.room.peer)]
  const plan=candidates.some(p=>p&&!p.external)
  const paid=candidates.some(p=>p?.metered)
  const local=candidates.some(p=>p?.external&&!p.metered)
  if(plan)return `<span>正在使用 ChatGPT 方案${paid?'，API 另计':''}</span>${usageLink()}`
  if(paid)return '<span>API 按服务商计费</span>'
  if(local)return '<span>本机模型</span>'
  return '<span>发送前核对接收方</span>'
}
function composer(s,o,fresh){
  const run=session(s)
  const blocked=s.readOnly||s.block||s.room.stopped||run?.stopping||(!run&&s.active.length>0)
  const target=group(s)?button('invite',modeName(o),'UsersRound','pick')+ib('mention','点名','AtSign'):
    button('profile',s.room.kind==='report'?'独立复核':'私聊','LockKeyhole','pick',s.room.peer)
  return `<div class="bottom">${activity(s)}
    <div class="composer${fresh?' fresh':''}">
    ${o.quote?`<div class="quote-mini"><span>引用　${esc(o.quote.text)}</span>${ib('unquote','取消引用','X')}</div>`:''}
    ${o.excerpt?`<div class="quote-mini"><span>私聊摘录 · 发送前请核对</span>${ib('discard','清除摘录','X')}</div>`:''}
    <textarea rows="1" autocapitalize="sentences" spellcheck="false" autocomplete="off" id="draft" aria-label="发言" placeholder="${run?'随时插话…':'说说你的想法…'}" maxlength="8000" ${s.readOnly?'disabled':''}>${esc(o.text)}</textarea>
    <div class="tools"><div class="tools-l">${target}</div>
    <div class="tools-r">${group(s)?ib('decision','记决定','NotebookPen'):''}${ib('voice','语音','Mic')}
    <button class="send" ${action('send')} aria-label="${run?'插话':'发送'}" title="${run?'插话':'发送'}" ${blocked||!o.text.trim()?'disabled':''}>${icon(run?'Hand':'ArrowUp',22)}</button></div></div></div>
    <div class="usage">${icon(s.companion?'Monitor':s.saved?'LockKeyhole':'Clock',14)}<span>${s.companion?'已连电脑':s.saved?'本机加密':s.account?.desktop?'原对话保留':'临时讨论'}</span>${billing(s,o)}</div></div>`
}
export function roomView(s,o,view){
  const peer=person(s,s.room.peer)
  const desk=!s.companion&&peer?.source==='desktop'&&peer.bound
  const rows=desk?withDesktop(s.messages,peer,view.desktop?.rows):s.messages
  const blank=rows.length===0
  const tools=desk?`<div class="desktop-tools">${view.desktop?.more?button('desktop-more','更早的桌面问答','ChevronUp'):''}${view.desktop?.error?note(view.desktop.error):''}</div>`:''
  const timeline=blank?hello(s):`<div class="timeline">${view.more?button('older','更早的发言','ChevronUp','soft earlier'):''}${rows.map(m=>message(s,m)).join('')}</div>`
  return `<section aria-label="${esc(s.room.title)}" class="room ${group(s)?'group':'private'}${s.room.meeting?' meeting':''}${blank?' blank':''}">
    ${header(s,view.focus)}<div class="stage"><div class="topic"><div class="feed" tabindex="0" role="region" aria-label="讨论记录">
    ${blank?'':`<h1 class="sr-only">${esc(s.room.title)}</h1>`}${tools}${timeline}</div>
    ${composer(s,o,blank&&group(s))}</div>
    ${s.room.meeting?`<aside class="minutes" aria-label="会议记录">${panel(s)}</aside>`:''}</div></section>`
}
export function panel(s){
  const invited=session(s)?.progress.map(x=>x.id)||s.messages.findLast(m=>m.requested)?.requested||[]
  const people=invited.map(id=>person(s,id)).filter(Boolean)
  const decisions=s.decisions.filter(i=>i.room===s.room.id&&!amended(s,i.id))
  const waiting=s.watching.filter(i=>i.room===s.room.id&&i.state==='待处理')
  return `<section class="meeting-panel"><h3>会议记录</h3>
    <h4>${session(s)?'正在参与':'上轮参与'}</h4>
    ${people.length?people.map(p=>`<button class="attend" ${action('profile',p.id)}>${face(p,'sm')}${esc(p.name)}<small>${esc(p.modelName)}</small></button>`).join(''):note('发送前可选参与者。')}
    <h4>决定</h4>${decisions.slice(0,4).map(i=>`<p class="muted">${esc(i.text)}</p>`).join('')||note('等你拍板。')}
    ${button('decision','记决定','NotebookPen','soft block')}
    <h4>跟进 · ${waiting.length}</h4>${waiting.slice(0,4).map(i=>`<p>${esc(i.text)}<br><small>${htmlTime(i.due,true)}</small></p>`).join('')}
    ${button('watch','添加跟进','Plus','soft block')}${s.companion?'':button('export','导出本议题','Download','bare block')}</section>`
}

export function topicList(s){
  return button('new','新议题','Plus','primary block')+chapter('最近议题',s.rooms.filter(r=>r.kind==='group')
    .map(r=>line('room',r.title,r.running?'正在讨论':r.stopped?'已叫停':r.meeting?'会议':'群聊',r.meeting?'Gavel':'MessageCircle',r.id)).join(''))
}
function peerRow(p){
  return `<div class="projectrow"><button ${action('room',direct(p))}>${face(p,'md')}<span>
    <b>${esc(p.project||p.name)}</b><small>${esc([p.project?p.name:null,p.sourceName,p.modelName].filter(Boolean).join(' · '))}</small>
    </span></button>${ib('profile','查看'+p.name,'Info',p.id)}</div>`
}
export function directory(s,projects){
  const list=kind=>s.people.filter(p=>p.kind===kind).map(peerRow).join('')
  if(projects)return note('为每个项目留一段单独的对话。')+
    button('create-project','添加项目','FolderOpen','primary block')+list('project')
  return button('add','添加 AI 成员','UserRoundPlus','soft block')+button('sources','连接服务','Network','bare block')+
    chapter('常设席位',list('seat'))+(list('guest')?chapter('来宾',list('guest')):'')+
    chapter('只向你回复',list('audit'))
}
export function profile(s,id){
  const p=person(s,id)
  return `<div class="profile">${face(p,'hero-face')}<h3>${esc(p.name)} · AI</h3>
    ${p.project?`<p>项目 · ${esc(p.project)}</p>`:''}<p class="hint">${esc(p.description)}</p></div>
    ${identity(s,p)}
    ${s.companion?'':button('room',p.kind==='audit'?'单独复核':'进入私聊','MessageCircle','primary block',direct(p))}
    ${group(s)&&p.kind!=='audit'?button('pick','在当前议题点名','AtSign','soft block',p.id):''}
    ${s.companion?'':p.source==='desktop'?line(p.bound?'shortcut':'desktop-bind',p.bound?'打开桌面原对话':'绑定已有原对话',p.bound?[p.location.project,p.location.title].filter(Boolean).join(' / '):'也可以在首次发言时新建','Link2',p.id):line('shortcut',p.location?'桌面端原对话':'关联桌面对话',p.location?[p.location.app,p.location.project,p.location.title].filter(Boolean).join(' / '):'可选，只保留入口','Link2',p.id)}
    ${s.companion?'':line('set-model','更换来源或模型',p.ready?'':'连接不可用','BrainCircuit',p.id)}${s.companion?'':line('sources','连接服务','','Network')}`
}
export function modelPicker(s,id){
  const p=person(s,id)
  return sourcePicker(s,p)+note('换来源后，新服务不会收到以前的私聊记录。已经写在成员职责里的背景会随问题发送。')
}
export function createBody(project,s,source){
  return (project?field('项目名','project',60):'')+field('AI 成员名称','name',24)+field(project?'职责与项目背景':'负责什么','description',640,'',true)+
    sourcePicker(s,{source})+note('第一次发言时，名称和职责会随问题发给所选服务。')
}
export function mentionList(s){
  return s.people.filter(p=>p.kind!=='audit').map(p=>`<button class="line" ${action('pick',p.id)}>${face(p)}<div><b>${esc(p.name)}</b>
    <small>${esc(p.project||p.modelName)}</small></div>${icon('AtSign',16)}</button>`).join('')
}
function toggle(name,label,on,help){
  return `<label class="choice"><input type="checkbox" name="${name}" ${on?'checked':''}><div><b>${label}</b><small>${help}</small></div></label>`
}
export function invitations(s,o){
  return `<label class="field">发给谁<select name="mode" id="invite-mode">${choice(modes.map(([id,name,help])=>({id,name:name+' · '+help})),o.mode)}</select></label>
    <div id="selected" ${o.mode==='custom'?'':'hidden'}>${s.people.filter(p=>p.kind!=='audit').map(p=>
    `<label class="choice"><input type="checkbox" name="member" value="${esc(p.id)}" ${o.selected.includes(p.id)?'checked':''}>${face(p,'sm')}
    <div><b>${esc(p.name)}</b><small>${esc([p.project,p.modelName].filter(Boolean).join(' · '))}</small></div></label>`).join('')}</div>
    <div id="optional" ${o.mode==='smart'?'':'hidden'}>${toggle('invite','允许补充意见',o.invite,'按需多请一位，发送前会列出名字。')}</div>
    <div id="debate" ${o.mode==='host'?'hidden':''}>${toggle('debate','有分歧就聊一轮',o.debate,'常设席位先各自回答。意见相反的两席可互相回应，主持在场时再归纳。')}</div>
    ${toggle('cross','让来宾和其他服务也参与讨论',o.cross,'允许同一轮参与者在回应、归纳时看到彼此的发言。')}
    ${note('发言中点了名，就只请点到的成员。')}`
}
export function verify(s,p,excerpt){
  const audience=p.to.map(id=>person(s,id)).map(m=>`<div class="attend">${face(m,'sm')}${esc(m.name)}${m.id===p.optional?' · 按需补充':''}<small>${esc(m.sourceName)} · ${esc(m.modelName)}</small></div>`).join('')
  return `${p.replace?'<p class="warning">会打断上一轮。已经发出的内容和用量无法撤回。</p>':''}
    ${excerpt?'<p class="warning">包含你选中的私聊摘录。</p>':''}
    <div class="excerpt">${p.voice?button('audition','试听 · '+Math.ceil(p.voice.duration)+' 秒','Play','soft'):''}${p.quote?`<blockquote>${esc(p.quote)}</blockquote>`:''}${esc(p.question)}</div>
    ${audience}<p class="hint">${p.discuss?'各自回答后可交流。':'各自回答。'}本轮最多 ${p.max} 次模型请求。</p>
    ${p.confirm?externalConsent(p):''}
    ${p.destinations.some(d=>d.source==='gpt'||d.source==='codex'||d.source==='desktop')?`<small class="under">正在使用 ChatGPT 方案 · ${usageLink()}</small>`:''}`
}
export function settings(s){
  if(s.companion)return note('这台手机只能接续当前讨论。账号、服务和完整记录由电脑管理。')+
    line('theme','切换明暗','',themeIcon())+
    line('detach','断开与电脑的连接','只断开手机，电脑上的讨论会保留','Unlink')
  return `<div class="identity"><div class="sign-symbol">${icon('UserRound')}</div><div><b>${esc(s.account.email)}</b><small>${esc(s.account.label)}</small></div></div>
    <p class="hint">${s.saved?'记录已加密保存在本机。':s.account.desktop?'临时工作区。退出后清空本地成员绑定，Codex 中的问答会保留。':'当前讨论为临时记录，退出或超时会清空。'}${s.handoff?.paired?'已配对，最长两小时。':'闲置 15 分钟或会话满 2 小时会退出。'}</p>
    ${s.account.external?'':`<p>正在使用 ChatGPT 方案 · ${usageLink()}</p>`}
    ${line('handoff','手机接续',s.handoff?.paired?'已连接 · '+s.handoff.title:s.handoff?.enabled?'等待配对':'离开电脑，用手机接着聊','Smartphone')}
    ${line('sources','连接服务','Codex、DeepSeek、Gemini、Claude 等','Network')}
    ${line('members','成员与模型','按成员选择来源','UsersRound')}
    ${line('guide','怎么用','','CircleHelp')}${line('privacy','隐私与用量','','ShieldCheck')}
    ${line('theme','切换明暗','',themeIcon())}
    ${line('switch','切换账号','退出当前工作区','LogOut')}
    ${line('exit','退出议事厅','关闭这台电脑上的本次服务','Power')}`
}
export function options(s){
  if(s.companion)return (group(s)?line('invite','邀请成员','按议题或自己选','UsersRound')+
    line('records','本场决定与跟进','','BookMarked')+line('watch','添加跟进','','CalendarClock'):
    line('profile','成员与模型','','UserRound',s.room.peer))+
    line('settings','手机连接','在电脑上管理接续','Monitor')
  return (group(s)?line('invite','邀请成员','按议题或自己选','UsersRound')+line('title','修改议题名称','','PencilLine')+
    line('decision','记决定','','NotebookPen')+line('watch','添加跟进','','CalendarClock')+
    line('export','导出本议题','另存为明文，包含引用和已转入的摘录','Download')+
    line('room','独立复核','单独对话，直接给你','ShieldCheck','report'):
    line('profile','成员与模型','','UserRound',s.room.peer)+line('home','回到议题','','ArrowLeft'))+
    line('records','决定与跟进','','BookMarked')+line('handoff','手机接续',s.handoff?.paired?'手机已连接':'','Smartphone')+line('settings','账号与设置','','Settings')
}
export function records(s){
  const roomLink=x=>button('room',s.rooms.find(r=>r.id===x.room)?.title||x.title,'ArrowUpRight','bare to-room',x.room)
  const belonging=x=>x.room===s.room.id
  const items=s.decisions.map(x=>`<article class="record">${roomLink(x)}<small>${amended(s,x.id)?'原决定 · 已更正':x.amends?'更正':'决定'} · ${htmlTime(x.at,true)}</small><p>${esc(x.text)}</p>
    ${amended(s,x.id)?'':button('decision','更正','PencilLine','soft',x.id)}</article>`).join('')
  const due=s.watching.slice().sort((a,b)=>(a.state!=='待处理')-(b.state!=='待处理')||a.due-b.due)
    .map(x=>`<article class="record">${roomLink(x)}<small>${x.state==='待处理'&&x.due<=Date.now()?'已到期':esc(x.state)} · ${htmlTime(x.due,true)}</small><p>${esc(x.text)}</p>
      ${x.state==='待处理'?(belonging(x)?button('finish','完成','Check','soft',x.id)+button('pause','暂停','Pause','bare',x.id):button('room','去处理','','soft',x.room)):''}</article>`).join('')
  return (group(s)?`<div class="choices">${button('decision','记决定','NotebookPen','soft')}${button('watch','添加跟进','Plus','soft')}</div>`:'')+
    chapter('跟进',due||empty('还没有跟进事项。'))+chapter('我的决定',items||empty('你记下的决定会留在这里。'))
}
