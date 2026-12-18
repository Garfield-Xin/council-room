/* Browser regression suite. Everything below runs in an isolated profile.
 * No live accounts. No vendor endpoints. No fixture switch in the product.
 * Requires local Playwright and axe-core development packages only. */
const assert=require('node:assert/strict')
const engine=process.env.ROOM_TEST_ENGINE||'chromium'
const {chromium,firefox,webkit}=require('playwright')
const {mkdtempSync,rmSync,realpathSync,mkdirSync}=require('node:fs')
const {tmpdir}=require('node:os')
const {join}=require('node:path')
const {randomUUID}=require('node:crypto')

const out=process.env.ROOM_ARTIFACTS
if(out)mkdirSync(out,{recursive:true})
const timeout=12000
const delay=ms=>new Promise(r=>setTimeout(r,ms))
const faults=[],issues=[],blocked=[]
const debug=process.env.ROOM_TEST_DEBUG==='1'
let runs=0,checks=0
const check=(condition,msg)=>{checks++;assert.ok(condition,msg)}
const shown=async(page,selector)=>{await page.locator(selector).first().waitFor({state:'visible'});checks++}
async function layout(page,label,audit=true){
  const clipped=await page.evaluate(()=>{
    const top=document.querySelector('dialog[open]')||document.querySelector('#shell:not([hidden])')||document.querySelector('#gate')
    const boxes=[top,...top.querySelectorAll('input,textarea,select,button,a,.bubble,.record,.sign-panel,.usage,.mbody,.topbar,.tools,.timeline,.feed,h1')]
    return boxes.filter(x=>{
      const r=x.getBoundingClientRect()
      if(!r.width||!r.height||x.closest('[hidden],.skip,.sr-only'))return false
      return r.left< -1||r.right>innerWidth+1||x.matches('.mbody,.topbar,.feed,.timeline,.tools,.usage,.sign-panel')&&x.scrollWidth>x.clientWidth+2
    }).map(x=>[x.localName,x.className,x.dataset.act])
  })
  if(clipped.length)issues.push([label,'layout',clipped.slice(0,5)])
  // The WebKit screenshot helper injects styles rejected by the app's CSP.
  // Keep the same geometry and accessibility checks in every engine.
  if(out&&engine!=='webkit')await page.screenshot({path:join(out,label+'.png'),caret:'initial'})
  if(audit){
    const problems=await page.evaluate(async()=>{
      const result=await window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}})
      return result.violations.map(v=>[v.id,v.nodes.slice(0,3).map(n=>[n.target,n.failureSummary.slice(0,155)])])
    })
    if(problems.length)issues.push([label,'axe',problems])
  }
  checks++
}
async function instance(browser){
  const {serve}=await import('../server.mjs')
  const {identityFixture,resource,issuer}=await import('../test/identity-fixture.mjs')
  const qa=identityFixture(),log=[],auth=[],root=realpathSync(mkdtempSync(join(tmpdir(),'room-web-')))
  const opt={account:0,slow:false,fail:false,mode:'ok'}
  const mock=async(url,init)=>{
    if(url===resource+'/models')return Response.json({models:[{slug:'m1',display_name:'GPT',visibility:'list'},{slug:'m2',display_name:'GPT 2',visibility:'list'}]})
    if(url===resource+'/responses'||url==='https://api.deepseek.com/chat/completions'){
      const p=JSON.parse(init.body),remote=!!p.messages
      const content=remote?p.messages[1].content:p.input.at(-1).content
      const prompt=Array.isArray(content)?content.filter(c=>c.type==='input_text').map(c=>c.text).join(''):content
      const audio=Array.isArray(content)?content.filter(c=>c.type==='input_audio').map(c=>c.audio_url):[]
      const platform=!!opt.platformKey&&new Headers(init.headers).get('authorization')==='Bearer '+opt.platformKey
      const instruction=remote?p.messages[0].content:p.instructions
      log.push({model:p.model,remote,prompt,instruction,audio,platform,stream:p.stream,store:p.store})
      if(opt.slow)await new Promise((ok,fail)=>{
        const t=setTimeout(ok,15000)
        init.signal.addEventListener('abort',()=>{clearTimeout(t);fail(init.signal.reason)},{once:true})
      })
      if(opt.fail)return Response.json({error:{code:'usage-closed'}},{status:429})
      const text='QA-'+log.length+' <img src=x onerror=alert(1)> **ok**'+
        (instruction.includes('[[赞同]]')?(instruction.includes('策略')?' [[赞同]]':' [[反对]]'):'')
      if(remote)return Response.json({id:'test_'+randomUUID(),model:p.model,choices:[{message:{role:'assistant',content:text},finish_reason:'stop'}]})
      const response={status:'completed',id:'test_'+randomUUID(),model:p.model,output:[{type:'message',id:'msg_'+randomUUID(),role:'assistant',phase:'final_answer',status:'completed',content:[{type:'output_text',text}]}]}
      if(p.stream===false)return Response.json(response)
      return new Response('data: '+JSON.stringify({type:'response.completed',response})+'\n\n',{headers:{'content-type':'text/event-stream'}})
    }
    return qa.fetchImpl(url,init)
  }
  const app=await serve({fetchImpl:mock,now:qa.now,root})
  const context=await browser.newContext({locale:'zh-CN',colorScheme:'light',viewport:{width:1366,height:869},reducedMotion:'reduce',serviceWorkers:'block',acceptDownloads:true})
  await context.addInitScript({path:require.resolve('axe-core/axe.min.js')})
  await context.route('**/*',async route=>{
    const req=route.request(),url=new URL(req.url())
    if(url.origin===app.origin)return route.continue()
    if(url.origin===issuer&&url.pathname==='/api/accounts/authorize'){
      auth.push(url.searchParams.get('client_id'))
      const params=qa.callback(req.url(),{
        sub:'qa-sub-'+opt.account,clientId:'qa-client-'+opt.account,email:'qa'+opt.account+'@example.invalid',
        claims:{email_verified:true}
      })
      const location=app.origin+'/auth/callback?'+params
      // WebKit's Playwright transport does not implement synthetic 3xx.
      if(engine==='webkit')return route.fulfill({status:200,contentType:'text/html',
        body:'<!doctype html><meta http-equiv="refresh" content="0; url='+location.replaceAll('&','&amp;')+'">'})
      return route.fulfill({status:302,headers:{location}})
    }
    blocked.push(url.hostname);return route.abort()
  })
  const page=await context.newPage()
  page.setDefaultTimeout(timeout)
  page.on('pageerror',e=>faults.push(e.name+' '+e.message.slice(0,128)))
  page.on('console',c=>{
    if(c.type()==='error'&&!c.text().startsWith('Failed to load resource'))faults.push(c.text().slice(0,140))
  })
  page.on('dialog',async d=>{faults.push('browser dialog');await d.dismiss()})
  const ready=()=>page.locator('body:not([aria-busy])').waitFor({state:'attached'})
  const click=async (act,id,scope='')=>{
    await ready()
    const root=scope||(await page.locator('dialog[open]').count()?'#sheet':'')
    await page.locator(root+' [data-act="'+act+'"]'+(id!==undefined?'[data-id="'+id+'"]':'')+':visible').first().click()
    await ready()
  }
  const field=(name,value)=>page.locator('[name="'+name+'"]:visible').first().fill(value)
  const submit=async()=>{await ready();await page.locator('dialog[open] [type="submit"]').click();await ready()}
  const launch=async()=>{
    await page.goto(app.entry)
    await shown(page,'[data-act=login]')
    check(page.url()===app.origin+'/','launch proof must be gone')
  }
  const login=async(first=true)=>{
    qa.advance(2000)
    await click('login')
    if(first){await shown(page,'#sheet[open]');await submit()}
    await shown(page,'#enter-form')
    for(const p of context.pages())if(p!==page&&p.url().startsWith(app.origin+'/auth/'))await p.close()
  }
  const enter=async encrypted=>{
    if(encrypted){
      await page.locator('#save').check()
      await field('passphrase','Offline-Test-No-Secret')
      if(await page.locator('input[name="confirm"]').count())await field('confirm','Offline-Test-No-Secret')
    }
    await page.locator('#enter-form button[type=submit]').click()
    await shown(page,'#draft')
  }
  const idle=async()=>{
    await page.locator('.activity').waitFor({state:'hidden'})
    await page.locator('.systemline').last().waitFor({state:'visible'})
    checks++
  }
  const close=async()=>{
    if(debug&&out&&engine!=='webkit')await page.screenshot({path:join(out,'last-page.png'),caret:'initial'}).catch(()=>{})
    await context.close()
    await app.close()
    rmSync(root,{recursive:true,force:true})
  }
  return {qa,log,opt,page,context,auth,click,submit,field,launch,login,enter,idle,close}
}
async function surfaces(browser){
  const x=await instance(browser),{page,click,launch,login,enter,submit}=x
  try{
    await launch()
    await layout(page,'signin-desktop')
    await page.keyboard.press(engine==='webkit'?'Alt+Tab':'Tab')
    check(await page.locator(':focus').getAttribute('data-act')==='guide','first tab opens help')
    await page.keyboard.press('Enter')
    await shown(page,'#sheet[open]')
    await layout(page,'guide')
    await page.keyboard.press('Escape')
    await click('theme')
    await layout(page,'signin-dark')
    await click('theme')
    await page.setViewportSize({width:390,height:844})
    await layout(page,'signin-phone')
    await page.setViewportSize({width:320,height:640})
    await layout(page,'signin-narrow')
    await login()
    await layout(page,'confirm-narrow')
    await enter()
    check(x.log.length===0,'no generated content at startup')
    for(const [width,height] of [[320,640],[390,844],[760,780],[768,1024],[920,768],[1080,780],[1130,750],[1440,910]]){
      await page.setViewportSize({width,height})
      await layout(page,'room-'+width,[320,390,768,1440].includes(width))
    }
    await click('mode','1')
    await shown(page,'.meeting')
    await layout(page,'meeting-wide')
    await click('theme')
    await layout(page,'meeting-dark')
    await click('theme')
    await page.setViewportSize({width:320,height:650})
    await layout(page,'meeting-narrow')
    await click('members')
    await layout(page,'directory')
    await click('close')
    await click('settings')
    await layout(page,'settings')
    await click('sources')
    await layout(page,'sources')
    await click('connector','custom')
    await layout(page,'configuration')
    await click('close')
    await click('mode','0')
    await shown(page,'.room:not(.meeting)')
    await page.reload()
    await shown(page,'#draft')
    check(await page.evaluate(()=>!location.hash&&!sessionStorage.length&&!localStorage.length),'no browser data after reentry')
    await click('members')
    await click('room','report')
    await shown(page,'.private')
    await layout(page,'review')
    check(!x.log.length,'navigation created no calls')
    await click('settings')
    await click('exit')
    await submit()
    await shown(page,'.result')
    runs++
  }finally{await x.close()}
}
async function main(){
  const which={chromium,firefox,webkit}[engine]
  const browser=await which.launch({headless:true,...(engine==='chromium'?{
    executablePath:process.env.COUNCIL_TEST_BROWSER||undefined,
    args:['--disable-background-networking','--disable-extensions','--no-first-run','--disable-sync','--mute-audio']
  }:{})})
  try{
    if(process.env.ROOM_FOCUS!=='voice'){
      if(!process.env.ROOM_FOCUS)await surfaces(browser)
      await discussion(browser)
      await accounts(browser)
      await externalOnly(browser)
    }
    await voice(browser)
  }finally{
    await browser.close()
    console.log(JSON.stringify({engine,runs,checks,issues,faults,blocked},null,2))
  }
  assert.deepEqual([issues,faults,blocked],[[],[],[]])
}
main().catch(e=>{console.error(String(e.stack).replace(/#open=[\w-]+/g,'#open=[removed]').slice(0,1600));process.exitCode=1})

async function discussion(browser){
  const x=await instance(browser),{launch,login,enter,click,submit,field,page,idle,log,opt}=x
  const bubbles=page.locator('.message:not(.mine)')
  const compose=async text=>{
    await page.fill('#draft',text)
    await click('send')
  }
  try{
    await launch()
    await login()
    await enter()
    // Chinese IME must never submit while a composition is in progress.
    await page.fill('#draft','QA-first')
    await page.dispatchEvent('#draft','compositionstart')
    await page.locator('#draft').press('Enter')
    check((await page.locator('#sheet[open]').count())===0&&log.length===0,'IME sent early')
    await page.dispatchEvent('#draft','compositionend')
    await compose('QA-first')
    await shown(page,'dialog[open]')
    check(log.length===0,'confirmation gates dispatch')
    await submit()
    await idle()
    check(log.length===6,'first opinions + opposing pair + host')
    check(await bubbles.count()===6,'six independent receipts')
    check(!await page.locator('.bubble img').count(),'untrusted HTML escaped')
    check(!(await page.locator('.author').first().innerText()).includes('m1'),'author line contains no provider')
    await layout(page,'qa-discussion')
    await click('mode','1')
    await shown(page,'.meeting')
    check((await page.locator('.mine').first().innerText()).includes('QA-first'),'context survived mode switch')
    await bubbles.first().locator('[data-act=quote]').click()
    await shown(page,'.quote-mini')
    await compose('QA-quote')
    await shown(page,'dialog[open]')
    await click('close')
    check((await page.inputValue('#draft'))==='QA-quote','cancel preserves draft')
    await page.fill('#draft','')
    await click('unquote')
    await click('decision',undefined,'.composer')
    await field('text','QA-decision')
    await submit()
    await shown(page,'.decisionnote')
    await click('decision',undefined,'.decisionnote')
    await field('text','QA-amended')
    await submit()
    await page.locator('.decisionnote').nth(1).waitFor({state:'visible'})
    check((await page.locator('.decisionnote').count())===2,'amend preserves old text')
    check(await page.locator('.decisionnote').first().locator('[data-act=quote]').count()===0,'stale decision cannot be quoted')
    await click('more')
    await click('watch')
    await field('text','QA-follow')
    await field('due','2024-05-04T10:00')
    await submit()
    await click('records')
    await shown(page,'[data-act=finish]')
    await click('finish')
    await shown(page,'.record')
    check((await page.innerText('#sheet')).includes('已完成'),'follow-up marked')
    await click('close')
    await click('members')
    await click('room','dm:research')
    await shown(page,'.private')
    await compose('QA-private-text')
    await idle()
    check(log.length===7&&!log.at(-1).prompt.includes('QA-first'),'private room receives no group text')
    await bubbles.first().locator('[data-act=share]').click()
    await field('text','QA-excerpt')
    await submit()
    await shown(page,'.meeting')
    check(await page.inputValue('#draft')==='QA-excerpt'&&log.length===7,'shared excerpt enters draft only')
    await click('send')
    await shown(page,'#sheet[open]')
    await submit()
    await idle()
    check(log.slice(7).every(r=>!r.prompt.includes('QA-private-text')),'no incidental private material')
    await click('more')
    const download=page.waitForEvent('download')
    await click('export')
    const file=await download
    const contents=require('node:fs').readFileSync(await file.path(),'utf8')
    check(contents.includes('QA-excerpt')&&contents.includes('QA-decision')&&!contents.includes('QA-private-text'),'export follows boundaries')
    await click('projects')
    await click('create-project')
    await field('project','QA-project')
    await field('name','QAOwner')
    await field('description','QA-project-description')
    await submit()
    await shown(page,'.source-meta')
    check((await page.innerText('.source-meta')).includes('QA-project / QAOwner'),'project location')
    await click('room')
    await shown(page,'.private')
    opt.slow=true
    await compose('QA-stop')
    await shown(page,'.activity')
    await click('stop')
    await shown(page,'[data-act=resume]')
    opt.slow=false
    await click('resume')
    await shown(page,'#draft')
    await page.setViewportSize({width:375,height:667})
    await compose('QA-after-stop')
    await shown(page,'.message:not(.mine)')
    await idle()
    check(await bubbles.count()===1,'stopped response invisible')
    await layout(page,'qa-private')
    await click('settings')
    await click('sources')
    await click('connector','deepseek')
    await field('key','qa-'+randomUUID())
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await shown(page,'#sheet [data-act=add]')
    await click('close')
    await click('profile',undefined,'.topbar')
    await click('set-model')
    await page.locator('#source-select').selectOption('deepseek')
    await submit()
    await shown(page,'.private')
    const before=log.length
    await compose('QA-route')
    await shown(page,'#sheet [name=confirmed]')
    await submit()
    check(log.length===before,'external checkbox gates dispatch')
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await idle()
    check(log.at(-1).remote&&!log.at(-1).prompt.includes('QA-after-stop'),'new destination never inherits private history')
    check(await bubbles.count()===2,'external receipt')
    await click('home')
    await shown(page,'.meeting')
    await click('mode','0')
    await page.setViewportSize({width:320,height:610})
    await layout(page,'qa-long-discussion')
    runs++
  }finally{await x.close()}
}
async function accounts(browser){
  const x=await instance(browser),{launch,login,enter,click,submit,field,page,opt,log,qa}=x
  try{
    await launch();await login()
    await page.check('#save')
    await field('passphrase','qa-abcdefghijk')
    await field('confirm','qa-abcdefghijl')
    await page.click('#enter-form button[type=submit]')
    await shown(page,'#gate-error')
    check(!log.length,'incorrect passwords block entry')
    await enter(true)
    await click('new')
    await field('title','QA-owner-A')
    await submit()
    await shown(page,'[title="QA-owner-A"]')
    await click('settings')
    await click('switch')
    await submit()
    await shown(page,'#workspace')
    check(!(await page.textContent('body')).includes('QA-owner-A'),'logout clears DOM and workspace')
    opt.account=1
    await page.selectOption('#workspace','')
    await login()
    await enter()
    check(!(await page.textContent('body')).includes('QA-owner-A'),'independent owner')
    await click('settings');await click('switch');await submit()
    await shown(page,'#workspace')
    opt.account=0
    await page.selectOption('#workspace',{index:0})
    await login(false)
    check(await page.isChecked('#save'),'encrypted archive exists')
    await field('passphrase','wrong-password')
    await page.click('#enter-form button[type=submit]')
    await shown(page,'#gate-error')
    check(!(await page.textContent('body')).includes('QA-owner-A'),'wrong password reveals nothing')
    await enter(true)
    await shown(page,'[title="QA-owner-A"]')
    check(log.length===0,'no inference on login, restore or switch')
    qa.advance(901000)
    await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')))
    await shown(page,'#gate .result')
    check(!(await page.textContent('body')).includes('QA-owner-A'),'expiry blanks old screen')
    runs++
  }finally{await x.close()}
}
async function externalOnly(browser){
  const x=await instance(browser),{launch,click,submit,field,page,log,auth,idle}=x
  const credential='qa-'+randomUUID()
  try{
    await launch()
    await click('external')
    await click('connector','deepseek')
    await field('key',credential)
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await click('use-source')
    await shown(page,'#draft')
    check(!auth.length&&!log.length,'independent provider without ChatGPT')
    check(!(await page.content()).includes(credential),'credential removed from DOM')
    await page.fill('#draft','@主持 QA-remote')
    await click('send')
    await shown(page,'#sheet [name=confirmed]')
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await idle()
    check(log.length===1&&log[0].remote,'no silent routing')
    await click('settings');await click('switch');await submit()
    await shown(page,'[data-act=login]')
    await click('external');await click('connector','deepseek')
    await shown(page,'#sheet [name=key]')
    check((await page.inputValue('#sheet [name=key]'))===''&&!auth.length,'new external session does not reuse key')
    runs++
  }finally{await x.close()}
}

// Isolated synthetic devices. Never request a browser permission or use a
// real decoder, playback device, recognition service or API key.
function installTestAudio(){
  const stats={requests:0,released:0,starts:0,dictations:0,played:0,paused:0}
  const getUserMedia=async constraints=>{
    if(constraints.audio!==true||constraints.video!==false)throw Error('audio only')
    stats.requests++
    const track=Object.assign(new EventTarget(),{stop(){stats.released++}})
    return {getTracks:()=>[track]}
  }
  class Recorder {
    static isTypeSupported(mime){return mime==='audio/webm;codecs=opus'}
    constructor(stream,{mimeType}){this.mimeType=mimeType;this.state='inactive'}
    start(){stats.starts++;this.state='recording'}
    stop(){
      this.state='inactive'
      const bytes=new Uint8Array([26,69,223,163,0,0,0,0,171,255,stats.starts])
      setTimeout(()=>{
        this.ondataavailable?.({data:new Blob([bytes],{type:this.mimeType})})
        this.onstop?.()
      },0)
    }
  }
  class Recognition {
    emit(...words){
      this.onresult?.({results:words.map(([transcript,isFinal])=>Object.assign([{transcript}],{isFinal}))})
    }
    start(){
      stats.dictations++
      stats.lang=this.lang
      this.onstart?.()
      this.emit(['听错了',false])
    }
    stop(){
      setTimeout(()=>{
        this.emit(['独立',true],['听写',true])
        this.onend?.()
      },0)
    }
    abort(){this.onend?.()}
  }
  class Player {
    constructor(url){this.src=url}
    async play(){
      if(!this.src.startsWith('blob:'))throw Error('local preview required')
      stats.played++
    }
    pause(){stats.paused++}
    removeAttribute(){this.src=''}
    load(){}
  }
  Object.defineProperty(navigator,'mediaDevices',{configurable:true,value:{getUserMedia}})
  for(const [name,value] of Object.entries({MediaRecorder:Recorder,SpeechRecognition:Recognition,
    webkitSpeechRecognition:Recognition,Audio:Player})){
    Object.defineProperty(window,name,{configurable:true,value})
  }
  // Abort the scenario before clicking if any browser API could not be replaced.
  if(navigator.mediaDevices.getUserMedia===getUserMedia&&window.MediaRecorder===Recorder&&
     window.SpeechRecognition===Recognition&&window.webkitSpeechRecognition===Recognition&&window.Audio===Player){
    window.voiceQA=stats
  }
}

async function voice(browser){
  const x=await instance(browser),{page,launch,login,enter,click,submit,field,opt,log,idle}=x
  const local=[]
  const calls=action=>local.filter(p=>p===action).length
  const stats=()=>page.evaluate(()=>({...window.voiceQA}))
  const hold=page.locator('#voice-hold')
  const active=()=>shown(page,'#voice-hold[data-live=true]')
  const press=async cancel=>{
    await hold.scrollIntoViewIfNeeded()
    const r=await hold.boundingBox()
    const x=r.x+r.width/2,y=r.y+r.height/2
    await page.mouse.move(x,y)
    await page.mouse.down()
    await active()
    await delay(460)
    if(cancel){
      await page.mouse.move(x,y-85,{steps:4})
      check((await hold.textContent()).includes('取消'),'swipe gives cancel feedback')
    }
    await page.mouse.up()
  }
  try{
    await page.addInitScript(installTestAudio)
    page.on('request',r=>{
      const path=new URL(r.url()).pathname
      if(path.startsWith('/api/'))local.push(path.slice(5))
    })
    await launch();await login();await enter()
    check(await page.evaluate(()=>!!window.voiceQA),'synthetic audio devices installed')
    await page.setViewportSize({width:390,height:844})
    await page.fill('#draft','原有草稿')
    await click('voice')
    await shown(page,'#speak')
    check((await page.innerText('#sheet')).includes('识别服务'),'recognition disclosure before consent')
    check(!await hold.count()&&!(await stats()).requests&&!(await stats()).dictations,
      'ChatGPT seats have no raw audio and opening UI does not use the microphone')
    await click('speak')
    await shown(page,'#finish-listening')
    check((await stats()).lang==='zh-CN'&&await page.inputValue('#draft')==='原有草稿','interim dictation is not committed')
    await click('finish-speech')
    await page.waitForFunction(()=>document.querySelector('#draft')?.value==='原有草稿独立听写')
    await page.fill('#draft','编辑后的文字草稿')
    check(!log.length&&!calls('preview')&&!calls('send')&&!(await stats()).requests,
      'dictation edits a draft only and never starts recording')

    opt.platformKey='qa-'+randomUUID()
    await click('settings');await click('sources');await click('connector','openai')
    await field('key',opt.platformKey)
    await field('model','gpt-6.3-astra')
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await click('add','openai')
    await field('name','语音来宾')
    await field('description','仅接收明确选择的语音')
    check(await page.inputValue('#source-select')==='openai','explicit platform source')
    await submit()
    await shown(page,'.source-meta')
    await click('close')
    await click('voice')
    await shown(page,'#voice-hold')
    const listeners=page.locator('#sheet input[name=listener]')
    check(await listeners.count()===1&&await listeners.first().isChecked()&&
      (await page.innerText('#sheet .raw')).includes('语音来宾'),'only the audio-capable guest is eligible')
    await layout(page,'qa-voice')
    await press(true)
    await shown(page,'#voice-hold[data-live=false]')
    check((await stats()).released===1&&!calls('voice-preview')&&!calls('send')&&!log.length,
      'upward cancellation releases the microphone without a preview or dispatch')

    await hold.focus()
    await page.keyboard.down('Space')
    await active()
    await delay(460)
    await page.keyboard.up('Space')
    await shown(page,'#sheet [data-act=audition]')
    check(calls('voice-preview')===1&&!calls('send')&&!log.length,'keyboard release prepares a local preview only')
    await click('audition')
    check((await stats()).played===1&&!log.length,'audition uses a local blob without inference')
    const discarded=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/discard')
    await click('close')
    await discarded
    check((await stats()).paused===1&&!calls('send')&&!log.length&&!await page.locator('.mine').count(),
      'cancel after preview stops playback and discards the approval')
    await click('voice')
    await press(false)
    await shown(page,'#sheet [name=confirmed]')
    await layout(page,'qa-voice-confirm')
    check(await page.locator('#sheet .attend').count()===1&&
      (await page.innerText('#sheet .attend')).includes('OpenAI API')&&
      (await page.innerText('#sheet .attend')).includes('语音来宾'),'review lists only the selected API recipient')
    check(calls('voice-preview')===2&&!calls('send')&&!log.length,'pointer release never dispatches')
    await submit()
    check(!calls('send')&&!log.length,'unchecked approval never dispatches')
    await page.locator('#sheet [name=confirmed]').check()
    await submit()
    await idle()
    await shown(page,'.mine [data-act=play-recording]')
    const last=log[0]
    check(log.length===1&&calls('send')===1&&last.platform&&!last.remote&&last.stream===false&&
      last.store===false&&last.model==='gpt-6.3-astra','exactly one platform request and no subscription fallback')
    const payload=Buffer.from([26,69,223,163,0,0,0,0,171,255,3]).toString('base64')
    check(last.audio.length===1&&last.audio[0]==='data:audio/webm;base64,'+payload,
      'only the final confirmed clip reaches the selected service')
    check(!last.prompt.includes('编辑后的文字草稿')&&await page.inputValue('#draft')==='编辑后的文字草稿',
      'raw audio leaves the editable text draft private and intact')
    check((await stats()).dictations===1&&(await stats()).released===3,'separate input paths and no microphone left open')
    await click('play-recording')
    check(calls('recording')===1&&(await stats()).played===2&&log.length===1,'replay uses stored bytes only')
    await click('delete-recording')
    await submit()
    await page.locator('.mine .bubble').filter({hasText:'录音已删除'}).waitFor({state:'visible'})
    check(!await page.locator('[data-act=play-recording],[data-act=delete-recording]').count()&&
      await page.locator('.message:not(.mine)').count()===1&&(await stats()).paused===2,'deletion stops playback and preserves the receipt')
    await page.reload()
    await shown(page,'#draft')
    check((await page.innerText('.mine .bubble')).includes('录音已删除')&&!await page.locator('[data-act=play-recording]').count()&&
      log.length===1,'deleted audio stays unavailable after reload')
    runs++
  }finally{await x.close()}
}
