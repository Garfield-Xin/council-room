// Tailscale Serve stays in foreground mode for exactly one listener. Its
// owner is a short-lived child with a parent IPC pipe. Losing the pipe must
// tear down Serve even if the app is killed before its own cleanup runs.
import {execFile, fork, spawn} from 'node:child_process'
import {lstatSync} from 'node:fs'
import {randomInt} from 'node:crypto'
import {dirname, resolve} from 'node:path'
import {isIP} from 'node:net'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {Problem} from './council.mjs'

const filename=fileURLToPath(import.meta.url)
const run=promisify(execFile)
const errors={
  missing:'这台电脑还没有找到 Tailscale。请从官网安装到默认位置，再打开它。',
  login:'请在电脑上打开 Tailscale，登录与手机相同的个人账号，再试一次。',
  dns:'请在 Tailscale 开启 MagicDNS 和 HTTPS 证书。请用个人设备，勿用带标签的节点。',
  identity:'无法核对设备所属的 Tailscale 账号。请更新客户端，用个人账号重新连接。',
  serving:'手机连接未开启。请检查 Tailscale 的 HTTPS、Serve 权限和网络状态。',
  timeout:'等待 Tailscale 超时。请检查电脑联网和 HTTPS 设置后重试。'
}
function fault(id){throw Object.assign(new Error(id),{fault:id})}

function binary(){
  // Never look up a program in the app directory, user input, or PATH.
  const candidates=process.platform==='darwin'?['/Applications/Tailscale.app/Contents/MacOS/Tailscale']:
    process.platform==='win32'?['C:\\Program Files\\Tailscale\\tailscale.exe']:['/usr/bin/tailscale','/usr/local/bin/tailscale']
  for(const path of candidates){
    try{
      const st=lstatSync(path)
      if(!st.isFile()||process.platform!=='win32'&&((st.mode&0o002)!==0||!(st.mode&0o111)))continue
      return path
    }catch{}
  }
  fault('missing')
}
function environment(){
  const env={TAILSCALE_BE_CLI:'1',LANG:'C'}
  for(const key of ['HOME','TMPDIR','TMP','TEMP','SystemRoot','WINDIR','USERPROFILE','LOCALAPPDATA','PROGRAMDATA','APPDATA','XDG_RUNTIME_DIR'])
    if(process.env[key])env[key]=process.env[key]
  return env
}
const forCLI=exe=>({env:environment(),cwd:dirname(exe),windowsHide:true,shell:false})
export function profile(status){
  if(status?.BackendState!=='Running'||!status.Self||status.Self.Online===false)fault('login')
  const hostname=String(status.Self.DNSName||'').replace(/\.$/,'').toLowerCase()
  const label=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  if(status.Self.Tags?.length||!hostname.endsWith('.ts.net')||hostname.split('.').length<4||
    hostname.length>164||!hostname.split('.').every(part=>label.test(part)))fault('dns')
  // Some Tailscale IDs exceed JS's safe integer range. Refuse ambiguity.
  const id=status.Self.UserID
  const matches=Object.entries(status.User||{}).filter(([key])=>/^\d+$/.test(key)&&Number(key)===Number(id))
  const login=matches[0]?.[1]?.LoginName
  if(!id||matches.length!==1||typeof login!=='string'||!/^[\x21-\x7e]{1,254}$/.test(login)||login.includes(','))fault('identity')
  return {hostname,login}
}
// A mobile carrier transition can change which address family the phone
// prefers. Trust only host routes on this node, never subnet routes or peers.
export function peerAddresses(who,address,login){
  const node=who?.Node
  if(!node?.StableID||node.Tags?.length||who.UserProfile?.LoginName!==login||!Array.isArray(node.Addresses))return []
  const ips=[]
  for(const item of node.Addresses){
    if(typeof item!=='string')continue
    const [ip,prefix,extra]=item.split('/')
    if(extra===undefined&&((isIP(ip)===4&&prefix==='32')||(isIP(ip)===6&&prefix==='128')))ips.push(ip)
  }
  if(!ips.includes(address)||ips.length>2||new Set(ips.map(isIP)).size!==ips.length)return []
  return ips
}
async function companions(address,login,signal){
  if(!isIP(address))return []
  const cli=binary()
  const reply=await run(cli,['whois','--json',address],{...forCLI(cli),timeout:3000,maxBuffer:256*1024,signal})
  return peerAddresses(JSON.parse(reply.stdout),address,login)
}
export function choosePort(config,number=()=>randomInt(49152,65536)){
  // Current and legacy status formats can include nested foreground servers.
  const reserved=JSON.stringify(config)
  for(let n=0;n<32;n++){
    const port=number()
    if(!reserved.includes(String(port)))return port
  }
  fault('serving')
}
export function readyMessage(text,origin,target){
  const lines=text.replaceAll('\r','').split('\n').map(x=>x.trim())
  return lines.includes('Available within your tailnet:')&&
    (lines.includes(origin+'/')||lines.includes(origin))&&
    lines.some(line=>['|-- proxy '+target,'|-- / proxy '+target].includes(line.replace(/\s+/g,' ')))&&
    lines.includes('Press Ctrl+C to exit.')&&!lines.some(line=>/^Available on the internet|^Funnel /i.test(line))
}
async function operate(local){
  if(!Number.isInteger(local)||local<1024||local>65535)fault('serving')
  const exe=binary(),opts=forCLI(exe)
  const read=async args=>JSON.parse((await run(exe,args,{...opts,timeout:5500,maxBuffer:2*1024*1024})).stdout)
  const status=await read(['status','--json','--peers=false']).catch(()=>fault('login'))
  const {hostname,login}=profile(status)
  const port=choosePort(await read(['serve','status','--json']).catch(()=>fault('serving')))
  const origin='https://'+hostname+':'+port
  const target='http://127.0.0.1:'+local
  if(!process.connected)return
  const child=spawn(exe,['serve','--https='+port,target],{...opts,stdio:['ignore','pipe','pipe']})
  let output='',started=false,stopped=false
  const stop=()=>{
    if(stopped)return
    stopped=true
    if(child.exitCode===null&&child.signalCode===null){
      child.kill('SIGTERM')
      setTimeout(()=>{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL')},1500).unref()
    }
  }
  process.once('disconnect',stop)
  for(const signal of ['SIGTERM','SIGINT'])process.once(signal,stop)
  const ended=()=>{if(process.connected)process.disconnect()}
  child.once('exit',ended)
  child.once('error',ended)
  const chunk=buf=>{
    if(started||stopped)return
    output+=buf.toString('utf8')
    if(output.length>32768)return stop()
    if(!readyMessage(output,origin,target))return
    output=''
    started=true
    if(process.connected)process.send({origin,login},e=>{if(e)stop()})
    else stop()
  }
  child.stdout.on('data',chunk)
  child.stderr.on('data',chunk)
}
if(process.argv[1]&&resolve(process.argv[1])===filename&&process.argv[2]==='--phone'&&process.send){
  operate(Number(process.argv[3])).catch(e=>{
    if(process.connected)process.send({fault:e.fault||'serving'},()=>{if(process.connected)process.disconnect()})
  })
}

// No raw command output, address book or service credentials reach a browser.
export function servePhone({port,signal,onLost}){
  return new Promise((accept,reject)=>{
    if(signal.aborted)return reject(new Problem(errors.serving))
    const child=fork(filename,['--phone',String(port)],{
      cwd:dirname(filename),execArgv:[],env:environment(),stdio:['ignore','ignore','ignore','ipc'],windowsHide:true
    })
    let ready=false,done=false
    const close=id=>{
      if(done)return
      done=true
      clearTimeout(timer)
      signal.removeEventListener('abort',abort)
      if(child.connected)child.disconnect()
      if(!ready)reject(new Problem(errors[id]||errors.serving))
      else if(!signal.aborted)onLost()
    }
    const abort=()=>close('serving')
    signal.addEventListener('abort',abort,{once:true})
    const timer=setTimeout(()=>close('timeout'),18000)
    child.once('error',abort)
    child.once('exit',abort)
    child.once('disconnect',abort)
    child.once('message',message=>{
      if(done)return
      if(!message?.origin||!message?.login)return close(message?.fault)
      clearTimeout(timer)
      ready=true
      accept({origin:message.origin,login:message.login,
        aliases:address=>companions(address,message.login,signal)})
    })
  })
}
