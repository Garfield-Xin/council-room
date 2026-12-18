import {randomUUID} from 'node:crypto'
import {Plan,PlanError} from './plan.mjs'
import {Connectors,ConnectorError} from './connectors.mjs'
import {ExternalProviders,ProviderError} from './providers.mjs'
import {Antigravity,AntigravityError} from './antigravity.mjs'
import {RoomCodex,CodexError} from './codex.mjs'

const errors=[ConnectorError,ProviderError,AntigravityError,CodexError]
function safe(e){
  if(e instanceof PlanError||e?.name==='AbortError')return e
  if(e instanceof CodexError&&['session','eligibility','permission','limit'].includes(e.code))return new PlanError(e.code,e.message)
  if(errors.some(type=>e instanceof type))return new PlanError('source',e.message)
  return new PlanError('source','该连接没有完成操作。请检查来源。')
}
function invalid(){throw new PlanError('source','该连接尚未配置或已改变，请重新确认。')}

// One hub per signed-in account or temporary external-only session. The
// server never obtains a credential from one connector for use on another.
export class Hub {
  #gpt
  #codex
  #custom
  #fixed
  #gravity
  #local
  #closed=false
  #stopped
  #version=0
  #connections=new Map()
  #default=''
  constructor({grant,fetchImpl=fetch,env=process.env,custom,fixed,codex,gravity}={}){
    this.#local=!grant
    if(grant){
      this.#gpt=new Plan(grant,fetchImpl)
      this.#codex=codex||new RoomCodex({grant,env,fetchImpl})
    }
    // The graphical client accepts cloud keys in memory only. Even when
    // launched from a configured shell, a new user never inherits a key.
    const keys=['ENABLED','ARCHIVE','SHA256','MODEL','LOCAL_PORT'].map(k=>'ROOM_HARNESS_'+k)
    const local=Object.fromEntries(keys.map(k=>[k,env[k]]))
    this.#fixed=fixed||new ExternalProviders({env:local,fetchImpl})
    this.#gravity=gravity||new Antigravity({env})
    this.#custom=custom||new Connectors()
  }
  get version(){return this.#version}
  get local(){return this.#local}
  // Fresh, opaque identifiers are local to this login. A provider name, host
  // or model alone cannot establish continuity across workspaces or keys.
  identity(id){
    if(['gpt','codex'].includes(id)||this.#closed)return undefined
    if(!this.#connections.has(id))this.#connections.set(id,randomUUID())
    return this.#connections.get(id)
  }
  get defaultSource(){return this.#local?this.#default:'gpt'}
  get block(){return this.#gpt?.block||this.#codex?.block||''}
  get catalog(){
    if(!this.#local)return this.#gpt.catalog
    const src=this.list().find(x=>x.id===this.#default&&x.available)
    return src?[{id:src.model,name:src.model}]:[]
  }
  async load(){
    if(this.#closed||!this.#gpt)invalid()
    return this.#gpt.load()
  }
  list(){
    if(this.#closed)return []
    const direct=this.#local?[]:[{id:'gpt',name:'ChatGPT',available:true,model:'',note:'使用当前授权方案，在议事厅内对话。'},...this.#codex.list()]
    const api=[...this.#fixed.list(),...this.#custom.list(),...this.#gravity.list()]
    const hosts={openai:'api.openai.com',deepseek:'api.deepseek.com'}
    return [...direct,...api].map(p=>({...p,host:p.host||hosts[p.id]||'',external:!['gpt','codex'].includes(p.id),
      metered:!['gpt','codex','harness','antigravity'].includes(p.id)}))
  }
  configure(data){
    if(this.#closed||data?.confirmed!==true)invalid()
    try{
      const p=['deepseek','openai'].includes(data.source)?this.#fixed:this.#custom
      const result=p.configure(data)
      this.#connections.set(result.id,randomUUID())
      this.#version++
      return result
    }catch(e){throw safe(e)}
  }
  select(id){
    if(!this.#local||this.#default||!this.list().some(item=>item.id===id&&item.available&&item.model))invalid()
    this.#default=id
  }
  async ask(input){
    if(this.#closed)invalid()
    const {source}=input
    if(input.audio!==undefined&&(source!=='openai'||input.model!=='gpt-6.3-astra'))invalid()
    if(source==='gpt'&&this.#gpt)return this.#gpt.ask(input)
    if(input.confirmed!==true||!this.list().some(x=>x.id===source&&x.available))invalid()
    try{
      if(source==='codex')return await this.#codex.ask(input)
      if(source==='antigravity')return await this.#gravity.ask(input)
      if(['deepseek','openai','harness'].includes(source))return await this.#fixed.ask(input)
      return await this.#custom.ask(input)
    }catch(e){throw safe(e)}
  }
  close(){
    if(this.#closed)return this.#stopped
    this.#closed=true
    this.#connections.clear()
    const pending=[]
    for(const service of [this.#gpt,this.#codex,this.#fixed,this.#custom,this.#gravity]){
      try{pending.push(service?.close())}catch{}
    }
    this.#stopped=Promise.allSettled(pending)
    return this.#stopped
  }
}
