// Test-only dependency injected by the Node harness. No CLI, account or network.
import {randomUUID,createHash} from 'node:crypto'
export function desktopFixture(){
  const threads=new Map(),events=[]
  const f={threads,events,user:randomUUID(),connections:0,closes:0,created:0}
  f.seed=()=>{
    const id=randomUUID()
    threads.set(id,[])
    return id
  }
  f.add=(id,question,text)=>{
    const row={turnId:randomUUID(),question,text,at:Date.now(),doneAt:Date.now()}
    threads.get(id).push(row)
    return row
  }
  f.connect=()=>{
    f.connections++
    const owner=f.user
    const check=id=>{
      if(f.user!==owner||id&&!threads.has(id))throw Error('private diagnostic')
    }
    return {
      async identity(){
        if(f.loginError)throw Error('login disabled')
        return createHash('sha256').update(owner).digest('hex')
      },
      async describe(id){
        check(id)
        if(f.gate)await f.gate.promise
        return {id,name:'不外传的桌面标题'}
      },
      async timeline(id){
        check(id)
        return {turns:threads.get(id).slice(),more:null}
      },
      async verify(r){
        check(r.threadId)
        const row=threads.get(r.threadId).find(x=>x.turnId===r.turnId)
        if(!row)throw Error('missing')
        return {threadId:r.threadId,turnId:r.turnId,clientId:r.clientId,text:row.text,verified:true,verifiedAt:Date.now()}
      },
      async sendOriginal(request){
        check(request.threadId)
        if(request.signal.aborted)throw request.signal.reason
        const threadId=request.threadId||f.seed()
        if(request.create)f.created++
        request.onSession(threadId,'offline')
        events.push({threadId,prompt:request.prompt,materials:request.materials,create:request.create,note:request.queueNote})
        if(f.before)await f.before(request)
        const row=f.add(threadId,request.prompt,f.answer?f.answer(request):'桌面回复 '+events.length)
        const receipt={threadId,turnId:row.turnId,clientId:randomUUID()}
        request.onStarted(receipt)
        if(f.after)await f.after()
        if(f.interrupted)throw Error('lost read')
        const result=await this.verify(receipt)
        if(f.wrong)result.threadId=randomUUID()
        return {...result,model:'offline'}
      },
      close(){f.closes++}
    }
  }
  return f
}
