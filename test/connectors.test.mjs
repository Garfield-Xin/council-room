import {test} from 'node:test'
import assert from 'node:assert/strict'
import {randomUUID} from 'node:crypto'
import {Connectors,ConnectorError,publicV4} from '../lib/connectors.mjs'
import {Hub} from '../lib/hub.mjs'
import {Store} from '../lib/store.mjs'
import {Council,Problem} from '../lib/council.mjs'

const key=()=>randomUUID().replaceAll('-','')
const input={instructions:'QA-role',prompt:'QA-text',confirmed:true}
const destination={name:'QA',format:'chat',source:'custom',model:'m1',base:'https://vendor.example/v1'}
const resolve=async()=>[{family:4,address:'1.1.1.1'}]
const chat=(model='m1',content='QA-result')=>({status:200,body:{id:'resp_1',model,choices:[{message:{role:'assistant',content},finish_reason:'stop'}]}})
function setup(t,{dns=resolve,post}={}){
  const sent=[]
  const c=new Connectors({resolve:dns,post:async r=>{
    sent.push(r)
    return post?post(r):chat(r.body.model)
  }})
  t.after(()=>c.close())
  return {c,sent}
}
const ask=(c,p,patch={})=>c.ask({...input,source:p.id,model:p.model,...patch})

test('Gemini and Claude use their respective official destinations and independent keys',async t=>{
  const {c,sent}=setup(t,{post:r=>{
    if(r.url.hostname==='api.anthropic.com')return {status:200,body:{id:'msg_1',role:'assistant',type:'message',stop_reason:'end_turn',
      model:r.body.model,content:[{type:'thinking',thinking:'QA-internal'},{type:'text',text:'QA-visible'}]}}
    return chat(r.body.model)
  }})
  const k1=key(),k2=key()
  const a=c.configure({source:'gemini',key:k1,model:'ga',base:'https://wrong.invalid'})
  const b=c.configure({source:'claude',key:k2,model:'cb',workspace:'ws_1',format:'chat'})
  const answers=await Promise.all([ask(c,a),ask(c,b)])
  assert.equal(answers[0].text,'QA-result')
  assert.equal(answers[1].text,'QA-visible')
  assert.equal(sent.length,2)
  assert.equal(sent[0].url.href,'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions')
  assert.equal(sent[1].url.href,'https://api.anthropic.com/v1/messages')
  assert.equal(sent[0].headers.Authorization,'Bearer '+k1)
  assert.equal(sent[1].headers['x-api-key'],k2)
  assert.equal(sent[1].headers['anthropic-workspace-id'],'ws_1')
  assert.ok(!JSON.stringify(sent[1]).includes(k1)&&!JSON.stringify(sent[0]).includes(k2))
  assert.ok(!JSON.stringify(c.list()).includes(k1)&&!JSON.stringify(c.list()).includes(k2))
  assert.ok(sent.every(r=>r.address==='1.1.1.1'&&!r.url.search&&!r.body.tools))
})
test('custom profiles pin model, format and HTTPS base. Changing the destination yields a new identity',async t=>{
  const {c,sent}=setup(t)
  const a=c.configure({...destination,key:key()})
  const b=c.configure({...destination,base:'https://vendor.example/org/v1/',key:key()})
  const d=c.configure({...destination,model:'m2',key:key()})
  assert.equal(new Set([a.id,b.id,d.id]).size,3)
  await assert.rejects(ask(c,b,{confirmed:false}),ConnectorError)
  await assert.rejects(ask(c,a,{model:d.model}),ConnectorError)
  assert.equal(sent.length,0)
  assert.equal((await ask(c,b)).text,'QA-result')
  assert.equal(sent[0].url.href,'https://vendor.example/org/v1/chat/completions')
  assert.equal(sent[0].body.stream,false)
  assert.ok(!('store' in sent[0].body))
})
test('Responses and Messages protocols send text only, explicitly requesting no storage when supported',async t=>{
  const {c,sent}=setup(t,{post:r=>r.url.pathname.endsWith('/messages')?
    {status:200,body:{type:'message',role:'assistant',id:'a1',model:'m1',stop_reason:'end_turn',content:[{type:'text',text:'ok'}]}}:
    {status:200,body:{id:'a2',model:'m1',status:'completed',output:[{type:'message',role:'assistant',content:[{type:'output_text',text:'ok'}]}]}}})
  for(const format of ['messages','responses']){
    const target=c.configure({...destination,format,key:key()})
    assert.equal((await ask(c,target)).text,'ok')
  }
  assert.equal(sent[1].body.store,false)
  assert.equal(sent[0].body.system,input.instructions)
  assert.equal(sent[0].body.messages[0].content,input.prompt)
})
test('external endpoints reject non-public hosts, ambiguous URL forms, secrets in URL and arbitrary protocols',t=>{
  const {c,sent}=setup(t)
  for(const base of ['http://provider.example','https://localhost','https://192.168.1.1/v1','https://bad.local/v1',
    'https://a.example:1234/v1','https://fake:pass@out.example','https://a.example/?key=fixture',
    'https://a.example/v1#hash','https://a.example/v1/../service','https://a.example/v1/messages',
    'https://a.example/%2e%2e/','https://a.example/v1\\x','https://x.invalid','https://[::1]','file:///tmp/test',
    'https://a.example/chat/completions','https://xn--test.example','https://test.example/a//b'])
    assert.throws(()=>c.configure({...destination,base,key:key()}),ConnectorError)
  for(const format of ['__proto__','toString','unknown',['messages'],null])
    assert.throws(()=>c.configure({...destination,format,key:key()}),ConnectorError)
  for(const token of ['','wrong','x'.repeat(2049),'invalid\nheader','space here'])
    assert.throws(()=>c.configure({...destination,key:token}),ConnectorError)
  assert.equal(sent.length,0)
})
test('IPv4 classification and DNS answers fail closed for mixed, empty or reserved ranges',async t=>{
  const ips=['0.0.0.0','10.1.2.3','100.80.1.1','127.0.0.1','168.63.129.16','169.254.169.254','172.31.1.3',
    '192.0.2.100','192.168.5.6','198.18.1.0','198.51.100.18','203.0.113.61','224.2.2.2','250.1.2.3','::1','bad']
  assert.ok(ips.every(ip=>!publicV4(ip)))
  assert.ok(['1.1.1.1','8.8.8.8','11.0.0.1'].every(publicV4))
  for(const records of [[],[...await resolve(),{family:4,address:ips[3]}],[{family:6,address:'::1'}]]){
    const {c,sent}=setup(t,{dns:async()=>records})
    const profile=c.configure({...destination,key:key()})
    await assert.rejects(ask(c,profile),ConnectorError)
    assert.equal(sent.length,0)
  }
})
test('redirect, truncation, tool action, oversized answer and credential echo are never displayed or retried',async t=>{
  const secret=key()
  const tool=chat()
  tool.body.choices[0].message.tool_calls=[{}]
  const short=chat()
  short.body.choices[0].finish_reason='length'
  for(const result of [{status:302},{status:401},{status:403},{status:429},{status:503},short,tool,
    chat('m1','QA '+secret),chat('m1','z'.repeat(48001)),{body:null,status:200}]){
    const {c,sent}=setup(t,{post:()=>result})
    const profile=c.configure({...destination,key:secret})
    await assert.rejects(ask(c,profile),e=>e instanceof ConnectorError&&!String(e).includes(secret))
    assert.equal(sent.length,1)
  }
})
test('pending resolver and upstream are interruptible. A closed connector cannot be reused',async t=>{
  for(const phase of ['dns','request']){
    const pending=Promise.withResolvers()
    const {c}=setup(t,phase==='dns'?{dns:()=>pending.promise}:{post:()=>pending.promise})
    const profile=c.configure({...destination,key:key()})
    const control=new AbortController()
    const task=ask(c,profile,{signal:control.signal})
    await new Promise(ok=>setImmediate(ok))
    if(phase==='dns')control.abort();else c.close()
    await assert.rejects(task,{name:'AbortError'})
    c.close()
    assert.deepEqual(c.list(),[])
    await assert.rejects(ask(c,profile),ConnectorError)
  }
})
test('swapping a connection invalidates unsent approvals. Secrets do not enter council state',async t=>{
  const {c,sent}=setup(t)
  const hub=new Hub({custom:c,env:{}})
  const secret=key()
  const p=hub.configure({...destination,key:secret,confirmed:true})
  hub.select(p.id)
  const council=new Council(new Store(),hub,{external:true},p.model)
  t.after(()=>council.close())
  const ticket=council.preview({id:'hall',revision:1,text:'QA',mode:'host'})
  const current=JSON.stringify(council.state())
  assert.ok(!current.includes(secret)&&!JSON.stringify(ticket).includes(secret))
  assert.ok(ticket.confirm&&ticket.outside)
  council.configure({...destination,key:key(),confirmed:true})
  assert.throws(()=>council.send(ticket.ticket,true),Problem)
  assert.equal(sent.length,0)
})

test('Responses compatibility withholds intermediate commentary',async t=>{
  let output
  const {c}=setup(t,{post:()=>({status:200,body:{id:'a2',model:'m1',status:'completed',output}})})
  const p=c.configure({...destination,key:key(),format:'responses'})
  const message=(phase,text)=>({type:'message',role:'assistant',phase,content:[{type:'output_text',text}]})
  const first=message('commentary','thinking'),last=message('final_answer','ready')
  output=[first,last]
  assert.equal((await ask(c,p)).text,'ready')
  for(const rows of [[first],[first,message(undefined,'unmarked')],[last,last],[message('analysis','hidden')]]){
    output=rows
    await assert.rejects(ask(c,p),ConnectorError)
  }
})
