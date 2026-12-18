const when=at=>new Date(at).toISOString().replace('T',' ').slice(0,19)+' UTC'
const indent=text=>'    '+String(text??'').replace(/\r\n?/g,'\n').split('\n').join('\n    ')
export function minutes(room,messages,items,people) {
  if(room.kind!=='group')throw Error()
  const output=['议事厅 · '+room.title,'AI 意见与个人决定分列。记录不含私聊和独立复核，手动转来的摘录除外。']
  const seat=new Map(people.map(p=>[p.id,p.name])),decisions=new Map()
  const labels={interject:'插话',rebuttal:'回应',moderate:'归纳',first:'首轮',late:'停止后到达'}
  for(const m of messages){
    if(m.room!==room.id)continue
    let author=m.actor==='me'?'我':m.actor==='system'?'议事厅':m.name+' · AI'
    if(m.phase==='decision'){
      decisions.set(m.decision,decisions.size+1)
      author+=' · 决定 '+decisions.size
      if(m.amends)author+=' · 更正决定 '+(decisions.get(m.amends)??'待核对')
    }
    output.push('',[when(m.at),author,labels[m.phase],m.stance].filter(Boolean).join('　'))
    if(m.requested)output.push(indent('受邀　'+m.requested.map(x=>seat.get(x)||'已移除').join('、')))
    if(m.excerpt)output.push(indent('引用　'+m.excerpt))
    if(m.voice)output.push(indent('语音条 · '+Math.ceil(m.voice.duration)+' 秒'+(m.voice.removed?' · 已删除':'')))
    if(m.text)output.push(indent(m.text))
    if(m.progress)output.push(indent(m.progress.map(p=>p.name+'（'+p.status+'）').join('、')))
  }
  const due=items.filter(x=>x.room===room.id)
  if(due.length)output.push('','— 跟进 —')
  for(const item of due)output.push(when(item.due)+'　'+item.state,indent(item.text))
  return output.join('\n')+'\n'
}
