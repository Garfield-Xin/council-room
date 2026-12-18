import { lstatSync, mkdirSync, openSync, closeSync, constants } from 'node:fs'
import { isAbsolute, join, parse, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scrypt } from 'node:crypto'
import { promisify } from 'node:util'

const errors = Object.freeze({
  location: '本机保存目录或文件不安全。请使用本人专用的本地目录，避免链接或共享权限。',
  storage: '无法安全读写本机工作区。请检查存储空间、权限和文件完整性。',
  invalid: '请核对工作区与登录资料。',
  identity: '这个登录入口已绑定其他身份，不能更换所属账号。',
  missing: '未找到这个本机工作区。',
  empty: '该工作区还没有本机存档。',
  passphrase: '请使用 10 至 128 个字符的保存口令。',
  unlock: '口令不正确或存档无法验证。原存档未被覆盖。',
  busy: '这个工作区正在使用，请先在其他窗口关闭它。',
  changed: '工作区已在其他位置变更。请关闭并重新打开，避免覆盖。',
  size: '存档必须是 32 MiB 以内的二进制内容。',
  closed: '本机工作区已关闭，请重新打开。'
})
export class VaultError extends Error {
  constructor(code = 'storage') {
    const key = Object.hasOwn(errors, code) ? code : 'storage'
    super(errors[key])
    this.name = 'VaultError'
    this.code = key
  }
}
const check = (ok, code) => { if (!ok) throw new VaultError(code) }
const safe = (err, fallback) => err instanceof VaultError ? err : new VaultError(fallback)
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const validId = value => typeof value === 'string' && value.length === 36 && uuid.test(value)
const validClient = value => typeof value === 'string' && value.length > 0 && value.length <= 512 &&
  !/[\s\p{C}]/u.test(value)
const validHash = value => typeof value === 'string' && value.length === 64 && /^[\da-f]{64}$/i.test(value)

// Resolve each component separately. A recursive mkdir would silently follow an
// intermediate symlink. POSIX private files also reject hard links and other owners.
const stat = path => lstatSync(path, { throwIfNoEntry: false, bigint: true })
function privateEntry(entry) {
  return process.platform === 'win32' ||
    (entry.uid === BigInt(process.getuid()) && (entry.mode & 0o077n) === 0n)
}
function directory(root, create) {
  check(typeof root === 'string' && isAbsolute(root) && !root.includes('\0') &&
    !root.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..'), 'location')
  const path = resolve(root)
  let current = parse(path).root
  check(path !== current && (process.platform !== 'win32' || /^[a-z]:\\$/i.test(current)), 'location')
  for (const part of path.slice(current.length).split(sep)) {
    current = join(current, part)
    if (create && !stat(current)) {
      try { mkdirSync(current, { mode: 0o700 }) }
      catch (e) { if (e.code !== 'EEXIST') throw e }
    }
    const entry = stat(current)
    check(entry?.isDirectory() && !entry.isSymbolicLink(), 'location')
    if (current === path) check(privateEntry(entry), 'location')
  }
  return path
}

// SQLite removes its journal after a commit. A racing lstat on macOS can
// observe a private regular file whose last directory link just vanished.
// Re-read only that case. Every replacement must pass all checks anew.
export function verifySidecar(read) {
  for (let attempt = 0; attempt < 4; attempt++) {
    const file = read()
    if (!file) return
    check(file.isFile() && privateEntry(file), 'location')
    if (file.nlink === 1n) return
    check(file.nlink === 0n, 'location')
  }
  throw new VaultError('busy')
}

function fileStamp(path, create = false) {
  if (create && !stat(path)) {
    const { O_CREAT, O_EXCL, O_RDWR, O_NOFOLLOW = 0 } = constants
    try { closeSync(openSync(path, O_CREAT | O_EXCL | O_RDWR | O_NOFOLLOW, 0o600)) }
    catch (e) { if (e.code !== 'EEXIST') throw e }
  }
  const file = stat(path)
  check(file?.isFile() && file.nlink === 1n && privateEntry(file), 'location')
  for (const suffix of ['-journal', '-wal', '-shm']) {
    verifySidecar(() => stat(path + suffix))
  }
  return file.dev + ':' + file.ino
}

function openDatabase(path, lock = false) {
  const stamp = fileStamp(path, true)
  let db
  try {
    db = new DatabaseSync(path, { allowExtension: false, enableDoubleQuotedStringLiterals: false })
    check(fileStamp(path) === stamp, 'location')
    db.enableDefensive(true)
    db.exec(lock ? 'PRAGMA busy_timeout=0' : 'PRAGMA busy_timeout=4000')
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; PRAGMA synchronous=FULL;')
    if (lock) {
      // This database holds no records. SQLite's native exclusive writer lease
      // is automatically released by the OS on process death, without PID guessing.
      db.exec('BEGIN IMMEDIATE')
    }
    return { db, stamp }
  } catch (err) {
    try { db?.close() } catch {}
    throw safe(err, lock && [5, 6].includes(err.errcode) ? 'busy' : 'storage')
  }
}

function transaction(db, fn, write = false) {
  try {
    db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
    const output = fn()
    db.exec('COMMIT')
    return output
  } catch (err) {
    try { if (db.isTransaction) db.exec('ROLLBACK') } catch {}
    throw safe(err)
  }
}

const maxSize = 32 * 1024 * 1024
// Version 1 envelope: magic | 32-byte KDF salt | 12-byte IV | 16-byte tag | ciphertext.
const magic = Buffer.from('CRV1')
const fingerprint = data => createHash('sha256').update(data).digest('hex')
const headerSize = 64
const maxBox = maxSize + headerSize
const kdf = promisify(scrypt)
const profile = { N: 131072, r: 8, p: 1, maxmem: 192 * 1024 * 1024 }
let derivations = Promise.resolve()
function derive(passphrase, salt, lease) {
  // Bound aggregate scrypt memory, including simultaneous opens of different spaces.
  const result = derivations.then(async () => {
    check(!lease.closed, 'closed')
    const secret = Buffer.from(passphrase, 'utf8')
    try { return await kdf(secret, salt, 32, profile) }
    finally { secret.fill(0) }
  })
  derivations = result.then(() => {}, () => {})
  return result
}
function aad(hostId, row, revision) {
  return Buffer.from(JSON.stringify(['council-room/CRV1', hostId, row.id, row.number,
    row.clientId, row.subjectHash, revision]))
}
function seal(key, salt, associated, bytes) {
  const nonce = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 })
  cipher.setAAD(associated)
  const encrypted = cipher.update(bytes)
  const end = cipher.final()
  return Buffer.concat([magic, salt, nonce, cipher.getAuthTag(), encrypted, end])
}
function unseal(key, box, associated) {
  let bytes
  try {
    const cipher = createDecipheriv('aes-256-gcm', key, box.subarray(36, 48), { authTagLength: 16 })
    cipher.setAAD(associated)
    cipher.setAuthTag(box.subarray(48, 64))
    bytes = cipher.update(box.subarray(headerSize))
    cipher.final()
    return bytes
  } catch {
    bytes?.fill(0)
    throw new VaultError('unlock')
  }
}

// Explicit catalog fields only. No authorization responses, emails, raw subjects
// or bearer credentials are accepted or serialized as part of registration.
function identity(input) {
  check(input && typeof input === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(input)) &&
    Reflect.ownKeys(input).length === 2, 'invalid')
  const clientId = Object.getOwnPropertyDescriptor(input, 'clientId')?.value
  const hash = Object.getOwnPropertyDescriptor(input, 'subjectHash')?.value
  check(validClient(clientId) && validHash(hash), 'invalid')
  return { clientId, subjectHash: hash.toLowerCase() }
}
const columns = 'number, id, clientId, subjectHash, welcomed, revision, length(box) AS size'
function checked(row) {
  check(row, 'missing')
  check(validId(row.id) && validClient(row.clientId) && validHash(row.subjectHash) &&
    Number.isSafeInteger(row.number) && row.number > 0 && [0, 1].includes(row.welcomed) &&
    Number.isSafeInteger(row.revision) && row.revision >= 0, 'storage')
  return row
}
function validArchive(row) {
  check(row.revision === 0 ? row.size === null : row.size >= headerSize && row.size <= maxBox, 'unlock')
  return row
}
function summary(row) {
  const { number, id, revision, welcomed, size } = checked(row)
  const label = '工作区 ' + String(number).padStart(2, '0') + ' · ' + id.slice(0, 4).toUpperCase()
  return { id, label, saved: revision > 0 || size !== null, welcomed: Boolean(welcomed) }
}
const account = row => ({ ...summary(row), clientId: row.clientId, subjectHash: row.subjectHash })
function lookup(db, id) {
  check(validId(id), 'invalid')
  return checked(db.prepare('SELECT ' + columns + ' FROM spaces WHERE id=?').get(id))
}
function snapshot(db, row) {
  if (!row.revision) return null
  const value = db.prepare('SELECT box FROM spaces WHERE id=? AND length(box)<=?').get(row.id, maxBox)?.box
  check(value instanceof Uint8Array && value.length === row.size, 'unlock')
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}
function currentHost(db) {
  const value = db.prepare('SELECT value FROM host WHERE singleton=1').get()?.value
  check(typeof value === 'string' && value.startsWith('urn:uuid:') && validId(value.slice(9)), 'storage')
  return value
}
function initialize(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version
  if (version === 0) {
    check(!db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get(), 'storage')
    db.exec(
      'CREATE TABLE host(singleton INTEGER PRIMARY KEY CHECK(singleton=1), value TEXT NOT NULL) STRICT;' +
      'CREATE TABLE spaces(number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,' +
      ' clientId TEXT NOT NULL UNIQUE, subjectHash TEXT NOT NULL, welcomed INTEGER NOT NULL DEFAULT 0,' +
      ' revision INTEGER NOT NULL DEFAULT 0, box BLOB) STRICT; PRAGMA user_version=1;')
    db.prepare('INSERT INTO host VALUES(1,?)').run('urn:uuid:' + randomUUID())
  } else check(version === 1, 'storage')
  return currentHost(db)
}

export class Vault {
  #db
  #root
  #path
  #stamp
  #hostId
  #leases = new Map()

  constructor(root) {
    try {
      this.#root = directory(root, true)
      this.#path = join(this.#root, 'vault.sqlite')
      const { db, stamp } = openDatabase(this.#path)
      this.#db = db
      this.#stamp = stamp
      this.#hostId = transaction(db, () => initialize(db), true)
    } catch (err) {
      this.close()
      throw safe(err)
    }
  }

  get hostId() { return this.#hostId }
  // Empty, owner-only working folder for new, persistent desktop conversations.
  conversationFolder() { return this.#access(() => directory(join(this.#root, 'conversations'), true)) }

  #access(fn, write = false) {
    check(this.#db, 'closed')
    try {
      directory(this.#root, false)
      check(fileStamp(this.#path) === this.#stamp, 'changed')
      return transaction(this.#db, () => {
        check(currentHost(this.#db) === this.#hostId, 'changed')
        return fn(this.#db)
      }, write)
    } catch (err) { throw safe(err) }
  }

  list() {
    return this.#access(db => db.prepare('SELECT ' + columns + ' FROM spaces ORDER BY number').all().map(summary))
  }

  get(id) { return this.#access(db => account(lookup(db, id))) }

  register(input) {
    return this.#access(db => {
      const { clientId, subjectHash } = identity(input)
      const existing = db.prepare('SELECT ' + columns + ' FROM spaces WHERE clientId=?').get(clientId)
      if (existing) {
        check(existing.subjectHash === subjectHash, 'identity')
        return account(existing)
      }
      const id = randomUUID()
      db.prepare('INSERT INTO spaces(id, clientId, subjectHash) VALUES(?,?,?)').run(id, clientId, subjectHash)
      return account(lookup(db, id))
    }, true)
  }

  welcome(id) {
    return this.#access(db => {
      lookup(db, id)
      db.prepare('UPDATE spaces SET welcomed=1 WHERE id=?').run(id)
      return account(lookup(db, id))
    }, true)
  }

  #release(lease) {
    if (lease.closed) return
    lease.closed = true
    lease.key?.fill(0)
    // A consumer can already have detached the returned ArrayBuffer.
    if (lease.bytes?.byteLength) lease.bytes.fill(0)
    lease.key = null
    lease.bytes = null
    this.#leases.delete(lease.id)
    try { lease.lock.close() } catch {}
  }

  #current(db, lease) {
    check(!lease.closed, 'closed')
    check(fileStamp(lease.path) === lease.stamp && lease.lock.isTransaction, 'changed')
    const row = validArchive(lookup(db, lease.id))
    const original = lease.row
    check(row.clientId === original.clientId && row.subjectHash === original.subjectHash &&
      row.number === original.number && row.revision === original.revision, 'changed')
    return row
  }

  #save(lease, bytes) {
    check(!lease.closed, 'closed')
    check(Buffer.isBuffer(bytes) && bytes.length <= maxSize, 'size')
    try {
      const revision = lease.row.revision + 1
      check(Number.isSafeInteger(revision), 'storage')
      const box = seal(lease.key, lease.salt, aad(this.#hostId, lease.row, revision), bytes)
      const nextFingerprint = fingerprint(box)
      this.#access(db => {
        const prior = snapshot(db, this.#current(db, lease))
        // Reject out-of-band edits even if the revision counter was unchanged.
        if (prior) check(fingerprint(prior) === lease.fingerprint, 'changed')
        const result = db.prepare('UPDATE spaces SET box=?, revision=? WHERE id=? AND revision=?')
          .run(box, revision, lease.id, lease.row.revision)
        check(result.changes === 1, 'changed')
      }, true)
      lease.row.revision = revision
      lease.fingerprint = nextFingerprint
    } catch (err) { throw safe(err) }
  }

  async unlock(id, passphrase, options = {}) {
    let lease
    try {
      check(options && typeof options === 'object' && !Array.isArray(options) &&
        [undefined, false, true].includes(options.create), 'invalid')
      check(typeof passphrase === 'string' && passphrase.length <= 256 && passphrase.isWellFormed() &&
        [...passphrase].length >= 10 && [...passphrase].length <= 128, 'passphrase')
      this.get(id)
      check(!this.#leases.has(id), 'busy')
      const path = join(this.#root, id + '.lock')
      const { db: lock, stamp } = openDatabase(path, true)
      lease = { id, lock, path, stamp, closed: false, key: null, bytes: null }
      this.#leases.set(id, lease)
      this.#access(db => {
        lease.row = validArchive(lookup(db, id))
        if (lease.row.revision === 0) {
          check(options.create === true, 'empty')
          lease.salt = randomBytes(32)
        } else {
          const header = db.prepare('SELECT substr(box,1,?) AS data FROM spaces WHERE id=?').get(headerSize, id)
          const bytes = Buffer.from(header.data)
          check(bytes.length === headerSize && bytes.subarray(0, 4).equals(magic), 'unlock')
          lease.salt = bytes.subarray(4, 36)
        }
      })
      const deriving = derive(passphrase, lease.salt, lease)
      passphrase = null
      const key = await deriving
      if (lease.closed) { key.fill(0); throw new VaultError('closed') }
      lease.key = key
      const box = this.#access(db => snapshot(db, this.#current(db, lease)))
      if (box) {
        check(box.subarray(0, 4).equals(magic) && box.subarray(4, 36).equals(lease.salt), 'unlock')
        lease.bytes = unseal(key, box, aad(this.#hostId, lease.row, lease.row.revision))
        lease.fingerprint = fingerprint(box)
      }
      return {
        get bytes() { return lease.bytes },
        save: bytes => this.#save(lease, bytes),
        close: () => this.#release(lease)
      }
    } catch (err) {
      if (lease) this.#release(lease)
      throw safe(err)
    }
  }

  close() {
    for (const lease of this.#leases.values()) this.#release(lease)
    try { this.#db?.close() } catch {}
    this.#db = null
  }
}
