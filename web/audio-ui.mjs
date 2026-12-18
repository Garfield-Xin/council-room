import {Voice} from './voice.mjs'
import {esc} from './prose.mjs'
import {button,group,session,note} from './view.mjs'

const $=id=>document.getElementById(id)
const labels={idle:'',starting:'等待麦克风…',recording:'正在录音',listening:'正在听写',processing:'正在处理…',playing:'正在播放'}

export class AudioPanel {
  #clip=null
  #active=false
  #to=[]
  #pointer
  #startY
  #abort
  #events
  #voice
  constructor(actions){
    this.actions=actions
    this.#voice=new Voice({
      onError:message=>{
        const warning=$('audio-status')
        if(warning)warning.textContent=message
        else if($('sheet')?.open)actions.showError(Object.assign(new Error(message),{known:true}))
        else actions.toast(message)
      },
      onStatus:(status,seconds)=>{
        const label=$('audio-status')
        if(label)label.textContent=(labels[status]||'')+(seconds>0?' · '+Math.ceil(seconds)+' 秒':'')
        const finish=$('finish-listening')
        if(finish)finish.hidden=!['listening','starting'].includes(status)||this.#pointer!=null
        const record=$('voice-hold')
        if(record){
          record.disabled=['listening','processing'].includes(status)||status==='starting'&&this.#pointer==null
          if(status==='idle')record.textContent='按住说话'
          if(status==='recording'&&!this.#abort)record.textContent='松开试听'
          record.dataset.live=String(status==='recording')
        }
        const dictate=$('speak')
        if(dictate)dictate.hidden=status!=='idle'
        if(status==='idle')this.#pointer=null
      },
      onText:text=>{
        if(!this.#active||!$('speak'))return
        actions.clearDialog()
        actions.guard(()=>actions.append(text))
      },
      onClip:audio=>{
        if(!this.#active||!$('voice-hold'))return
        this.#clip=audio
        actions.guard(()=>actions.prepare(audio,this.#to))
      }
    })
  }
  open(){
    this.cancel()
    const {dialog,get}=this.actions
    const s=get()
    const support=this.#voice.supported()
    const listeners=s.people.filter(p=>p.ready&&p.audio&&(group(s)?p.kind!=='audit':p.id===s.room.peer))
    const blocked=s.readOnly||s.room.stopped||s.block||session(s)?.stopping||(!session(s)&&s.active.length)
    const available=support.record&&listeners.length&&!blocked
    const dictate=support.dictate?`<section><h3>听写成文字</h3>
      ${note('先放进草稿，你改好再发。浏览器可能把语音交给识别服务。')}
      <div id="speak">${button('speak','同意并开始听写','Mic','soft block')}</div>
      <div id="finish-listening" hidden>${button('finish-speech','结束听写','Square','soft block')}</div></section>`:
      note('可在输入框使用系统键盘的听写功能。')
    const raw=available?`<p class="hint">勾选接收人。按住说话，上滑取消，松开试听后再确认。</p>
      ${listeners.map(p=>`<label class="choice"><input type="checkbox" name="listener" value="${esc(p.id)}" ${listeners.length===1?'checked':''}>
        <div><b>${esc(p.name)}</b><small>${p.source==='desktop'?'Codex 原对话 · 发送前核对模型':'OpenAI API · 原声单独计费'}</small></div></label>`).join('')}
        <button type="button" id="voice-hold" class="primary block">按住说话</button>`:
      note(blocked?'当前无法发送原声。':!support.record?'当前浏览器不能录音。':
        '没有可接收原声的成员。可使用支持语音的桌面原对话，或单独连接支持原声的 OpenAI API 模型。')
    dialog('语音',dictate+'<section class="raw"><h3>发原声</h3>'+raw+'</section><div id="audio-status" role="status"></div>')
    this.#active=true
    const hold=$('voice-hold')
    if(!hold)return
    this.#events=new AbortController()
    const on=(type,listener)=>hold.addEventListener(type,listener,{signal:this.#events.signal})
    const begin=(pointer,y)=>{
      if(this.#pointer!=null||!this.#active||hold.disabled)return
      this.#to=[...$('sheet').querySelectorAll('input[name="listener"]:checked')].map(n=>n.value)
      if(!this.#to.length||this.#to.length>10){
        $('audio-status').textContent='请选择 1 到 10 位能听原声的成员。'
        return
      }
      this.#startY=y
      this.#pointer=pointer
      this.#abort=false
      this.#voice.start()
    }
    const finish=(pointer,cancel)=>{
      if(this.#pointer!==pointer)return
      this.#pointer=null
      hold.textContent='按住说话'
      if(cancel||this.#abort)this.#voice.cancel()
      else this.#voice.finish()
    }
    on('contextmenu',e=>e.preventDefault())
    on('pointerdown',e=>{
      if(e.button!==0||!e.isPrimary)return
      e.preventDefault()
      hold.setPointerCapture(e.pointerId)
      begin(e.pointerId,e.clientY)
    })
    on('pointermove',e=>{
      if(e.pointerId!==this.#pointer)return
      this.#abort=this.#startY-e.clientY>54
      hold.textContent=this.#abort?'松开取消':'松开试听'
    })
    on('pointerup',e=>finish(e.pointerId,this.#startY-e.clientY>54))
    for(const event of ['lostpointercapture','pointercancel'])on(event,e=>finish(e.pointerId,true))
    on('keydown',e=>{
      if(e.key!==' '&&e.key!=='Enter')return
      e.preventDefault()
      if(!e.repeat)begin('keyboard',0)
    })
    on('keyup',e=>{
      if(e.key===' '||e.key==='Enter'){e.preventDefault();finish('keyboard',false)}
    })
    on('blur',()=>finish('keyboard',true))
  }
  dictate(){if(this.#active&&$('speak'))this.#voice.dictate()}
  finish(){if(this.#active)this.#voice.finish()}
  audition(){if(this.#clip)return this.#voice.play(this.#clip)}
  async play(message){
    const {api,get}=this.actions
    const clip=await api('recording',{id:get().room.id,message})
    return this.#voice.play(clip)
  }
  stop(){this.#voice.stop()}
  cancel(){
    this.#active=false
    this.#events?.abort()
    this.#pointer=null
    this.#clip=null
    this.#to=[]
    this.#voice.cancel()
    this.#voice.stop()
  }
  close(){this.cancel();this.#voice.close()}
}
