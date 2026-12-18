import {qrMatrix} from './qr.mjs'
import {esc} from './prose.mjs'
import {icon} from './icons.mjs'
import {link,errorText} from './entry.mjs'
import {note,button} from './view.mjs'

export const companion=document.documentElement.dataset.companion==='true'
const storageKey='room.phone.reentry'
const how=link('https://tailscale.com/docs/how-to/set-up-https-certificates','开启 HTTPS')
const install=link('https://tailscale.com/download','安装 Tailscale')
export function introduction(room){
  return `<div class="phone-intro">
    <div class="carry-name">${icon('Smartphone',22)}<div><small>只接续这一场</small><b>${esc(room.title)}</b></div></div>
    <p>出门也能继续。电脑要保持唤醒、联网，议事厅页面和启动窗口都别关。</p>
    <ol><li>电脑和手机都${install}，用同一个个人账号连接。</li>
    <li>首次使用，请在 Tailscale 开启 MagicDNS 和${how}。签发证书会在公开日志留下设备域名。</li>
    <li>开启后用手机扫码，输入电脑上的配对码。</li></ol>
    ${note('仅限自己的手机。配对后能查看本场记录、成员名单及发言所需的项目背景，可发言、确认费用和记决定。首次配对起最多两小时，连接期间不因闲置退出。到期临时记录清空，重新配对不延长。')}
    </div>`
}
const endTime=remaining=>new Date(Date.now()+remaining).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false})
export function current(info){
  const stop=button('handoff-stop',info.paired?'断开手机':'关闭手机入口','Unlink','soft block')
  if(info.paired)return `<div class="carry-live" role="status">${icon('CircleCheck',32)}
    <h3>已连接你的手机</h3><p>${esc(info.title)}</p></div>
    ${note('两端同步已发送的内容。手机可以切换到移动网络，请保持 Tailscale 连接。未发送的草稿各自保留。')}
    ${note('本次会话到 '+endTime(info.remaining)+'。请保持电脑唤醒，别关页面。')}${stop}`
  return `<div class="pairing">
    <p>手机连上 Tailscale 后扫码</p>
    <canvas id="phone-qr" aria-label="用手机相机扫描议事厅地址" role="img"></canvas>
    <small>${esc(info.title)} · 一次性配对码</small>
    <strong id="pair-digits" dir="ltr">${esc(info.code.slice(0,4))} ${esc(info.code.slice(4))}</strong>
    <small>${esc(endTime(info.remaining))} 前有效，请勿转发</small>
    <details><summary>相机没识别？查看手机地址</summary>
    <p id="phone-url">${esc(info.origin)}</p>${button('copy-address','复制地址','Copy','soft')}</details>
    </div>${stop}`
}
export function draw(url){
  const canvas=document.getElementById('phone-qr')
  if(!canvas)return
  try{
    const cells=qrMatrix(url)
    canvas.width=canvas.height=(cells.length+8)*8
    const ctx=canvas.getContext('2d')
    ctx.fillStyle='white'
    ctx.fillRect(0,0,canvas.width,canvas.height)
    ctx.fillStyle='black'
    cells.forEach((row,y)=>row.forEach((on,x)=>{
      if(on)ctx.fillRect((x+4)*8,(y+4)*8,8,8)
    }))
  }catch{
    canvas.hidden=true
    const fallback=canvas.parentElement.querySelector('details')
    fallback.open=true
  }
}
export function join(){
  return `<section class="phone-entry">
    <div><img src="/assets/mark.svg" alt="" width="52" height="52"><b>议事厅</b></div>
    <h1>接着聊。</h1>
    <p>输入电脑上的配对码，回到刚才的讨论。</p>
    <form id="phone-form" autocomplete="off">
      <label class="field">8 位配对码<input name="code" required inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{8}" maxlength="8" spellcheck="false"></label>
      ${errorText()}
      <button class="primary block" type="submit">连接电脑 ${icon('ArrowRight',19)}</button>
    </form>
    ${note('只连自己的电脑。这里不用填密码或密钥。')}</section>`
}
// Only a single-use reconnect grant may survive a reload in this tab.
// QR text, cookies, URL fragments and browser history never carry grants.
export function saveResume(value=''){
  try{
    if(value)sessionStorage.setItem(storageKey,value)
    else sessionStorage.removeItem(storageKey)
    return true
  }catch{return false}
}
export function takeResume(){
  try{return sessionStorage.getItem(storageKey)||''}catch{return ''}
}
