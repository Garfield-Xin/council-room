// Render a member's original history without turning it into input, quotes,
// exports, local decisions or messages belonging to another member.
export function withDesktop(messages,member,rows) {
  if(!member||!rows?.length)return messages
  const local=new Set(messages.filter(x=>x.actor===member.id&&x.verifiedAt&&x.turnId).map(x=>x.turnId))
  const result=messages.slice()
  for(const row of rows){
    if(!row?.turnId||local.has(row.turnId)||!row.text)continue
    local.add(row.turnId)
    const ref='desktop-'+row.turnId
    const info={desktopOnly:true,turnId:row.turnId,phase:'desktop'}
    if(row.question)result.push({...info,id:ref+'-q',actor:'me',text:row.question,at:row.at})
    result.push({...info,id:ref+'-a',actor:member.id,name:member.name,avatar:member.avatar,text:row.text,at:row.doneAt})
  }
  return result.sort((a,b)=>(a.at||0)-(b.at||0))
}
