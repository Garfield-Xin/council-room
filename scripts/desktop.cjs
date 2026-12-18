// Isolated UI regression for the desktop entry. Credentials are generated
// in memory. This file and its fixture are excluded from the app packages.
const assert=require('node:assert/strict')
const {randomUUID}=require('node:crypto')
const {tmpdir}=require('node:os')
const {mkdtempSync,rmSync,realpathSync,mkdirSync}=require('node:fs')
const {join}=require('node:path')
const engine=process.env.ROOM_TEST_ENGINE||'chromium'
const out=process.env.ROOM_ARTIFACTS
async function main(){
  const {serve}=await import('../server.mjs')
  const {desktopFixture}=await import('../test/desktop-fixture.mjs')
  const root=realpathSync(mkdtempSync(join(tmpdir(),'room-desktop-')))
  const f=desktopFixture(),id=f.seed(),pass=randomUUID()
  f.add(id,'从电脑发出的问题','原对话上的回答')
  const faults=[]
  const app=await serve({root,connectDesktop:f.connect,fetchImpl:async()=>{throw Error('offline')}})
  let browser,checks=0
  try{
    browser=await require('playwright')[engine].launch({headless:true,...(engine==='chromium'?{
      executablePath:process.env.COUNCIL_TEST_BROWSER||undefined,
      args:['--disable-background-networking','--no-first-run','--mute-audio','--disable-sync','--disable-extensions']}:{})})
    const page=await browser.newPage({locale:'zh-CN',reducedMotion:'reduce',viewport:{width:1280,height:820}})
    page.setDefaultTimeout(7500)
    page.on('pageerror',e=>faults.push(e.message))
    await page.addInitScript({path:require.resolve('axe-core/axe.min.js')})
    await page.route('**/*',route=>new URL(route.request().url()).origin===app.origin?route.continue():route.abort())
    const idle=()=>page.locator('body:not([aria-busy])').waitFor({state:'attached'})
    const click=async(act,id)=>{
      await idle()
      const parent=await page.locator('#sheet[open]').count()?'#sheet ':''
      await page.locator(parent+'[data-act="'+act+'"]'+(id?'[data-id="'+id+'"]':'')+':visible').first().click()
      await idle()
    }
    const submit=async()=>{await page.locator('#sheet [type=submit]').click();await idle()}
    const field=(name,value)=>page.locator('#sheet [name='+name+']').fill(value)
    const visible=async text=>{await page.getByText(text,{exact:true}).first().waitFor();checks++}
    const layout=async label=>{
      if(out&&engine!=='webkit'){mkdirSync(out,{recursive:true});await page.screenshot({path:join(out,label+'.png')})}
      const result=await page.evaluate(async()=>{
        const root=document.querySelector('#sheet[open]')||document.querySelector('#shell:not([hidden])')||document.querySelector('#gate')
        const clipped=[...root.querySelectorAll('.topbar,.tools,.mbody,.feed,.sign-panel,.desktop-note,.timeline')].filter(x=>x.clientWidth&&x.clientWidth+2<x.scrollWidth).map(x=>x.className)
        const audit=await window.axe.run(document,{runOnly:{type:'tag',values:['wcag2a','wcag2aa','wcag21a','wcag21aa','wcag22aa']}})
        return [clipped,audit.violations.map(v=>[v.id,v.nodes[0].target])]
      })
      assert.deepEqual(result,[[],[]],label+' '+JSON.stringify(result));checks++
    }
    const login=async()=>{
      await click('desktop-login')
      await page.locator('#keep-desktop').check()
      await layout('desktop-entry')
      await field('passphrase',pass);await field('repeat',pass)
      await submit()
      await page.locator('#draft').waitFor()
    }
    const prepare=async value=>{
      await page.locator('#draft').fill(value)
      await click('send')
      await page.locator('.desktop-note').waitFor()
      await page.locator('[name=confirmed]').check()
    }
    try{
      await page.goto(app.entry)
      assert.equal(f.connections,0)
      await login()
      await click('members')
      await click('profile','host')
      await click('desktop-bind','host')
      await layout('desktop-bind')
      await field('url','codex://threads/'+id)
      await submit()
      await click('members');await click('room','dm:host')
      await visible('原对话上的回答')
      assert.equal(f.events.length,0)
      await page.locator('#draft').fill('保留的草稿')
      f.add(id,'电脑上继续聊','跨窗口新答复')
      await click('desktop-read')
      await visible('跨窗口新答复')
      assert.equal(await page.locator('#draft').inputValue(),'保留的草稿')
      await layout('desktop-history')
      await page.setViewportSize({width:360,height:760})
      await prepare('发到原对话')
      await layout('desktop-confirm')
      await submit()
      await visible('桌面回复 1')
      await click('desktop-read')
      assert.equal(await page.getByText('桌面回复 1',{exact:true}).count(),1)
      await click('shortcut','host')
      assert.equal(await page.locator('#sheet a').getAttribute('href'),'codex://threads/'+id)
      await click('close')
      await click('home')
      await prepare('群里继续问')
      assert.equal(await page.locator('.attend').count(),1)
      await submit()
      await visible('桌面回复 2')
      assert.deepEqual(f.events.map(e=>e.threadId),[id,id])
      await click('members');await click('room','dm:tech')
      await prepare('创建技术原对话')
      assert.match(await page.locator('.desktop-note').textContent(),/新建/)
      assert.equal(f.created,0)
      await submit()
      await visible('桌面回复 3')
      await page.locator('[data-act=desktop-read]').waitFor()
      await click('desktop-read')
      await layout('desktop-narrow')
      assert.equal(f.created,1)
      await click('settings');await click('switch');await submit()
      await login()
      await click('members');await click('room','dm:tech')
      await visible('桌面回复 3')
      f.interrupted=true
      await prepare('核实待确认原记录')
      await submit()
      await page.locator('[data-act=desktop-recheck]').waitFor()
      await click('desktop-recheck')
      await visible('桌面回复 4')
      assert.equal(f.events.length,4)
      assert.equal(f.created,1)
      assert.equal(f.events[2].threadId,f.events[3].threadId)
      assert.deepEqual(faults,[])
      console.log(JSON.stringify({engine,checks,submitted:f.events.length,created:f.created,duplicates:0}))
    }catch(e){
      console.error('page diagnostics',faults,await page.locator('#form-error,#gate-error,#toast').allTextContents())
      throw e
    }
  }finally{await browser?.close();await app.close();rmSync(root,{recursive:true,force:true})}
}
main().catch(e=>{console.error(e);process.exitCode=1})
