import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, readFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { harnessDigest, localHarness } from '../lib/harness.mjs';
import { ExternalProviders, ProviderError } from '../lib/providers.mjs';
import { archiveLimit, createManifest, dependencies, parseArchive, prepareArchive, seal } from '../adapters/prepare-harness.mjs';

const localModel = 'local-text:stable';
const turn = { source: 'harness', model: localModel, confirmed: true, instructions: '只输出正文', prompt: '核对文本' };
const rejected = code => e => e instanceof ProviderError && e.code === code &&
  !/fixture-only|secret|local\.dsh\.json/.test(e.stack);
function directory(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'room-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function settings(path, port = 11434) {
  return {
    ROOM_HARNESS_ENABLED: '1', ROOM_HARNESS_ARCHIVE: path, ROOM_HARNESS_SHA256: harnessDigest,
    ROOM_HARNESS_MODEL: localModel, ROOM_HARNESS_LOCAL_PORT: String(port)
  };
}
const archive = () => ({
  format: 'room.dsh-core/1', worker: 'throw Error()',
  files: Object.entries(dependencies).map(([name, version]) => [name, 'package.json', JSON.stringify({ name, version })])
});

test('local integration is opt-in and does not inspect existing profiles or contact a provider', async t => {
  const env = new Proxy({ ROOM_HARNESS_ENABLED: '0' }, {
    get(e, k) { assert.equal(k, 'ROOM_HARNESS_ENABLED'); return e[k]; },
    ownKeys() { assert.fail('no environment scan'); }
  });
  let calls = 0;
  const api = new ExternalProviders({ env, fetchImpl: () => { calls++; throw Error(); } });
  t.after(() => api.close());
  const info = api.list().find(v => v.id === 'harness');
  assert.equal(info.available, false);
  assert.equal(info.model, '');
  assert.ok(info.note);
  assert.throws(() => api.configure({ source: 'harness', key: 'fixture-only', model: localModel }), rejected('source'));
  await assert.rejects(api.ask(turn), rejected('source'));
  assert.equal(calls, 0);
});

test('independently pinned content is required even when the operator recomputes SHA-256', t => {
  const dir = directory(t);
  const path = join(dir, 'local.dsh.json');
  const data = JSON.stringify(archive());
  writeFileSync(path, data);
  const changedHash = createHash('sha256').update(data).digest('hex');
  const base = settings(path);
  for (const change of [
    {}, { ROOM_HARNESS_SHA256: changedHash }, { ROOM_HARNESS_ARCHIVE: 'local.dsh.json' },
    { ROOM_HARNESS_ARCHIVE: join(dir, 'standalone.mjs') }, { ROOM_HARNESS_LOCAL_PORT: '80' },
    { ROOM_HARNESS_LOCAL_PORT: '65536' }, { ROOM_HARNESS_LOCAL_PORT: '127.0.0.1:11434' },
    { ROOM_HARNESS_MODEL: 'model:cloud' }, { ROOM_HARNESS_MODEL: 'https://example.invalid' }
  ]) {
    const info = localHarness({ ...base, ...change });
    assert.equal(info.available, false);
    assert.equal(info.invoke, undefined);
    assert.ok(!JSON.stringify(info).includes(dir));
  }
});

test('offline manifest is exact, uses pinned public archives and never overwrites existing work', t => {
  const folder = join(directory(t), 'modules');
  createManifest(folder);
  const manifest = JSON.parse(readFileSync(join(folder, 'package.json')));
  const lock = JSON.parse(readFileSync(join(folder, 'package-lock.json')));
  assert.equal(manifest.private, true);
  assert.equal(manifest.scripts, undefined);
  assert.deepEqual(manifest.dependencies, dependencies);
  assert.deepEqual(lock.packages[''].dependencies, dependencies);
  assert.equal(Object.keys(lock.packages).length, 1 + Object.keys(dependencies).length);
  for (const [name, version] of Object.entries(dependencies)) {
    const module = lock.packages['node_modules/' + name];
    assert.equal(module.version, version);
    assert.ok(module.resolved.startsWith('https://registry.npmjs.org/' + name + '/-/'));
    assert.match(module.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/);
  }
  assert.throws(() => createManifest(folder));
});

test('archive preparation reads packages as data and will not seal alternative module code', t => {
  const folder = directory(t), modules = join(folder, 'node_modules');
  for (const [name, version] of Object.entries(dependencies)) {
    const path = join(modules, name);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'package.json'), JSON.stringify({ name, version }));
    writeFileSync(join(path, 'entry.mjs'), 'throw Error("must never run")');
    writeFileSync(join(path, 'notes.md'), 'private-text');
  }
  const bytes = prepareArchive(modules);
  assert.equal(parseArchive(bytes).length, Object.keys(dependencies).length * 2);
  assert.ok(!bytes.toString().includes('private-text'));
  assert.throws(() => seal(folder));
  assert.throws(() => readFileSync(join(folder, 'local.dsh.json')), { code: 'ENOENT' });
});

test('misplaced files, duplicate paths, omitted or mismatched dependencies are rejected', () => {
  const source = archive(), name = source.files[0][0];
  const check = files => assert.throws(() => parseArchive(Buffer.from(JSON.stringify({ ...source, files }))));
  check(source.files.slice(1));
  check([...source.files, source.files[0]]);
  check([[name, 'package.json', '{}'], ...source.files.slice(1)]);
  for (const path of ['../file.js', 'node_modules/file.js', 'entry.node', '/root.js', 'NUL.js']) {
    check([...source.files, [name, path, '']]);
  }
  assert.throws(() => parseArchive(Buffer.alloc(archiveLimit + 1)));
});

// Optional offline integration run after a maintainer has built the exact core.
// This command-line argument is never inferred from a real service or profile.
if (process.argv[2] === '--archive' && process.argv[3]) {
  const path = resolve(process.argv[3]);
  async function local(t, reply) {
    const calls = [];
    const server = createServer(async (req, res) => {
      const parts = [];
      for await (const part of req) parts.push(part);
      calls.push({ method: req.method, url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(parts)) });
      reply(res);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const copy = join(directory(t), 'local.dsh.json');
    copyFileSync(path, copy);
    const env = { ...settings(copy, server.address().port), ROOM_ENABLE_API: '1', ROOM_OPENAI_KEY: 'fixture-only-secret' };
    let cloud = 0;
    const api = new ExternalProviders({ env, fetchImpl: () => { cloud++; throw Error(); } });
    t.after(() => {
      api.close();
      server.closeAllConnections();
      server.close();
      assert.equal(cloud, 0);
    });
    const info = api.list().find(v => v.id === 'harness');
    assert.equal(info.available, true, info.note);
    for (const changes of [{ ROOM_HARNESS_MODEL: 'model:cloud' }, { ROOM_HARNESS_LOCAL_PORT: '65536' }]) {
      assert.equal(localHarness({ ...env, ...changes }).available, false);
    }
    // The bytes used for execution must be the bytes verified at setup.
    writeFileSync(copy, 'removed');
    return { api, calls };
  }
  const completed = (changes = {}) => JSON.stringify({
    model: localModel,
    choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '收到。', ...changes } }]
  });
  test('pinned Harness runs isolated with one host-owned text request and no credentials', async t => {
    const { api, calls } = await local(t, res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(completed());
    });
    await assert.rejects(api.ask({ ...turn, confirmed: false }), rejected('confirm'));
    await assert.rejects(api.ask({ ...turn, model: 'other' }), rejected('model'));
    assert.equal(calls.length, 0);
    const result = await api.ask(turn);
    assert.equal(result.text, '收到。');
    assert.equal(result.model, localModel);
    assert.ok(result.turnId);
    assert.equal(calls.length, 1);
    const [{ method, url, headers, body }] = calls;
    assert.equal(method, 'POST');
    assert.equal(url, '/v1/chat/completions');
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.deepEqual(body, { model: localModel, stream: false, max_tokens: 1024,
      messages: [{ role: 'system', content: turn.instructions }, { role: 'user', content: turn.prompt }] });
  });

  test('the local path rejects redirects, tool calls and oversized output, without retry', async t => {
    for (const [status, body] of [[307, ''], [200, completed({ tool_calls: [{}] })], [200, ' '.repeat(262145)]]) {
      const { api, calls } = await local(t, res => {
        res.writeHead(status, { 'content-type': 'application/json', location: '/unused' });
        res.end(body);
      });
      await assert.rejects(api.ask(turn), rejected('harness'));
      assert.equal(calls.length, 1);
    }
  });

  test('closing the owner cancels an in-flight local turn without publishing late text', async t => {
    const received = Promise.withResolvers();
    const { api, calls } = await local(t, () => received.resolve());
    const work = api.ask(turn);
    await Promise.race([received.promise, work.then(() => assert.fail('Premature completion'))]);
    api.close();
    await assert.rejects(work, rejected('cancelled'));
    assert.equal(calls.length, 1);
  });
}
