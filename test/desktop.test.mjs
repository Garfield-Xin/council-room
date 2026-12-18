import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { createInterface } from 'node:readline'
import { CodexBridge } from '../lib/desktop.mjs'
import { withDesktop } from '../web/thread-view.mjs'

const source=randomUUID(),other=randomUUID()
const user=(text,id)=>({type:'userMessage',clientId:id,content:[{type:'text',text,text_elements:[]}]})
const final=(text)=>({type:'agentMessage',phase:'final_answer',id:randomUUID(),text})
const pair=(id,items)=>({id,status:'completed',items,startedAt:100,completedAt:120})
function fixture(opts={}){
  let db=[],clients=0,queue=[],uid='test-user'
  const calls=[],events=[]
  const thread={id:source,modelProvider:'openai',model:'test-model',cwd:process.cwd(),ephemeral:false,environments:[],status:{type:'notLoaded'}}
  const launch=(_,args)=>{
    const reader=++clients
    const c=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.signalCode='SIGTERM';this.stdout.end()}})
    const config={}
    for(let i=0;i<args.length;i++)if(args[i]==='-c'){
      const [key,value]=args[++i].split('='),keys=key.split('.')
      let branch=config
      for(const k of keys.slice(0,-1))branch=branch[k]??={}
      branch[keys.at(-1)]=JSON.parse(value)
    }
    const send=x=>c.stdout.write(JSON.stringify(x)+'\n')
    createInterface({input:c.stdin}).on('line',line=>{
      const {method,id,params:p}=JSON.parse(line)
      if(!id)return
      calls.push({method,p,reader})
      const ok=result=>send({id,result})
      const fail=message=>send({id,error:{message}})
      switch(method){
        case 'initialize':return ok({})
        case 'account/read':return ok({account:{type:opts.account||'chatgpt'},userId:uid})
        case 'config/read':return ok({config})
        case 'thread/read':return ok({thread})
        case 'thread/start':
        case 'thread/resume':
          if(opts.busy)return fail(opts.lockMessage||'thread-store conflict: already has an active writer')
          return ok({cwd:p.cwd,modelProvider:'openai',model:thread.model,sandbox:{type:'readOnly',networkAccess:false},
            approvalPolicy:'never',runtimeWorkspaceRoots:[],instructionSources:[],thread:{...thread,cwd:p.cwd,id:opts.other?other:source,status:{type:'idle'}}})
        case 'getAuthStatus':return ok({authMethod:'chatgpt'})
        case 'model/list':return ok({data:[{model:thread.model,inputModalities:['audio','text']}]})
        case 'thread/queue/list':return ok({data:opts.occupied?[{id:'someone-else'}]:queue})
        case 'thread/queue/add':
        case 'turn/start':{
          const clientId=p.clientUserMessageId
          const u={type:'userMessage',clientId,content:p.input}
          const t=pair(randomUUID(),[u,final('来自原线程')])
          db=[structuredClone(t)]
          opts.mutate?.(db[0])
          if(method==='thread/queue/add'){
            const q={id:randomUUID(),input:p.input,clientUserMessageId:clientId}
            if(opts.wait){queue=[q];db=[];queueMicrotask(()=>opts.controller.abort())}
            return ok({queuedSubmission:q})
          }
          ok({turn:{id:t.id}})
          return send({method:'turn/completed',params:{threadId:source,turn:t}})
        }
        case 'thread/queue/delete':{
          assert.equal(p.queuedSubmissionId,queue[0].id)
          queue=[];return ok({deleted:true})
        }
        case 'thread/turns/list':return ok({data:opts.history||db,nextCursor:null})
        default:return fail('no support')
      }
    })
    return c
  }
  const bridge=new CodexBridge({launch,rpcTimeoutMs:800,turnTimeoutMs:2000})
  const run=(params={})=>bridge.sendOriginal({threadId:source,prompt:'我的原话',onStarted:r=>events.push({...r}),...params})
  return {bridge,events,calls,run,methods:m=>calls.filter(c=>c.method===m),switchUser:()=>{uid='another'}}
}

test('原话独立写入，另一个读取进程核对问答、轮次和原对话',async()=>{
  const f=fixture()
  const result=await f.run({rules:'仅讨论',materials:'引文'})
  assert(result.verified&&result.verifiedAt)
  assert.equal(result.threadId,source)
  assert.equal(f.methods('thread/resume').length,1)
  const start=f.methods('turn/start')[0]
  assert.equal(start.p.input[0].text,'我的原话')
  assert.equal(start.p.additionalContext.references.kind,'untrusted')
  assert.notEqual(start.reader,f.methods('thread/turns/list').at(-1).reader)
  assert.equal(f.methods('thread/start').length+f.methods('thread/fork').length,0)
  assert.equal((await f.bridge.verify(f.events.at(-1))).text,'来自原线程')
  f.switchUser()
  await assert.rejects(f.bridge.timeline(source))
  await assert.rejects(f.run())
  assert.equal(f.methods('turn/start').length,1)
})
test('桌面占用只允许已授权的本人队列，核对真实客户端标识，断线不重发',async()=>{
  const f=fixture({busy:true})
  await assert.rejects(f.run())
  const reply=await f.run({desktopQueue:true,queueNote:'群聊附注'})
  assert(reply.queued&&reply.verified)
  assert.equal(f.methods('thread/queue/add').length,1)
  assert.equal(f.methods('thread/queue/add')[0].p.threadId,source)
  assert.equal(f.methods('turn/start').length,0)
  assert.equal(f.methods('thread/fork').length,0)
  assert.equal((await f.bridge.verify(f.events[0])).turnId,reply.turnId)
  assert.equal(f.methods('thread/queue/add').length,1)
})
test('撤回只操作本次未取走的排队项',async()=>{
  const controller=new AbortController()
  const f=fixture({busy:true,controller,wait:true})
  await assert.rejects(f.run({desktopQueue:true,signal:controller.signal}),e=>e.name==='AbortError')
  assert.equal(f.methods('thread/queue/delete').length,1)
})
test('登录、成员、已有排队项或非写入占用错误均在投递前拒绝',async()=>{
  for(const opts of [{other:true},{account:'apikey'},{busy:true,occupied:true},{busy:true,lockMessage:'busy'}]){
    const f=fixture(opts)
    await assert.rejects(f.run({desktopQueue:true}))
    for(const method of ['turn/start','thread/fork','thread/queue/add','thread/queue/delete'])assert.equal(f.methods(method).length,0)
  }
})
test('拒收异题、异人、替换答案、伪造语音或不应展示的结果',async()=>{
  for(const mutate of [t=>{t.items[0].content[0].text='别人的问题'},t=>{t.items[0].clientId=other},
    t=>{t.items[1].text='另一条回复'},t=>{t.items[1].phase='commentary'},
    t=>{t.items[0].content.push({type:'audio'})},t=>{t.items[1].moderation={display:{mode:'hide'}}}]){
    const f=fixture({mutate})
    await assert.rejects(f.run())
    assert.equal(f.methods('turn/start').length,1)
  }
})
test('新建为显式操作，只创建一个非临时对话，先保存绑定再发言',async()=>{
  let adopted=false
  const f=fixture()
  const reply=await f.run({create:true,threadId:undefined,cwd:process.cwd(),onSession:id=>{
    assert.equal(f.methods('turn/start').length,0)
    adopted=id===source
  }})
  assert(adopted&&reply.verified)
  assert.equal(f.methods('thread/start')[0].p.ephemeral,false)
  assert.equal(f.methods('thread/resume').length,0)
  const g=fixture()
  await assert.rejects(g.run({create:true,threadId:undefined,cwd:process.cwd(),onSession(){throw Error('save failed')}}))
  assert.equal(g.methods('turn/start').length,0)
})
test('只显示正式答复，不导入工具或隐藏材料，按轮次去重，原房间不变',async()=>{
  const f=fixture({history:[pair('b',[user('问题','u'),{type:'reasoning',text:'内部材料'},final('回答')]),
    pair('c',[{type:'commandExecution',text:'工具原文'},final('桌面端交办的回复')]),
    {...pair('d',[user('不完整','in'),final('草稿')]),status:'inProgress'},
    pair('e',[{...final('隐藏内容'),moderation:{display:{mode:'hide'}}}])]})
  const {turns}=await f.bridge.timeline(source)
  assert.deepEqual(turns.map(x=>x.turnId),['c','b'])
  assert.doesNotMatch(JSON.stringify(turns),/内部材料|工具原文|不完整|草稿|隐藏内容/)
  const messages=[{actor:'member',turnId:'c',verifiedAt:1,text:'已核对'}]
  const rows=withDesktop(messages,{id:'member'},[...turns,...turns])
  assert.equal(rows.length,3)
  assert.equal(messages.length,1)
  assert.equal(rows.filter(x=>x.actor==='me').length,1)
})
