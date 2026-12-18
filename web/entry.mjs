import {esc} from './prose.mjs'
import {icon} from './icons.mjs'

export const usage='https://chatgpt.com/settings/usage'
export const link=(url,title,cls='')=>`<a class="${cls}" href="${esc(url)}" target="_blank" rel="noopener noreferrer" referrerpolicy="no-referrer">${esc(title)}${icon('ArrowUpRight',15)}</a>`
export const usageLink=()=>link(usage,'管理用量')
export const themeIcon=()=>document.documentElement.dataset.theme==='dark'?'Sun':'Moon'
export const choice=(list,id)=>list.map(o=>`<option value="${esc(o.id)}" ${o.id===id?'selected':''}>${esc(o.name)}</option>`).join('')
export const errorText=message=>`<div id="gate-error" role="alert" ${message?'':'hidden'}>${esc(message)}</div>`
export function intro(){
  return `<div class="guide">
    <p>想在电脑上接着原来的对话，首页选「连接本机 Codex」。只在议事厅聊，选 ChatGPT 登录。</p>
    <p>到「私聊 → 添加 AI 成员」，填名字和职责，选来源。项目成员到「项目」里加。</p>
    <p>连接本机 Codex 后，点成员头像可以绑定已有对话。没有绑定，第一次确认发言就会新建一条。以后群聊和私聊都走它。</p>
    <p>发出问题，几位 AI 会先各自想，再聊分歧。主持归纳，你做决定。独立复核会直接回复你。</p>
    <p>想单独聊就点头像。开会时，随时能插话或叫停。</p>
    <p>想好了，点「记决定」。以后改主意也能补上一笔。</p>
    <p>出门前在电脑用「手机接续」配对。两端用同一个 Tailscale 账号，保持电脑唤醒、联网。</p>
    <button data-act="connect-guide" class="soft block">怎么接入各家服务</button>
  </div>`
}
export function privacy(){
  return `<div class="guide">
    <p>用你自己的 ChatGPT 账号。提问、引用和必要的上下文会发给 OpenAI，每位 AI 各用一次或多次额度。其他服务会收到你确认发送的内容，可能单独计费。</p>
    <p>临时工作区退出后清空。选加密保存，成员和讨论留在电脑上。已发到 Codex 的问答会留在原对话。</p>
    <p>本机会记住工作区编号和登录注册信息。选择「连接本机 Codex」才会使用电脑当前的 Codex 登录，读取并写入已连接的对话。群聊和私聊共用同一成员的上下文。</p>
    <p>手机接续默认关闭。开启后只有你配对的手机能继续这场讨论。结束时请在电脑断开。</p>
    <p>共用电脑时，请退出议事厅和浏览器里的 ChatGPT。${usageLink()}</p>
  </div>`
}
function frame(content,small=false){
  const action=`<button class="bare" data-act="guide">${icon('CircleHelp',18)}怎么用</button>
      <button class="icon" aria-label="切换明暗" title="切换明暗" data-act="theme">${icon(themeIcon())}</button>`
  const heads=[0,1,2,3,4,5,6].map(i=>`<span class="face f${i}"></span>`).join('')
  return `<div class="entry-page${small?' compact':''}">
    <header class="entry-head">
      <div class="wordmark"><img src="/assets/mark.svg" width="38" height="38" alt=""><b>议事厅</b><span lang="en">Council Room</span></div>
      <div>${action}</div>
    </header>
    <div class="entry-stage">
      <section class="pitch">
        <div class="portrait-row" aria-hidden="true">${heads}</div>
        <h1>多听几种看法，<br>再做决定。</h1>
        <p>问一次，几位 AI 各自回答。<br>有分歧，让它们接着聊。</p>
      </section>
      <section class="sign-panel" aria-labelledby="panel-title">${content}</section>
    </div>
    <footer class="entry-foot">
      <span>本机运行 · 社区预览版</span>
      <div><button data-act="privacy">隐私与用量</button>
      <button data-act="exit">退出</button></div>
    </footer></div>`
}
export function choose(list,error,select,retry=false){
  return frame(`<h2 id="panel-title">来聊聊吧</h2>
    <p>带上自己的 AI，一起商量。</p>
    <button class="primary block desktop-start" data-act="desktop-login">${icon('Monitor',19)} 连接本机 Codex</button>
    <small class="under split">在桌面原对话里接着聊</small>
    ${list.length?`<label class="field">本机工作区<select id="workspace">
       ${choice(list.map(x=>({id:x.id,name:x.label+(x.saved?' · 已加密':'')})),select)}
       <option value="">添加账号或工作区</option></select></label>`:''}
    <button lang="en" data-oai-siwc-button class="siwc" data-act="login"><img src="/assets/siwc.svg" width="21" height="21" alt="">Continue with ChatGPT</button>
    <small class="under">只在议事厅聊，使用自己的方案用量或余额。${usageLink()}</small>
    <button data-act="external" class="soft block">用其他服务开始 ${icon('ArrowRight',17)}</button>
    ${errorText(error)}
    ${retry?'<button class="soft block" data-act="retry-login">继续刚才的登录</button>':''}`)
}
export function signing(url){
  return frame(`<div class="sign-symbol">${icon('ExternalLink',26)}</div>
    <h2 id="panel-title">请在新标签页登录</h2>
    <p>登录后回到这里，继续开会。</p>
    ${url?link(url,'打开登录页','soft block'):''}
    <button class="bare block" data-act="switch">取消登录</button>${errorText()}`)
}
export function accountCard(account,models=[],error='',loading=false){
  const {enabled,saved,label,email}=account
  return frame(`<div class="identity"><div class="sign-symbol">${icon('UserRoundCheck',23)}</div><div>
      <h2 id="panel-title">${esc(email)}</h2><small>${esc(label)}</small></div></div>
    ${!enabled?`<p>此账号还没授权使用 ChatGPT 方案。</p><button class="primary block" data-act="reconsent">查看授权</button>`:
      loading?'<p role="status">正在读取可用模型…</p>':
      models.length?`<form id="enter-form" autocomplete="off">
        <label class="field">默认模型<select name="model">${choice(models)}</select></label>
        <label class="keep"><input id="save" name="save" type="checkbox" ${saved?'checked':''}>${saved?'打开加密记录':'加密保存在这台电脑'}</label>
        <div id="lock-fields" ${saved?'':'hidden'}>
          <label class="field">${saved?'保存口令':'设置保存口令'}<input name="passphrase" autocomplete="off" autocapitalize="off" spellcheck="false" type="password" maxlength="256" ${saved?'required':'disabled'}></label>
          ${saved?'':`<label class="field">确认口令<input name="confirm" type="password" autocomplete="off" maxlength="256" disabled></label>
            <small>请另设 10 至 128 个字符。忘记口令就无法找回记录。</small>`}
        </div>
        <small id="temporary" ${saved?'hidden':''}>临时讨论，退出后清空。${saved?'原存档不变。':''}</small>
        <button class="primary block" type="submit">进入议事厅 ${icon('ArrowRight',19)}</button>
      </form>`:
      `<button class="soft block" data-act="catalog">重新读取模型</button>`}
    ${errorText(error)}
    <button class="bare block" data-act="switch">换个账号</button>
    ${enabled?`<small class="under">正在使用 ChatGPT 方案 · ${usageLink()}</small>`:''}`,true)
}
export function result(title,message,remote=false){
  return `<div class="result"><img src="/assets/mark.svg" alt="" width="56" height="56"><h1>${esc(title)}</h1>
    <p>${esc(message)}</p>${remote?`<p>未能确认远端撤销。可在 ChatGPT 设置断开连接。${usageLink()}</p>`:''}</div>`
}
