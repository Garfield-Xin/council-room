// A deliberately small text renderer. Nothing returned by a model can add
// raw HTML, executable attributes, images, embeds, local links or commands.
export const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))

function inline(text){
  let html='',last=0
  const segment=/\x60([^\x60\n]{1,300})\x60|\*\*([^*\n]{1,320})\*\*|(?<!!)\[([^\]\n]{1,200})\]\((https:\/\/[^\s<>"'()]{1,1600})\)/gu
  for(const found of text.matchAll(segment)){
    html+=esc(text.slice(last,found.index))
    last=found.index+found[0].length
    if(found[1])html+='<code>'+esc(found[1])+'</code>'
    else if(found[2])html+='<strong>'+esc(found[2])+'</strong>'
    else try{
      const u=new URL(found[4])
      if(u.protocol!=='https:'||u.username||u.password)throw Error()
      html+='<a href="'+esc(u.href)+'" target="_blank" rel="noopener noreferrer nofollow" referrerpolicy="no-referrer">'+esc(found[3])+' <small>↗ '+esc(u.host)+'</small></a>'
    }catch{html+=esc(found[0])}
  }
  return html+esc(text.slice(last))
}
const columns=s=>s.trim().replace(/^\||\|$/g,'').split('|').map(c=>c.trim())
function isTable(lines,i){
  if(!lines[i].includes('|')||!lines[i+1]?.includes('|'))return false
  const head=columns(lines[i]),bar=columns(lines[i+1])
  return head.length>=2&&head.length<=12&&head.length===bar.length&&bar.every(x=>/^:?-{3,}:?$/.test(x))
}
export function renderMessage(text){
  const lines=String(text||'').replace(/\r\n?/g,'\n').split('\n')
  const out=[]
  for(let i=0;i<lines.length;i++){
    const line=lines[i]
    if(line.startsWith('\x60\x60\x60')){
      const code=[]
      while(++i<lines.length&&!lines[i].startsWith('\x60\x60\x60'))code.push(lines[i])
      out.push('<pre><code>'+esc(code.join('\n'))+'</code></pre>')
    }else if(isTable(lines,i)){
      const heads=columns(line)
      const rows=[]
      i++
      while(lines[i+1]?.includes('|')&&columns(lines[i+1]).length===heads.length&&rows.length<80){
        rows.push(columns(lines[++i]))
      }
      const draw=(cells,tag)=>'<tr>'+cells.map(t=>'<'+tag+'>'+inline(t)+'</'+tag+'>').join('')+'</tr>'
      out.push('<div class="msg-table" tabindex="0"><table><thead>'+draw(heads,'th')+'</thead><tbody>'+rows.map(r=>draw(r,'td')).join('')+'</tbody></table></div>')
    }else if(/^#{1,4} +/.test(line)){
      out.push('<strong class="msg-heading">'+inline(line.replace(/^#{1,4} +/,''))+'</strong>')
    }else if(/^[-*] +/.test(line)){
      out.push('<span class="msg-bullet">•</span> '+inline(line.replace(/^[-*] +/,'')))
    }else out.push(inline(line))
  }
  return out.join('\n')
}
