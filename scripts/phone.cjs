// Two separate browser stores and a real, ephemeral loopback HTTPS hop.
// The test adapter emulates only Tailscale's proxy metadata. No system
// trust change, downloaded service, LAN listener or real account is used.
const assert=require('node:assert/strict')
const http=require('node:http')
const https=require('node:https')
const {execFileSync}=require('node:child_process')
const {join}=require('node:path')
const {mkdtempSync,writeFileSync,readFileSync,rmSync,realpathSync,mkdirSync}=require('node:fs')
const {tmpdir}=require('node:os')
const {randomUUID,X509Certificate,createHash}=require('node:crypto')
const {chromium,webkit}=require('playwright')
const engine=process.env.ROOM_TEST_ENGINE||'chromium'
const out=process.env.ROOM_ARTIFACTS
const local='127.0.0.1'
const issues=[],blocked=[]
let checks=0,shot,phase='init'
const check=(value,label)=>{checks++;assert.ok(value,label)}
async function test(){
  const dir=mkdtempSync(join(realpathSync(tmpdir()),'phone-browser-'))
  const config=join(dir,'ephemeral.cnf'),cert=join(dir,'loopback.crt'),key=join(dir,'loopback.key')
  let browser,service,proxy,desk,phone,route,slow=false,lostReply=false,holdResponse=false,origin
  let calls=0,uploads=0,replies=0
  if(out)mkdirSync(out,{recursive:true})
  try{
    writeFileSync(config,'[req]\nprompt=no\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\nCN=127.0.0.1\n[ext]\nsubjectAltName=IP:127.0.0.1\n')
    execFileSync('openssl',['req','-x509','-nodes','-newkey','rsa:2048','-days','1','-config',config,'-keyout',key,'-out',cert],{stdio:'ignore'})
    const certificate=readFileSync(cert)
    const pin=createHash('sha256').update(new X509Certificate(certificate).publicKey.export({format:'der',type:'spki'})).digest('base64')
    proxy=https.createServer({cert:certificate,key:readFileSync(key)},(req,res)=>{
      if(req.socket.remoteAddress!==local||req.headers.host!==new URL(origin).host||!route||route.signal.aborted){
        res.writeHead(410,{'Content-Type':'application/json'});res.end('{}');return
      }
      const headers={...req.headers,'x-forwarded-host':req.headers.host,'x-forwarded-proto':'https',
        'x-forwarded-for':'100.100.12.34','tailscale-user-login':'local-check'}
      delete headers.connection
      if(req.url==='/api/send')uploads++
      const request=http.request({host:local,port:route.port,method:req.method,path:req.url,headers,agent:false},reply=>{
        if(lostReply&&req.url==='/api/send'&&reply.statusCode===200){
          lostReply=false;holdResponse=true
          reply.resume();res.destroy();return
        }
        if(holdResponse){reply.resume();res.destroy();return}
        if(req.url==='/api/send'&&reply.statusCode===200)replies++
        res.writeHead(reply.statusCode,reply.headers);reply.pipe(res)
      })
      request.on('error',()=>res.destroy())
      req.pipe(request)
    })
    await new Promise((ok,fail)=>{proxy.once('error',fail);proxy.listen(0,local,ok)})
    origin='https://'+local+':'+proxy.address().port
    const {serve}=await import('../server.mjs')
    const credential='offline-'+randomUUID()
    const fetchImpl=async(url,init)=>{
      assert.equal(url,'https://api.deepseek.com/chat/completions')
      assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+credential)
      calls++
      if(slow)await new Promise((ok,no)=>{
        const t=setTimeout(ok,40000)
        init.signal.addEventListener('abort',()=>{clearTimeout(t);no(init.signal.reason)},{once:true})
      })
      return Response.json({id:randomUUID(),choices:[{finish_reason:'stop',message:{role:'assistant',content:'已收到第 '+calls+' 条。'}}]})
    }
    const native=process.env.ROOM_TEST_DESKTOP==='1'?(await import('../test/desktop-fixture.mjs')).desktopFixture():null
    if(native){
      native.before=async request=>{
        calls++
        if(slow)await new Promise((ok,no)=>{
          const t=setTimeout(ok,40000)
          request.signal.addEventListener('abort',()=>{clearTimeout(t);no(request.signal.reason)},{once:true})
        })
      }
      native.answer=()=>'已收到第 '+calls+' 条。'
    }
    service=await serve({root:join(dir,'root'),connectDesktop:native?.connect,fetchImpl,tunnel:async input=>{
      route=input
      return {origin,login:'local-check'}
    }})
    browser=await ({chromium,webkit})[engine].launch({headless:true,...(engine==='chromium'?{
      executablePath:process.env.COUNCIL_TEST_BROWSER||undefined,
      args:['--disable-background-networking','--disable-extensions','--disable-sync','--no-first-run',
        '--ignore-certificate-errors-spki-list='+pin,'--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']
    }:{})})
    async function open(url,address,small){
      const context=await browser.newContext({viewport:small?{width:390,height:844}:{width:1380,height:870},locale:'zh-CN',
        hasTouch:small,isMobile:small,ignoreHTTPSErrors:small&&engine==='webkit',serviceWorkers:'block',reducedMotion:'reduce'})
      await context.addInitScript({path:require.resolve('axe-core/axe.min.js')})
      await context.route('**/*',r=>{
        const u=new URL(r.request().url())
        if(u.origin===address)return r.continue()
        blocked.push(u.hostname);return r.abort()
      })
      const p=await context.newPage()
      p.setDefaultTimeout(13000)
      p.on('pageerror',e=>issues.push(['script',phase,e.name]))
      p.on('dialog',async d=>{issues.push(['dialog',phase]);await d.dismiss()})
      await p.goto(url)
      return p
    }
    const seen=async(p,selector)=>{await p.locator(selector).first().waitFor({state:'visible'});checks++}
    const ready=p=>p.locator('body:not([aria-busy])').waitFor({state:'attached'})
    const click=async(p,sel)=>{
      await ready(p)
      await p.locator(sel+':visible').first().click()
      await ready(p)
      checks++
    }
    const hit=(p,a,extra='')=>click(p,'[data-act="'+a+'"]'+extra)
    const submit=p=>click(p,'#sheet [type=submit]')
    shot=async(p,name)=>{
      await ready(p)
      if(out&&engine==='chromium')await p.screenshot({path:join(out,name+'.png')})
      const bad=await p.evaluate(async()=>{
        const results=await window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}})
        const errors=results.violations.map(v=>[v.id,v.nodes.slice(0,3).map(n=>n.target)])
        const base=document.querySelector('dialog[open]')||document.querySelector('#shell:not([hidden])')||document.querySelector('#gate')
        for(const el of base.querySelectorAll('button,textarea,input,canvas,h1,.activity,.topbar,.bubble,.mbody,.phone-entry')){
          const r=el.getBoundingClientRect()
          if(!r.width||!r.height||el.closest('.sr-only,.skip'))continue
          if(r.left< -1||r.right>innerWidth+1)errors.push(['overflow',el.tagName,el.className])
        }
        return errors
      })
      if(bad.length)issues.push([name,bad])
      checks++
    }
    phase='desktop'
    desk=await open(service.entry,service.origin,false)
    if(native){
      await hit(desk,'desktop-login')
      await submit(desk)
    }else{
      await hit(desk,'external');await hit(desk,'connector','[data-id=deepseek]')
      await desk.fill('#sheet [name=key]',credential)
      await desk.locator('#sheet [name=confirmed]').check()
      await submit(desk);await hit(desk,'use-source')
    }
    await seen(desk,'#draft')
    await hit(desk,'mode','[data-id="1"]')
    const send=async(p,text)=>{
      await p.fill('#draft',text)
      await hit(p,'send')
      await seen(p,'#sheet [name=confirmed]')
      await p.locator('#sheet [name=confirmed]').check()
      await submit(p)
    }
    await send(desk,'@主持 讨论下周的安排')
    await seen(desk,'.systemline')
    check(!route&&calls===1,'no listener before approval')
    if(native)native.add(native.events[0].threadId,'原对话早先的内容','不应出现在接续页')
    await hit(desk,'handoff')
    await shot(desk,'phone-intro')
    check(!route,'viewing the setup must not activate anything')
    await submit(desk)
    await seen(desk,'#phone-qr')
    check(!!route&&!route.signal.aborted,'only explicit desktop confirmation starts a bridge')
    await shot(desk,'phone-qr')
    const pass=(await desk.innerText('#pair-digits')).replace(/\s+/g,'')
    check(/^\d{8}$/.test(pass),'eight digits')
    check((await desk.textContent('#phone-url'))===origin,'QR address is separate from pairing code')
    check(await desk.evaluate(()=>document.querySelector('#phone-qr').width===520),'QR renders with quiet zone')
    phase='pair'
    phone=await open(origin,origin,true)
    await seen(phone,'#phone-form')
    await shot(phone,'pairing')
    const pair=async code=>{
      await phone.fill('#phone-form [name=code]',code)
      await click(phone,'#phone-form [type=submit]')
    }
    await pair(pass==='00000000'?'11111111':'00000000')
    await seen(phone,'#gate-error')
    check(!await phone.locator('#draft').count(),'no transcript before a valid code')
    await pair(pass)
    await seen(phone,'.room.meeting')
    await seen(desk,'.carry-live')
    await shot(desk,'connected')
    await hit(desk,'close')
    const text=async(p,s)=>{await p.getByText(s,{exact:true}).first().waitFor();checks++}
    await text(phone,'已收到第 1 条。')
    check(phone.url()===origin+'/','nothing is stored in the address')
    check(!(await phone.content()).includes(credential),'phone has no provider key')
    if(native){
      check(!(await phone.content()).includes('不应出现在接续页'),'desktop history is not mirrored to phone')
      check(!(await phone.content()).includes(native.events[0].threadId),'desktop id stays on the host')
      check(!await phone.locator('[data-act=desktop-bind],[data-act=desktop-read]').count(),'no desktop settings on phone')
    }
    check(!await phone.locator('[data-act=login],[data-act=sources],[data-act=switch],[data-act=export],[data-act=shortcut]').count(),'no owner controls')
    for(const width of [320,390,760,844]){
      await phone.setViewportSize({width,height:width>760?390:820})
      await shot(phone,'paired-'+width)
    }
    await phone.setViewportSize({width:390,height:844})
    phase='two-way'
    await phone.fill('#draft','只留在手机上的草稿')
    check(!await desk.inputValue('#draft'),'no draft sync')
    await send(phone,'@主持 手机上继续聊')
    await text(desk,'已收到第 2 条。')
    check(calls===2&&uploads===1&&replies===1,'one mobile send, one upstream call')
    await hit(phone,'decision')
    await phone.fill('#sheet [name=text]','保留两项安排')
    await submit(phone)
    await text(desk,'保留两项安排')
    await hit(desk,'mode','[data-id="0"]')
    await phone.locator('.room.meeting').waitFor({state:'detached'})
    await hit(phone,'mode','[data-id="1"]')
    await seen(desk,'.room.meeting')
    slow=true
    await send(desk,'@主持 先看时间安排')
    await seen(phone,'.activity')
    await hit(phone,'stop')
    await seen(desk,'.paused')
    slow=false
    await hit(desk,'resume')
    await phone.locator('.paused').waitFor({state:'detached'})
    check(calls===3,'stop and resume do not resend')

    phase='network'
    await phone.fill('#draft','保留这条本机草稿')
    await phone.context().setOffline(true)
    await seen(phone,'#lost')
    await phone.context().setOffline(false)
    await phone.locator('#lost').waitFor({state:'hidden'})
    check(await phone.inputValue('#draft')==='保留这条本机草稿','preserve local draft after network return')
    check(calls===3,'reconnect does not spend')
    phase='lost acknowledgement'
    lostReply=true
    await send(phone,'@主持 只发一次')
    await seen(phone,'#lost')
    await text(desk,'已收到第 4 条。')
    holdResponse=false
    await phone.locator('#lost').waitFor({state:'hidden'})
    await text(phone,'已收到第 4 条。')
    check(await phone.inputValue('#draft')===''&&calls===4&&uploads===2,'lost acknowledgement recovers without duplicate')
    phase='reload'
    await phone.reload()
    await seen(phone,'#draft')
    await text(phone,'保留两项安排')
    check(await phone.evaluate(()=>localStorage.length===0&&sessionStorage.length===1&&
      Object.keys(sessionStorage).every(k=>/^[\w-]{43}$/.test(sessionStorage.getItem(k)))),'one scoped reload grant and no transcript')
    check((await phone.context().cookies()).length===0,'no ambient cookies')
    await hit(phone,'more')
    await hit(phone,'settings')
    await shot(phone,'phone-settings')
    await hit(phone,'close')
    phase='revocation'
    await hit(desk,'handoff');await hit(desk,'handoff-stop')
    await seen(phone,'#gate .result')
    check(route.signal.aborted,'listener revoked')
    check(!await phone.locator('#draft').count(),'no phone composer after revocation')
    check(!(await phone.content()).includes('保留两项安排'),'previous private text is gone')
    check(await phone.evaluate(()=>sessionStorage.length===0),'refresh grant forgotten')
    check(calls===4,'no hidden inference')
    if(native){
      check(native.created===1&&new Set(native.events.map(e=>e.threadId)).size===1,'both devices continue one original')
      check(native.events.filter(e=>e.prompt==='@主持 只发一次').length===1,'one queue submission after lost confirmation')
    }
    await seen(desk,'#draft')
    check(!issues.length&&!blocked.length,'no network, script, a11y or layout errors')
  }catch(e){
    if(out&&engine==='chromium')for(const [name,p] of [['desk',desk],['phone',phone]])if(p)
      await p.screenshot({path:join(out,name+'-last.png')}).catch(()=>{})
    throw e
  }finally{
    await browser?.close()
    await service?.close()
    if(proxy){proxy.close();proxy.closeAllConnections()}
    rmSync(dir,{recursive:true,force:true})
    console.log(JSON.stringify({phase,engine,calls,uploads,checks,issues,blocked}))
  }
}
test().catch(e=>{console.error(String(e.stack).replace(/#open=[\w-]+/g,'#open=[removed]').slice(0,1150));process.exitCode=1})
