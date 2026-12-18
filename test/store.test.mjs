import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store, StorageError } from '../lib/store.mjs'
import { Vault, VaultError } from '../lib/vault.mjs'

const identity = { clientId: 'fixture-a', subjectHash: '1'.repeat(64) }
const secondary = { clientId: 'fixture-b', subjectHash: '2'.repeat(64) }
const password = 'fixture-storage-passphrase'
const room = { id: 'hall', title: 'test-storage-title', revision: 1 }
const body = { actor: 'self', text: 'fixture-snapshot-message-1' }
const privateRoom = { id: 'dm:peer', title: 'test-private-title', revision: 1 }
const privateBody = { actor: 'peer', text: 'fixture-private-message-1' }
const erased = bytes => bytes.every(b => b === 0)

function workspace(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'council-store-test-'))
  const instances = []
  function track(instance) {
    instances.push(instance)
    return instance
  }
  t.after(() => {
    for (const instance of instances.reverse()) instance.close()
    rmSync(root, { recursive: true, force: true })
  })
  const open = () => track(new Vault(root))
  const store = lease => track(new Store(lease))
  return { root, open, store }
}

function deniedWrites(d) {
  for (const write of [
    () => d.set('key', 'forbidden'),
    () => d.save(room),
    () => d.add(room.id, body)
  ]) assert.throws(write, StorageError)
}
function storageFailure(err) {
  assert.ok(err instanceof StorageError)
  assert.match(err.message, /\p{Script=Han}/u)
  assert.doesNotMatch(err.message, /fixture-|ERR_|[\\/]|sqlite/i)
  return true
}

test('store: volatile mode has no implicit persistence, enforces transaction scope and rolls back nested writes', t => {
  const { root, store } = workspace(t)
  const d = store()
  assert.equal(d.saved, false)
  assert.equal(d.readOnly, false)
  deniedWrites(d)
  const previous = d.version
  const result = d.atomic(() => {
    d.save(room)
    d.set('key', { live: 1 })
    return d.atomic(() => d.add(room.id, body))
  })
  assert.notEqual(d.version, previous)
  assert.throws(() => d.atomic(() => {
    d.save(privateRoom)
    d.atomic(() => d.set('key', { live: 2 }))
    d.add(room.id, privateBody)
    throw Error('rollback')
  }), /rollback/)
  assert.deepEqual(d.rooms(), [room])
  assert.deepEqual(d.get('key'), { live: 1 })
  assert.deepEqual(d.messages(room.id), [result])
  let started = false
  assert.throws(() => d.atomic(async () => { started = true }), StorageError)
  assert.equal(started, false)
  assert.throws(() => d.atomic(() => {
    d.set('key', 'unexpected asynchronous update')
    return Promise.resolve()
  }))
  assert.throws(() => d.atomic(() => {
    d.set('key', 'forbidden nested update')
    d.atomic(() => Promise.resolve())
  }), StorageError)
  assert.deepEqual(d.get('key'), { live: 1 })
  d.close()
  assert.deepEqual(store().rooms(), [])
  assert.deepEqual(readdirSync(root), [])
})

test('store: message bodies cannot override the timestamp, identifier or ownership of an inserted row', t => {
  const { store } = workspace(t)
  const d = store()
  const forged = { ...body, room: privateRoom.id, id: 'fixture-overridden-id', at: 1 }
  const inserted = d.atomic(() => d.add(room.id, forged))
  assert.notEqual(inserted.id, forged.id)
  assert.notEqual(inserted.at, forged.at)
  assert.equal(inserted.room, room.id)
  assert.deepEqual(d.find(inserted.id), inserted)
  assert.equal(d.find(forged.id), null)
  assert.deepEqual(d.messages(room.id), [inserted])
  assert.deepEqual(d.messages(privateRoom.id), [])
})

test('store + vault: serialize, encrypt, reopen, wipe decrypted bytes, isolate rooms and reject stale handles', async t => {
  const { root, open, store } = workspace(t)
  const v = open()
  const { id } = v.register(identity)
  const firstLease = await v.unlock(id, password, { create: true })
  const d = store(firstLease)
  assert.equal(d.saved, true)
  assert.equal(v.get(id).saved, false)
  const [first, hidden, last] = d.atomic(() => {
    d.save(room)
    d.save(privateRoom)
    d.set('settings', { mode: 'private', count: 2 })
    return [d.add(room.id, body), d.add(privateRoom.id, privateBody),
      d.add(room.id, { ...body, text: 'fixture-snapshot-message-2' })]
  })
  assert.equal(v.get(id).saved, true)
  await assert.rejects(v.unlock(id, password), VaultError)
  d.close()
  d.close()
  assert.equal(d.closed, true)
  deniedWrites(d)
  assert.throws(() => d.atomic(() => {}), StorageError)
  for (const read of [() => d.rooms(), () => d.room(room.id), () => d.messages(room.id),
    () => d.find(first.id), () => d.get('settings')]) assert.throws(read)
  assert.throws(() => firstLease.save(Buffer.from('forbidden')), VaultError)
  v.close()
  for (const file of readdirSync(root)) {
    const data = readFileSync(join(root, file))
    for (const marker of [room.title, privateRoom.title, body.text, privateBody.text, password]) {
      assert.equal(data.includes(marker), false)
    }
  }
  const opened = open()
  const lease = await opened.unlock(id, password)
  const plaintext = lease.bytes
  assert.ok(plaintext.includes(privateBody.text))
  const second = store(lease)
  assert.ok(erased(plaintext))
  assert.deepEqual(second.room(room.id), room)
  assert.deepEqual(second.get('settings'), { mode: 'private', count: 2 })
  assert.deepEqual(second.find(hidden.id), hidden)
  assert.deepEqual(second.messages(room.id), [first, last])
  assert.deepEqual(second.messages(room.id, 1), [last])
  assert.deepEqual(second.messages(room.id, 1, last.id), [first])
  assert.deepEqual(second.messages(privateRoom.id, 10, last.id), [hidden])
  assert.deepEqual(second.messages('missing'), [])
  assert.throws(() => firstLease.save(Buffer.from('forbidden')), VaultError)
  assert.throws(() => d.atomic(() => d.set('settings', null)), StorageError)
  second.close()
})

test('store + vault: deserialized databases grow beyond their initial allocation, survive reopens and reject excess capacity', async t => {
  const { open, store } = workspace(t)
  const v = open()
  const { id } = v.register(identity)
  const initial = store(await v.unlock(id, password, { create: true }))
  initial.atomic(() => initial.save(room))
  initial.close()
  let previousSize = 0
  for (const kib of [256, 2048]) {
    const lease = await v.unlock(id, password)
    const size = lease.bytes.length
    assert.ok(size > previousSize)
    previousSize = size
    const d = store(lease)
    d.atomic(() => {
      d.set('payload', 'X'.repeat(kib * 1024))
      d.add(room.id, { actor: 'self', text: 'fixture-size-' + kib })
    })
    d.close()
  }
  const lease = await v.unlock(id, password)
  assert.ok(lease.bytes.length > previousSize)
  const d = store(lease)
  assert.equal(d.get('payload').length, 2048 * 1024)
  assert.throws(() => d.atomic(() => {
    d.set('excess', 'X'.repeat(30 * 1024 * 1024))
    d.add(room.id, { actor: 'self', text: 'must roll back' })
  }), storageFailure)
  assert.equal(d.get('excess'), null)
  assert.equal(d.readOnly, false)
  d.atomic(() => d.set('recovered', true))
  d.close()
  const final = store(await v.unlock(id, password))
  assert.equal(final.get('payload').length, 2048 * 1024)
  assert.equal(final.get('excess'), null)
  assert.equal(final.get('recovered'), true)
  assert.deepEqual(final.messages(room.id).map(x => x.text), ['fixture-size-256', 'fixture-size-2048'])
})

test('store + vault: identical room identifiers and passwords across concurrent identities cannot mix histories', async t => {
  const { open, store } = workspace(t)
  const a = open(), b = open()
  const firstId = a.register(identity).id, secondId = b.register(secondary).id
  const first = store(await a.unlock(firstId, password, { create: true }))
  const second = store(await b.unlock(secondId, password, { create: true }))
  for (const [d, value] of [[first, body], [second, privateBody]]) d.atomic(() => {
    d.save(room)
    d.set('key', value.text)
    d.add(room.id, value)
  })
  first.atomic(() => first.set('only-first', true))
  second.close()
  first.close()
  const restoredSecond = store(await a.unlock(secondId, password))
  const restoredFirst = store(await b.unlock(firstId, password))
  assert.equal(restoredFirst.get('key'), body.text)
  assert.equal(restoredSecond.get('key'), privateBody.text)
  assert.equal(restoredSecond.get('only-first'), null)
  assert.deepEqual(restoredFirst.messages(room.id).map(x => x.text), [body.text])
  assert.deepEqual(restoredSecond.messages(room.id).map(x => x.text), [privateBody.text])
})

for (const fault of ['serialize', 'save']) {
  test('store + vault: failed ' + fault + ' locks writes, permits recovery reads and preserves prior ciphertext', async t => {
    const { open, store } = workspace(t)
    const v = open()
    const { id } = v.register(identity)
    const safe = await v.unlock(id, password, { create: true })
    let attempts = 0, captured
    const fail = () => { throw Error('fixture-internal-diagnostic') }
    const d = store({
      get bytes() { return safe.bytes },
      save(image) {
        captured = image
        if (++attempts === 2) fail()
        safe.save(image)
      },
      close: safe.close
    })
    const committed = d.atomic(() => {
      d.save(room)
      return d.add(room.id, body)
    })
    assert.ok(erased(captured))
    const mock = fault === 'serialize' ? t.mock.method(DatabaseSync.prototype, 'serialize', fail) : null
    try { assert.throws(() => d.atomic(() => d.add(room.id, privateBody)), storageFailure) }
    finally { mock?.mock.restore() }
    assert.equal(attempts, fault === 'save' ? 2 : 1)
    assert.ok(erased(captured))
    assert.equal(d.readOnly, true)
    assert.deepEqual(d.messages(room.id).map(x => x.text), [body.text, privateBody.text])
    assert.throws(() => d.atomic(() => d.add(room.id, body)), storageFailure)
    deniedWrites(d)
    d.close()
    const recovered = store(await v.unlock(id, password))
    assert.equal(recovered.readOnly, false)
    assert.deepEqual(recovered.messages(room.id), [committed])
  })
}

function invalidImage(ddl) {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(ddl)
    return Buffer.from(db.serialize())
  } finally { db.close() }
}
test('store + vault: invalid images, unsupported schemas and embedded triggers are never silently reinitialized', async t => {
  const { open } = workspace(t)
  const v = open()
  const { id } = v.register(identity)
  const schema = 'PRAGMA user_version=1; CREATE TABLE options(k TEXT PRIMARY KEY,v TEXT NOT NULL);' +
    'CREATE TABLE rooms(id TEXT PRIMARY KEY,v TEXT NOT NULL);' +
    'CREATE TABLE history(n INTEGER PRIMARY KEY,id TEXT UNIQUE NOT NULL,room TEXT NOT NULL,v TEXT NOT NULL);'
  const invalid = [
    Buffer.alloc(0), Buffer.from('fixture-invalid-image'),
    invalidImage(schema + 'PRAGMA user_version=2'),
    invalidImage('PRAGMA user_version=1; CREATE TABLE rooms(id TEXT)'),
    invalidImage(schema.replace('room TEXT NOT NULL', 'missing TEXT NOT NULL')),
    invalidImage(schema + 'CREATE TRIGGER unexpected AFTER INSERT ON rooms BEGIN DELETE FROM history; END;')
  ]
  let writer = await v.unlock(id, password, { create: true })
  for (const bytes of invalid) {
    writer.save(bytes)
    writer.close()
    const lease = await v.unlock(id, password)
    const original = lease.bytes
    assert.throws(() => new Store(lease), storageFailure)
    assert.equal(lease.bytes, null)
    assert.ok(erased(original))
    writer = await v.unlock(id, password)
    assert.ok(writer.bytes.equals(bytes))
  }
  writer.close()
})
