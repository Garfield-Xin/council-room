import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

export class StorageError extends Error {}
const parse=row=>JSON.parse(row.v)
const tooLarge='本工作区已接近容量上限。请先导出记录，再使用新的工作区。'

// Always in memory. Only a sealed image may leave this class via the vault.
// The browser never chooses a file, database, owner, table or column.
export class Store {
  #db
  #safe
  #closed=false
  #inside=false
  #failed=false
  version=randomUUID()
  constructor(safe=null){
    this.#safe=safe
    const db=this.#db=new DatabaseSync(':memory:')
    try{
      if(safe&&safe.bytes!==null){
        if(!safe.bytes?.length)throw Error()
        db.deserialize(safe.bytes)
        safe.bytes.fill(0)
        if(db.prepare('PRAGMA user_version').get().user_version!==1)throw Error()
      }else{
        db.exec('CREATE TABLE options(k TEXT PRIMARY KEY,v TEXT NOT NULL);'+
          'CREATE TABLE rooms(id TEXT PRIMARY KEY,v TEXT NOT NULL);'+
          'CREATE TABLE history(n INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,room TEXT NOT NULL,v TEXT NOT NULL);'+
          'CREATE INDEX recent ON history(room,n);PRAGMA user_version=1;')
      }
      db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA secure_delete=ON;')
      if(db.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error()
      const schema={options:'k,v',rooms:'id,v',history:'n,id,room,v'}
      const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all()
      if(tables.length!==3||db.prepare("SELECT 1 FROM sqlite_schema WHERE type IN ('trigger','view')").get())throw Error()
      for(const [key,columns] of Object.entries(schema)){
        if(db.prepare('SELECT name FROM pragma_table_info(?)').all(key).map(r=>r.name).join(',')!==columns)throw Error()
      }
    }catch{
      this.close()
      throw new StorageError('无法读取加密工作区，已保留原文件。请核对应用版本。')
    }
  }
  get closed(){return this.#closed}
  get readOnly(){return this.#failed}
  get saved(){return !!this.#safe}
  touch(){this.version=randomUUID()}
  get(key,fallback=null){
    const r=this.#db.prepare('SELECT v FROM options WHERE k=?').get(key)
    return r?parse(r):fallback
  }
  #writable(){if(!this.#inside||this.#failed||this.#closed)throw new StorageError('工作区已锁定。')}
  set(key,obj){this.#writable();this.#db.prepare('INSERT OR REPLACE INTO options VALUES(?,?)').run(key,JSON.stringify(obj))}
  rooms(){return this.#db.prepare('SELECT v FROM rooms').all().map(parse)}
  room(id){
    const r=this.#db.prepare('SELECT v FROM rooms WHERE id=?').get(id)
    return r?parse(r):null
  }
  save(room){this.#writable();this.#db.prepare('INSERT OR REPLACE INTO rooms VALUES(?,?)').run(room.id,JSON.stringify(room));return room}
  add(room,body){
    this.#writable()
    const msg={...body,id:randomUUID(),at:Date.now(),room}
    this.#db.prepare('INSERT INTO history(id,room,v) VALUES(?,?,?)').run(msg.id,room,JSON.stringify(msg))
    return msg
  }
  finishReceipt(room,round,member,stage,verifiedAt){
    this.#writable()
    const row=this.#db.prepare("SELECT v FROM history WHERE room=? AND json_extract(v,'$.actor')='system' AND json_extract(v,'$.round')=? ORDER BY n DESC LIMIT 1").get(room,round)
    if(!row)return
    const m=parse(row),p=m.progress?.find(x=>x.id===member&&x.stage===stage&&x.pending)
    if(!p)return
    p.pending=false;p.verifiedAt=verifiedAt;p.status='已回复'
    this.#db.prepare('UPDATE history SET v=? WHERE id=? AND room=?').run(JSON.stringify(m),m.id,room)
  }
  eraseClip(message){
    this.#writable()
    const current=this.find(message)
    if(!current?.voice||current.voice.removed)throw new StorageError('录音已删除。')
    this.#db.prepare('DELETE FROM options WHERE k=?').run('recording:'+message)
    current.voice.removed=true
    this.#db.prepare('UPDATE history SET v=? WHERE id=? AND room=?').run(JSON.stringify(current),current.id,current.room)
  }
  find(id){
    const r=this.#db.prepare('SELECT v FROM history WHERE id=?').get(id)
    return r?parse(r):null
  }
  messages(room,limit=100,before=null){
    const rows=this.#db.prepare('SELECT v FROM history WHERE room=? AND n < COALESCE((SELECT n FROM history WHERE id=? AND room=?),9223372036854775807) ORDER BY n DESC LIMIT ?')
      .all(room,before,room,limit)
    return rows.reverse().map(parse)
  }
  atomic(fn){
    if(this.#failed||this.#closed)throw new StorageError('保存失败，已暂停写入。请先导出当前议题。')
    if(fn?.constructor?.name==='AsyncFunction')throw new StorageError('写入须在同一事务内完成。')
    if(this.#inside){
      const result=fn()
      if(result?.then)throw new StorageError('写入须在同一事务内完成。')
      return result
    }
    const db=this.#db
    this.#inside=true
    try{
      db.exec('BEGIN IMMEDIATE')
      const result=fn()
      if(result?.then)throw Error('Unexpected asynchronous transaction')
      const bytes=db.prepare('PRAGMA page_count').get().page_count*db.prepare('PRAGMA page_size').get().page_size
      if(bytes>30*1024*1024)throw new StorageError(tooLarge)
      db.exec('COMMIT')
      if(this.#safe){
        let image
        try{image=db.serialize();this.#safe.save(Buffer.from(image.buffer,image.byteOffset,image.byteLength))}
        catch{this.#failed=true;throw new StorageError('未能写入加密文件，已停止投递。请导出本次记录并检查磁盘。')}
        finally{image?.fill(0)}
      }
      return result
    }catch(e){
      if(db.isTransaction)db.exec('ROLLBACK')
      throw e
    }finally{
      this.touch()
      this.#inside=false
    }
  }
  close(){
    if(this.#closed)return
    this.#closed=true
    try{this.#db.close()}finally{this.#safe?.close()}
  }
}
