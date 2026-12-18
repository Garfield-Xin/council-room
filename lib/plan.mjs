// The only production inference route. No ambient API key, CLI, proxy or
// arbitrary host. One POST per speaker. Never retry a potentially billed turn.
const BASE='https://api.openai.com/v1'
const MAX_STREAM=6*1024*1024
const MAX_ANSWER=48_000
export class PlanError extends Error {
  constructor(code,message,info={}){
    super(message)
    this.name='PlanError'
    this.code=code
    this.info=info
  }
}
function fail(code,message,info){throw new PlanError(code,message,info)}
function valid(value,max=140){
  return typeof value==='string'&&/^[\w./:-]+$/u.test(value)&&value.length<=max&&!/^sk-/i.test(value)
}
async function readJSON(response,max,signal){
  const reader=response.body?.getReader()
  if(!reader)throw Error()
  const buffers=[]
  let size=0
  const interrupt=()=>{reader.cancel().catch(()=>{})}
  signal?.addEventListener('abort',interrupt,{once:true})
  try{
    for(;;){
      signal?.throwIfAborted()
      const {value,done}=await reader.read()
      signal?.throwIfAborted()
      if(done)break
      size+=value.byteLength
      if(size>max)throw Error()
      buffers.push(value)
    }
    return JSON.parse(Buffer.concat(buffers).toString('utf8'))
  } finally {signal?.removeEventListener('abort',interrupt);await reader.cancel().catch(()=>{})}
}
const badStream=()=>fail('stream','回复不完整，已保留其他席位的发言。')
function providerFailure(status,body,request){
  const error=body?.error??body
  const info={status,shape:body?.error?'error':body?.detail?'detail':'unknown',
    code:valid(error?.code)?error.code:'',request:valid(request)?request:'',
    param:valid(error?.param)?error.param:''}
  if(status===429||info.code==='subscription_sharing_usage_limit_exceeded')
    fail('limit','已达到用量限制。请前往 ChatGPT 设置查看方案或应用限额。',info)
  if(status===401||info.code==='subscription_sharing_invalid_user')
    fail('session','本次授权已失效。请退出后重新授权。',info)
  if(info.code==='subscription_sharing_user_not_eligible')fail('eligibility','此账号或工作区尚不能为本应用授权用量。',info)
  if(status===403)fail('permission','当前账号、地区或工作区不允许这项请求。请查看授权。',info)
  if(info.code==='subscription_sharing_unsupported_capability'||status===400)
    fail('input','当前模型不支持这项请求。请核对模型和输入。',info)
  if(status>=500||['subscription_sharing_usage_unavailable','subscription_sharing_user_unavailable'].includes(info.code))fail('unavailable','服务暂时不可用，未自动重试或切换计费。',info)
  fail('rejected','服务未完成请求，请检查账号权限。',info)
}

// Validate even the messages we discard. Once the response uses phases,
// unlabelled items and commentary must never become a member's answer.
function finalMessages(output){
  const legacy=[],final=[]
  let phased=false
  for(const item of output){
    if(item?.type==='reasoning')continue
    if(item?.type!=='message'||item.role!=='assistant'||item.status!=null&&item.status!=='completed'||
       !Array.isArray(item.content))return badStream()
    for(const p of item.content){
      const value=p?.type==='output_text'?p.text:p?.type==='refusal'?p.refusal:null
      if(typeof value!=='string')return badStream()
    }
    if(item.phase==null)legacy.push(item)
    else{
      phased=true
      if(item.phase==='final_answer')final.push(item)
      else if(item.phase!=='commentary')return badStream()
    }
  }
  if(phased&&final.length!==1)return badStream()
  return phased?final:legacy
}

// UTF-8 and SSE boundaries may both fall inside a network chunk. A delta
// is never a receipt. Only the matching completed event can publish text.
export async function completed(response,signal,{singleItem=false}={}) {
  const reader=response.body?.getReader()
  if(!reader)return badStream()
  const decoder=new TextDecoder('utf-8',{fatal:true})
  const interrupt=()=>{reader.cancel().catch(()=>{})}
  signal?.addEventListener('abort',interrupt,{once:true})
  let pending='',chain='',delta='',n=0,cr=false
  const consume=frame=>{
    const value=frame.split(/\r\n|\n|\r/u).filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trimStart()).join('\n')
    if(!value)return
    if(value==='[DONE]')return badStream()
    let e
    try {e=JSON.parse(value)}catch{return badStream()}
    const r=e?.response
    if(r?.id!==undefined){
      if(!valid(r.id)||chain&&chain!==r.id)return badStream()
      chain=r.id
    }
    if(e?.type==='error'||e?.type==='response.failed')providerFailure(response.status,r||e,response.headers.get('x-request-id'))
    if(e?.type==='response.incomplete')return badStream()
    if(e?.type==='response.output_text.delta'&&typeof e.delta==='string'){
      delta+=e.delta
      if(delta.length>MAX_ANSWER)return badStream()
    }
    if(e?.type!=='response.completed')return
    if(!r?.id||r.status!=='completed'||r.error||r.incomplete_details||!Array.isArray(r.output))return badStream()
    const messages=finalMessages(r.output)
    if(singleItem&&(messages.length!==1||!valid(messages[0].id)||
      r.output.some(item=>item!==messages[0]&&item.id===messages[0].id)))return badStream()
    const text=messages.flatMap(m=>m.content.map(p=>p.type==='output_text'?p.text:p.refusal)).join('\n').trim()
    if(!text||text.length>MAX_ANSWER)return badStream()
    const answer={text,turnId:r.id,model:valid(r.model)?r.model:''}
    if(singleItem)answer.itemId=messages[0].id
    return answer
  }
  try{
    for(;;){
      signal?.throwIfAborted()
      const {value,done}=await reader.read()
      signal?.throwIfAborted()
      if(!done&&(n+=value.byteLength)>MAX_STREAM)return badStream()
      const chunk=decoder.decode(value,{stream:!done})
      if(chunk){
        // A CRLF across reads counts as one line ending. CR and LF can
        // also stand alone, including two unlike endings in one frame.
        pending+=(cr&&chunk.startsWith('\n')?chunk.slice(1):chunk).replace(/\r\n?/gu,'\n')
        cr=chunk.endsWith('\r')
      }
      const frames=pending.split('\n\n')
      pending=frames.pop()
      if(pending.length>2*1024*1024)return badStream()
      for(const frame of frames){
        const result=consume(frame)
        if(result)return result
      }
      if(done)return badStream()
    }
  }finally{signal?.removeEventListener('abort',interrupt);await reader.cancel().catch(()=>{})}
}

export class Plan{
  #grant
  #fetch
  #catalog=[]
  #blocked=null
  #life=new AbortController()
  constructor(grant,fetchImpl=fetch){
    this.#grant=grant
    this.#fetch=fetchImpl
  }
  get block(){return this.#blocked?.code||''}
  get catalog(){return this.#catalog.map(v=>({...v}))}
  close(){this.#life.abort();this.#catalog=[]}
  async #call(path,body,signal,consume){
    const limit=AbortSignal.timeout(body?120000:18000)
    const stop=AbortSignal.any([signal,this.#life.signal,limit].filter(Boolean))
    try{
      stop.throwIfAborted()
      if(this.#blocked)throw this.#blocked
      if(!this.#grant.planEnabled)fail('permission','请先授权使用自己的 ChatGPT 方案。')
      const bearer=await this.#grant.bearer(stop)
      stop.throwIfAborted()
      if(typeof bearer!=='string'||!bearer||/[\s\x00-\x1F]/u.test(bearer)||bearer.startsWith('sk-'))fail('session','授权无效，请重新登录。')
      const res=await this.#fetch(BASE+path,{method:body?'POST':'GET',redirect:'error',cache:'no-store',
        headers:{authorization:'Bearer '+bearer,accept:body?'text/event-stream':'application/json',
          ...(body?{'content-type':'application/json'}:{})},signal:stop,body:body?JSON.stringify(body):undefined})
      stop.throwIfAborted()
      if(!res.ok){
        const value=await readJSON(res,32768,stop).catch(()=>null)
        providerFailure(res.status,value,res.headers.get('x-request-id'))
      }
      const result=await consume(res,stop)
      stop.throwIfAborted()
      return result
    }catch(e){
      if(signal?.aborted||this.#life.signal.aborted)throw new DOMException('已停止','AbortError')
      if(limit.aborted)fail('timeout','服务应答超时，未重发。')
      if(!(e instanceof PlanError)){
        if(['invalid_client','invalid_grant','signed_out','invalid_token','account_mismatch'].includes(e.code))
          e=new PlanError('session','登录已失效，需重新授权。')
        if(e.code==='plan_disabled')e=new PlanError('permission','请重新授权使用 ChatGPT 方案。')
        if(e.code==='unavailable')e=new PlanError('unavailable','暂时无法验证登录，请稍后再试。')
        if(e.code==='timeout')e=new PlanError('timeout','登录验证超时。请检查网络。')
      }
      if(e instanceof PlanError){
        if(['limit','session','permission','eligibility'].includes(e.code))this.#blocked=e
        throw e
      }
      fail('network','未收到完整回复。请确认网络和授权，应用不会重发。')
    }
  }
  async load(signal){
    const catalog=await this.#call('/models',null,signal,async (res,stop)=>{
      const data=await readJSON(res,3*1024*1024,stop)
      if(!Array.isArray(data?.models))fail('catalog','账号没有返回可用的模型目录。请稍后再试。')
      const rows=[]
      for(const m of data.models){
        if(m?.visibility!=='list'||!valid(m.slug)||rows.some(r=>r.id===m.slug))continue
        const name=typeof m.display_name==='string'&&m.display_name.trim()?m.display_name.slice(0,90):m.slug
        rows.push({id:m.slug,name})
      }
      if(!rows.length)fail('catalog','这个账号暂时没有可选择的模型。')
      return rows.slice(0,128)
    })
    this.#catalog=catalog
    return this.catalog
  }
  async ask({model,instructions,prompt,signal}){
    if(!this.#catalog.some(m=>m.id===model)||typeof instructions!=='string'||!instructions||instructions.length>3000||
       typeof prompt!=='string'||!prompt.trim()||prompt.length>32000)
      fail('input','请检查模型和内容长度。')
    return this.#call('/responses',{model,instructions,store:false,stream:true,
      input:[{role:'user',content:prompt}]},signal,completed)
  }
}
