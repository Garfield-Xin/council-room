import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { inventory, review, runtime, scan, stage } from '../scripts/release.mjs';

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('staging copies only named runtime bytes, creates a fresh directory and will not overwrite it', t => {
  const dir = sandbox(t), output = join(dir, 'new runtime');
  const files = new Map(runtime.map(name => [name, Buffer.from('test bytes for ' + name)]));
  for (const name of ['README.md', 'SECURITY.md', 'docs/meeting.png', 'pack/build.py', 'test/stage.test.mjs',
    'scripts/check.mjs', 'adapters/harness-core.mjs']) files.set(name, Buffer.from('development only'));
  for (const name of ['START.html', 'LICENSE', 'LICENSE.lucide', 'THIRD_PARTY.md', 'lib/antigravity_agent.py',
    'web/assets/mark.svg', 'server.mjs', 'package.json']) assert.ok(runtime.includes(name));
  stage(files, output);
  const actual = readdirSync(output, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .map(e => join(e.parentPath, e.name).slice(output.length + 1).replaceAll('\\', '/')).sort();
  assert.deepEqual(actual, runtime);
  for (const name of runtime) assert.deepEqual(readFileSync(join(output, name)), files.get(name));
  writeFileSync(join(output, 'server.mjs'), 'keep');
  assert.throws(() => stage(files, output), /already exist/);
  assert.equal(readFileSync(join(output, 'server.mjs'), 'utf8'), 'keep');
  assert.throws(() => stage(files, join(import.meta.dirname, 'output')), /outside/);
  assert.throws(() => stage(new Map(), join(dir, 'missing')), /Incomplete/);
  assert.deepEqual(readdirSync(dir), ['new runtime']);
});

test('source audit refuses hidden, unlisted, linked and missing inputs before copying', t => {
  const dir = sandbox(t), repo = join(dir, 'src');
  mkdirSync(repo);
  mkdirSync(join(repo, 'lib'));
  assert.throws(() => inventory(repo), /Missing required/);
  for (const name of ['extra.mjs', '.env', 'cache.db', 'private.json', 'rogue.py']) {
    const path = join(repo, 'lib', name);
    writeFileSync(path, 'not for release');
    assert.throws(() => inventory(repo), /Unexpected/);
    rmSync(path);
  }
  const side = join(dir, 'input');
  writeFileSync(side, 'external');
  linkSync(side, join(repo, 'server.mjs'));
  assert.throws(() => inventory(repo), /Unexpected/);
  rmSync(join(repo, 'server.mjs'));
  symlinkSync(dir, join(repo, 'web'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => inventory(repo), /Symbolic link/);
});

test('review permits public URLs and explicit offline fixtures, redacting sensitive matches even in tests', () => {
  scan('START.html', 'https://developers.openai.com/ https://nodejs.org/ https://github.com/');
  scan('test/identity-fixture.mjs', 'offline@example.invalid');
  const forbidden = [
    randomUUID(), ['sk', 'placeholdercredential'].join('-'), ['Bearer', 'q'.repeat(30)].join(' '),
    ['fake', 'personal.example.org'].join('@'), ['', 'Users', 'private', 'notes'].join('/'),
    ['C:', 'Users', 'private', 'data'].join('\\'), ['ROOM_OPENAI_KEY', 'v'.repeat(25)].join('='),
    ['https:', '', 'unreviewed.example.org', 'data'].join('/'), ['-----BEGIN', 'PRIVATE KEY-----'].join(' ')
  ];
  for (const value of forbidden) {
    for (const name of ['web/app.mjs', 'test/oauth.test.mjs']) {
      assert.throws(() => scan(name, "'" + value + "'"),
        error => error.message.includes(name) && !error.message.includes(value));
    }
  }
});

test('invalid UTF-8, syntax errors, changed binary assets and mismatched release metadata fail closed', () => {
  for (const [name, input, reason] of [
    ['web/app.mjs', Buffer.from([255]), /UTF-8/],
    ['lib/store.mjs', Buffer.from('const bad = ;'), /Syntax/],
    ['web/assets/dawn.webp', Buffer.from('other'), /changed/],
    ['docs/meeting.png', Buffer.from('other'), /screenshot/],
    ['package.json', Buffer.from('{"version":"old"}'), /package/]
  ]) assert.throws(() => review(name, input), reason);
});

test('negative URL fixtures remain local to the test that rejects them', () => {
  const url = ['https:', '', 'chatgpt.com' + '@host.invalid', 'c', ''].join('/');
  scan('test/boundaries.test.mjs', url);
  for (const name of ['test/plan.test.mjs', 'START.html', 'lib/oauth.mjs'])
    assert.throws(() => scan(name, url), /address|URL/);
  assert.throws(() => scan('test/boundaries.test.mjs', url.replace('host', 'other')), /address|URL/);
});

test('runtime imports cannot pull developer code into either side of the application', () => {
  review('server.mjs', Buffer.from("import './lib/council.mjs'"));
  for (const source of ["import './not-in-release.mjs'", "import 'node:fs'", "import '../test/identity-fixture.mjs'"])
    assert.throws(() => review('web/view.mjs', Buffer.from(source)), /dependency/);
});
