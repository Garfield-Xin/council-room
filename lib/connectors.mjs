// Text-only commercial connectors. A profile is a destination bound to one
// explicit credential. Never forward headers or follow a redirect.
import {lookup} from 'node:dns/promises'
import {isIPv4,isIP} from 'node:net'
import {request} from 'node:https'
import {createHash} from 'node:crypto'

const protocols={chat:'chat/completions',messages:'messages',responses:'responses'}
const presets=[
  {id:'gemini',name:'Gemini',model:'gemini-4-hydrogen',format:'chat',base:'https://generativelanguage.googleapis.com/v1beta/openai'},
  {id:'claude',name:'Claude',model:'claude-sonnet-5',format:'messages',base:'https://api.anthropic.com/v1'}
]
export class ConnectorError extends Error{}
const check=(ok,message='请检查接口、模型和密钥。')=>{if(!ok)throw new ConnectorError(message)}
const value=(s,max)=>typeof s==='string'&&s.length>0&&s.length<=max&&s.isWellFormed()
const idLike=s=>value(s,160)&&/^[a-zA-Z0-9][a-zA-Z0-9._:/~-]*$/u.test(s)&&!s.startsWith('sk-')
const note='填入自己的 API 密钥，仅本次运行使用。'
const unreachable='无法连接该接口。请核对服务地址和网络。'
const notComplete='没有收到完整的文字回复。没有重发。'
const invalidURL='请使用服务商的公网 HTTPS 基础地址，不含端口、密钥和查询参数。'
function baseURL(s){
  check(value(s,370)&&/^https:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[a-zA-Z0-9._~-]+)*\/?$/iu.test(s),invalidURL)
  check(!s.includes('..')&&!s.split('/').includes('.'),invalidURL)
  let url
  try{url=new URL(s)}catch{throw new ConnectorError(invalidURL)}
  const host=url.hostname
  check(!isIP(host)&&host.length<=253&&host.split('.').every(a=>a.length<=63&&!a.startsWith('xn--')&&!a.startsWith('-')&&!a.endsWith('-'))&&
    !/\.(?:local|localhost|arpa|test|home|internal|onion|intranet|lan|alt|invalid|corp|localdomain)$/u.test(host),invalidURL)
  check(!Object.values(protocols).some(x=>url.pathname.replace(/\/$/,'').endsWith('/'+x)),'只填基础地址，末尾的接口名称由议事厅补上。')
  return url.href.replace(/\/$/,'')
}
// IPv4 only. Refuse if even one record is non-public and pin the chosen
// address through the TLS connection, keeping the original hostname for SNI.
export function publicV4(ip){
  if(!isIPv4(ip))return false
  const [a,b,c]=ip.split('.').map(Number)
  return a>0&&a<224&&a!==10&&a!==127&&
    !(a===100&&b>=64&&b<=127)&&!(a===169&&b===254)&&!(a===172&&b>=16&&b<=31)&&
    !(a===192&&((b===0&&(c===0||c===2))||b===168||b===88&&c===99))&&
    !(a===198&&(b===18||b===19||b===51&&c===100))&&!(a===203&&b===0&&c===113)&&
    ip!=='168.63.129.16'
}
function wire({url,headers,body,signal,address}){
  const payload=Buffer.from(JSON.stringify(body))
  return new Promise((resolve,reject)=>{
    const req=request(url,{method:'POST',agent:false,signal,rejectUnauthorized:true,minVersion:'TLSv1.2',
      headers:{...headers,'Content-Type':'application/json','Content-Length':payload.length,Accept:'application/json','Accept-Encoding':'identity'},
      family:4,autoSelectFamily:false,servername:url.hostname,
      lookup(host,opts,cb){if(host!==url.hostname)return cb(new Error());cb(null,address,4)}
    },response=>{
      const status=response.statusCode
      response.on('error',reject)
      if(status!==200){response.destroy();resolve({status});return}
      if(!/^application\/json(?:\s*;|$)/iu.test(response.headers['content-type']||'')||
        !['identity',undefined].includes(response.headers['content-encoding'])){response.destroy();reject(new Error());return}
      let size=0
      const chunks=[]
      response.on('data',chunk=>{
        if((size+=chunk.length)>2_000_000){response.destroy();reject(new Error());return}
        chunks.push(chunk)
      })
      response.on('end',()=>{
        try{
          if(!response.complete)throw Error()
          resolve({status,body:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)))})
        }catch{reject(new Error())}
      })
    })
    req.once('error',reject)
    req.end(payload)
  })
}
function makeRequest(p,instructions,prompt){
  const url=new URL(p.base+'/'+protocols[p.format])
  const model=p.model
  const headers={Authorization:'Bearer '+p.key}
  if(p.format==='messages'){
    return {url,headers:{'x-api-key':p.key,'anthropic-version':'2026-10-21',
      ...(p.workspace?{'anthropic-workspace-id':p.workspace}:{})},
      body:{model,system:instructions,messages:[{role:'user',content:prompt}],max_tokens:1536}}
  }
  if(p.format==='responses')return {url,headers,body:{model,instructions,input:prompt,store:false,stream:false,max_output_tokens:1536}}
  return {url,headers,body:{model,messages:[{role:'system',content:instructions},{role:'user',content:prompt}],stream:false,max_tokens:1536}}
}
function content(data,profile){
  check(data&&!data.error&&idLike(data.id)&&idLike(data.model),notComplete)
  let text=''
  if(profile.format==='chat'){
    check(data.choices?.length===1&&data.choices[0]?.finish_reason==='stop',notComplete)
    const m=data.choices[0].message
    check(m?.role==='assistant'&&!m.tool_calls?.length&&!m.function_call,notComplete)
    text=m.content
  }else if(profile.format==='messages'){
    check(data.type==='message'&&data.role==='assistant'&&['end_turn','stop_sequence'].includes(data.stop_reason)&&Array.isArray(data.content),notComplete)
    text=data.content.map(x=>{
      check(['text','thinking','redacted_thinking'].includes(x?.type),notComplete)
      if(x.type!=='text')return ''
      check(typeof x.text==='string',notComplete)
      return x.text
    }).join('\n')
  }else{
    check(data.status==='completed'&&!data.incomplete_details&&Array.isArray(data.output),notComplete)
    let answer=false,progress=false
    text=data.output.flatMap(item=>{
      if(item.type==='reasoning')return []
      check(item.type==='message'&&item.role==='assistant'&&(!item.status||item.status==='completed')&&Array.isArray(item.content),notComplete)
      check(!answer,notComplete)
      if(item.phase==='commentary'){progress=true;return []}
      check(item.phase==='final_answer'||item.phase==null&&!progress,notComplete)
      answer=true
      return item.content.map(c=>{
        check(c.type==='output_text'&&typeof c.text==='string',notComplete)
        return c.text
      })
    }).join('\n')
  }
  check(value(text,48000)&&text.trim()&&![text,data.id,data.model].some(x=>x.includes(profile.key)),notComplete)
  return {text:text.trim(),turnId:data.id,model:data.model}
}
function abortable(work,signal){
  signal.throwIfAborted()
  let end
  const aborted=new Promise((_,reject)=>{
    end=()=>reject(signal.reason)
    signal.addEventListener('abort',end,{once:true})
  })
  return Promise.race([work,aborted]).finally(()=>signal.removeEventListener('abort',end))
}
export class Connectors {
  #values=new Map()
  #life=new AbortController()
  #dns
  #post
  constructor({resolve=lookup,post=wire}={}){
    this.#dns=resolve
    this.#post=post
  }
  list(){
    if(this.#life.signal.aborted)return []
    const entries=new Map(presets.map(p=>[p.id,p]))
    for(const [id,p] of this.#values)entries.set(id,p)
    return [...entries.values()].map(({id,name,model,format,base})=>({
      id,name,model,format,host:new URL(base).hostname,base,available:this.#values.has(id),note:this.#values.has(id)?'本次已配置。':note
    }))
  }
  configure({source,model,key,format,base,name,workspace}){
    check(!this.#life.signal.aborted)
    check(value(key,2048)&&/^[!-~]{8,2048}$/u.test(key)&&!key.includes('"')&&!key.includes('\\'))
    check(idLike(model)&&!model.includes(key))
    let p=presets.find(x=>x.id===source)
    if(!p){
      check(source==='custom'&&Object.hasOwn(protocols,format)&&typeof format==='string')
      check(value(name,28)&&/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(name)&&!name.includes(key),'请填一个便于辨认的接口名称。')
      base=baseURL(base)
      check(!base.includes(key))
      const id='custom-'+createHash('sha256').update(JSON.stringify([name,format,base,model])).digest('hex').slice(0,32)
      p={name:'自定义 · '+name,id,format,base}
    }
    check(!workspace||p.format==='messages'&&value(workspace,150)&&/^[a-zA-Z0-9_-]+$/u.test(workspace))
    check(this.#values.size<24||this.#values.has(p.id),'本次配置的接口太多。')
    this.#values.set(p.id,{...p,model,workspace,key})
    return this.list().find(x=>x.id===p.id)
  }
  close(){
    this.#life.abort()
    this.#values.clear()
  }
  async ask({source,model,instructions,prompt,confirmed,signal}){
    const p=this.#values.get(source)
    check(p&&p.model===model&&confirmed===true&&value(instructions,3000)&&value(prompt,32000),'请确认本次外发和用量。')
    const controller=AbortSignal.any([signal,this.#life.signal,AbortSignal.timeout(120000)].filter(Boolean))
    const req=makeRequest(p,instructions,prompt)
    try{
      controller.throwIfAborted()
      const hosts=await abortable(this.#dns(req.url.hostname,{family:4,all:true}),controller)
      check(hosts.length&&hosts.every(h=>h.family===4&&publicV4(h.address)),invalidURL)
      controller.throwIfAborted()
      const result=await abortable(this.#post({...req,signal:controller,address:hosts[0].address}),controller)
      controller.throwIfAborted()
      check(result.status===200,result.status===429?'服务方已限制用量，请查看该服务的账号。':
        [401,403].includes(result.status)?'接口拒绝授权。请检查自己的密钥和权限。':'服务没有完成请求，请核对模型和接口。')
      return content(result.body,p)
    }catch(e){
      if(e instanceof ConnectorError)throw e
      if(signal?.aborted||this.#life.signal.aborted)throw new DOMException('已停止','AbortError')
      throw new ConnectorError(controller.aborted?'等待回复超时。没有重发。':unreachable)
    }
  }
}
