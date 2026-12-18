import {esc} from './prose.mjs'
import {icon} from './icons.mjs'
import {choice,link} from './entry.mjs'
import {button,line,note,field} from './view.mjs'

const desktopNote='问答会进入同一条 Codex 原对话。点成员名片可绑定已有对话，没绑定时首次确认发言会新建。'
const codexNote='第一次发言时，议事厅在本机 Codex 新开临时对话。群聊和私聊各用一条。退出后临时对话结束，桌面端看不到它。'
const sourceTitles={desktop:'Codex 桌面原对话',gpt:'ChatGPT',codex:'Codex',gemini:'Gemini',claude:'Claude',deepseek:'DeepSeek API',
  openai:'OpenAI API',harness:'DeepSeek Harness',antigravity:'Antigravity SDK'}
const guides={
  gpt:'在首页用自己的 ChatGPT 账号登录，选一个可用模型。对话留在议事厅，不会进入 ChatGPT 聊天列表。',
  codex:'先安装 Codex。在议事厅用 ChatGPT 登录，点「私聊 → 添加 AI 成员」，把来源选成 Codex。'+codexNote,
  desktop:'在电脑的 Codex 登录自己的账号。首页选「连接本机 Codex」。点头像选「绑定已有原对话」，粘贴对话链接或编号。也可以直接发言，新对话在你确认后创建。群聊和私聊都进入这个入口。用保存口令可保留成员绑定。',
  api:'在「连接服务」里选服务商，填自己的 API 密钥和模型名。加成员时选它，发送前再确认费用。',
  engines:'DeepSeek Harness 和 Antigravity SDK 需要先接好本机模型，配置方法在下载包的 START.html 里。两者都不读取桌面账号。',
  custom:'选「自定义接口」，填服务商提供的 HTTPS 基础地址，按它支持的协议选一种。只向可信服务提交专用密钥。'
}
export function help(){
  return `<div class="guide connect-help"><p>点头像看成员来自哪个项目、用哪个服务。想两边同步，首页选「连接本机 Codex」。</p>
    ${Object.entries({desktop:'Codex 桌面原对话',gpt:'ChatGPT',codex:'Codex 临时对话',api:'DeepSeek、Gemini、Claude 和 OpenAI API',engines:'本机模型',custom:'其他服务'}).map(([key,title])=>
      `<details><summary>${title}</summary><p>${guides[key]}</p></details>`).join('')}</div>`
}
function noteFor(id){
  if(id==='gpt')return '在议事厅内用 ChatGPT 方案回答。'
  if(id==='codex')return codexNote
  if(id==='desktop')return desktopNote
  if(id==='harness'||id==='antigravity')return '由本机框架调用你指定的模型，不会连接桌面应用的聊天记录。'
  return '通过 API 发给所选服务，费用由服务商计算。'
}
export function identity(s,p){
  const last=s.messages.findLast(m=>m.actor===p.id&&m.source===p.source&&m.turnId)
  const where=p.source==='desktop'?'本机 Codex · 桌面原对话':p.source==='codex'?'本机 Codex · 临时对话':p.source==='gpt'?'议事厅 · ChatGPT 方案':'议事厅 · '+p.sourceName
  const place=p.project?'项目 / '+p.project+' / '+p.name:p.kind==='audit'?'独立复核':'私聊 / '+p.name
  return `<dl class="source-meta"><dt>位置</dt><dd>${esc(place)}</dd>
    <dt>来源</dt><dd>${esc(where)}${p.host?`<small>${esc(p.host)}</small>`:''}</dd>
    <dt>模型</dt><dd>${esc(p.modelName)}</dd>
    ${last?.threadId?`<dt>上次对话</dt><dd><code>${esc(last.threadId)}</code></dd>`:''}</dl>
    ${note(p.ready?noteFor(p.source):'当前连接不可用，请先在「连接服务」里配置。')}`
}
export function sourcePicker(s,p){
  const available=s.sources.filter(x=>x.available)
  const options=available.map(x=>({id:x.id,name:x.name+(x.host&&x.id.startsWith('custom-')?' · '+x.host:'')}))
  const selected=available.find(x=>x.id===p.source)||available.find(x=>x.id===s.defaultSource)||available[0]
  return `<label class="field">来源<select name="source" id="source-select">${choice(options,selected?.id)}</select></label>
    <div id="model-select">${modelField(s,selected?.id,p.model)}</div>
    ${button('sources','连接其他服务','Network','bare')}`
}
export function modelField(s,id,model){
  const src=s.sources.find(x=>x.id===id)
  if(!src)return note('请先连接一个服务。')
  const options=['gpt','codex'].includes(id)?s.catalog:[{id:src.model,name:src.model}]
  return `<label class="field">模型<select name="model">${choice(options,model||s.model)}</select></label>${note(noteFor(id))}`
}
export function externalConsent(p){
  const metered=p.destinations.some(d=>d.metered)
  const hosts=[...new Set(p.destinations.map(x=>x.host).filter(Boolean))]
  const materials=p.destinations.filter(d=>d.description||d.context).map(d=>
    `<details class="materials"><summary>${esc(d.name)}会收到的背景</summary><p>${esc(d.description)}</p>${d.context?`<p>${esc(d.context)}</p>`:''}</details>`).join('')
  const desktop=p.destinations.filter(d=>d.source==='desktop')
  const notice=desktop.length?`<div class="desktop-note">${desktop.map(d=>
    `<div>${esc(d.name)} · ${d.bound?'原对话'+(d.title?' / '+esc(d.title):''):'首次发送将新建 Codex 对话'}</div>`).join('')}
    <p>群聊和私聊共用上下文，问答保留在 Codex。桌面接手时会用原对话的工具权限，已开始的任务请在那里停止。</p></div>`:''
  return `${notice}${materials}<p class="hint">${hosts.length?'接收域名　'+esc(hosts.join('、'))+'。':''}发送问题、职责、引用和该成员在这里参与过的必要上下文。${p.discuss?'发言会在本轮参与者间交流。':''}</p>
    <label class="choice"><input type="checkbox" name="confirmed" required><div><b>${metered?'同意本次外发及可能产生的费用':'确认发送给以上成员'}</b></div></label>`
}
export function sources(list,gate=false){
  const labels=x=>x.available?[x.host,x.model||'可选模型'].filter(Boolean).join(' · '):'未连接'
  const order=['desktop','gpt','codex','deepseek','gemini','claude','openai','harness','antigravity']
  const sorted=[...list].sort((a,b)=>(order.includes(a.id)?order.indexOf(a.id):99)-(order.includes(b.id)?order.indexOf(b.id):99))
  return (gate?note('只使用你选的服务。临时讨论退出后清空。'):'')+
    sorted.map(x=>line('connector',x.name,labels(x),x.available?'CheckCircle2':'PlusCircle',x.id)).join('')+
    line('connector','自定义接口','Chat Completions、Responses、Messages','Network','custom')+
    button('connect-guide','接入教程','BookOpen','bare block')
}
export function externalPage(){
  return `<section class="result"><img src="/assets/mark.svg" alt="" width="52" height="52">
    <h1>用自己的服务开始</h1><p>你可以选择一家，也可以接入多家。</p>
    ${button('sources','选择服务','Network','primary')+button('switch','返回登录','ChevronLeft')}
    <div id="gate-error" role="alert" hidden></div></section>`
}
const manuals={
  deepseek:['https://platform.deepseek.com/api_keys','DeepSeek 控制台'],
  openai:['https://platform.openai.com/api-keys','OpenAI 控制台'],
  gemini:['https://aistudio.google.com/apikey','Google AI Studio'],
  claude:['https://platform.claude.com/settings/keys','Claude Console']
}
export function configureForm(src){
  const custom=src.id==='custom'||src.id.startsWith('custom-')
  const format=src.format||'chat'
  return `${custom?field('连接名称','name',28,src.name?.replace(/^自定义 · /,'')||'')+
      field('HTTPS 基础地址','base',370,src.base||'')+
      `<label class="field">接口协议<select name="format" id="format-select">${choice([
        {id:'chat',name:'OpenAI Chat Completions'},{id:'responses',name:'OpenAI Responses'},{id:'messages',name:'Anthropic Messages'}],format)}</select></label>
        <small>只填基础地址，不含查询参数或末尾的接口名。请核对域名，密钥会发往该地址。</small>`:link(...manuals[src.id])}
    ${field('模型名','model',160,src.model||'')}
    <label class="field">API 密钥<input required type="password" autocomplete="off" autocapitalize="off" spellcheck="false" name="key" minlength="8" maxlength="2048"></label>
    <label class="field" id="workspace-header" ${format==='messages'?'':'hidden'}>工作区 ID（按服务商要求填写）<input name="workspace" maxlength="150"></label>
    <p class="hint">密钥只留在本次运行中。保存配置不会发起推理，使用时可能单独计费。</p>
    <label class="choice"><input required name="confirmed" type="checkbox"><div><b>我已核对来源，使用自己的密钥</b></div></label>`
}
export function connectionDetails(src,gate){
  const id=src.id
  const ready=src.available?note('已配置。是否可用以实际发言结果为准。'):note(src.note)
  return `${ready}${note(guides[id]||(['harness','antigravity'].includes(id)?guides.engines:noteFor(id)))}
    ${src.host?note(src.host):''}${src.model?note('模型 · '+src.model):''}
    ${src.available?(gate?button('use-source','用此服务进入','ArrowRight','primary block',id):button('add','添加 AI 成员','UserRoundPlus','primary block',id)):''}
    ${src.metered?button('configure','配置连接','Settings','soft block',id):''}
    ${button('sources','返回连接列表','ArrowLeft','bare block')}`
}
export function receipt(m){
  return `<dl class="source-meta"><dt>成员</dt><dd>${esc(m.name)}</dd>
    <dt>来源</dt><dd>${esc(m.sourceName||sourceTitles[m.source]||'ChatGPT')}</dd>
    <dt>模型</dt><dd>${esc(m.model)}</dd>
    ${m.threadId?`<dt>对话</dt><dd><code>${esc(m.threadId)}</code></dd>`:''}
    ${m.verifiedAt?'<dt>原对话</dt><dd>已从 Codex 核对问答</dd>':''}
    <dt>回执</dt><dd><code>${esc(m.turnId)}</code></dd></dl>`
}
