// Desktop access is an explicit owner choice. No OAuth grant, API key,
// import from bookmarks or automatic provider fallback crosses this boundary.
import {spawn} from 'node:child_process'
import {locate} from './codex.mjs'
import {CodexBridge} from './desktop.mjs'
import {Hub} from './hub.mjs'
import {PlanError} from './plan.mjs'
import {StorageError} from './store.mjs'

const preference='桌面当前模型'
const issue=msg=>new PlanError('desktop',msg)
const safeError=err=>{
  if(err instanceof StorageError||err instanceof PlanError||err?.name==='AbortError')return err
  const detail=String(err?.message||'')
  if(/^(?:已交给桌面原对话|桌面端未取走消息|原对话正在进行|原对话可能已收到|原对话所属目录|桌面登录或工作区|当前 Codex 登录方式|此通道只接受)/u.test(detail)&&
    detail.length<120&&!/[\x00-\x1f/\\]/u.test(detail))return issue(detail)
  return issue('没有核对到完整答复。请先在 Codex 原对话查看状态，避免重复发送。')
}

export function desktopConnection(){
  const path=locate(process.env.ROOM_CODEX_CLI)
  const fail=()=>{throw issue('找不到可信的本机 Codex 程序。请先安装桌面版，或按连接说明设置 ROOM_CODEX_CLI。')}
  if(!path)fail()
  return new CodexBridge({executable:path,launch:(exe,args,options)=>{
    if(exe!==path||locate(path)!==path)fail()
    return spawn(path,args,options)
  }})
}

export class DesktopPlan extends Hub{
  #bridge
  #dir
  #closed=false
  #revision=0
  constructor({bridge,dir,fetchImpl}){
    super({fetchImpl})
    this.#bridge=bridge
    this.#dir=dir
  }
  get defaultSource(){return 'desktop'}
  get catalog(){return [{id:preference,name:preference}]}
  get version(){return super.version+this.#revision}
  changed(){this.#revision++}
  list(){
    if(this.#closed)return []
    return [{id:'desktop',name:'Codex 桌面原对话',model:preference,available:true,audio:true,
      metered:false,external:false,note:'使用本机的 Codex 登录和原对话，消耗本人的方案用量。'},...super.list()]
  }
  async describe(id){
    if(this.#closed)throw issue('工作区已关闭。')
    try{
      const t=await this.#bridge.describe(id)
      if(id!==t.id||this.#closed)throw Error()
      return t
    }catch{throw issue('没有核实到这条长期对话。请确认链接和当前 Codex 账号。')}
  }
  async history(id,cursor){
    if(this.#closed)throw issue('工作区已关闭。')
    try{return await this.#bridge.timeline(id,{cursor})}
    catch{throw issue('没有读到桌面记录，请核对 Codex 当前登录和成员入口。')}
  }
  async verify(receipt){
    if(this.#closed)throw issue('工作区已关闭。')
    try{return await this.#bridge.verify(receipt)}
    catch{throw issue('尚未核对到这条原记录。只查询了一次，没有重发。')}
  }
  async ask(input){
    if(input.source!=='desktop')return super.ask(input)
    const d=input.desktop
    if(this.#closed||!input.confirmed||!d||input.model!==preference||
       !d.threadId&&!d.create||d.create&&d.threadId)throw issue('请确认桌面原对话后再发言。')
    let bound=d.threadId
    try{
      const reply=await this.#bridge.sendOriginal({threadId:bound,create:d.create,cwd:this.#dir,
        prompt:d.question,rules:input.instructions,materials:d.materials,signal:input.signal,
        desktopQueue:true,queueNote:d.note,audio:input.audio,
        onSession:id=>{
          if(bound&&bound!==id)throw issue('返回的原对话不匹配。')
          if(!bound){d.bind(id);bound=id}
        },
        onStarted:receipt=>{
          if(!bound||receipt.threadId!==bound)throw issue('返回的原对话不匹配。')
          d.record(receipt)
        }})
      if(!bound||reply.threadId!==bound||!reply.verified||!reply.verifiedAt||!reply.turnId||!reply.text?.trim())
        throw issue('未能核实桌面原对话。')
      return reply
    }catch(e){throw safeError(e)}
  }
  close(){
    if(!this.#closed)this.#bridge.close()
    this.#closed=true
    return super.close()
  }
}
