import {randomBytes,timingSafeEqual} from 'node:crypto'
import {Vault,VaultError} from './vault.mjs'
import {Store} from './store.mjs'
import {Council,Problem,requireThat} from './council.mjs'
import {Hub} from './hub.mjs'
import {join} from 'node:path'
import {DesktopPlan,desktopConnection} from './local.mjs'
import {beginLogin,OAuthError} from './oauth.mjs'
import {minutes} from './minutes.mjs'

export const randomSecret=()=>randomBytes(32).toString('base64url')
export function equalSecret(input,expected){
  return typeof input==='string'&&typeof expected==='string'&&input.length===43&&
    expected.length===43&&/^[\w-]{43}$/u.test(input)&&timingSafeEqual(Buffer.from(input),Buffer.from(expected))
}
export class AccessError extends Error{}
const IDLE=15*60_000, MAX=2*60*60_000
const mask=email=>{
  if(typeof email!=='string'||!email.includes('@'))return 'ChatGPT 账号'
  const [user,domain]=email.split('@')
  return Array.from(user).slice(0,2).join('')+'•••@'+domain.slice(0,80)
}

// Each process has one owner tab. The launch grant, browser session, OAuth
// attempt, and unlocked workspace all have independent lifetimes.
export class Desk {
  #tab
  #launch
  #park
  #generation=0
  #pending
  #retry
  #account
  #busy=false
  #fault=''
  #vault
  #localVault
  #connectDesktop
  #unlockFailures=0
  #nextTry=0
  #lastLogin=0
  #closed=false
  #root
  #now
  #fetch
  #since
  #last
  #launchEnds
  #cleanup
  #room
  #handoff
  #extended=false
  #external
  origin=''
  constructor({root,launch,fetchImpl=fetch,now=Date.now,handoff,connectDesktop=desktopConnection}){
    this.#connectDesktop=connectDesktop
    this.#handoff=handoff
    this.#root=root
    this.#launch=launch
    this.#now=now
    this.#fetch=fetchImpl
    this.#last=this.#since=now()
    this.#launchEnds=now()+120_000
  }
  get expired(){
    const now=this.#now()
    return this.#closed||(!this.#handoff?.paired&&now-this.#last>=IDLE)||now-this.#since>=MAX||
      !!this.#launch&&now>=this.#launchEnds||!!this.#park&&now>=this.#park.expires
  }
  #storage(){
    this.#vault??=new Vault(this.#root)
    return this.#vault
  }
  #rotate(){
    this.#tab=randomSecret()
    this.#last=this.#now()
    return this.#tab
  }
  claim(proof){
    if(this.expired||!equalSecret(proof,this.#launch)&&!equalSecret(proof,this.#park?.key))
      throw new AccessError()
    this.#launch=null
    this.#park=null
    return {tab:this.#rotate()}
  }
  assertTab(key){
    if(this.expired||!equalSecret(key,this.#tab))throw new AccessError()
  }
  #guard(gen){
    if(this.expired||gen!==this.#generation)throw new AccessError()
  }
  park(key){
    if(typeof key!=='string'||!/^[a-zA-Z0-9_-]{43}$/u.test(key)||key===this.#tab)throw new AccessError()
    this.#park={key,expires:this.#now()+15_000}
    this.#tab=null
    return {ok:true}
  }
  #publicAccount(){
    const account=this.#account
    if(!account)return null
    return {label:account.info.label,email:mask(account.grant.email),
      saved:account.info.saved,welcome:!account.info.welcomed,enabled:account.grant.planEnabled}
  }
  status(){
    if(this.#pending&&this.#now()>=this.#pending.login.expiresAt){
      this.#pending.control.abort();this.#pending=null
      this.#fault='登录已超时，请重新开始。'
    }
    if(this.#room)return {stage:'ready'}
    if(this.#external)return {stage:'external',sources:this.#external.list()}
    if(this.#pending)return {stage:'waiting'}
    if(this.#account)return {stage:'confirm',account:this.#publicAccount()}
    if(this.#cleanup)return {stage:'leaving'}
    if(this.#retry&&this.#retry.expires<=this.#now())this.#retry=null
    return {stage:'choose',list:this.#storage().list(),error:this.#fault,...(this.#retry?{retry:true}:{})}
  }
  #begin(data){
    requireThat(!this.#room&&!this.#account&&!this.#pending&&!this.#cleanup&&!this.#external,'请先结束当前登录。')
    requireThat(!this.#lastLogin||this.#now()-this.#lastLogin>1500,'请稍等再登录。')
    const storage=this.#storage()
    const registration=data.id?storage.get(data.id):null
    const again=data.retry===true
    requireThat(!again||!registration&&this.#retry?.expires>this.#now(),'请重新开始登录。')
    const retryClientId=again?this.#retry.clientId:null
    this.#retry=null
    const login=beginLogin({retryClientId,
      hostId:storage.hostId,registration,redirectUri:this.origin+'/auth/callback',
      reconsent:data.reconsent===true&&!!registration,fetchImpl:this.#fetch,now:this.#now
    })
    this.#lastLogin=this.#now()
    this.#fault=''
    this.#pending={login,control:new AbortController(),working:false,fresh:!registration&&!again}
    return {url:login.url}
  }
  async callback(params){
    const pending=this.#pending,generation=this.#generation
    if(this.expired||!pending||pending.working||params.getAll('state').length!==1||!equalSecret(params.get('state'),pending.login.state))
      return false
    pending.working=true
    let grant
    try{
      grant=await pending.login.complete(params,pending.control.signal)
      this.#guard(generation)
      if(pending!==this.#pending)throw new AccessError()
      const info=this.#storage().register({clientId:grant.clientId,subjectHash:grant.subjectHash})
      this.#account={grant,info,plan:new Hub({grant,fetchImpl:this.#fetch})}
      this.#last=this.#now()
      return true
    }catch(e){
      const revoked=!grant||await grant.revoke().catch(()=>false)
      grant?.clear()
      if(this.#pending===pending){
        this.#fault=e instanceof OAuthError||e instanceof VaultError?e.message:'授权没有完成，请重新开始。'
        if(e instanceof OAuthError&&e.code==='invalid_grant'&&pending.fresh){
          // Only this tab can elect one fresh PKCE attempt. Never register
          // an account until its own ID token has passed verification.
          this.#retry={clientId:params.get('client_id'),expires:this.#now()+120_000}
        }
        if(!revoked)this.#fault+=' 未确认远端撤销，请在 ChatGPT 设置断开连接。'
      }
      return false
    }finally{if(this.#pending===pending)this.#pending=null}
  }
  async #enter(data,generation){
    const current=this.#account
    requireThat(current&&!this.#room&&current.grant.planEnabled,'请先完成账号授权。')
    requireThat(data.confirmed===true&&['temporary','encrypted'].includes(data.mode),'请确认工作区。')
    requireThat(current.plan.catalog.some(m=>m.id===data.model),'请选择可用的模型。')
    const storage=this.#storage()
    let safe,db
    try{
      if(data.mode==='encrypted'){
        requireThat(this.#now()>=this.#nextTry,'尝试过于频繁，请稍后再试。')
        try{
          safe=await storage.unlock(current.info.id,data.passphrase,{create:!current.info.saved})
        }catch(e){
          if(e instanceof VaultError&&e.code==='unlock'){
            this.#unlockFailures++
            if(this.#unlockFailures>=4)this.#nextTry=this.#now()+Math.min(60000,1000*2**Math.min(6,this.#unlockFailures-3))
          }
          throw e
        }finally{data.passphrase=null}
        this.#guard(generation)
      }
      db=new Store(safe)
      this.#guard(generation)
      this.#room=new Council(db,current.plan,{label:current.info.label,email:mask(current.grant.email)},data.model)
      this.#unlockFailures=0
      return {tab:this.#rotate()}
    }catch(e){db?.close();safe?.close();throw e}
  }
  // A dedicated vault separates desktop identities from OAuth registrations.
  // The account key is a local fingerprint. It never reaches either browser.
  async #openDesktop(data,generation,key){
    requireThat(!this.#room&&!this.#account&&!this.#pending&&!this.#cleanup&&!this.#external,'请先退出当前工作区。')
    requireThat(data.confirmed===true&&['temporary','encrypted'].includes(data.mode),'请确认使用本机 Codex。')
    requireThat(this.#now()>=this.#nextTry,'尝试过于频繁，请稍后再试。')
    const bridge=this.#connectDesktop()
    let plan,db,safe
    try{
      const owner=await bridge.identity().catch(()=>null)
      this.#guard(generation)
      this.assertTab(key)
      requireThat(typeof owner==='string'&&/^[a-f0-9]{64}$/.test(owner),'请先在这台电脑的 Codex 登录自己的 ChatGPT 账号，再重新连接。')
      this.#storage()
      const storage=this.#localVault??=new Vault(join(this.#root,'desktop'))
      if(data.mode==='encrypted'){
        const info=storage.register({clientId:'desktop-'+owner,subjectHash:owner})
        try{safe=await storage.unlock(info.id,data.passphrase,{create:!info.saved})}
        catch(e){
          if(e instanceof VaultError&&e.code==='unlock'&&++this.#unlockFailures>=4)
            this.#nextTry=this.#now()+Math.min(60000,1000*2**Math.min(6,this.#unlockFailures-3))
          throw e
        }
        this.#guard(generation)
        this.assertTab(key)
      }
      db=new Store(safe)
      plan=new DesktopPlan({bridge,dir:storage.conversationFolder(),fetchImpl:this.#fetch})
      this.#room=new Council(db,plan,{label:'本机 Codex',email:'桌面原对话',desktop:true},plan.catalog[0].id)
      this.#external=plan
      this.#retry=null
      this.#unlockFailures=0
      return {tab:this.#rotate()}
    }catch(e){db?.close();safe?.close();if(plan)await plan.close();else bridge.close();throw e}
    finally{data.passphrase=null}
  }
  async signout(){
    this.#handoff?.stop()
    if(this.#cleanup)return this.#cleanup
    ++this.#generation
    this.#pending?.control.abort()
    this.#pending=null
    this.#retry=null
    this.#fault=''
    const account=this.#account
    this.#account=null
    this.#room?.close()
    this.#room=null
    const cleanup=(account?.plan||this.#external)?.close()
    this.#external=null
    if(!account&&!cleanup)return true
    const revoked=account?Promise.resolve().then(()=>account.grant.revoke()).catch(()=>false):true
    this.#cleanup=Promise.all([revoked,cleanup]).then(([ok])=>ok)
    try{return await this.#cleanup}
    finally{account?.grant.clear();this.#cleanup=null}
  }
  async close(){
    this.#closed=true
    this.#tab=this.#launch=this.#park=null
    try{return await this.signout()}
    finally{this.#vault?.close();this.#localVault?.close()}
  }
  async dispatch(action,data,key){
    this.assertTab(key)
    if(action==='park')return this.park(data.key)
    if(action==='status')return this.status()
    const room=this.#room
    if(action==='ping'){
      if(!room)return {version:null}
      const left=this.#since+MAX-this.#now()
      return {version:room.db.version,remaining:this.#handoff?.paired?left:Math.min(left,this.#last+IDLE-this.#now()),maximum:left}
    }
    if(!['state','desktop-history'].includes(action))this.#last=this.#now()
    if(action==='touch')return {ok:true}
    if(action==='logout'){
      const noRenewal=this.#account?.grant.noRenewal===true
      const revoked=await this.signout()
      this.assertTab(key)
      return {revoked,tab:this.#rotate(),...(noRenewal?{noRenewal}:{})}
    }
    const generation=this.#generation
    if(action==='desktop-enter'){
      requireThat(!this.#busy,'上一项操作还在进行。')
      this.#busy=true
      try{return await this.#openDesktop(data,generation,key)}
      finally{this.#busy=false;data.passphrase=null}
    }
    if(action==='external'){
      requireThat(!this.#busy&&!room&&!this.#pending&&!this.#account&&!this.#cleanup&&!this.#external,'请先结束当前登录。')
      this.#retry=null
      this.#external=new Hub({fetchImpl:this.#fetch})
      return this.status()
    }
    if(action==='configure'){
      try{
        if(room){
          const result=room.configure(data)
          this.#handoff?.stop()
          return result
        }
        requireThat(this.#external,'请先进入工作区。')
        return {id:this.#external.configure(data).id}
      }finally{data.key=null}
    }
    if(action==='external-enter'){
      requireThat(this.#external&&!room&&data.confirmed===true,'请先选择服务。')
      const plan=this.#external
      plan.select(data.source)
      this.#room=new Council(new Store(),plan,{label:'本机临时工作区',email:'外部服务',external:true},plan.catalog[0].id)
      return {tab:this.#rotate()}
    }
    if(['login','catalog','enter','welcome'].includes(action)){
      requireThat(!this.#busy&&!this.#cleanup,'上一项操作尚未结束。')
      this.#busy=true
      try{
        if(action==='login')return this.#begin(data)
        const account=this.#account
        requireThat(account&&!room&&account.grant.planEnabled,'请先登录并授权。')
        if(action==='catalog'){
          const items=account.plan.catalog
          const catalog=items.length?items:await account.plan.load()
          this.#guard(generation)
          return {catalog}
        }
        if(action==='welcome'){
          account.info=this.#storage().welcome(account.info.id)
          return {ok:true}
        }
        return await this.#enter(data,generation)
      }finally{this.#busy=false}
    }
    if(!room)throw new AccessError()
    switch(action){
      case 'handoff-start':{
        requireThat(this.#handoff&&data.confirmed===true,'请先确认手机接续的权限。')
        room.checkRevision(data)
        const valid=()=>!this.expired&&generation===this.#generation&&room===this.#room
        const result=await this.#handoff.open({room,id:data.id,valid,
          // One explicitly confirmed continuity window per process, never
          // extended by a refresh, re-pair, remote traffic or a background ping.
          paired:()=>{
            this.#last=this.#now()
            if(!this.#extended){this.#since=this.#last;this.#extended=true}
            return this.#since+MAX
          },
          detached:()=>{this.#last=this.#now()}
        })
        this.assertTab(key)
        return result
      }
      case 'handoff-info':return this.#handoff?.info(true)||{enabled:false}
      case 'handoff-stop':this.#handoff?.stop();return {ok:true}
      case 'state':return {...room.state(data.id),handoff:this.#handoff?.info()||{enabled:false}}
      case 'older':{
        const r=room.room(data.id)
        requireThat(typeof data.before==='string'&&room.db.find(data.before)?.room===r.id,'记录有变化，请返回议题。')
        return room.db.messages(r.id,100,data.before)
      }
      case 'desktop-bind':
      case 'desktop-history':
      case 'desktop-recheck':{
        requireThat(room.account.desktop&&room===this.#room,'请使用本机 Codex 入口。')
        const current=()=>{
          this.#guard(generation)
          this.assertTab(key)
          requireThat(room===this.#room,'请重新选择对话。')
        }
        const result=action==='desktop-history'?await room.desktopHistory(data):
          action==='desktop-recheck'?await room.recheck(data,current):await room.bindDesktop(data,current)
        current()
        if(action==='desktop-bind')this.#handoff?.stop()
        return result
      }
      case 'shortcut':return room.shortcut(data.member)
      case 'recording':return room.recording(data)
      case 'voice-preview':return room.preview(data,true)
      case 'discard':return room.discard(data.ticket)
      case 'preview':return room.preview(data)
      case 'send':return room.send(data.ticket,data.confirmed)
      case 'change':{
        const result=room.change(data)
        if(['create-member','model'].includes(data.op))this.#handoff?.stop()
        return result
      }
      case 'minutes':{
        const r=room.checkRevision(data)
        requireThat(r.kind==='group'&&(!r.running||room.readOnly),'请等讨论结束后再导出。')
        return {text:minutes(r,room.db.messages(r.id,-1),room.db.get('watching',[]),room.people())}
      }
      default:throw new Problem('操作不可用。')
    }
  }
}
