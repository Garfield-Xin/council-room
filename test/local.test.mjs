import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync,realpathSync,readdirSync,statSync,readFileSync} from 'node:fs'
import {randomUUID} from 'node:crypto'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setTimeout as wait} from 'node:timers/promises'
import {Desk,randomSecret} from '../lib/desk.mjs'
import {desktopFixture} from './desktop-fixture.mjs'

const connect={confirmed:true,mode:'temporary'}
async function fixture(t){
  const f=desktopFixture()
  const root=join(realpathSync(mkdtempSync(join(tmpdir(),'desk-test-'))),'work')
  const launch=randomSecret()
  const x=new Desk({root,launch,connectDesktop:f.connect,fetchImpl:async()=>assert.fail('no network')})
  let tab=x.claim(launch).tab
  const call=async(action,data={})=>{
    const r=await x.dispatch(action,{...data},tab)
    if(r.tab)tab=r.tab
    return r
  }
  const bind=(member,tid)=>call('desktop-bind',{member,confirmed:true,url:'codex://threads/'+tid})
  const state=(id='hall')=>call('state',{id})
  const preview=async(id,text='需核对的问题',options={})=>call('preview',{id,text,revision:(await state(id)).room.revision,mode:'host',...options})
  const send=async(p,id)=>{
    const {round}=await call('send',{ticket:p.ticket,confirmed:true})
    for(let j=0;j<100;j++){
      const s=await state(id)
      if(!s.active.length)return s.messages.filter(m=>m.round===round)
      await wait(3)
    }
    throw Error('not settled')
  }
  t.after(async()=>{await x.close();rmSync(join(root,'..'),{force:true,recursive:true})})
  return {f,x,root,call,bind,state,preview,send}
}
test('登录页、旧书签和误点不会连接本机。绑定需确认，禁止共享一个原对话',async t=>{
  const {f,call,state,bind}=await fixture(t)
  await call('status')
  await assert.rejects(call('desktop-enter',{mode:'temporary'}))
  assert.equal(f.connections,0)
  await call('desktop-enter',connect)
  const id=f.seed()
  await assert.rejects(call('desktop-bind',{member:'host',url:id}))
  await assert.rejects(call('desktop-bind',{member:'host',confirmed:true,url:'https://chatgpt.com/c/'+id}))
  await assert.rejects(bind('host',randomUUID()))
  await bind('host',id)
  await assert.rejects(bind('tech',id))
  await assert.rejects(bind('host',f.seed()))
  await assert.rejects(call('change',{op:'shortcut',member:'host',url:'codex://threads/'+id,title:'普通书签'}))
  assert.equal((await call('shortcut',{member:'host'})).url,'codex://threads/'+id)
  assert(!JSON.stringify(await state()).includes(id))
  assert.equal(f.events.length,0)
  await call('logout')
  await call('external')
  await assert.rejects(call('desktop-enter',connect))
  assert.equal(f.connections,1)
})
test('首次发送建一条长期原对话，后续群聊私聊沿用，私聊原文不拼入群聊，回读不串房间',async t=>{
  const {f,call,preview,send,state}=await fixture(t)
  await call('desktop-enter',connect)
  const p=await preview('dm:host','私聊甲')
  assert.equal(p.destinations[0].bound,false)
  assert.equal(f.created,0)
  await assert.rejects(call('send',{ticket:p.ticket}))
  assert.equal(f.events.length,0)
  let rows=await send(await preview('dm:host','私聊甲'),'dm:host')
  const first=rows.find(x=>x.actor==='host')
  assert(first.verifiedAt&&!first.threadId)
  const tid=f.events[0].threadId
  f.add(tid,'桌面独有的消息','下一条原答')
  const saved=await preview('hall','另一个问题')
  assert.equal(saved.destinations[0].bound,true)
  rows=await send(saved,'hall')
  assert.equal(f.created,1)
  assert.equal(f.events[1].threadId,tid)
  assert.equal(f.events[1].prompt,'另一个问题')
  assert.doesNotMatch(JSON.stringify([await state(),f.events[1]]),/私聊甲|桌面独有/)
  const h=await call('desktop-history',{id:'dm:host'})
  assert.equal(h.turns[1].question,'桌面独有的消息')
  assert.doesNotMatch(JSON.stringify(await state('dm:host')),/桌面独有/)
  await assert.rejects(call('desktop-history',{id:'hall'}))
  await assert.rejects(call('desktop-history',{id:'dm:tech'}))
  await assert.rejects(call('send',{ticket:saved.ticket,confirmed:true}))
})
test('改绑会废止预览，独立复核、成员和项目各走自己已绑定的入口',async t=>{
  const {f,call,bind,state,preview,send}=await fixture(t)
  await call('desktop-enter',connect)
  const ids=[f.seed(),f.seed(),f.seed()]
  const {id}=await call('change',{op:'create-member',kind:'project',name:'设计',project:'视觉',description:'排版与字体'})
  const p=await preview('hall')
  await bind('host',ids[0])
  await bind('audit',ids[1])
  await bind(id,ids[2])
  await assert.rejects(send(p,'hall'))
  await send(await preview('report','复核文字'),'report')
  await send(await preview('dm:'+id,'项目文字'),'dm:'+id)
  await send(await preview('hall','普通问题'),'hall')
  assert.deepEqual(f.events.map(e=>e.threadId),[ids[1],ids[2],ids[0]])
  assert.doesNotMatch(JSON.stringify([await state(),f.events[2]]),/复核文字|项目文字/)
  assert.equal(f.created,0)
})
test('收不到原记录就不显示委员回复，可以只读复核且不再调用生成',async t=>{
  const {f,call,preview,send,state}=await fixture(t)
  await call('desktop-enter',connect)
  f.interrupted=true
  const rows=await send(await preview('hall'),'hall')
  assert.equal(rows.filter(x=>x.actor==='host').length,0)
  assert(rows.at(-1).progress[0].pending)
  const args={id:'hall',round:rows[0].round,member:'host',stage:'first'}
  await assert.rejects(call('desktop-recheck',{...args,id:'dm:host'}))
  await call('desktop-recheck',args);await call('desktop-recheck',args)
  assert.equal(f.events.length,1)
  const entries=(await state()).messages
  assert.equal(entries.filter(x=>x.actor==='host').length,1)
  assert.equal(entries.find(x=>x.actor==='system').progress[0].pending,false)
  f.interrupted=false;f.wrong=true
  const wrong=await send(await preview('hall'),'hall')
  assert.equal(wrong.filter(x=>x.actor==='host').length,0)
})
test('加密工作区按本机登录身份隔离，重开保留绑定，普通登录不可列出，磁盘无明文',async t=>{
  const {f,root,call,state,bind,preview,send}=await fixture(t)
  const passphrase=randomUUID()
  const user=f.user,id=f.seed()
  const enter=()=>call('desktop-enter',{mode:'encrypted',passphrase,confirmed:true})
  await enter()
  await bind('host',id)
  await send(await preview('hall','encrypted-private-question'),'hall')
  await call('logout')
  assert.deepEqual((await call('status')).list,[])
  await assert.rejects(call('desktop-enter',{mode:'encrypted',passphrase:randomUUID(),confirmed:true}))
  f.user=randomUUID()
  await enter()
  assert.equal((await state()).people.find(p=>p.id==='host').bound,false)
  assert.equal((await state()).messages.length,0)
  await call('logout')
  f.user=user
  await enter()
  assert((await state()).people.find(p=>p.id==='host').bound)
  assert.equal((await state()).messages[0].text,'encrypted-private-question')
  await send(await preview('hall','继续'),'hall')
  assert.equal(f.events.at(-1).threadId,id)
  f.user=randomUUID()
  await assert.rejects(call('desktop-history',{id:'dm:host'}))
  await call('logout')
  for(const name of readdirSync(root,{recursive:true})){
    const path=join(root,name)
    if(!statSync(path).isFile())continue
    const bytes=readFileSync(path)
    for(const value of [passphrase,user,id,'encrypted-private-question'])assert.equal(bytes.includes(value),false)
  }
})
test('连接核对完成前已退出时，旧请求不能写入下一个工作区',async t=>{
  const {f,call,bind,state}=await fixture(t)
  await call('desktop-enter',connect)
  f.gate=Promise.withResolvers()
  const waitForBind=bind('host',f.seed())
  await call('logout')
  await call('desktop-enter',connect)
  f.gate.resolve()
  await assert.rejects(waitForBind)
  assert.equal((await state()).people.some(p=>p.bound),false)
})

test('会议首答独立，出现分歧后只在对应原对话互答和归纳',async t=>{
  const {f,call,bind,preview,send}=await fixture(t)
  await call('desktop-enter',connect)
  const ids={}
  for(const m of ['host','tech','risk']){
    const tid=ids[m]=f.seed()
    await bind(m,tid)
  }
  f.answer=req=>{
    if(req.prompt!=='先独立分析')return '已回应'
    if(req.threadId===ids.tech)return '技术确认甲 [[赞同]]'
    if(req.threadId===ids.risk)return '风险确认乙 [[反对]]'
    return '主持初评'
  }
  const p=await preview('hall','先独立分析',{mode:'custom',selected:Object.keys(ids),debate:true})
  assert.equal(p.max,6)
  const rows=await send(p,'hall')
  assert.equal(f.created,0)
  const replies=rows.filter(x=>x.verifiedAt)
  assert.equal(replies.length,6)
  assert.equal(new Set(replies.map(x=>x.turnId)).size,6)
  for(const m of Object.keys(ids))assert.equal(f.events.filter(x=>x.threadId===ids[m]).length,2)
  for(const m of f.events.slice(0,3)){
    assert.equal(m.prompt,'先独立分析')
    assert.doesNotMatch(m.note+m.materials,/技术确认甲|风险确认乙|主持初评/)
  }
  assert.match(f.events.at(-1).materials,/技术确认甲/)
  assert.match(f.events.at(-1).materials,/风险确认乙/)
  assert.equal(f.events.at(-1).threadId,ids.host)
})
test('写入后强制退出，重开加密记录再核对，原问题只投递一次',async t=>{
  const {f,call,preview,state}=await fixture(t)
  const passphrase=randomUUID()
  const enter=()=>call('desktop-enter',{mode:'encrypted',passphrase,confirmed:true})
  await enter()
  const hold=Promise.withResolvers(),sent=Promise.withResolvers()
  const question=await preview('hall')
  const prior=f.add
  f.add=(...args)=>{
    const row=prior(...args)
    sent.resolve()
    return row
  }
  f.answer=()=> '有回执的结果'
  f.after=async()=>hold.promise
  const {round}=await call('send',{ticket:question.ticket,confirmed:true})
  await sent.promise
  await call('logout')
  hold.resolve()
  await enter()
  const log=await state()
  assert.equal(log.room.stopped,true)
  assert.equal(log.messages.at(-1).progress[0].pending,true)
  await call('desktop-recheck',{id:'hall',round,member:'host',stage:'first'})
  assert.equal((await state()).messages.at(-1).text,'有回执的结果')
  assert.equal(f.created,1)
  assert.equal(f.events.length,1)
})
