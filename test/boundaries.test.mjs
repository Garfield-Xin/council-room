import test from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {setImmediate as tick} from 'node:timers/promises'
import {Hub} from '../lib/hub.mjs'
import {Connectors} from '../lib/connectors.mjs'
import {Council} from '../lib/council.mjs'
import {Store,StorageError} from '../lib/store.mjs'
import {minutes} from '../lib/minutes.mjs'
import {assigned,roomView,verify} from '../web/view.mjs'

const account={external:true,label:'temporary'}
const query=(c,text,id='hall')=>({id,revision:c.room(id).revision,text,mode:'host'})
const dump=c=>minutes(c.room('hall'),c.db.messages('hall',-1),[],c.people())
const done=async c=>{
  for(let i=0;i<25&&c.count;i++)await tick()
  assert.equal(c.count,0)
}
const setup=(t,hub,source)=>{
  hub.select(source)
  const c=new Council(new Store(),hub,account,hub.catalog[0].id)
  t.after(()=>c.close())
  return c
}

test('Replacing a Claude workspace forgets the old private context and invalidates its approval',async t=>{
  const calls=[]
  const custom=new Connectors({resolve:async()=>[{family:4,address:'203.1.1.1'}],post:async req=>{
    calls.push(req)
    return {status:200,body:{id:randomUUID(),role:'assistant',type:'message',model:'claude-sonnet-5',
      stop_reason:'end_turn',content:[{type:'text',text:'workspace-'+calls.length}]}}
  }})
  const hub=new Hub({env:{},custom})
  const config=workspace=>({confirmed:true,source:'claude',model:'claude-sonnet-5',workspace,key:randomUUID()})
  hub.configure(config('A'))
  const c=setup(t,hub,'claude')
  const send=question=>c.preview(query(c,question,'dm:strategy'))
  const first=send('private-A')
  c.send(first.ticket,true)
  await done(c)
  const old=send('continue-A')
  assert.match(old.destinations[0].context,/private-A/)
  assert.match(old.destinations[0].context,/workspace-1/)
  c.configure(config('B'))
  assert.throws(()=>c.send(old.ticket,true),/过期/)
  const current=send('private-B')
  assert.equal(current.destinations[0].context,'')
  assert.doesNotMatch(verify(c.state('dm:strategy'),current,false),/ChatGPT 方案|private-A|workspace-1/)
  c.send(current.ticket,true)
  await done(c)
  assert.equal(calls.length,2)
  assert.equal(calls[1].headers['anthropic-workspace-id'],'B')
  assert.doesNotMatch(JSON.stringify(calls[1].body),/private-A|workspace-1|continue-A/)
  assert.match(JSON.stringify(calls[1].body),/private-B/)
  assert.match(send('new').destinations[0].context,/workspace-2/)
})

const testPlan=()=>({catalog:[{id:'only',name:'only'}],close(){}})
test('A limit warning leaves the active stop control visible and actionable',async t=>{
  const plan=testPlan()
  plan.ask=async({signal})=>new Promise((_,fail)=>signal.addEventListener('abort',()=>fail(signal.reason),{once:true}))
  const c=new Council(new Store(),plan,{},'only')
  t.after(()=>c.close())
  const {round}=c.send(c.preview(query(c,'start')).ticket)
  await tick()
  plan.block='limit'
  const view=roomView(c.state(),assigned(),{})
  assert.match(view,/已达到 ChatGPT 用量限制/)
  assert.match(view,/data-act="stop"/)
  c.change({op:'stop',id:'hall',round})
  await done(c)
  assert.equal(c.room('hall').stopped,true)
})

test('A failed recovery write still opens the encrypted history for read-only export',t=>{
  const db=new Store()
  const plan=testPlan()
  db.atomic(()=>{
    db.save({id:'hall',title:'archived',kind:'group',running:'last',revision:3})
    db.add('hall',{actor:'me',text:'keep-this',phase:'question',round:'last'})
  })
  const transact=db.atomic.bind(db)
  db.atomic=fn=>transact(()=>{fn();throw new StorageError('full')})
  const c=new Council(db,plan,{},'only')
  t.after(()=>c.close())
  assert.equal(c.readOnly,true)
  assert.equal(c.state().active.length,0)
  assert.equal(c.state().room.running,null)
  assert.equal(c.state().rooms[0].stopped,true)
  assert.match(dump(c),/keep-this/)
  assert.equal(db.room('hall').running,'last')
  assert.throws(()=>c.preview(query(c,'next')),/写入/)
  assert.throws(()=>c.change({op:'new',title:'not allowed'}))
})

test('A healthy archive does not require a write to open',t=>{
  const db=new Store(),plan=testPlan()
  db.atomic(()=>db.save({id:'hall',title:'archived',kind:'group',revision:3}))
  db.atomic=()=>assert.fail('unnecessary write')
  const c=new Council(db,plan,{},'only')
  t.after(()=>c.close())
  assert.equal(c.readOnly,false)
  assert.equal(c.room('hall').revision,3)
})

test('A desktop shortcut is opened explicitly and is never sent to a model or exported',async t=>{
  const plan=testPlan(),requests=[]
  plan.ask=async data=>{requests.push(data);return {turnId:'one',text:'neutral'}}
  const c=new Council(new Store(),plan,{},'only')
  t.after(()=>c.close())
  const set=url=>c.change({op:'shortcut',member:'host',title:'not-for-llm',project:'private-locator',url})
  const id=randomUUID()
  for(const prefix of ['codex://threads/','https://chatgpt.com/c/']){
    const u=prefix+id
    set(u)
    assert.equal(c.shortcut('host').url,u)
    assert.equal(c.person('host').location.title,'not-for-llm')
    assert.equal(JSON.stringify(c.state()).includes(id),false)
    assert.throws(()=>set(u+'?a=b'))
    assert.throws(()=>set(u+'/other'))
    assert.throws(()=>set(u+'\n'))
  }
  for(const bad of ['javascript:','data:','https://chatgpt.com@host.invalid/c/','https://chatgpt.com.invalid/c/','file:///'])assert.throws(()=>set(bad+id))
  assert.equal(requests.length,0)
  c.send(c.preview(query(c,'start')).ticket)
  await done(c)
  assert.equal(requests.length,1)
  for(const content of [JSON.stringify(requests),dump(c)]){
    assert.equal(content.includes(id),false)
    assert.doesNotMatch(content,/private-locator|not-for-llm/)
  }
  c.change({op:'shortcut',member:'host',remove:true})
  assert.throws(()=>c.shortcut('host'))
})

const sample={mime:'audio/webm',duration:1.375,data:Buffer.from('1a45dfa3'+'0c'.repeat(32),'hex').toString('base64')}
function setupAudio(t){
  const calls=[]
  const hub=new Hub({env:{},fetchImpl:async(url,init)=>{
    calls.push({url,body:JSON.parse(init.body)})
    return Response.json({id:'recording-test',status:'completed',output:[
      {type:'message',role:'assistant',content:[{type:'output_text',text:'voice-reply'}]}
    ]})
  }})
  for(const source of ['openai','deepseek'])hub.configure({confirmed:true,key:randomUUID(),source})
  const c=setup(t,hub,'openai')
  c.change({op:'model',member:'risk',source:'deepseek',confirmed:true})
  const request=()=>({...query(c,''),audio:sample,selected:['host']})
  return {c,calls,request}
}
test('Voice is separately approved, playable only in its own room, and omitted from text history and minutes',async t=>{
  const {c,calls,request}=setupAudio(t)
  const drop=c.preview(request(),true)
  c.discard(drop.ticket)
  assert.throws(()=>c.send(drop.ticket,true))
  assert.equal(c.db.messages('hall').length,0)
  const p=c.preview(request(),true)
  assert.equal(p.max,1)
  assert.equal(p.confirm,true)
  assert.equal(p.discuss,false)
  assert.equal(calls.length,0)
  assert.ok(!JSON.stringify(p).includes(sample.data))
  c.send(p.ticket,true)
  assert.throws(()=>c.send(p.ticket,true))
  await done(c)
  assert.equal(calls.length,1)
  assert.equal(calls[0].url,'https://api.openai.com/v1/responses')
  const chunks=calls[0].body.input[0].content.filter(x=>x.type==='input_audio')
  assert.deepEqual(chunks,[{type:'input_audio',audio_url:'data:audio/webm;base64,'+sample.data}])
  const state=c.state(),message=state.messages[0].id
  assert.equal(state.messages[0].voice.duration,sample.duration)
  assert.equal(state.messages[1].text,'voice-reply')
  assert.deepEqual(c.recording({id:'hall',message}),sample)
  assert.throws(()=>c.recording({id:'dm:host',message}))
  assert.throws(()=>c.recording({id:'report',message}))
  assert.throws(()=>c.preview({...query(c,'q'),quote:message}))
  assert.match(dump(c),/语音条 · 2 秒/)
  assert.doesNotMatch(dump(c),/gpt-6\.3-astra|api\.openai\.com|OpenAI API/)
  for(const s of [dump(c),JSON.stringify(state),JSON.stringify(c.preview(query(c,'next')))])assert.equal(s.includes(sample.data),false)
  c.change({op:'erase-clip',id:'hall',message,revision:c.room('hall').revision})
  assert.throws(()=>c.recording({id:'hall',message}))
  assert.equal(c.db.get('recording:'+message),null)
  assert.match(dump(c),/已删除/)
  assert.equal(calls.length,1)
})
test('Voice never falls back to text, unknown audio, additional seats or a non-consenting destination',t=>{
  const {c,calls,request}=setupAudio(t)
  assert.throws(()=>c.preview(request()))
  for(const selected of [undefined,[],['risk'],['host','risk'],['host','host'],['audit']])
    assert.throws(()=>c.preview({...request(),selected},true))
  for(const mutate of [{duration:121},{duration:0},{mime:'audio/mp4'},{data:'0000000000000000'},{data:sample.data+'\n'}])
    assert.throws(()=>c.preview({...request(),audio:{...sample,...mutate}},true))
  assert.throws(()=>c.send(c.preview(request(),true).ticket,false))
  assert.equal(calls.length,0)
  assert.equal(c.db.messages('hall').length,0)
})
