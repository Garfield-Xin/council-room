// Optional offline stress run. Only uses synthetic identities and temporary
// databases. The shipping application never starts this workload.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { Vault } from '../lib/vault.mjs'

const run = promisify(execFile)
const rounds = Number(process.argv[2] ?? 10)
assert.ok(Number.isInteger(rounds) && rounds >= 1 && rounds <= 200, 'Pass 1–200 rounds')
const width = 7, perChild = 14
const script = `import { Vault } from ${JSON.stringify(new URL('../lib/vault.mjs', import.meta.url).href)}
const [root, n] = process.argv.slice(1)
const vault = new Vault(root)
try {
  for (let i = 0; i < ${perChild}; i++) {
    vault.register({clientId:'fixture-' + n + '-' + i, subjectHash:n.repeat(64)})
  }
  console.log(vault.hostId)
} finally { vault.close() }`
const env = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}

for (let round = 0; round < rounds; round++) {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), 'room-concurrency-'))
  const folder = join(scratch, 'fresh')
  try {
    const workers = await Promise.allSettled(Array.from({length:width}, (_, n) =>
      run(process.execPath, ['--input-type=module', '-e', script, folder, String(n+1)],
        { env, timeout:30_000, windowsHide:true })))
    const vault = new Vault(folder)
    try {
      for (const result of workers) {
        assert.equal(result.status, 'fulfilled', 'Child process failed in round '+(round+1))
        assert.equal(result.value.stdout.trim(),vault.hostId)
      }
      const rows = vault.list()
      assert.equal(rows.length,width*perChild)
      assert.equal(new Set(rows.map(row=>row.id)).size,rows.length)
      assert.equal(new Set(rows.map(row=>vault.get(row.id).clientId)).size,rows.length)
    } finally { vault.close() }
  } finally { rmSync(scratch,{recursive:true,force:true}) }
}
console.log(JSON.stringify({node:process.version,rounds,workers:rounds*width,registrations:rounds*width*perChild}))
