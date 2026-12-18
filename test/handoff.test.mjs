import test from 'node:test'
import assert from 'node:assert/strict'
import {request} from 'node:http'
import {randomUUID} from 'node:crypto'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {setImmediate as tick} from 'node:timers/promises'
import {serve} from '../server.mjs'
import {profile,choosePort,readyMessage,peerAddresses} from '../lib/tailnet.mjs'
import {PHONE_LIFETIME} from '../lib/handoff.mjs'

// All sockets stay on loopback. "forward" simulates only the verified
// metadata added by a private Serve proxy. No LAN or vendor is contacted.
const local='127.0.0.1', machine='laptop.private.ts.net'
const origin='https:'+'//'+machine+':55017',host=new URL(origin).host
const login='test-owner',ownerIp='100.82.31.20'
const forward={host,'x-forwarded-host':host,'x-forwarded-proto':'https',
  'x-forwarded-for':ownerIp,'tailscale-user-login':login}
function http(port,path,body,headers={},pause){
  return new Promise((ok,fail)=>{
    const data=body!==undefined?Buffer.from(JSON.stringify(body)):null
    const h={...data?{'x-council':'1','sec-fetch-site':'same-origin',
      'content-type':'application/json','content-length':data.length}:{},...headers}
    for(const k of Object.keys(h))if(h[k]===null)delete h[k]
    const req=request({host:local,port,path,method:data?'POST':'GET',agent:false,headers:h,
      signal:AbortSignal.timeout(5000)},res=>{
      const chunks=[]
      res.on('data',v=>chunks.push(v))
      res.on('error',fail)
      res.on('end',()=>{
        const text=Buffer.concat(chunks).toString('utf8')
        const json=(res.headers['content-type']||'').includes('application/json')
        ok({status:res.statusCode,headers:res.headers,value:json?JSON.parse(text):text})
      })
    })
    req.on('error',fail)
    if(pause){
      req.write(data.subarray(0,1))
      pause.ready.resolve()
      pause.go.promise.then(()=>req.end(data.subarray(1)))
    }else req.end(data)
  })
}
function read(result,status=200){
  assert.equal(result.status,status)
  assert.equal(result.headers['set-cookie'],undefined)
  assert.match(result.headers['cache-control'],/no-store/)
  return result.value
}
const call=(post,act,body={},status)=>post(act,body).then(x=>read(x,status))
async function setup(t,options={}){
  const root=mkdtempSync(join(realpathSync(tmpdir()),'room-phone-'))
  let time=Date.now(),proxy=null,token=null
  const calls=[],key='fixture-'+randomUUID()
  const app=await serve({root,now:()=>time,tunnel:async tunnel=>{
    proxy=tunnel
    if(options.stall)await options.stall.promise
    if(options.fail)throw Error('private process output')
    return {origin,login,aliases:options.aliases}
  },fetchImpl:async(url,init)=>{
    assert.equal(url,'https://api.deepseek.com/chat/completions')
    assert.equal(new Headers(init.headers).get('authorization'),'Bearer '+key)
    calls.push({body:JSON.parse(init.body),signal:init.signal})
    if(options.wait)await new Promise((_,reject)=>init.signal.addEventListener('abort',()=>reject(init.signal.reason),{once:true}))
    return Response.json({id:'private-receipt-'+calls.length,choices:[{finish_reason:'stop',message:{role:'assistant',content:'answer-'+calls.length}}]})
  }})
  t.after(async()=>{await app.close();rmSync(root,{recursive:true,force:true})})
  const port=Number(new URL(app.origin).port)
  let owner=''
  const desk=(act,body={},extra={})=>http(port,'/api/'+act,body,{origin:app.origin,'x-council-session':owner,...extra})
  owner=(await call(desk,'claim',{proof:new URL(app.entry).hash.slice(6)})).tab
  await call(desk,'external')
  await call(desk,'configure',{source:'deepseek',confirmed:true,key})
  owner=(await call(desk,'external-enter',{source:'deepseek',confirmed:true})).tab
  const raw=(path,body,extra={},wait)=>http(proxy.port,path,body,{...forward,origin,'x-council-session':token,...extra},wait)
  const phone=(act,body={},extra={},wait)=>raw('/api/'+act,body,extra,wait)
  const enable=async(id='hall')=>{
    const state=await call(desk,'state',{id})
    return call(desk,'handoff-start',{id,revision:state.room.revision,confirmed:true})
  }
  const pair=async p=>{
    const grant=await call(phone,'pair',{code:p.code})
    token=grant.tab
    return grant
  }
  const state=async use=>call(use,'state')
  const ask=async(use,text)=>{
    const {room:r}=await state(use)
    return call(use,'preview',{id:r.id,revision:r.revision,text,mode:'host'})
  }
  return {desk,phone,raw,enable,pair,state,ask,owner,key,calls,app,advance:ms=>{time+=ms},proxy:()=>proxy}
}

test('private Serve profile and versioned CLI output require verified owner, target, private name and port',()=>{
  const status={BackendState:'Running',Self:{UserID:17,DNSName:machine+'.'},User:{17:{LoginName:login}}}
  assert.deepEqual(profile(status),{hostname:machine,login})
  for(const change of [{UserID:14},{Tags:['server']},{Online:false},{DNSName:'test.test'},{DNSName:'test.ts.net.'},{DNSName:'bad/t.ts.net'}])
    assert.throws(()=>profile({...status,Self:{...status.Self,...change}}))
  assert.throws(()=>profile({...status,User:{}}))
  assert.throws(()=>profile({...status,BackendState:'Stopped'}))
  const ports=[55220,55221,55222]
  assert.equal(choosePort({TCP:{55220:{}},Foreground:{test:{Web:{'machine:55221':{}}}}},()=>ports.shift()),55222)
  assert.equal(choosePort(null,()=>50101),50101)
  assert.throws(()=>choosePort({TCP:{50101:{}}},()=>50101))
  const target='http://127.0.0.1:51002'
  const modern=['Available within your tailnet:',origin+'/', '|-- proxy '+target,'Press Ctrl+C to exit.'].join('\n')
  assert.equal(readyMessage(modern,origin,target),true)
  assert.equal(readyMessage(modern.replace('-- proxy','-- / proxy').replaceAll('\n','\r\n'),origin,target),true)
  for(const text of [modern.replace('your tailnet','the public'),modern.replace(origin,origin+'1'),
    modern.replace(target,target+'2'),modern.replace('Press Ctrl+C to exit.',''),modern+'\nAvailable on the internet:'])
    assert.equal(readyMessage(text,origin,target),false)
})

test('no mobile listener before explicit confirmation, errors are local, sanitised and fail closed',async t=>{
  const f=await setup(t,{fail:true})
  assert.deepEqual((await f.state(f.desk)).handoff,{enabled:false})
  assert.equal(f.proxy(),null)
  await call(f.desk,'handoff-start',{id:'hall',revision:1},400)
  await call(f.desk,'handoff-start',{id:'hall',revision:2,confirmed:true},400)
  assert.equal(f.proxy(),null)
  const error=await call(f.desk,'handoff-start',{id:'hall',revision:1,confirmed:true},400)
  assert.doesNotMatch(error.error,/private process output/)
  assert.ok(f.proxy().signal.aborted)
  assert.equal((await f.state(f.desk)).handoff.enabled,false)
  assert.equal(f.calls.length,0)
})

test('unnamed, cross-origin, forwarded desktop and public proxy requests never enter the paired channel',async t=>{
  const f=await setup(t),p=await f.enable()
  assert.ok(p.enabled&&!p.paired)
  assert.equal(p.origin,origin)
  assert.match(p.code,/^\d{8}$/)
  assert.ok(!p.origin.includes(p.code))
  assert.equal((await f.state(f.desk)).handoff.code,undefined)
  assert.equal((await f.desk('state',{},forward)).status,403)
  const page=read(await f.raw('/'))
  assert.match(page,/data-companion="true"/)
  assert.ok(!page.includes(p.code))
  for(const h of [
    {origin:'null'},{host:machine},{'x-forwarded-host':machine},{'x-forwarded-proto':'http'},
    {'x-forwarded-for':'192.168.1.10'},{'x-forwarded-for':'100.129.0.3'},
    {'x-forwarded-for':'fd7a:115c:ffff::1'},{'x-forwarded-for':[ownerIp,ownerIp]},
    {'tailscale-user-login':null},{'tailscale-user-login':'other-user'},
    {'tailscale-funnel-request':'?1'},{'tailscale-funnel-request':''},{forwarded:'for=example'},
    {'sec-fetch-site':'cross-site'},{'x-council':null},{'content-type':'text/plain'}
  ])assert.equal((await f.phone('pair',{code:p.code},h)).status,403)
  assert.equal((await f.raw('/',undefined,{'x-forwarded-for':'fd7a:115c:a1e0::10'})).status,200)
  for(const path of ['/auth/callback','/lib/desk.mjs','/server.mjs','/api/state'])
    assert.equal((await f.raw(path)).status,404)
  assert.equal((await f.phone('state',{}, {'x-council-session':f.owner})).status,401)
  const grant=await f.pair(p)
  assert.notEqual(grant.tab,f.owner)
  assert.equal((await f.desk('state',{}, {'x-council-session':grant.tab})).status,401)
  assert.equal((await f.phone('state',{}, {'x-forwarded-for':'100.82.31.21'})).status,401)
})
test('a code pairs once under a race, a tab reload rotates both grants and cannot reuse either',async t=>{
  const f=await setup(t),p=await f.enable()
  const results=await Promise.all([1,2,3].map(()=>f.phone('pair',{code:p.code})))
  assert.deepEqual(results.map(x=>x.status).sort(),[200,401,401])
  const grant=results.find(x=>x.status===200).value
  assert.ok((await call(f.desk,'handoff-info')).paired)
  assert.equal((await call(f.desk,'handoff-info')).code,undefined)
  assert.equal((await f.phone('resume',{resume:grant.resume},{'x-forwarded-for':'100.82.31.21'})).status,401)
  const next=read(await f.phone('resume',{resume:grant.resume}))
  assert.notEqual(grant.tab,next.tab)
  assert.notEqual(grant.resume,next.resume)
  await call(f.phone,'resume',{resume:grant.resume},401)
  assert.equal((await f.phone('state',{}, {'x-council-session':grant.tab})).status,401)
  assert.equal((await f.phone('state',{}, {'x-council-session':next.tab})).status,200)
})
test('fifth incorrect attempt closes the temporary gate, codes expire even on wake from sleep',async t=>{
  const f=await setup(t),p=await f.enable()
  const wrong=p.code==='00000000'?'11111111':'00000000'
  for(let i=0;i<5;i++)await call(f.phone,'pair',{code:wrong},400)
  assert.equal((await f.state(f.desk)).handoff.enabled,false)
  const next=await f.enable()
  f.advance(5*60_000+1)
  assert.equal((await f.phone('pair',{code:next.code})).status,410)
  assert.equal(f.calls.length,0)
})

test('only the chosen group crosses devices; bookmarks, account and other conversations stay on desktop',async t=>{
  const f=await setup(t)
  const second=await call(f.desk,'change',{op:'new',title:'unrelated-title'})
  for(const op of ['watch','decision'])
    await call(f.desk,'change',{op,id:second.id,revision:op==='watch'?1:2,
      due:Date.now(),confirmed:true,text:'unrelated-record'})
  const other=await call(f.desk,'state',{id:second.id})
  const {id}=await call(f.desk,'change',{op:'create-member',kind:'project',name:'Owner',
    project:'unrelated-project',description:'private-background'})
  await call(f.desk,'change',{op:'shortcut',member:id,title:'unrelated-bookmark',
    url:'codex:'+'//threads/'+randomUUID()})
  const p=await f.enable()
  const grant=await f.pair(p)
  const remote=await f.state(f.phone)
  assert.equal(remote.room.id,'hall')
  assert.deepEqual(remote.rooms,[remote.room])
  assert.deepEqual(remote.decisions,[])
  assert.deepEqual(remote.watching,[])
  assert.equal(remote.people.some(x=>x.kind==='audit'),false)
  const all=JSON.stringify(remote)
  for(const hidden of [f.key,f.owner,p.code,grant.tab,grant.resume,'private-background','unrelated-',
    second.id,'catalog','"sources"','"account"','"location"'])assert.ok(!all.includes(hidden))
  for(const action of ['claim','park','logout','login','enter','configure','status','catalog','external',
    'shortcut','handoff-start','handoff-info','handoff-stop','shutdown','minutes','external-enter'])
    await call(f.phone,action,{},403)
  for(const action of ['state','preview','voice-preview','older','change','recording'])
    for(const id of ['report','dm:tech',second.id])await call(f.phone,action,{id},403)
  for(const op of ['new','shortcut','create-member','model','erase-clip','title'])
    await call(f.phone,'change',{id:'hall',op},403)
  const foreign=other.messages[0].id
  await call(f.phone,'older',{before:foreign},400)
  await call(f.phone,'preview',{mode:'host',text:'question',revision:1,quote:foreign},400)
  await call(f.phone,'recording',{message:foreign},400)
  assert.equal(f.calls.length,0)
})
test('a private chat or independent review can be paired separately and cannot switch recipients',async t=>{
  const f=await setup(t)
  for(const [id,member] of [['dm:tech','tech'],['report','audit']]){
    await f.pair(await f.enable(id))
    const state=await f.state(f.phone)
    assert.equal(state.room.id,id)
    assert.deepEqual(state.people.map(x=>x.id),[member])
    const p=await call(f.phone,'preview',{mode:'all',selected:['host'],text:'private',revision:1})
    assert.deepEqual(p.to,[member])
    await call(f.phone,'change',{op:'meeting',revision:1,value:true},400)
    await call(f.phone,'state',{id:'hall'},403)
    await call(f.phone,'detach')
    assert.equal((await f.state(f.desk)).handoff.enabled,false)
  }
})
test('desktop and phone retain separate confirmations; stale revision and duplicate send never double-charge',async t=>{
  const f=await setup(t)
  await f.pair(await f.enable())
  const first=await f.ask(f.desk,'desktop')
  const second=await f.ask(f.phone,'phone')
  const yes=ticket=>({ticket,confirmed:true})
  await call(f.desk,'send',yes(second.ticket),400)
  await call(f.phone,'send',yes(first.ticket),400)
  await call(f.desk,'discard',{ticket:second.ticket})
  const attempts=await Promise.all([f.phone('send',yes(second.ticket)),f.phone('send',yes(second.ticket))])
  assert.deepEqual(attempts.map(x=>x.status).sort(),[200,400])
  await call(f.desk,'send',yes(first.ticket),400)
  await tick()
  assert.equal(f.calls.length,1)
  assert.ok(f.calls[0].body.messages[1].content.includes('phone'))
  const remote=await f.state(f.phone)
  assert.equal(remote.messages.filter(x=>x.actor==='me').length,1)
  assert.equal(remote.messages.some(x=>x.text==='answer-1'),true)
  assert.doesNotMatch(JSON.stringify(remote),/private-receipt|threadId|turnId|"connection"/)
  assert.equal((await f.state(f.desk)).messages.filter(m=>m.actor==='host').length,1)
  const draft=await f.ask(f.phone,'must confirm')
  await call(f.phone,'send',{ticket:draft.ticket,confirmed:false},400)
  assert.equal(f.calls.length,1)
})
test('meeting, decisions, revisions and follow-up are shared, separate drafts are never copied',async t=>{
  const f=await setup(t)
  await f.pair(await f.enable())
  await call(f.desk,'change',{id:'hall',op:'meeting',value:true,revision:1})
  const mobile=await f.state(f.phone)
  assert.equal(mobile.room.meeting,true)
  const accept={op:'decision',confirmed:true,text:'choice',revision:mobile.room.revision}
  await call(f.phone,'change',accept)
  await call(f.phone,'change',accept,400)
  const desk=await f.state(f.desk)
  assert.deepEqual(desk.decisions.map(x=>x.text),['choice'])
  await call(f.desk,'change',{...accept,id:'hall',revision:desk.room.revision,text:'new choice',amends:desk.decisions[0].id})
  const current=await f.state(f.phone)
  assert.equal(current.decisions.length,2)
  assert.equal(current.decisions[0].amends,desk.decisions[0].id)
  await call(f.phone,'change',{op:'watch',revision:current.room.revision,due:Date.now(),text:'check later'})
  const after=await f.state(f.desk)
  await call(f.desk,'change',{id:'hall',op:'finish',revision:after.room.revision,item:after.watching[0].id})
  assert.equal((await f.state(f.phone)).watching[0].state,'已完成')
  assert.equal(f.calls.length,0)
})
test('mobile can stop a desktop turn and desktop can resume without resending',async t=>{
  const f=await setup(t,{wait:true})
  const q=await f.ask(f.desk,'pending')
  const {round}=await call(f.desk,'send',{ticket:q.ticket,confirmed:true})
  await f.pair(await f.enable())
  assert.equal((await f.state(f.phone)).active[0].round,round)
  await call(f.phone,'change',{op:'stop',round})
  await tick()
  const state=await f.state(f.desk)
  assert.equal(f.calls[0].signal.aborted,true)
  assert.equal(state.room.stopped,true)
  await call(f.desk,'change',{id:'hall',op:'continue',revision:state.room.revision})
  assert.equal((await f.state(f.phone)).room.stopped,false)
  assert.equal(f.calls.length,1)
})
test('logout, disconnect and provider or roster changes close the old tunnel before granting new access',async t=>{
  for(const [op,payload] of [['logout',{}],['handoff-stop',{}],
    ['configure',{source:'deepseek',key:randomUUID(),confirmed:true}],
    ['change',{op:'create-member',kind:'guest',name:'Other',description:'research'}]]){
    const f=await setup(t)
    const p=await f.enable()
    await f.pair(p)
    const q=await f.ask(f.phone,'not sent')
    await call(f.desk,op,payload)
    assert.equal(f.proxy().signal.aborted,true)
    if(op!=='logout'){
      assert.equal((await f.state(f.desk)).handoff.enabled,false)
      await f.pair(await f.enable())
      await call(f.phone,'send',{ticket:q.ticket,confirmed:true},400)
    }
    assert.equal(f.calls.length,0)
  }
})
test('a slow partially uploaded send has no authority after token rotation',async t=>{
  const f=await setup(t)
  const grant=await f.pair(await f.enable())
  const q=await f.ask(f.phone,'held')
  const pause={ready:Promise.withResolvers(),go:Promise.withResolvers()}
  const pending=f.phone('send',{ticket:q.ticket,confirmed:true},{},pause)
  await pause.ready.promise
  await call(f.phone,'resume',{resume:grant.resume})
  pause.go.resolve()
  assert.equal((await pending).status,401)
  assert.equal(f.calls.length,0)
})
test('first pairing covers an idle commute but refresh, polling and re-pair do not renew the two-hour window',async t=>{
  const f=await setup(t)
  f.advance(14*60_000)
  const p=await f.enable()
  await f.pair(p)
  f.advance(40*60_000)
  assert.equal((await f.state(f.desk)).handoff.paired,true)
  assert.equal((await f.state(f.phone)).remaining,PHONE_LIFETIME-40*60_000)
  await call(f.phone,'detach')
  await f.pair(await f.enable())
  f.advance(80*60_000-1)
  assert.equal((await call(f.phone,'ping')).remaining,1)
  f.advance(1)
  assert.equal((await f.phone('state')).status,410)
  assert.equal((await f.desk('state')).status,401)
})
test('the workspace cannot start a tunnel after signout or keep it when a proxy stops',async t=>{
  const stall=Promise.withResolvers()
  const f=await setup(t,{stall})
  const pending=f.desk('handoff-start',{id:'hall',revision:1,confirmed:true})
  for(let i=0;i<50&&!f.proxy();i++)await tick()
  assert.ok(f.proxy())
  await call(f.desk,'logout')
  stall.resolve()
  assert.notEqual((await pending).status,200)
  assert.equal(f.proxy().signal.aborted,true)
  const g=await setup(t)
  await g.pair(await g.enable())
  g.proxy().onLost()
  assert.equal((await g.state(g.desk)).handoff.enabled,false)
  assert.equal(g.calls.length,0)
})

test('a phone may move between its own v4 and v6 addresses, not to a subnet or a second device',async t=>{
  const alt='fd7a:115c:a1e0::20'
  const node={StableID:'device-1',Addresses:[ownerIp+'/32',alt+'/128'],AllowedIPs:['100.0.0.0/8']}
  const who={Node:node,UserProfile:{LoginName:login}}
  const aliases=address=>peerAddresses(who,address,login)
  assert.deepEqual(aliases(ownerIp),[ownerIp,alt])
  assert.deepEqual(aliases('100.82.31.21'),[])
  assert.deepEqual(peerAddresses(who,ownerIp,'other'),[])
  assert.deepEqual(peerAddresses({...who,Node:{...node,Addresses:[ownerIp+'/32','100.82.31.21/32']}},ownerIp,login),[])
  assert.deepEqual(peerAddresses({...who,Node:{...node,Tags:['shared']}},ownerIp,login),[])
  const f=await setup(t,{aliases})
  await f.pair(await f.enable())
  const header=ip=>({'x-forwarded-for':ip})
  assert.equal((await f.phone('state',{},header(alt))).status,200)
  assert.equal((await f.phone('state',{},header('100.82.31.21'))).status,401)
  assert.equal((await f.phone('state',{},header(ownerIp))).status,200)
})

test('a dropped reply can be reconciled once and a late confirmation is retired before reconnect',async t=>{
  const f=await setup(t)
  await f.pair(await f.enable())
  const a=await f.ask(f.phone,'first')
  const receipt='A'.repeat(43)
  await call(f.phone,'send',{ticket:a.ticket,confirmed:true,receipt})
  await tick()
  assert.equal((await call(f.phone,'resync')).lastSent,receipt)
  const b=await f.ask(f.phone,'held')
  assert.equal((await call(f.phone,'resync')).lastSent,receipt)
  await call(f.phone,'send',{ticket:b.ticket,confirmed:true},400)
  assert.equal(f.calls.length,1)
})
