import * as C from './sources.mjs'
import * as P from './phone.mjs'
import {AudioPanel} from './audio-ui.mjs'
import * as V from './view.mjs'
import * as E from './entry.mjs'
import {esc} from './prose.mjs'
import {displayRoom} from './editor.mjs'

const $=id=>document.getElementById(id)
const gate=$('gate'),shell=$('shell'),work=$('work'),sheet=$('sheet')
const pause=ms=>new Promise(r=>setTimeout(r,ms))
const reentry='room.handoff'
let tab='',epoch=0,step='opening',pendingURL='',pendingId='',account=null,models=[]
let external=[],picked='',memberDraft=null,media=null,approval=''
let s=null,drafts=new Map(),old=[],more=false,focus=false,busy=false,submit,locked=false
let notice,heartbeat,lastTouch=0,lastIdlePrompt=0,lastRealInput=Date.now(),ticketId=0,composing=false
const companion=P.companion
let lost=false,phoneUntil=0,phoneTimer,checkingPhone=false,retryIn=500,pendingSend=null
function maskPhone(){
  if(!companion||!tab||step==='closed'||lost)return
  lost=true
  ticketId++
  approval=''
  media?.stop()
  clearDialog()
  $('lost').hidden=false
  shell.inert=true
  gate.inert=true
  $('toast').classList.remove('show')
  document.body.classList.add('offline')
  schedule()
}
function unmask(){
  lost=false
  retryIn=500
  $('lost').hidden=true
  shell.inert=false
  gate.inert=false
  document.body.classList.remove('offline')
}
function disconnect(){
  P.saveResume()
  clearTimeout(phoneTimer)
  unmask()
  end('手机连接已结束','如需继续，请在电脑上重新开启手机接续。')
}
async function connectPhone(action,body){
  const generation=epoch
  let res
  try{res=await request(action,body,'',{signal:AbortSignal.timeout(11000)})}
  catch{throw issue('没有连上电脑。请检查两端的 Tailscale 后重试。')}
  if(generation!==epoch)throw ignore
  if(res.status===401||res.status===410||res.status===403){
    disconnect()
    return
  }
  const info=await res.json()
  if(generation!==epoch)throw ignore
  if(!res.ok||!info.tab||!info.resume)throw issue(info.error||'连接失败，请确认两端的 Tailscale 都在线。')
  tab=info.tab
  phoneUntil=Date.now()+info.remaining
  phoneTimer=setTimeout(disconnect,info.remaining)
  const kept=P.saveResume(info.resume)
  gate.replaceChildren()
  step='ready'
  await refresh()
  if(!kept)toast('浏览器禁止保存重连凭证。请保持手机页面开启。')
}
async function openPhone(){
  step='pair'
  loginScreen(P.join())
  const resume=P.takeResume()
  if(!resume)return
  try{await connectPhone('resume',{resume})}
  catch(e){
    if(e!==ignore)showError(issue('暂时无法重新连接，请确认网络后刷新页面。'))
  }
}
function displayPair(info){
  if(!info.enabled){
    clearDialog()
    return toast('手机接续已关闭。')
  }
  dialog(info.paired?'手机接续':'扫码接着聊',P.current(info))
  sheet.dataset.carry=info.paired?'paired':'pair'
  if(!info.paired)P.draw(info.origin)
}
async function preparePhone(){
  const info=await api('handoff-info')
  if(info.enabled)return displayPair(info)
  const current=context()
  dialog('手机接续',P.introduction(s.room),'开启本场接续',async()=>{
    const result=await api('handoff-start',{...current,confirmed:true})
    await refresh(undefined,true)
    displayPair(result)
  })
}
async function reconnect(){
  if(checkingPhone||!lost||!tab||busy)return
  if(Date.now()>=phoneUntil)return disconnect()
  checkingPhone=true
  try{
    const {lastSent}=await api('resync')
    await refresh(undefined,true)
    if(!tab||step==='closed')return
    let info='已同步最新记录，没有自动重发。'
    if(pendingSend){
      const {receipt,p,o}=pendingSend
      if(lastSent===receipt){
        clearSent(p,o)
        resizeDraft()
        info='电脑已收到刚才的发言，没有重复发送。'
      }else info=p.voice?'电脑未确认收到这条语音。请先核对记录。':'电脑未确认收到，已保留草稿。请先核对记录。'
      pendingSend=null
    }
    unmask()
    toast(info)
  }catch{retryIn=Math.min(12000,retryIn*2)}
  finally{checkingPhone=false;schedule()}
}
if(companion){
  window.addEventListener('offline',maskPhone)
  window.addEventListener('online',()=>{retryIn=500;reconnect()})
}
const draft=()=>{
  const id=s.room.id
  if(!drafts.has(id))drafts.set(id,V.assigned())
  const o=drafts.get(id)
  if(!o.chosen&&V.group(s)&&(s.account?.desktop||companion&&s.people.some(m=>m.source==='desktop')))
    o.mode=s.room.meeting?'smart':'host'
  return o
}
const context=()=>({id:s.room.id,revision:s.room.revision})
const ignore=Symbol('cancelled')
const remember=!companion&&location.hash.startsWith('#open=')?new URLSearchParams(location.hash.slice(1)).get('open'):''
history.replaceState(null,'','/')
document.documentElement.dataset.theme=matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light'
function toast(message){
  const box=$('toast')
  box.textContent=message
  box.classList.add('show')
  clearTimeout(notice)
  notice=setTimeout(()=>{box.classList.remove('show');box.textContent=''},3600)
}
function errorText(e){
  return e?.known?e.message:'这次操作没有完成。请检查本机应用是否仍在运行。'
}
function showError(e){
  if(e===ignore||step==='closed')return
  const box=sheet.open?$('form-error'):$('gate-error')
  if(!box)return toast(errorText(e))
  box.textContent=errorText(e)
  box.hidden=false
  box.scrollIntoView({block:'nearest'})
}
const issue=message=>Object.assign(new Error(message),{known:true})
function request(action,data,key,options={}){
  return fetch('/api/'+action,{method:'POST',cache:'no-store',credentials:'omit',redirect:'error',
    headers:{'Content-Type':'application/json','X-Council':'1','X-Council-Session':key},
    body:JSON.stringify(data),...options})
}
async function api(action,data={}){
  const version=epoch,key=tab
  if(!key||step==='closed')throw ignore
  let res
  try{
    res=await request(action,data,key,{signal:AbortSignal.timeout(companion?(action==='voice-preview'?26000:8500):action==='desktop-enter'||action==='enter'||action==='logout'||action==='shutdown'?60000:27000)})
    if(version!==epoch||key!==tab)throw ignore
  }catch(e){
    if(e===ignore||version!==epoch)throw ignore
    if(companion){maskPhone();throw ignore}
    if(['ping','status','logout','shutdown','enter','desktop-enter'].includes(action)){
      end('连接已结束','请从电脑重新打开议事厅。',!!account||!!s)
      throw ignore
    }
    throw e
  }
  if(companion&&[401,403,410].includes(res.status)){
    disconnect()
    throw ignore
  }
  if(companion&&res.status>=500){maskPhone();throw ignore}
  if(res.status===401||res.status===410){
    end('这次会话已结束','请从电脑重新打开议事厅。',true)
    throw ignore
  }
  let dataOut
  try{dataOut=await res.json()}catch(e){
    if(companion){maskPhone();throw ignore}
    throw e
  }
  if(version!==epoch||key!==tab)throw ignore
  if(!res.ok)throw Object.assign(issue(dataOut.error||'请稍后再试。'),{code:dataOut.code,status:res.status})
  return dataOut
}
function clearDialog(){
  media?.cancel()
  if(approval&&tab&&step==='ready')api('discard',{ticket:approval}).catch(()=>{})
  approval=''
  if(sheet.open)sheet.close()
  sheet.replaceChildren()
  delete sheet.dataset.member
  delete sheet.dataset.carry
  submit=null
  locked=false
}
function forget(){
  epoch++
  desktopView=null
  media?.close()
  media=null
  approval=''
  clearTimeout(heartbeat)
  clearTimeout(notice)
  clearDialog()
  account=s=null
  external=[]
  picked=''
  memberDraft=null
  pendingSend=null
  pendingURL=pendingId=''
  models=[]
  old=[]
  drafts.clear()
  lastIdlePrompt=0
  focus=composing=false
  ticketId++
  $('toast').textContent=''
  $('toast').classList.remove('show')
  for(const n of [work,$('dock'),$('rail'),gate])n.replaceChildren()
  delete work.dataset.room
  shell.className=''
  shell.hidden=true
  gate.hidden=false
  document.title='议事厅 · Council Room'
}
function end(title,message,remote=false){
  tab=''
  step='closed'
  forget()
  gate.innerHTML=E.result(title,message,remote)
}
function keyValue(){
  const bytes=crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_').replace(/=+$/,'')
}
// Local refresh and private phone reload use separate single-use grants.
// Never put an OAuth token, API key, draft or archive password in storage.
window.addEventListener('pagehide',()=>{
  if(tab&&!companion&&step!=='closed'){
    try{
      const key=keyValue()
      sessionStorage.setItem(reentry,key)
      request('park',{key},tab,{keepalive:true}).catch(()=>{})
    }catch{request('shutdown',{},tab,{keepalive:true}).catch(()=>{})}
  }
  clearTimeout(phoneTimer)
  tab=''
  step='closed'
  forget()
})
window.addEventListener('pageshow',e=>{if(e.persisted)location.reload()})
async function claim(){
  let proof=remember
  try{
    proof||=sessionStorage.getItem(reentry)
    sessionStorage.removeItem(reentry)
  }catch{}
  if(!/^[\w-]{43}$/u.test(proof||''))throw issue('请从电脑启动议事厅，使用新打开的页面。')
  const until=Date.now()+11500
  for(let n=0;;n++){
    const res=await request('claim',{proof},'',{signal:AbortSignal.timeout(3000)})
    if(res.ok){
      const x=await res.json()
      tab=x.tab
      return
    }
    if(res.status===429&&Date.now()<until){await pause(550);continue}
    if(n<4&&res.status===401&&!remember){await pause(90*(n+1));continue}
    throw issue('链接已用过或过期。请从电脑重新打开议事厅。')
  }
}
function dialog(title,content,label='',onSubmit=null,{required=false,danger=false}={}){
  if(sheet.open)sheet.close()
  delete sheet.dataset.member
  delete sheet.dataset.carry
  submit=onSubmit
  locked=required
  sheet.innerHTML=`<form id="sheet-form" autocomplete="off">
    <div class="mtop"><h2 id="sheet-title">${esc(title)}</h2>${required?'':V.ib('close','关闭','X')}</div>
    <div class="mbody">${content}<div role="alert" id="form-error" hidden></div></div>
    ${label?`<div class="mfoot">${required?'':V.button('close','取消')}<button type="submit" class="${danger?'stop':'primary'}">${esc(label)}</button></div>`:''}</form>`
  sheet.showModal()
  const scroll=sheet.querySelector('.mbody')
  if(scroll.scrollHeight>scroll.clientHeight)scroll.tabIndex=0
  if(label)sheet.querySelector('.mbody input:not([type="checkbox"]),.mbody textarea')?.focus({preventScroll:true})
}
sheet.addEventListener('cancel',e=>{
  e.preventDefault()
  if(!locked&&!busy)clearDialog()
})
sheet.addEventListener('click',e=>{
  if(e.target!==sheet||locked||busy)return
  const r=sheet.getBoundingClientRect()
  if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)clearDialog()
})
async function guard(fn){
  if(busy)return
  busy=true
  document.body.setAttribute('aria-busy','true')
  const b=sheet.open?sheet.querySelector('[type="submit"]'):gate.querySelector('[type="submit"]')
  if(b)b.disabled=true
  try{
    if($('form-error'))$('form-error').hidden=true
    await fn()
  }catch(e){
    showError(e)
    if(s&&!lost&&e!==ignore)await refresh(undefined,true).catch(()=>{})
  }finally{
    if(b)b.disabled=false
    busy=false
    document.body.removeAttribute('aria-busy')
    schedule()
  }
}
function loginScreen(html){
  gate.innerHTML=html
  gate.hidden=false
  shell.hidden=true
}
async function login(data){
  const {url}=await api('login',data)
  const target=new URL(url)
  if(target.origin!=='https://auth.openai.com'||target.pathname!=='/api/accounts/authorize')
    throw issue('登录地址无效，请重启应用。')
  pendingId=data.id
  pendingURL=url
  step='waiting'
  loginScreen(E.signing(url))
  window.open(url,'_blank','noopener,noreferrer')
}
async function catalog(){
  loginScreen(E.accountCard(account,[],'',true))
  let problem=''
  try{models=(await api('catalog')).catalog}
  catch(e){if(e===ignore)throw e;problem=errorText(e)}
  loginScreen(E.accountCard(account,models,problem))
}
async function status(){
  const next=await api('status')
  if(next.stage==='leaving')return
  if(next.stage==='waiting'&&step==='waiting')return
  step=next.stage
  if(step==='waiting')return loginScreen(E.signing(pendingURL))
  pendingURL=''
  if(step==='external'){
    external=next.sources
    loginScreen(C.externalPage())
    return listSources()
  }
  if(step==='choose')return loginScreen(E.choose(next.list,next.error,pendingId,next.retry))
  if(step==='confirm'){
    account=next.account
    loginScreen(E.accountCard(account,[],'',account.enabled))
    if(!account.enabled)return
    if(account.welcome){
      dialog('使用你的 ChatGPT 方案',`<p class="hint">议事厅的 AI 发言会使用你的 ChatGPT 方案。你可以在 ChatGPT 设置里${E.usageLink()}。</p>`,'知道了',async()=>{
        await api('welcome')
        clearDialog()
        await catalog()
      },{required:true})
      return
    }
    return catalog()
  }
  if(step==='ready')return refresh()
}
let desktopView=null
function desktopPeer(){
  if(!s?.account?.desktop||companion||V.group(s))return null
  const member=V.person(s,s.room.peer)
  return member?.source==='desktop'&&member.bound?member.id:null
}
async function readDesktop(older=false,manual=false){
  const member=desktopPeer()
  if(!member||document.hidden||V.session(s)||composing||step!=='ready')return
  const view=desktopView??={member,rows:[],more:null}
  if(view.member!==member||view.pending||older&&!view.more)return
  const id=s.room.id
  view.pending=true
  view.last=Date.now()
  try{
    const result=await api('desktop-history',{id,cursor:older?view.more:undefined})
    if(desktopView!==view||desktopPeer()!==member||document.hidden||V.session(s)||s.room.id!==id)return
    const preserve=older||!manual&&view.rows.length>12&&view.rows.some(t=>result.turns.some(r=>r.turnId===t.turnId))
    const rows=preserve?[...view.rows,...result.turns]:result.turns
    view.rows=[...new Map(rows.map(r=>[r.turnId,r])).values()]
    if((older||!preserve))view.more=result.more
    view.error=''
    if(manual)toast('已核对桌面原对话。')
  }catch(e){
    if(e===ignore||view!==desktopView)return
    view.error='暂时读不到桌面记录，请核对本机登录。'
    view.rows=[];view.more=null
  }finally{
    view.pending=false
    if(view===desktopView&&s&&member===desktopPeer()&&!composing&&!sheet.open&&!document.hidden)paint(true,older)
  }
}
function desktopLogin(){
  dialog('连接本机 Codex',V.note('请先在这台电脑的 Codex 登录自己的 ChatGPT 账号。现有对话由你逐个绑定，问答保存在对应原对话，会使用方案用量。')+
    '<label class="choice"><input name="keep" id="keep-desktop" type="checkbox"><div><b>加密保存或打开工作区</b><small>保留成员绑定、议题和决定。留空时，退出后只在 Codex 留下问答。</small></div></label>'+
    '<div id="desktop-fields" hidden><label class="field">保存口令<input name="passphrase" autocomplete="off" type="password" maxlength="256"></label>'+
    '<label class="field">再输入一次<input name="repeat" type="password" autocomplete="off" maxlength="256"></label>'+
    V.note('另设 10 至 128 个字符。再次打开用同一个口令。忘记后无法恢复。')+'</div>',
    '用当前账号连接',async f=>{
      const keep=f.has('keep'),word=f.get('passphrase')
      if(keep&&(Array.from(word).length<10||Array.from(word).length>128||word!==f.get('repeat')))throw issue('请输入两遍相同的保存口令，10 至 128 个字符。')
      const data={confirmed:true,mode:keep?'encrypted':'temporary'}
      if(keep)data.passphrase=word
      for(const field of sheet.querySelectorAll('[type=password]'))field.value=''
      const result=await api('desktop-enter',data)
      clearDialog()
      tab=result.tab;step='ready';lastRealInput=Date.now()
      await refresh()
    })
}
function bindDesktop(id){
  const m=V.person(s,id)
  if(m?.source!=='desktop'||m.bound||companion)return
  dialog('绑定已有原对话',V.note('在 Codex 复制对话链接或编号。确认后，'+m.name+' 的群聊、私聊都会进入这条对话。只绑定自己有权使用的入口。')+
    V.field('对话链接或编号','url',112)+V.field('名片上的对话名','title',120,m.name)+
    V.note('每条原对话只给一位成员。绑定完成会断开已配对的手机。'),
    '核对并绑定',async form=>{
      await api('desktop-bind',{member:id,url:form.get('url'),title:form.get('title'),confirmed:true})
      clearDialog()
      await refresh(undefined,true)
      toast('已绑定。可在私聊中查看桌面记录。')
    })
}
async function recheckDesktop(key){
  const [endId,member]=key.split('|')
  const row=s.messages.find(m=>m.id===endId)
  const stage=row?.progress?.find(p=>p.id===member&&p.pending)?.stage
  if(!stage||companion)return
  await api('desktop-recheck',{id:s.room.id,round:row.round,member,stage})
  await refresh(undefined,true)
  toast('已核对原记录，没有重发。')
}
async function enter(form){
  const save=form.has('save'),passphrase=form.get('passphrase')
  if(save&&(!passphrase||Array.from(passphrase).length<10||Array.from(passphrase).length>128))throw issue('保存口令需要 10 至 128 个字符。')
  if(save&&!account.saved&&passphrase!==form.get('confirm'))throw issue('两次口令不同，请再输入一次。')
  const input={confirmed:true,mode:save?'encrypted':'temporary',model:form.get('model')}
  if(save)input.passphrase=passphrase
  for(const field of gate.querySelectorAll('input[type="password"]'))field.value=''
  const response=await api('enter',input)
  tab=response.tab
  step='ready'
  await refresh()
  lastRealInput=Date.now()
  work.focus({preventScroll:true})
}
async function leave(stop=false,reconsent=false){
  const label=account?.label
  step='leaving'
  forget()
  gate.innerHTML=E.result('正在退出','正在结束本次授权…')
  const out=await api(stop?'shutdown':'logout')
  if(stop)return end('已退出议事厅','可以关闭这张标签页了。',!out.revoked)
  tab=out.tab
  step='choose'
  const list=(await api('status')).list
  const id=list.find(x=>x.label===label)?.id
  const msg=out.revoked?'':'本机已退出。未确认远端撤销，可在 ChatGPT 设置里断开连接。'
  loginScreen(E.choose(list,msg,id))
  if(reconsent&&id&&(out.revoked||out.noRenewal)){
    await pause(1550)
    return login({id,reconsent:true})
  }
}
function confirmLeave(stop){
  if(!s)return leave(stop)
  const notes=[
    s.active.length?'会停止当前讨论。':'',
    s.saved?'已保存的加密记录会保留。':'临时讨论会清空。需要保留的议题请先导出。',
    s.account?.desktop?'Codex 里的原对话会保留。已交给桌面处理的任务，请在那里停止。':'',
    [...drafts.values()].some(x=>x.text)?'未发送的草稿会清空。':''
  ]
  dialog(stop?'退出议事厅？':'切换账号？',V.note(notes.join('')),stop?'退出':'继续',()=>leave(stop),{danger:true})
}

function resizeDraft(){
  const d=$('draft')
  if(!d)return
  d.style.height='auto'
  d.style.height=d.scrollHeight+'px'
  const send=work.querySelector('[data-act="send"]')
  send.disabled=!d.value.trim()||!!(s.readOnly||s.block||s.room.stopped||V.session(s)?.stopping||!V.session(s)&&s.active.length)
}
function paint(live=false,prepend=false){
  const feed=work.querySelector('.feed')
  const top=feed?.scrollTop||0,h=feed?.scrollHeight||0
  const bottom=!feed||h-top-feed.clientHeight<85
  const focused=document.activeElement
  const identifier=focused?.dataset?.act
  const same=live&&s.room.id===work.dataset.room
  gate.hidden=true
  gate.replaceChildren()
  shell.hidden=false
  shell.classList.toggle('focus',focus||companion)
  $('rail').innerHTML=companion?'':V.rail(s)
  $('dock').innerHTML=companion?'':V.dock(s)
  const kept=displayRoom(work,V.roomView(s,draft(),{more,focus,desktop:desktopView}),s.room.id,same)
  resizeDraft()
  const next=work.querySelector('.feed')
  next.scrollTop=prepend?top+next.scrollHeight-h:(!same||bottom)?next.scrollHeight:top
  if(same&&!kept&&!sheet.open&&identifier&&focused?.isConnected===false){
    const match=[...shell.querySelectorAll('[data-act]')].find(b=>b.dataset.act===identifier&&b.dataset.id===focused.dataset.id)
    match?.focus({preventScroll:true})
  }
  if(!same)work.focus({preventScroll:true})
}
async function refresh(id,live=false){
  const wanted=id??s?.room.id
  const req=++ticketId
  const current=await api('state',{id:wanted})
  if(req!==ticketId)return
  if(current.room.id!==s?.room.id){old=[];more=false}
  if(old.length){
    const ids=new Set(current.messages.map(m=>m.id))
    old=[...new Map([...old,...s.messages].filter(m=>!ids.has(m.id)).map(m=>[m.id,m])).values()]
    current.messages.unshift(...old)
  }
  more=current.messages.length>=100&&(more||!old.length)
  const settle=s&&V.session(s)&&!V.session(current)
  s=current
  const member=desktopPeer()
  if(!member||desktopView?.member!==member)desktopView=null
  paint(live)
  if(member&&(!desktopView||settle))void readDesktop()
  if(!companion&&sheet.open&&sheet.dataset.carry&&(!s.handoff?.enabled||sheet.dataset.carry==='pair'&&s.handoff.paired))
    displayPair(s.handoff)
}
async function older(){
  const rows=await api('older',{id:s.room.id,before:s.messages[0].id})
  old=[...rows,...old]
  s.messages.unshift(...rows)
  more=rows.length===100
  paint(true,true)
}
async function go(id){
  media?.stop()
  clearDialog()
  memberDraft=null
  await refresh(id)
}
async function change(op,data={},options={}){
  const result=await api('change',{...context(),op,...data})
  if(!options.keep)clearDialog()
  await refresh(options.goto?.(result),true)
  if(options.toast)toast(options.toast)
  return result
}
function compose(){
  $('draft')?.focus({preventScroll:true})
  resizeDraft()
}
function pick(id){
  const member=V.person(s,id),o=draft()
  if(!member||member.kind==='audit'||!V.group(s))throw issue('请从成员列表选择。')
  o.text='@'+member.name+' '+o.text
  clearDialog()
  paint(true)
  compose()
}
function askMember(project,id,fields=memberDraft){
  const restore=fields?.project===project?fields:null
  memberDraft=null
  dialog(project?'添加项目':'添加 AI 成员',V.createBody(project,s,id||restore?.values.source),'添加',async f=>{
    const result=await change('create-member',{...Object.fromEntries(f),kind:project?'project':'guest'})
    dialog('成员详情',V.profile(s,result.id))
  })
  sheet.dataset.member=project?'project':'guest'
  if(restore)for(const key of ['name','description','project']){
    const field=sheet.querySelector('[name="'+key+'"]')
    if(field&&restore.values[key])field.value=restore.values[key]
  }
}
function captureMember(){
  if(!sheet.open||!sheet.dataset.member)return
  memberDraft={project:sheet.dataset.member==='project',values:Object.fromEntries(new FormData($('sheet-form')))}
}
function listSources(){
  captureMember()
  dialog('连接服务',C.sources(s?s.sources:external,!s))
}
function selectedSource(id){
  return (s?s.sources:external).find(x=>x.id===id)
}
function setupConnector(id){
  const current=selectedSource(id)
  const custom=id==='custom'||id.startsWith('custom-')
  if(!custom&&!current?.metered)throw issue('请从连接列表选择。')
  dialog(custom?'自定义接口':current.name,C.configureForm(current||{id:'custom'}),'保存连接',async f=>{
    const data=Object.fromEntries(f)
    if(!f.has('confirmed'))throw issue('请核对接收方。')
    const pass=sheet.querySelector('[name="key"]')
    if(pass)pass.value=''
    if(data.format!=='messages'&&current?.id!=='claude')delete data.workspace
    let result
    try{result=await api('configure',{...data,source:custom?'custom':id,confirmed:true})}
    finally{data.key=null;f.delete('key')}
    clearDialog()
    picked=result.id
    if(!s)external=(await api('status')).sources
    else await refresh(undefined,true)
    if(memberDraft&&s)return askMember(memberDraft.project,picked)
    return connector(picked)
  })
}
function connector(id){
  const value=selectedSource(id)
  if(!value||value.metered&&!value.available)return setupConnector(id)
  dialog(value.name,C.connectionDetails(value,!s))
}
async function enterExternal(id){
  const selected=selectedSource(id)
  if(!selected?.available)throw issue('请先连接该服务。')
  const result=await api('external-enter',{source:id,confirmed:true})
  clearDialog()
  tab=result.tab
  step='ready'
  lastRealInput=Date.now()
  external=[]
  await refresh()
}
function askDecision(id){
  const old=s.decisions.find(x=>x.id===id)
  const target=old?s.rooms.find(r=>r.id===old.room):s.room
  if(!target||target.kind!=='group')throw issue('请先打开一个议题。')
  dialog(old?'更正决定':'记决定',V.note(target.title)+V.field('你的决定','text',2000,old?.text,true),
    old?'记录更正':'确认记录',async f=>{
      await api('change',{op:'decision',revision:target.revision,id:target.id,text:f.get('text'),confirmed:true,amends:old?.id})
      await go(target.id)
      toast(old?'已记录更正，原决定保留。':'已记下你的决定。')
    })
}
function watch(){
  dialog('添加跟进',V.field('跟进事项','text',350,'',true)+
    '<label class="field">到期时间<input type="datetime-local" name="due" required></label>'+V.note('到期后在「决定」中标出。关闭应用后不会发通知。'),'保存',
    f=>change('watch',{text:f.get('text'),due:new Date(f.get('due')).getTime()},{toast:'已加入跟进。'}))
}
function share(m){
  if(s.room.kind!=='private'||!m||m.phase==='late')throw issue('这段内容不能分享。')
  const groups=s.rooms.filter(r=>r.kind==='group')
  const options=groups.map(r=>({id:r.id,name:r.title}))
  dialog('选择带回群聊的内容',V.field('私聊摘录','text',6400,m.text.slice(0,6400),true)+
    `<label class="field">放进哪个议题的草稿<select name="room">${E.choice(options)}</select></label>`+
    V.note('只放进草稿，发给谁由你再选。'+(m.text.length>6400?'已截取前 6400 个字符。':'')),'放进草稿',async f=>{
      const room=f.get('room')
      const excerpt=f.get('text').trim()
      if(!excerpt)throw issue('请留下需要带回的内容。')
      const text=[drafts.get(room)?.text,excerpt].filter(Boolean).join('\n\n')
      if(text.length>8000)throw issue('和原草稿合起来太长，请再缩短一点。')
      await go(room)
      Object.assign(draft(),{text,excerpt:true})
      paint(true)
      compose()
    })
}
function clearSent(p,o){
  if(!p.voice&&o.text.trim()===p.question){
    Object.assign(o,{text:'',quote:null,excerpt:false})
    if($('draft'))$('draft').value=''
  }
}
async function deliver(p,o){
  const receipt=companion?keyValue():undefined
  if(companion)pendingSend={receipt,p,o}
  try{await api('send',{ticket:p.ticket,confirmed:p.confirm,receipt})}
  finally{if(!lost)pendingSend=null}
  approval=''
  clearSent(p,o)
  clearDialog()
  await refresh(undefined,true)
  const feed=work.querySelector('.feed')
  feed.scrollTop=feed.scrollHeight
}
async function send(){
  const o=draft()
  if(!o.text.trim()||composing)return
  const data={...context(),text:o.text,quote:o.quote?.id,mode:o.mode,selected:o.selected,debate:o.debate,
    invite:o.invite,cross:o.cross,replace:V.session(s)?.round}
  const p=await api('preview',data)
  if(p.confirm||p.max>1||p.replace||o.excerpt||o.quote||V.group(s)&&o.mode!=='host'||p.to[0]!==s.room.peer&&p.to[0]!=='host'){
    approval=p.ticket
    return dialog(p.replace?'确认插话':'确认发给谁',V.verify(s,p,o.excerpt),p.replace?'插话':'发送',async f=>{
      if(p.confirm&&!f.has('confirmed'))throw issue('请确认接收方和用量。')
      if(o.text!==p.question&&o.text.trim()!==p.question)throw issue('草稿已变化，请重新打开。')
      await deliver(p,o)
    })
  }
  await deliver(p,o)
}
async function exportRoom(){
  const {text}=await api('minutes',context())
  const url=URL.createObjectURL(new Blob(['\ufeff',text],{type:'text/plain;charset=utf-8'}))
  const a=document.createElement('a')
  a.href=url
  a.download='议事厅-'+new Date().toISOString().replace(/\D/g,'').slice(0,14)+'.txt'
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(()=>URL.revokeObjectURL(url),30000)
  clearDialog()
  toast('导出文件是明文，请妥善保管。')
}

function editShortcut(id){
  const p=V.person(s,id)
  const current=p.location
  dialog('关联桌面对话',V.note('在 Codex 或 ChatGPT 复制对话链接，只留一个打开入口。原记录不会被读取或更改。')+
    `<label class="field">所属项目（可选）<input name="project" maxlength="72" value="${esc(current?.project||p.project||'')}"></label>`+
    V.field('对话名称','title',128,current?.title||p.name)+V.field('对话链接','url',112),'保存入口',async f=>{
      await change('shortcut',{member:id,...Object.fromEntries(f)})
      dialog('成员详情',V.profile(s,id))
    })
}
async function shortcut(id){
  const m=V.person(s,id)
  if(!m.location)return m.source==='desktop'?bindDesktop(id):editShortcut(id)
  const {url,where}=await api('shortcut',{member:id})
  if(!/^(?:codex:\/\/threads\/|https:\/\/chatgpt\.com\/c\/)[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(url))throw issue('请重新关联原对话。')
  if(m.source==='desktop'){
    if(!url.startsWith('codex://threads/'))throw issue('对话链接不匹配。')
    return dialog('Codex 原对话',V.note([where.project,where.title].filter(Boolean).join(' / '))+
      E.link(url,'打开原对话','primary block')+V.note('群聊、会议和私聊都使用这一条。'))
  }
  dialog('桌面端原对话',V.note([where.app,where.project,where.title].filter(Boolean).join(' / '))+
    E.link(url,'打开原对话','primary block')+V.note('只打开你保存的入口，不同步发言。')+
    V.button('edit-shortcut','重新关联','Link2','soft block',id)+V.button('remove-shortcut','移除入口','Unlink','bare block',id))
}
function addressBook(){
  dialog('邀请成员',V.invitations(s,draft()),'完成',f=>{
    const selected=f.getAll('member')
    if(f.get('mode')==='custom'&&(!selected.length||selected.length>10))throw issue('请选 1 至 10 位成员。')
    Object.assign(draft(),{chosen:true,mode:f.get('mode'),selected,invite:f.has('invite'),debate:f.has('debate'),cross:f.has('cross')})
    clearDialog()
    paint(true)
  })
}
async function act(act,id){
  if(act==='forget-phone')return disconnect()
  if(lost)return
  if(act==='theme'){
    document.documentElement.dataset.theme=E.themeIcon()==='Moon'?'dark':'light'
    for(const b of document.querySelectorAll('[data-act="theme"].icon')){
      b.outerHTML=V.ib('theme','切换明暗',E.themeIcon())
    }
    if(sheet.open&&s)dialog('账号与设置',V.settings(s))
    return
  }
  if(act==='close'){
    if(!locked)clearDialog()
    memberDraft=null
    return
  }
  if(act==='guide')return dialog('怎么用',E.intro())
  if(act==='privacy')return dialog('隐私与用量',E.privacy())
  if(act==='connect-guide')return dialog('接入教程',C.help())
  if(act==='retry-login')return login({retry:true})
  if(act==='desktop-login'&&!companion)return desktopLogin()
  if(act==='login')return login({id:$('workspace')?.value||undefined})
  if(act==='switch')return confirmLeave(false)
  if(act==='exit')return confirmLeave(true)
  if(act==='reconsent')return leave(false,true)
  if(act==='catalog')return catalog()
  if(act==='external'){await api('external');return status()}
  if(act==='sources')return listSources()
  if(act==='connector')return connector(id)
  if(act==='configure')return setupConnector(id)
  if(act==='use-source')return enterExternal(id)
  if(!s)return
  const r=s.room
  if(!media)media=new AudioPanel({
    dialog,guard,api,toast,showError,clearDialog,get:()=>s,
    append:text=>{
      const o=draft()
      if((o.text+text).length>8000)throw issue('草稿太长，请缩短后再听写。')
      o.text+=text
      paint()
      compose()
    },
    prepare:async(audio,selected)=>{
      const p=await api('voice-preview',{...context(),audio,selected,replace:V.session(s)?.round})
      approval=p.ticket
      dialog('确认语音条',V.verify(s,p,false),'发送语音条',async f=>{
        if(!f.has('confirmed'))throw issue('请核对接收方。')
        await deliver(p,draft())
      })
    }
  })
  const message=()=>s.messages.find(m=>m.id===id)
  switch(act){
    case 'handoff':return preparePhone()
    case 'handoff-stop':
      await api('handoff-stop')
      clearDialog()
      await refresh(undefined,true)
      toast('手机入口已关闭。')
      return
    case 'copy-address':await navigator.clipboard.writeText($('phone-url').textContent);return toast('已复制地址，请勿转发。')
    case 'detach':return dialog('断开手机？',V.note('电脑会继续开会。本页的草稿会清空。'),'断开',async()=>{
      await api('detach')
      disconnect()
    })
    case 'topics':return dialog('议题',V.topicList(s))
    case 'members':return dialog('私聊',V.directory(s,false))
    case 'projects':return dialog('项目',V.directory(s,true))
    case 'records':return dialog('决定与跟进',V.records(s))
    case 'settings':return dialog('账号与设置',V.settings(s))
    case 'new':return dialog('新议题',V.field('议题名称','title',60),'创建',f=>change('new',{title:f.get('title')},{goto:r=>r.id}))
    case 'title':return dialog('修改议题名称',V.field('议题名称','title',60,r.title),'保存',f=>change('title',{title:f.get('title')}))
    case 'focus':focus=!focus;paint(true);return
    case 'home':return go(V.recent(s))
    case 'room':return go(id)
    case 'desktop-bind':return bindDesktop(id)
    case 'desktop-recheck':return recheckDesktop(id)
    case 'desktop-read':return readDesktop(false,true)
    case 'desktop-more':return readDesktop(true)
    case 'profile':return dialog('成员详情',V.profile(s,id))
    case 'shortcut':return shortcut(id)
    case 'edit-shortcut':return editShortcut(id)
    case 'remove-shortcut':return change('shortcut',{member:id,remove:true},{toast:'已移除入口。原对话不受影响。'})
    case 'add':return askMember(memberDraft?.project||false,id||undefined)
    case 'create-project':return askMember(true)
    case 'set-model':return dialog('来源与模型',V.modelPicker(s,id),'保存',f=>
      change('model',{member:id,model:f.get('model'),source:f.get('source'),confirmed:true},{toast:'已更新成员。'}))
    case 'invite':return addressBook()
    case 'mention':return dialog('点名',V.mentionList(s))
    case 'pick':return pick(id)
    case 'more':return dialog('更多操作',V.options(s))
    case 'minutes':return dialog('会议',V.panel(s))
    case 'decision':return askDecision(id)
    case 'watch':return watch()
    case 'finish':case 'pause':await change(act,{item:id});return dialog('决定与跟进',V.records(s))
    case 'export':return exportRoom()
    case 'mode':if(r.meeting!==(id==='1'))await change('meeting',{value:id==='1'});return
    case 'voice':return media.open()
    case 'speak':return media.dictate()
    case 'finish-speech':return media.finish()
    case 'play-recording':return media.play(id)
    case 'audition':return media.audition()
    case 'delete-recording':return dialog('删除这条录音？',V.note('删除本机保存的原声。已发出的内容和回复会保留。'),'删除',()=>{
      media.stop()
      return change('erase-clip',{message:id})
    },{danger:true})
    case 'send':return send()
    case 'older':return older()
    case 'stop':return change('stop',{round:id},{toast:'已请求停止，已送出的内容无法撤回。'})
    case 'resume':return change('continue')
    case 'copy':if(!message())return;await navigator.clipboard.writeText(message().text);return toast('已复制。')
    case 'receipt':return dialog('回复详情',C.receipt(message()))
    case 'share':return share(message())
    case 'quote':draft().quote=message();paint(true);return compose()
    case 'unquote':draft().quote=null;paint(true);return compose()
    case 'discard':draft().excerpt=false;draft().text='';paint();return compose()
  }
}
document.addEventListener('click',e=>{
  const a=e.target.closest('.skip')
  if(a){e.preventDefault();work.focus();return}
  const b=e.target.closest('button[data-act]')
  if(!b||b.disabled||sheet.open&&!sheet.contains(b))return
  if(lost&&b.dataset.act==='reconnect'){reconnect();return}
  e.preventDefault()
  guard(()=>act(b.dataset.act,b.dataset.id||''))
})
document.addEventListener('submit',e=>{
  e.preventDefault()
  const form=e.target,values=new FormData(form)
  if(companion&&form.id==='phone-form'){
    const code=String(values.get('code')||'')
    form.reset()
    return guard(()=>connectPhone('pair',{code}))
  }
  if(form.id==='enter-form')guard(()=>enter(values))
  if(form.id==='sheet-form'&&submit)guard(()=>submit(values))
})
document.addEventListener('change',e=>{
  const t=e.target
  if(t.id==='keep-desktop')$('desktop-fields').hidden=!t.checked
  if(t.id==='save'){
    $('temporary').hidden=t.checked
    $('lock-fields').hidden=!t.checked
    for(const f of $('lock-fields').querySelectorAll('input')){
      f.disabled=!t.checked
      f.required=t.checked
      if(!t.checked)f.value=''
    }
  }
  if(t.id==='invite-mode'){
    $('optional').hidden=t.value!=='smart'
    $('selected').hidden=t.value!=='custom'
    $('debate').hidden=t.value==='host'
  }
  if(t.id==='source-select')$('model-select').innerHTML=C.modelField(s,t.value)
  if(t.id==='format-select')$('workspace-header').hidden=t.value!=='messages'
})
document.addEventListener('input',e=>{
  if(e.target.id==='draft'){draft().text=e.target.value;resizeDraft()}
})
document.addEventListener('compositionstart',e=>{if(e.target.id==='draft')composing=true})
document.addEventListener('compositionend',e=>{if(e.target.id==='draft')composing=false})
document.addEventListener('keydown',e=>{
  if(e.defaultPrevented||e.isComposing||composing||e.keyCode===229)return
  if(e.key==='Escape'&&focus&&!sheet.open&&s){focus=false;paint(true);return}
  if(e.target.id!=='draft'||e.key!=='Enter'||e.shiftKey||e.altKey||e.repeat||sheet.open)return
  if(!e.ctrlKey&&!e.metaKey&&matchMedia('(pointer:coarse)').matches)return
  e.preventDefault()
  if(!work.querySelector('[data-act="send"]').disabled)guard(()=>send())
})
for(const type of ['pointerdown','keydown','input','wheel'])document.addEventListener(type,e=>{
  if(!e.isTrusted||!tab||lost||step==='closed'||companion)return
  lastRealInput=Date.now()
  if(lastRealInput-lastTouch<30000||busy||step==='leaving')return
  lastTouch=lastRealInput
  api('touch').catch(()=>{})
},{passive:true,capture:true})
function schedule(){
  clearTimeout(heartbeat)
  if(!tab||step==='closed'||step==='leaving')return
  heartbeat=setTimeout(tick,lost?retryIn:step==='waiting'?650:s?.active.length?600:s?.handoff?.enabled||companion?1600:3900)
}
async function tick(){
  clearTimeout(heartbeat)
  if(busy||!tab||step==='closed'||step==='leaving')return schedule()
  if(lost)return reconnect()
  if(step==='waiting'||step==='opening')return guard(status)
  try{
    const {version,remaining,maximum}=await api('ping')
    if(!tab||busy||step==='closed')return
    if(s&&version!==s.version)await refresh(undefined,true)
    if(s){
      if(!sheet.open&&desktopPeer()&&Date.now()-(desktopView?.last||0)>30000)void readDesktop()
      const now=Date.now(),left=remaining??(lastRealInput+15*60000-now)
      if(left<95000&&now-lastIdlePrompt>150000){
        lastIdlePrompt=now
        toast(companion?'连接即将到期，请回到电脑。':maximum<100000?'即将满两小时。请导出需保留的讨论。':'长时间未操作，即将退出。点击页面可继续。')
      }
      if(left<=0)await api('ping')
    }
  }catch(e){showError(e)}
  finally{schedule()}
}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&tab&&!busy){tick();if(!sheet.open)void readDesktop()}})
window.addEventListener('focus',()=>{if(!busy&&!sheet.open)void readDesktop()})
// Keep the send button in place between pointerdown and click. Layout
// changes follow the visual viewport, never focus loss on the draft field.
function keyboard(){
  const viewport=window.visualViewport
  const open=!!viewport&&innerWidth<=760&&viewport.scale===1&&innerHeight-viewport.height>120
  shell.classList.toggle('keyboard',open)
  if(open)shell.style.height=Math.round(viewport.height)+'px'
  else shell.style.removeProperty('height')
}
window.visualViewport?.addEventListener('resize',keyboard)
async function start(){
  try{
    if(companion)return await guard(openPhone)
    await claim()
    await guard(status)
  }catch(e){
    if(e!==ignore)end('请重新打开议事厅',errorText(e))
  }
}
start()
