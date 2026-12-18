import {createServer} from 'node:http'
import {spawn} from 'node:child_process'
import {homedir} from 'node:os'
import {join,resolve,dirname,extname} from 'node:path'
import {readFile} from 'node:fs/promises'
import {fileURLToPath} from 'node:url'
import {Desk,AccessError,randomSecret} from './lib/desk.mjs'
import {Problem} from './lib/council.mjs'
import {VaultError} from './lib/vault.mjs'
import {StorageError} from './lib/store.mjs'
import {PlanError} from './lib/plan.mjs'
import {OAuthError} from './lib/oauth.mjs'
import {MAX_VOICE_BODY} from './lib/clip.mjs'
import {Handoff} from './lib/handoff.mjs'

const here=dirname(fileURLToPath(import.meta.url))
const SITE='127.0.0.1'
const MAX=65536
const files=new Set(['index.html','app.mjs','entry.mjs','thread-view.mjs','view.mjs','editor.mjs','prose.mjs','icons.mjs',
  'sources.mjs','phone.mjs','qr.mjs','audio-ui.mjs','voice.mjs','style.css','welcome.css','assets/dawn.webp','assets/mark.svg','assets/portraits.webp','assets/siwc.svg'])
const types={'.svg':'image/svg+xml','.css':'text/css','.html':'text/html','.mjs':'text/javascript','.webp':'image/webp'}
const actions=new Set(['claim','park','status','ping','logout','login','shutdown','catalog','enter','welcome','touch','external','external-enter','desktop-enter','desktop-bind','desktop-history','desktop-recheck','configure','shortcut','state','change','older','preview','voice-preview','recording','discard','send','minutes','handoff-start','handoff-info','handoff-stop'])
function securityHeaders(res) {
  res.setHeader('Cache-Control','no-store, max-age=0')
  res.setHeader('Referrer-Policy','no-referrer')
  res.setHeader('X-Frame-Options','DENY')
  res.setHeader('X-Content-Type-Options','nosniff')
  res.setHeader('Cross-Origin-Opener-Policy','same-origin')
  res.setHeader('Cross-Origin-Resource-Policy','same-origin')
  res.setHeader('Permissions-Policy','camera=(), geolocation=(), payment=(), microphone=(self), usb=(), display-capture=()')
  res.setHeader('Content-Security-Policy',"default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; connect-src 'self'; media-src blob:; script-src 'self'; img-src 'self'; style-src 'self'; font-src 'self'; worker-src 'none'; object-src 'none'")
}
function json(res,body,status=200){
  res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'})
  res.end(JSON.stringify(body))
}
function local(req){
  const h=req.headers
  return req.socket.remoteAddress===SITE&&h.host===SITE+':'+req.socket.localPort&&
    !req.headersDistinct.host?.[1]&&!Object.keys(h).some(k=>k==='forwarded'||k.startsWith('x-forwarded-'))&&
    req.url.startsWith('/')&&!req.url.startsWith('//')&&!req.url.includes('\\')
}
function browser(req,origin){
  const h=req.headers
  return req.method==='POST'&&h.origin===origin&&h['x-council']==='1'&&
    (!h['sec-fetch-site']||h['sec-fetch-site']==='same-origin')&&
    h['content-type']==='application/json'&&!h['content-encoding']&&!h['transfer-encoding']
}
async function readBody(req,max=MAX){
  const length=Number(req.headers['content-length'])
  if(!Number.isSafeInteger(length)||length>max||length<2)throw new Problem('请缩短输入。')
  const chunks=[]
  let received=0
  for await (const chunk of req){
    received+=chunk.length
    if(received>max)throw new Problem('输入太长。')
    chunks.push(chunk)
  }
  try{
    const v=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))
    if(!v||typeof v!=='object'||Array.isArray(v)||Object.hasOwn(v,'__proto__'))throw Error()
    return v
  }catch{throw new Problem('输入格式有误。')}
}
async function file(req,res,companion=false){
  const name=req.url==='/'?'index.html':req.url.slice(1)
  if(!files.has(name))return json(res,{},404)
  let body=await readFile(join(here,'web',name))
  if(companion&&name==='index.html')body=body.toString('utf8').replace('<html ','<html data-companion="true" ')
  res.writeHead(200,{'Content-Type':types[extname(name)]})
  return res.end(body)
}
function callbackPage(success){
  const title=success?'已收到授权':'登录没有完成'
  return '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'+
    '<link rel="stylesheet" href="/style.css"><link rel="stylesheet" href="/welcome.css"><link rel="icon" href="/assets/mark.svg">'+
    '<title>'+title+' · 议事厅</title><main class="result"><img src="/assets/mark.svg" width="56" height="56" alt="议事厅">'+
    '<h1>'+title+'</h1><p>'+(success?'回到刚才的议事厅，确认账号后就可以开始了。':'请回到刚才的议事厅重试。')+'</p><small>可以关闭这张标签页。</small></main></html>'
}
function errorResult(res,e){
  if(res.headersSent)return res.destroy()
  if(e instanceof AccessError)return json(res,{error:'请从应用重新打开。'},401)
  if([OAuthError,PlanError,VaultError,StorageError,Problem].some(C=>e instanceof C))
    return json(res,{error:e.message,code:e.code},400)
  return json(res,{error:'这次操作没有完成。请检查连接或重启应用。'},500)
}

export async function serve({root=join(homedir(),'.council-room-community'),fetchImpl=fetch,now=Date.now,tunnel,connectDesktop}={}){
  const handoff=new Handoff({now,tunnel,transport:{securityHeaders,json,file,browser,readBody,max:MAX,voice:MAX_VOICE_BODY}})
  const key=randomSecret(),desk=new Desk({root,launch:key,fetchImpl,now,handoff,connectDesktop})
  let stopping,clock,openRequests=0,period=now(),count=0,spare=0
  const server=createServer({
    requestTimeout:15000,headersTimeout:10000,keepAliveTimeout:2500,
    maxHeaderSize:24000,connectionsCheckingInterval:5000
  },async(req,res)=>{
    securityHeaders(res)
    if(!local(req))return json(res,{},403)
    if(stopping)return json(res,{},410)
    if(++openRequests>24){openRequests--;return json(res,{},429)}
    try{
      if(req.method==='GET'){
        // OAuth returns via a top-level GET. Only the state-bound callback can
        // complete a pending login, never read the active session from here.
        if(req.url.startsWith('/auth/callback?')){
          const {searchParams}=new URL(req.url,desk.origin)
          const ok=await desk.callback(searchParams)
          res.writeHead(303,{location:ok?'/auth/done':'/auth/failed'})
          return res.end()
        }
        if(['/auth/done','/auth/failed'].includes(req.url)){
          res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'})
          return res.end(callbackPage(req.url==='/auth/done'))
        }
        return await file(req,res)
      }
      if(!browser(req,desk.origin))return json(res,{},403)
      const action=req.url.startsWith('/api/')?req.url.slice(5):''
      if(!actions.has(action))return json(res,{},404)
      const tab=req.headers['x-council-session']
      if(action!=='claim')desk.assertTab(tab)
      if(now()-period>=10000){period=now();count=0;spare=0}
      const handoff=['claim','status','state'].includes(action)
      if(++count>160&&!['logout','shutdown','park','handoff-stop'].includes(action)&&!(handoff&&++spare<=12))return json(res,{error:'操作太快，请稍等几秒。'},429)
      const limit=action==='voice-preview'?MAX_VOICE_BODY:MAX
      if(Number(req.headers['content-length'])>limit)return json(res,{error:'输入太长。'},413)
      const input=await readBody(req,limit)
      if(action==='claim')return json(res,desk.claim(input.proof))
      desk.assertTab(tab)
      if(action==='shutdown'){
        const revoked=await desk.signout()
        json(res,{revoked})
        setImmediate(()=>void close())
        return
      }
      const result=await desk.dispatch(action,input,tab)
      return json(res,result)
    }catch(error){return errorResult(res,error)}
    finally{openRequests--}
  })
  server.maxConnections=48
  server.requestTimeout=15000
  server.on('clientError',(_,socket)=>socket.destroy())
  await new Promise((ok,fail)=>{
    server.once('error',fail)
    server.listen(0,SITE,()=>{server.off('error',fail);ok()})
  })
  const origin=desk.origin='http://'+SITE+':'+server.address().port
  async function close(){
    if(!stopping)stopping=(async()=>{
      clearInterval(clock)
      server.close()
      server.closeAllConnections()
      return desk.close()
    })()
    return stopping
  }
  // Expire the existing local session. This never starts a new job or call.
  clock=setInterval(()=>{handoff.sweep();if(desk.expired)void close()},2000)
  clock.unref()
  return {origin,entry:origin+'/#open='+key,close}
}
function show(url){
  const command=process.platform==='darwin'?['/usr/bin/open',url]:
    process.platform==='win32'?[join(process.env.SystemRoot||'C:\\Windows','System32','rundll32.exe'),'url.dll,FileProtocolHandler',url]:
    ['/usr/bin/xdg-open',url]
  return new Promise((ok,fail)=>{
    const p=spawn(command[0],command.slice(1),{windowsHide:true,shell:false,stdio:'ignore'})
    p.once('error',fail)
    p.once('exit',code=>code===0?ok():fail(Error()))
  })
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  process.umask(0o077)
  try{
    const app=await serve()
    const exit=()=>void app.close().finally(()=>process.exit(0))
    for(const action of ['SIGINT','SIGTERM'])process.once(action,exit)
    if(process.argv.includes('--no-open'))console.log(app.origin)
    else if(process.argv.includes('--manual')){
      console.log('仅在本机打开，两分钟内有效。请勿分享这条一次性链接。')
      console.log(app.entry)
    }else{
      console.log('议事厅已启动。请在浏览器中使用，结束时选择「退出」。')
      show(app.entry).catch(()=>console.error('浏览器未打开。可以在本机终端使用 node server.mjs --manual。'))
    }
  }catch{console.error('议事厅启动失败。请查看 START.html。');process.exitCode=1}
}
