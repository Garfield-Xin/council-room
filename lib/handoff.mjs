import {createServer} from 'node:http'
import {isIPv4,isIPv6} from 'node:net'
import {randomBytes,randomInt,timingSafeEqual} from 'node:crypto'
import {Problem,requireThat} from './council.mjs'
import {servePhone} from './tailnet.mjs'

export const PHONE_LIFETIME=120*60_000
const PAIRING=5*60_000
const secret=()=>randomBytes(32).toString('base64url')
const code=()=>String(randomInt(0,100_000_000)).padStart(8,'0')
const matches=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&
  /^[a-zA-Z0-9_-]+$/.test(a)&&timingSafeEqual(Buffer.from(a),Buffer.from(b))
const allowed=new Set(['state','ping','touch','resync','older','recording','voice-preview','preview','discard','send','change','detach'])
const changeOps=new Set(['stop','continue','decision','meeting','watch','finish','pause'])
export class PhoneDenied extends Error{}

// Only a verified, private Tailscale Serve proxy can reach this *second*
// loopback listener. The desktop server never accepts forwarding headers.
function overlayAddress(ip){
  if(typeof ip!=='string'||ip.includes('%'))return false
  if(isIPv4(ip)){
    const [a,b]=ip.split('.').map(Number)
    return a===100&&b>=64&&b<128
  }
  return isIPv6(ip)&&/^fd7a:115c:a1e0:/i.test(ip)
}
export function sourceOf(request,{origin,login}){
  const h=request.headers,host=new URL(origin).host
  if(request.socket.remoteAddress!=='127.0.0.1'||!request.url.startsWith('/')||
    request.url.startsWith('//')||request.url.includes('\\')||
    h.host!==host||h['x-forwarded-host']!==host||h['x-forwarded-proto']!=='https'||
    h['tailscale-user-login']!==login||!overlayAddress(h['x-forwarded-for'])||
    h.forwarded!==undefined||h['tailscale-funnel-request']!==undefined||
    (h.origin!==undefined&&h.origin!==origin))return null
  for(const key of ['host','origin','x-forwarded-host','x-forwarded-proto','x-forwarded-for','tailscale-user-login','x-council','x-council-session']){
    if(request.headersDistinct[key]?.length>1)return null
  }
  return h['x-forwarded-for']
}

// Project to a single conversation. No account object, desktop bookmarks,
// provider catalogue, API credentials, provider receipt IDs or other room.
const message=({id,room,actor,at,phase,text,voice,decision,amends,progress,requested,name,avatar,excerpt,stance,sourceName,model})=>
  ({id,room,actor,at,phase,text,voice,decision,amends,progress,requested,name,avatar,excerpt,stance,sourceName,model})
function state(council,id,remaining){
  const {room,version,people,messages,active,saved,block,readOnly,decisions,watching}=council.state(id)
  const roster=people.filter(p=>room.kind==='group'?p.kind!=='audit':p.id===room.peer)
  return {
    companion:true,remaining,room,rooms:[room],version,saved,block,readOnly,
    people:roster.map(({id,name,kind,avatar,source,sourceName,model,modelName,host,external,metered,audio,ready,description})=>
      ({id,name,kind,avatar,source,sourceName,model,modelName,host,external,metered,audio,ready,
        description:kind==='seat'||kind==='audit'?description:'可在电脑查看完整名片。'})),
    messages:messages.map(message),
    active:active.map(r=>r.room===id?r:{elsewhere:true}),
    decisions:decisions.filter(item=>item.room===id),
    watching:watching.filter(item=>item.room===id)
  }
}

// The only operations available to a paired browser. Never forward arbitrary
// actions to Desk.dispatch, even when the owner's desktop tab is active.
function dispatch(pair,action,input,remaining){
  const {room:c,id,device}=pair
  if(input.id!==undefined&&input.id!==id)throw new PhoneDenied()
  const data={...input,id}
  switch(action){
    case 'ping':return {version:c.db.version,remaining}
    case 'touch':return {ok:true}
    case 'resync':
      // Retire any delayed preview confirmation before returning the most
      // recent accepted request ID. Reconnection never repeats a mutation.
      c.clearDevice(device)
      return {lastSent:pair.lastSent||null}
    case 'state':return state(c,id,remaining)
    case 'older':
      requireThat(typeof data.before==='string'&&c.db.find(data.before)?.room===id,'请返回当前讨论。')
      return c.db.messages(id,100,data.before).map(message)
    case 'recording':return c.recording(data)
    case 'preview':case 'voice-preview':return c.preview(data,action==='voice-preview',device)
    case 'send':{
      const result=c.send(data.ticket,data.confirmed,device)
      pair.lastSent=typeof data.receipt==='string'&&/^[\w-]{43}$/.test(data.receipt)?data.receipt:null
      return result
    }
    case 'discard':return c.discard(data.ticket,device)
    case 'change':
      if(!changeOps.has(data.op))throw new PhoneDenied()
      return c.change(data)
    default:throw new PhoneDenied()
  }
}

export class Handoff{
  #entry
  #now
  #tunnel
  #transport
  constructor({now=Date.now,tunnel=servePhone,transport}){
    this.#now=now
    this.#tunnel=tunnel
    this.#transport=transport
  }
  get paired(){return !!this.#entry?.session&&this.#entry.until>this.#now()}
  info(details=false){
    const h=this.#entry
    if(!h?.network)return {enabled:false}
    const remaining=Math.max(0,h.until-this.#now())
    return {enabled:true,id:h.id,title:h.room.room(h.id).title,paired:!!h.session,remaining,
      ...(details&&!h.session?{origin:h.network.origin,code:h.challenge}:{} )}
  }
  sweep(){
    const h=this.#entry
    if(h&&(h.until<=this.#now()||!h.valid()))this.stop()
  }
  stop(graceful=false){
    const h=this.#entry
    if(!h)return
    this.#entry=null
    if(h.session)h.detached()
    h.challenge=h.session=null
    h.room.clearDevice(h.device)
    h.room.db.touch()
    h.server.close()
    const finish=()=>{h.controller.abort();h.server.closeAllConnections()}
    if(graceful)setTimeout(finish,180).unref()
    else finish()
  }
  async open({room,id,valid,paired,detached}){
    this.sweep()
    requireThat(!this.#entry,'手机接续已开启或正在准备。')
    const topic=room.room(id)
    requireThat(!room.readOnly&&!room.db.closed,'工作区不可用。')
    const controller=new AbortController()
    const h={room,id:topic.id,valid,controller,paired,detached,device:Symbol('paired phone'),
      period:this.#now(),requests:0,challenge:null,session:null,attempts:5,until:this.#now()+PAIRING}
    h.server=createServer({requestTimeout:30_000,headersTimeout:10_000,keepAliveTimeout:2500,
      maxHeaderSize:24000,connectionsCheckingInterval:5000},(req,res)=>this.#handle(h,req,res))
    h.server.maxConnections=20
    h.server.on('clientError',(_,socket)=>socket.destroy())
    this.#entry=h
    const lost=()=>{if(this.#entry===h)this.stop()}
    try{
      await new Promise((ok,fail)=>{
        h.server.once('error',fail)
        h.server.listen({host:'127.0.0.1',port:0,signal:controller.signal},()=>{
          h.server.off('error',fail);h.server.on('error',lost);ok()
        })
        controller.signal.addEventListener('abort',()=>fail(new PhoneDenied()),{once:true})
      })
      const network=await this.#tunnel({port:h.server.address().port,signal:controller.signal,onLost:lost})
      if(this.#entry!==h||!valid())throw new PhoneDenied()
      h.network=network
      h.challenge=code()
      h.until=this.#now()+PAIRING
      room.db.touch()
      return this.info(true)
    }catch(error){
      lost()
      if(error instanceof Problem)throw error
      throw new Problem('手机连接未开启，请确认本机应用和 Tailscale 正在运行。')
    }
  }
  #auth(h,address,token){
    return h.session&&h.addresses.has(address)&&matches(token,h.session.token)
  }
  #grant(h){
    const token=secret(),resume=secret()
    h.session={token,resume}
    h.room.clearDevice(h.device)
    return {tab:token,resume,remaining:h.until-this.#now()}
  }
  async #handle(h,req,res){
    const {securityHeaders,json,file,browser,readBody,max,voice}=this.#transport
    securityHeaders(res)
    const deny=(status=401)=>json(res,{},status)
    try{
      if(h!==this.#entry||!h.network||!h.valid()||this.#now()>=h.until)return deny(410)
      const address=sourceOf(req,h.network)
      if(!address)return deny(403)
      if(this.#now()-h.period>=10000){h.period=this.#now();h.requests=0}
      if(++h.requests>180)return deny(429)
      if(req.method==='GET')return await file(req,res,true)
      if(!browser(req,h.network.origin))return deny(403)
      const action=req.url.startsWith('/api/')?req.url.slice(5):''
      const token=req.headers['x-council-session']
      const initial=action==='pair'||action==='resume'
      if(!initial&&!allowed.has(action))return deny(403)
      const session=h.session
      if(!initial&&!this.#auth(h,address,token))return deny()
      const input=await readBody(req,initial?256:action==='voice-preview'?voice:max)
      // A slow request may finish after a logout, refresh or revocation.
      if(h!==this.#entry||!h.valid()||this.#now()>=h.until||h.session!==session)return deny()
      if(action==='pair'){
        if(session||!h.challenge||h.attempts<1)return deny()
        if(!matches(input.code,h.challenge)){
          if(--h.attempts===0)this.stop(true)
          return json(res,{error:h.attempts?'配对码不对，请核对电脑上的 8 位数字。':'尝试次数已用完，请从电脑重新开启。'},400)
        }
        h.challenge=null
        h.until=Math.min(this.#now()+PHONE_LIFETIME,h.paired())
        h.room.db.touch()
        h.addresses=new Set([address])
        if(h.network.aliases){
          void Promise.resolve().then(()=>h.network.aliases(address)).then(aliases=>{
            if(h===this.#entry)for(const ip of aliases)if(overlayAddress(ip))h.addresses.add(ip)
          }).catch(()=>{}) // On older clients only the original address works.
        }
        return json(res,this.#grant(h))
      }
      if(action==='resume'){
        if(!session||!h.addresses.has(address)||!matches(input.resume,session.resume))return deny()
        return json(res,this.#grant(h))
      }
      if(!this.#auth(h,address,token))return deny()
      if(action==='detach'){
        this.stop(true)
        return json(res,{ok:true})
      }
      const result=dispatch(h,action,input,h.until-this.#now())
      return json(res,result)
    }catch(error){
      if(res.headersSent||res.destroyed)return res.destroy()
      if(error instanceof PhoneDenied)return deny(403)
      if(error instanceof Problem)return json(res,{error:error.message},400)
      return json(res,{error:'未能完成，请重新核对这场讨论。'},400)
    }
  }
}
