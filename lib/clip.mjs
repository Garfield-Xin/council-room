// Audio is never transported in ordinary text/history requests. Only the
// authenticated, size-limited voice preview accepts an inline recording.
const MAX=4*1024*1024
const types=new Set(['audio/webm','audio/ogg','audio/mp4'])
export const MAX_VOICE_BODY=4*Math.ceil(MAX/3)+65536
export function readClip(v){
  if(!v||!types.has(v.mime)||!Number.isFinite(v.duration)||v.duration<=0||v.duration>120||
    typeof v.data!=='string'||v.data.length<16||v.data.length>4*Math.ceil(MAX/3)||v.data.length%4!==0)return null
  const bytes=Buffer.from(v.data,'base64')
  try{
    if(bytes.length>MAX||bytes.toString('base64')!==v.data)return null
    if(v.mime==='audio/webm'&&bytes.readUInt32BE()!==0x1A45DFA3)return null
    if(v.mime==='audio/ogg'&&bytes.toString('latin1',0,4)!=='OggS')return null
    if(v.mime==='audio/mp4'&&bytes.toString('latin1',4,8)!=='ftyp')return null
    return {mime:v.mime,duration:v.duration,data:v.data}
  }finally{bytes.fill(0)}
}
