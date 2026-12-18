import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync,
  readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Vault, VaultError, verifySidecar } from '../lib/vault.mjs'

// Only test-owned temporary files, synthetic identities and test processes.
const phrase = '模拟口令-0123456789'
const alice = { clientId: 'mock-alpha', subjectHash: 'a'.repeat(64) }
const bob = { clientId: 'mock-beta', subjectHash: 'b'.repeat(64) }
const otherId = '00000000-0000-4000-8000-000000000001'
const uuid4 = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/
const fails = code => err => {
  assert.ok(err instanceof VaultError)
  assert.equal(err.code, code)
  assert.match(err.message, /\p{Script=Han}/u)
  assert.doesNotMatch(err.message, /mock-|模拟口令|private-|sqlite|[\\/]|\bERR_/i)
  assert.equal(err.cause, undefined)
  return true
}
function fixture(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'private-vault-test-'))
  const root = join(home, 'store')
  const file = join(root, 'vault.sqlite')
  const openVaults = []
  t.after(() => {
    for (const vault of openVaults) vault.close()
    rmSync(home, { recursive: true, force: true })
  })
  function open() {
    const vault = new Vault(root)
    openVaults.push(vault)
    return vault
  }
  function inspect(fn) {
    const testDb = new DatabaseSync(file)
    try { return fn(testDb) }
    finally { testDb.close() }
  }
  const box = id => inspect(db => Buffer.from(db.prepare('SELECT box FROM spaces WHERE id=?').get(id).box))
  const replace = (id, data) => inspect(db => db.prepare('UPDATE spaces SET box=? WHERE id=?').run(data, id))
  return { home, root, file, open, inspect, box, replace }
}
const invoke = promisify(execFile)
async function child(root, source, ...args) {
  const url = new URL('../lib/vault.mjs', import.meta.url)
  const script = 'import { Vault, VaultError } from ' + JSON.stringify(url.href) +
    '; const [root, value] = process.argv.slice(1); const vault = new Vault(root);' + source
  const { stdout } = await invoke(process.execPath, ['--input-type=module', '-e', script, root, ...args],
    { env: {}, timeout: 30000, windowsHide: true })
  return stdout.trim()
}

test('vault: stable host, local-only summaries and idempotent registration across instances', t => {
  const { root, file, open } = fixture(t)
  const a = open()
  assert.deepEqual(a.list(), [])
  assert.equal(a.hostId.slice(0, 9), 'urn:uuid:')
  assert.match(a.hostId.slice(9), uuid4)
  const b = open()
  assert.equal(b.hostId, a.hostId)
  const first = a.register(alice)
  assert.match(first.id, uuid4)
  assert.match(first.label, /^工作区 01 · [\dA-F]{4}$/)
  assert.deepEqual(first, { ...alice, id: first.id, label: first.label, saved: false, welcomed: false })
  assert.deepEqual(b.register({ ...alice, subjectHash: alice.subjectHash.toUpperCase() }), first)
  const second = b.register(bob)
  assert.match(second.label, /^工作区 02 · [\dA-F]{4}$/)
  assert.notEqual(first.id, second.id)
  assert.throws(() => a.register({ ...bob, clientId: alice.clientId }), fails('identity'))
  b.welcome(first.id)
  b.welcome(first.id)
  assert.deepEqual(a.get(first.id), { ...first, welcomed: true })
  assert.deepEqual(a.list(), [
    { id: first.id, label: first.label, saved: false, welcomed: true },
    { id: second.id, label: second.label, saved: false, welcomed: false }
  ])
  const host = a.hostId
  a.close()
  b.close()
  const reopened = open()
  assert.equal(reopened.hostId, host)
  assert.equal(reopened.get(first.id).welcomed, true)
  assert.deepEqual(reopened.get(second.id), second)
  if (process.platform !== 'win32') {
    assert.equal(lstatSync(root).mode & 0o777, 0o700)
    assert.equal(lstatSync(file).mode & 0o777, 0o600)
  }
})

test('vault: malformed identities, extra login fields and paths never enter the catalog', async t => {
  const { open, file } = fixture(t)
  const v = open()
  let getterRan = false
  const getter = { ...alice, get clientId() { getterRan = true; return alice.clientId } }
  for (const input of [null, [], {}, getter, { ...alice, token: 'private-token' },
    { ...alice, email: 'example@example.invalid' }, { ...alice, subject: 'private-subject' },
    { ...alice, [Symbol()]: 1 }, { ...alice, clientId: '' }, { ...alice, clientId: 'bad client' },
    { ...alice, clientId: 'bad\u0000control' }, { ...alice, clientId: 'x'.repeat(513) },
    { ...alice, subjectHash: 'not-a-hash' }, { ...alice, subjectHash: 'z'.repeat(64) }]) {
    assert.throws(() => v.register(input), fails('invalid'))
  }
  assert.equal(getterRan, false)
  assert.deepEqual(v.list(), [])
  for (const id of ['../escape', '', {}, 1, null, '00000000-0000-0000-0000-000000000000']) {
    assert.throws(() => v.get(id), fails('invalid'))
    assert.throws(() => v.welcome(id), fails('invalid'))
    await assert.rejects(v.unlock(id, phrase, { create: true }), fails('invalid'))
  }
  assert.throws(() => v.get(otherId), fails('missing'))
  assert.doesNotMatch(readFileSync(file).toString(), /private-token|example@example|private-subject/)
})

test('vault: relative paths, public permissions, aliasing and linked sidecars fail closed',
  { skip: process.platform === 'win32' }, async t => {
    const { home, root, file, open } = fixture(t)
    assert.throws(() => new Vault('relative'), fails('location'))
    assert.throws(() => new Vault('/'), fails('location'))
    const target = join(home, 'target')
    mkdirSync(target, { mode: 0o700 })
    symlinkSync(target, root)
    assert.throws(open, fails('location'))
    assert.throws(() => new Vault(join(root, 'nested')), fails('location'))
    assert.deepEqual(readdirSync(target), [])
    unlinkSync(root)
    mkdirSync(root, { mode: 0o700 })
    chmodSync(root, 0o755)
    assert.throws(open, fails('location'))
    chmodSync(root, 0o700)
    const sentinel = join(target, 'sentinel')
    writeFileSync(sentinel, 'private-sentinel', { mode: 0o600 })
    for (const path of [file, file + '-journal', file + '-wal', file + '-shm']) {
      symlinkSync(sentinel, path)
      assert.throws(open, fails('location'))
      unlinkSync(path)
    }
    rmSync(file, { force: true })
    linkSync(sentinel, file)
    assert.throws(open, fails('location'))
    unlinkSync(file)
    const v = open()
    const { id } = v.register(alice)
    const lock = join(root, id + '.lock')
    symlinkSync(sentinel, lock)
    await assert.rejects(v.unlock(id, phrase, { create: true }), fails('location'))
    unlinkSync(lock)
    chmodSync(file, 0o644)
    assert.throws(() => v.list(), fails('location'))
    assert.throws(open, fails('location'))
    assert.equal(readFileSync(sentinel, 'utf8'), 'private-sentinel')
  })

test('vault: passphrase length counts Unicode characters and absent archives require opt-in', async t => {
  const { open } = fixture(t)
  const v = open()
  const { id } = v.register(alice)
  for (const password of [null, 12, '', '123456789', '😀'.repeat(9), 'x'.repeat(129), '0123456789\ud800']) {
    await assert.rejects(v.unlock(id, password, { create: true }), fails('passphrase'))
  }
  await assert.rejects(v.unlock(id, phrase, { create: 1 }), fails('invalid'))
  await assert.rejects(v.unlock(id, phrase), fails('empty'))
  for (const password of ['😀'.repeat(10), '😀'.repeat(128)]) {
    const session = await v.unlock(id, password, { create: true })
    assert.equal(session.bytes, null)
    session.close()
    assert.equal(v.get(id).saved, false)
  }
})

test('vault: persistent encrypted snapshots use fresh nonces and never disclose plaintext or the passphrase', async t => {
  const { root, open, box } = fixture(t)
  const v = open()
  const { id } = v.register(alice)
  const data = Buffer.from('private-snapshot-001-fixture')
  const original = Buffer.from(data)
  const session = await v.unlock(id, phrase, { create: true })
  assert.equal(session.bytes, null)
  assert.equal(v.get(id).saved, false)
  session.save(data)
  assert.equal(v.get(id).saved, true)
  const first = box(id)
  session.save(data)
  const second = box(id)
  assert.equal(first.subarray(0, 4).toString(), 'CRV1')
  assert.equal(second.length, data.length + 64)
  assert.notDeepEqual(first.subarray(36, 48), second.subarray(36, 48))
  assert.notDeepEqual(first.subarray(64), second.subarray(64))
  session.close()
  session.close()
  assert.deepEqual(data, original)
  assert.throws(() => session.save(data), fails('closed'))
  v.close()
  for (const name of readdirSync(root)) {
    const contents = readFileSync(join(root, name))
    assert.equal(contents.includes(data), false)
    assert.equal(contents.includes(phrase), false)
    if (process.platform !== 'win32') assert.equal(lstatSync(join(root, name)).mode & 0o077, 0)
  }
  const reopened = open()
  await assert.rejects(reopened.unlock(id, phrase + 'x', { create: true }), fails('unlock'))
  assert.deepEqual(box(id), second)
  const recovered = await reopened.unlock(id, phrase, { create: true })
  const retained = recovered.bytes
  assert.deepEqual(retained, original)
  reopened.close()
  assert.deepEqual(retained, Buffer.alloc(original.length))
  assert.equal(recovered.bytes, null)
  assert.throws(() => recovered.save(original), fails('closed'))
  assert.throws(() => reopened.get(id), fails('closed'))
  await assert.rejects(reopened.unlock(id, phrase), fails('closed'))
})

test('vault: competing leases are rejected, independent workspaces continue, close cancels a pending unlock', async t => {
  const { open } = fixture(t)
  const a = open(), b = open()
  const first = a.register(alice)
  const pending = a.unlock(first.id, phrase, { create: true })
  await assert.rejects(a.unlock(first.id, phrase, { create: true }), fails('busy'))
  await assert.rejects(b.unlock(first.id, phrase, { create: true }), fails('busy'))
  const second = b.register(bob)
  const one = await pending
  const two = await b.unlock(second.id, phrase, { create: true })
  b.welcome(first.id)
  one.save(Buffer.from('one'))
  two.save(Buffer.from('two'))
  assert.deepEqual(a.list(), b.list())
  assert.equal(a.get(first.id).welcomed, true)
  assert.equal(a.get(second.id).saved, true)
  one.close()
  const cancelled = a.unlock(first.id, phrase)
  a.close()
  await assert.rejects(cancelled, fails('closed'))
  const again = await b.unlock(first.id, phrase)
  assert.equal(again.bytes.toString(), 'one')
  again.close()
  two.close()
})

test('vault: OS releases another process’s workspace lease after abrupt exit, retaining committed snapshots', async t => {
  const { open, root } = fixture(t)
  const v = open()
  const { id } = v.register(alice)
  const session = await v.unlock(id, phrase, { create: true })
  session.save(Buffer.from('first'))
  const attempt = await child(root,
    'try { await vault.unlock(value, "mock-other-passphrase"); process.exitCode = 1 }' +
    'catch (e) { if (!(e instanceof VaultError)) throw e; console.log(e.code) }', id)
  assert.equal(attempt, 'busy')
  session.close()
  await child(root, 'const open = await vault.unlock(value, ' + JSON.stringify(phrase) + ');' +
    'if (open.bytes.toString() !== "first") process.exit(2);' +
    'open.save(Buffer.from("second")); process.exit(0)', id)
  const recovered = await v.unlock(id, phrase)
  assert.equal(recovered.bytes.toString(), 'second')
  recovered.close()
})

test('vault: parallel local processes registering workspaces cannot overwrite the catalog', async t => {
  const { root, open } = fixture(t)
  const runs = await Promise.all(['1', '2', '3'].map(suffix => child(root,
    'for (let i=0;i<6;i++) vault.register({clientId:"fixture-"+value+"-"+i, subjectHash:value.repeat(64)});' +
    'console.log(vault.hostId); vault.close()', suffix)))
  const v = open()
  assert.deepEqual(runs, [v.hostId, v.hostId, v.hostId])
  assert.equal(v.list().length, 18)
  assert.equal(new Set(v.list().map(x => x.id)).size, 18)
  assert.equal(new Set(v.list().map(x => v.get(x.id).clientId)).size, 18)
})

test('vault: replacement of a live lock or data directory never redirects existing writers',
  { skip: process.platform === 'win32' }, async t => {
    const { home, root, open } = fixture(t)
    const a = open(), b = open()
    const { id } = a.register(alice)
    const stale = await a.unlock(id, phrase, { create: true })
    stale.save(Buffer.from('committed'))
    renameSync(join(root, id + '.lock'), join(root, 'retired.lock'))
    const current = await b.unlock(id, phrase)
    assert.throws(() => stale.save(Buffer.from('forbidden')), fails('changed'))
    assert.equal(current.bytes.toString(), 'committed')
    current.save(Buffer.from('most recent'))
    stale.close()
    renameSync(root, join(home, 'previous'))
    const replacement = open()
    replacement.register(bob)
    assert.notEqual(a.hostId, replacement.hostId)
    assert.throws(() => current.save(Buffer.from('forbidden')), fails('changed'))
    assert.throws(() => a.list(), fails('changed'))
    assert.equal(replacement.list().length, 1)
    assert.equal(replacement.list()[0].saved, false)
    current.close()
  })

test('vault: truncated, altered and cross-workspace ciphertext never opens or falls back to creation', async t => {
  const { open, inspect, box, replace } = fixture(t)
  const v = open()
  const a = v.register(alice), b = v.register(bob)
  for (const profile of [a, b]) {
    const session = await v.unlock(profile.id, phrase, { create: true })
    session.save(Buffer.from('private-' + profile.clientId))
    session.close()
  }
  const original = box(a.id), other = box(b.id)
  assert.notDeepEqual(original.subarray(4, 36), other.subarray(4, 36))
  const damaged = [original.subarray(0, 30), other]
  for (const index of [0, 15, 39, 53, original.length - 1]) {
    const edited = Buffer.from(original)
    edited[index] ^= 0x40
    damaged.push(edited)
  }
  for (const data of damaged) {
    replace(a.id, data)
    await assert.rejects(v.unlock(a.id, phrase, { create: true }), fails('unlock'))
    assert.deepEqual(v.list().map(space => space.id), [a.id, b.id])
    assert.equal(v.get(b.id).saved, true)
    assert.deepEqual(box(a.id), data)
  }
  replace(a.id, original)
  for (const [field, altered, restored] of [['subjectHash', bob.subjectHash, alice.subjectHash],
    ['clientId', 'mock-altered', alice.clientId], ['revision', 2, 1]]) {
    const set = value => inspect(db => db.prepare('UPDATE spaces SET ' + field + '=? WHERE id=?').run(value, a.id))
    set(altered)
    await assert.rejects(v.unlock(a.id, phrase), fails('unlock'))
    set(restored)
  }
  v.close()
  const restoreHost = v.hostId
  const host = value => inspect(db => db.prepare('UPDATE host SET value=?').run(value))
  host('urn:uuid:' + otherId)
  const changed = open()
  await assert.rejects(changed.unlock(a.id, phrase), fails('unlock'))
  changed.close()
  host(restoreHost)
  const restored = await open().unlock(a.id, phrase)
  assert.equal(restored.bytes.toString(), 'private-' + alice.clientId)
  restored.close()
})

test('vault: a failed transaction and unexpected replacement do not overwrite the last saved version', async t => {
  const { open, box, replace, inspect } = fixture(t)
  const v = open()
  const { id } = v.register(alice)
  const session = await v.unlock(id, phrase, { create: true })
  session.save(Buffer.from('committed'))
  const original = box(id)
  inspect(db => db.exec("CREATE TRIGGER failure BEFORE UPDATE OF box ON spaces BEGIN SELECT RAISE(ABORT,'private-diagnostic'); END"))
  assert.throws(() => session.save(Buffer.from('uncommitted')), fails('storage'))
  assert.deepEqual(box(id), original)
  inspect(db => db.exec('DROP TRIGGER failure'))
  const changed = Buffer.from(original)
  changed[changed.length - 1] ^= 0x01
  replace(id, changed)
  assert.throws(() => session.save(Buffer.from('conflict')), fails('changed'))
  assert.deepEqual(box(id), changed)
  replace(id, original)
  session.save(Buffer.from('recovered'))
  session.close()
  const recovered = await v.unlock(id, phrase)
  assert.equal(recovered.bytes.toString(), 'recovered')
  recovered.close()
})

test('vault: exact 32 MiB limit, non-Buffer rejection and no corruption after an oversize request', async t => {
  const { open } = fixture(t)
  const v = open()
  const { id } = v.register(alice)
  const s = await v.unlock(id, phrase, { create: true })
  const large = Buffer.alloc(32 * 1024 * 1024 + 1, 0x57)
  const limit = large.subarray(0, -1)
  for (const bad of [null, 'private-text', new Uint8Array(1), large]) {
    assert.throws(() => s.save(bad), fails('size'))
  }
  assert.equal(v.get(id).saved, false)
  s.save(limit)
  assert.throws(() => s.save(large), fails('size'))
  s.close()
  const reopened = await v.unlock(id, phrase)
  assert.ok(reopened.bytes.equals(limit))
  reopened.close()
})

test('vault: a disappearing rollback journal is checked again, including any file that replaces it', () => {
  const removed = { isFile: () => true, nlink: 0n, uid: BigInt(process.getuid?.() || 0), mode: 0o100600n }
  const safe = { ...removed, nlink: 1n }
  const sequences = (...items) => () => items.shift()
  verifySidecar(sequences(removed, undefined))
  verifySidecar(sequences(removed, safe))
  assert.throws(() => verifySidecar(() => removed), fails('busy'))
  assert.throws(() => verifySidecar(sequences(removed, { ...safe, isFile: () => false })), fails('location'))
  assert.throws(() => verifySidecar(sequences(removed, { ...safe, nlink: 2n })), fails('location'))
  if (process.platform !== 'win32') {
    assert.throws(() => verifySidecar(sequences(removed, { ...safe, mode: 0o100644n })), fails('location'))
    assert.throws(() => verifySidecar(sequences(removed, { ...safe, uid: safe.uid + 1n })), fails('location'))
  }
})
