import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import { Agent, request } from 'node:http';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serve } from '../server.mjs';

const secret = () => randomBytes(32).toString('base64url');
const grant = /^[A-Za-z0-9_-]{43}$/;
const minute = 60_000;
const mark = '/assets/mark.svg';

// Only the process started by this test receives requests. Host and Origin are
// HTTP fields, never connection destinations. No redirects or system proxies.
async function fixture(t) {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'council-room-http-'));
  const agent = new Agent({ keepAlive: true, maxSockets: 4 });
  let clock = 1_900_000_000_000, upstream = 0, app;
  t.after(async () => {
    agent.destroy();
    try { await app?.close(); }
    finally { rmSync(root, { recursive: true, force: true }); }
    assert.equal(upstream, 0, 'This suite must never attempt a provider request');
  });
  app = await serve({
    root, now: () => clock,
    fetchImpl: async () => { upstream++; throw Error('Offline test'); }
  });
  const origin = new URL(app.origin);
  assert.equal(origin.protocol, 'http:');
  assert.equal(origin.hostname, '127.0.0.1');
  assert.ok(Number(origin.port) > 0);
  const entry = new URL(app.entry);
  assert.equal(entry.origin, app.origin);
  assert.equal(entry.pathname + entry.search, '/');
  assert.match(entry.hash, /^#open=[A-Za-z0-9_-]{43}$/);
  const proof = entry.hash.slice('#open='.length);
  function send(method, path, headers = {}, body, finish) {
    return new Promise((resolve, reject) => {
      const req = request({
        hostname: '127.0.0.1', port: Number(origin.port), agent, method, path, headers,
        signal: AbortSignal.timeout(5000)
      }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('error', reject);
        res.on('end', () => resolve({
          status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8')
        }));
      });
      req.on('error', reject);
      if (!finish) return req.end(body);
      req.write(body.subarray(0, 1));
      finish.then(() => req.end(body.subarray(1)));
    });
  }
  const get = (path, headers) => send('GET', path, headers);
  function post(action, tab, input = {}, extra = {}, finish) {
    const body = Buffer.isBuffer(input) ? input : Buffer.from(JSON.stringify(input));
    const headers = {
      origin: app.origin, 'sec-fetch-site': 'same-origin', 'x-council': '1',
      'content-type': 'application/json', 'content-length': String(body.length),
      ...(tab && { 'x-council-session': tab }), ...extra
    };
    for (const key of Object.keys(headers)) if (headers[key] == null) delete headers[key];
    return send('POST', '/api/' + action, headers, body, finish);
  }
  const claim = (key = proof, headers) => post('claim', null, { proof: key }, headers);
  async function open() {
    const { tab } = json(await claim());
    assert.match(tab, grant);
    assert.notEqual(tab, proof);
    return tab;
  }
  return { get, send, post, claim, proof, open, port: Number(origin.port), advance: ms => { clock += ms; } };
}

// Observe this listener through the public HTTP diagnostics channel. A check
// of the advertised URL alone would miss a server bound to every interface.
function observe(t, f, callback) {
  const incoming = channel('http.server.request.start');
  const listener = event => { if (event.socket.localPort === f.port) callback(event); };
  incoming.subscribe(listener);
  t.after(() => incoming.unsubscribe(listener));
}

function json(response, status = 200) {
  assert.equal(response.status, status);
  assert.match(response.headers['content-type'], /^application\/json\b/);
  return JSON.parse(response.body);
}

function checkHeaders({ headers }) {
  assert.match(headers['cache-control'], /\bno-store\b/);
  assert.equal(headers['referrer-policy'], 'no-referrer');
  assert.equal(headers['x-frame-options'], 'DENY');
  assert.equal(headers['x-content-type-options'], 'nosniff');
  assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
  assert.equal(headers['cross-origin-resource-policy'], 'same-origin');
  assert.equal(headers['access-control-allow-origin'], undefined);
  assert.equal(headers['set-cookie'], undefined);
  const csp = headers['content-security-policy'].split(/;\s*/);
  for (const rule of ["default-src 'none'", "base-uri 'none'", "frame-ancestors 'none'",
    "form-action 'none'", "script-src 'self'", "connect-src 'self'", "object-src 'none'"]) {
    assert.ok(csp.includes(rule), rule);
  }
  assert.match(headers['permissions-policy'], /camera=\(\)/);
  assert.match(headers['permissions-policy'], /microphone=\(self\)/);
  assert.match(headers['content-security-policy'], /media-src blob:/);
}

test('only public assets are served, with isolation headers also on errors and JSON', async t => {
  const f = await fixture(t), response = await f.get(mark);
  assert.equal(response.status, 200);
  assert.match(response.headers['content-type'], /^image\/svg\+xml\b/);
  assert.equal(response.body, readFileSync(new URL('../web' + mark, import.meta.url), 'utf8'));
  for (const [path, type] of [['/entry.mjs', 'text/javascript'], ['/style.css', 'text/css']]) {
    const asset = await f.get(path);
    assert.equal(asset.status, 200);
    assert.equal(asset.headers['content-type'].split(';')[0], type);
    assert.equal(asset.body, readFileSync(new URL('../web' + path, import.meta.url), 'utf8'));
    checkHeaders(asset);
  }
  const tab = await f.open();
  for (const path of ['/server.mjs', '/lib/desk.mjs', '/package.json', '/api/status',
    '/assets/', '/assets/mark.svg?version=1', '/START.html']) {
    const missing = await f.get(path);
    assert.deepEqual(json(missing, 404), {});
    checkHeaders(missing);
  }
  const denied = await f.post('status', null);
  json(denied, 401);
  const ping = await f.post('ping', tab);
  assert.deepEqual(json(ping), { version: null });
  for (const reply of [response, denied, ping]) {
    checkHeaders(reply);
    assert.ok(!JSON.stringify(reply).includes(f.proof));
    assert.ok(!JSON.stringify(reply).includes(tab));
  }
});

test('home and refresh return the same static document without consuming or exposing a grant', async t => {
  const f = await fixture(t);
  const expected = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  async function page(path) {
    const reply = await f.get(path);
    assert.equal(reply.status, 200);
    assert.match(reply.headers['content-type'], /^text\/html\b/);
    assert.equal(reply.body, expected);
    checkHeaders(reply);
    return reply;
  }
  const first = await page('/');
  assert.ok(!JSON.stringify(first).includes(f.proof));
  const tab = await f.open();
  const refresh = await page('/index.html');
  assert.ok(!JSON.stringify(refresh).includes(tab));
  assert.equal((await f.claim()).status, 401);
  assert.deepEqual(json(await f.post('ping', tab)), { version: null });
});

test('requests require the exact loopback host and port without forwarding headers', async t => {
  const f = await fixture(t);
  for (const headers of [
    { host: 'localhost' }, { host: '127.0.0.1' }, { host: '127.0.0.1:0' },
    { host: 'example.invalid' }, { forwarded: 'for=127.0.0.1' },
    { 'x-forwarded-host': '127.0.0.1' }, { 'x-forwarded-proto': 'https' },
    { 'x-forwarded-for': '127.0.0.1' }
  ]) {
    assert.deepEqual(json(await f.get(mark, headers), 403), {});
    assert.deepEqual(json(await f.claim(f.proof, headers), 403), {});
  }
  await f.open();
});

test('the browser must opt in with same-origin JSON, including on the first claim', async t => {
  const f = await fixture(t);
  for (const headers of [
    { origin: null }, { origin: 'null' }, { origin: 'http://127.0.0.1:0' },
    { origin: 'https://example.invalid' }, { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-site' }, { 'x-council': null }, { 'x-council': '0' },
    { 'content-type': 'text/plain' }, { 'content-type': null }, { 'content-encoding': 'gzip' },
    { 'transfer-encoding': 'chunked', 'content-length': null }
  ]) {
    assert.deepEqual(json(await f.claim(f.proof, headers), 403), {});
  }
  assert.equal((await f.send('OPTIONS', '/api/claim')).status, 403);
  assert.equal((await f.get('/api/claim')).status, 404);
  const { tab } = json(await f.claim(f.proof, { 'sec-fetch-site': null }));
  assert.match(tab, grant);
  assert.equal((await f.post('status', tab, {}, { origin: null })).status, 403);
  assert.equal((await f.post('not-an-action', tab)).status, 404);
});

test('a callback without a pending login drops the query and cannot open a tab', async t => {
  const f = await fixture(t);
  const redirect = await f.get('/auth/callback?code=unused-placeholder&state=unused-placeholder');
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.location, '/auth/failed');
  const page = await f.get(redirect.headers.location);
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html\b/);
  for (const response of [redirect, page]) {
    checkHeaders(response);
    assert.ok(!JSON.stringify(response).includes('unused-placeholder'));
  }
  assert.equal((await f.post('status', null)).status, 401);
  await f.open();
});

test('a launch grant belongs to one process, one claim and one owner, even in a race', async t => {
  const f = await fixture(t), other = await fixture(t);
  assert.notEqual(f.proof, other.proof);
  for (const invalid of [null, {}, '', 'x', other.proof]) {
    assert.equal((await f.claim(invalid)).status, 401);
  }
  assert.equal((await f.post('status', f.proof)).status, 401);
  const replies = await Promise.all([f.claim(), f.claim()]);
  assert.deepEqual(replies.map(r => r.status).sort(), [200, 401]);
  const { tab } = json(replies.find(r => r.status === 200));
  assert.match(tab, grant);
  assert.equal((await f.claim()).status, 401);
  assert.equal((await other.post('status', tab)).status, 401);
  assert.equal((await f.post('status', await other.open())).status, 401);
  assert.equal(json(await f.post('status', tab)).stage, 'choose');
  assert.equal((await f.post('state', tab)).status, 401);
});

test('a reload parks the old tab and rotates ownership with a single-use handoff', async t => {
  const f = await fixture(t);
  let tab = await f.open();
  for (const key of [tab, '', null, 'short']) {
    assert.equal((await f.post('park', tab, { key })).status, 401);
  }
  const initial = json(await f.post('status', tab));
  assert.equal(initial.stage, 'choose');
  for (let cycle = 0; cycle < 2; cycle++) {
    const key = secret();
    assert.deepEqual(json(await f.post('park', tab, { key })), { ok: true });
    assert.equal((await f.post('ping', tab)).status, 401);
    assert.equal((await f.claim()).status, 401);
    assert.equal((await f.claim(secret())).status, 401);
    assert.equal((await f.get('/')).status, 200);
    f.advance(14_999);
    const next = json(await f.claim(key)).tab;
    assert.match(next, grant);
    assert.notEqual(next, tab);
    assert.notEqual(next, key);
    assert.equal((await f.claim(key)).status, 401);
    assert.equal((await f.post('logout', tab)).status, 401);
    assert.deepEqual(json(await f.post('status', next)), initial);
    tab = next;
  }
});

test('logout invalidates the old tab before further reads, shutdown or handoffs', async t => {
  const f = await fixture(t), old = await f.open();
  const { tab, revoked } = json(await f.post('logout', old));
  assert.equal(revoked, true);
  assert.match(tab, grant);
  assert.notEqual(tab, old);
  for (const action of ['status', 'ping', 'park', 'logout', 'shutdown']) {
    assert.equal((await f.post(action, old, { key: secret() })).status, 401);
  }
  assert.equal((await f.claim()).status, 401);
  assert.equal(json(await f.post('status', tab)).stage, 'choose');
  assert.deepEqual(json(await f.post('shutdown', tab)), { revoked: true });
});

test('a handoff still uploading during logout cannot reclaim the new tab', async t => {
  const f = await fixture(t), tab = await f.open(), key = secret();
  const received = Promise.withResolvers(), finish = Promise.withResolvers();
  observe(t, f, ({ request }) => {
    if (request.url === '/api/park') received.resolve();
  });
  const pending = f.post('park', tab, { key }, {}, finish.promise);
  let next;
  try {
    await Promise.race([received.promise, pending.then(() => assert.fail('Incomplete body accepted'))]);
    next = json(await f.post('logout', tab)).tab;
  } finally {
    finish.resolve();
  }
  assert.equal((await pending).status, 401);
  assert.equal((await f.claim(key)).status, 401);
  assert.deepEqual(json(await f.post('ping', next)), { version: null });
});

test('the service binds only the IPv4 loopback and closes its listener on expiry', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t);
  let listener;
  observe(t, f, ({ server }) => { listener = server; });
  await f.get(mark);
  assert.deepEqual(listener.address(), { address: '127.0.0.1', family: 'IPv4', port: f.port });
  f.advance(120_000);
  t.mock.timers.tick(2000);
  assert.equal(listener.listening, false);
});

// The clock drives expiry. Suspend the periodic socket cleanup while testing
// the exact rejection boundary so an expired owner receives an HTTP response.
test('unclaimed launches expire at two minutes and parked tabs at fifteen seconds', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t), other = await fixture(t);
  f.advance(120_000);
  assert.equal((await f.claim()).status, 401);
  other.advance(119_999);
  const tab = await other.open(), key = secret();
  json(await other.post('park', tab, { key }));
  other.advance(15_000);
  assert.equal((await other.claim(key)).status, 401);
  assert.equal((await other.post('ping', tab)).status, 401);
});

test('polling cannot extend idle time, activity cannot exceed the absolute lifetime', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const idle = await fixture(t), owner = await idle.open();
  idle.advance(15 * minute - 1);
  json(await idle.post('ping', owner));
  json(await idle.post('status', owner));
  idle.advance(1);
  assert.equal((await idle.post('touch', owner)).status, 401);
  const active = await fixture(t), tab = await active.open();
  for (let i = 0; i < 11; i++) {
    active.advance(10 * minute);
    assert.deepEqual(json(await active.post('touch', tab)), { ok: true });
  }
  active.advance(10 * minute);
  assert.equal((await active.post('ping', tab)).status, 401);
});

test('input is bounded by UTF-8 bytes and only a valid JSON object is accepted', async t => {
  const f = await fixture(t), tab = await f.open();
  const prefix = Buffer.from(JSON.stringify({ note: '会议' }));
  const exact = Buffer.concat([prefix, Buffer.alloc(65_536 - prefix.length, 32)]);
  assert.deepEqual(json(await f.post('ping', tab, exact)), { version: null });
  const over = Buffer.concat([exact, Buffer.from(' ')]);
  assert.equal((await f.post('ping', tab, over)).status, 413);
  const badUtf8 = Buffer.concat([Buffer.from('{"text":"'), Buffer.of(0xff), Buffer.from('"}')]);
  for (const data of [null, [], 12, 'text', Buffer.from('{'), Buffer.from('}{'), badUtf8]) {
    const result = json(await f.post('ping', tab, data), 400);
    assert.equal(typeof result.error, 'string');
    assert.ok(!JSON.stringify(result).includes(tab));
  }
  assert.deepEqual(json(await f.post('ping', tab)), { version: null });
});

// An initial claim, status or ping already used one slot.
async function fillWindow(f, tab) {
  for (let i = 1; i < 160; i++) json(await f.post('ping', tab));
  assert.equal((await f.post('ping', tab)).status, 429);
}

test('a refresh at the rate limit can park, claim and read status within a bounded reserve', async t => {
  const f = await fixture(t), tab = await f.open(), key = secret();
  await fillWindow(f, tab);
  assert.deepEqual(json(await f.post('park', tab, { key })), { ok: true });
  assert.equal((await f.get('/')).status, 200);
  const next = json(await f.claim(key)).tab;
  assert.notEqual(next, tab);
  assert.equal(json(await f.post('status', next)).stage, 'choose');
  assert.equal((await f.post('ping', next)).status, 429);
  assert.equal((await f.post('touch', next)).status, 429);
  // State is within the reserve, but this tab has not signed into a workspace.
  assert.equal((await f.post('state', next)).status, 401);
  for (let used = 3; used < 12; used++) json(await f.post('status', next));
  assert.equal((await f.post('status', next)).status, 429);
  f.advance(10_000);
  assert.equal(json(await f.post('status', next)).stage, 'choose');
  await fillWindow(f, next);
  assert.equal(json(await f.post('status', next)).stage, 'choose');
});

test('the local request window resets, with logout and shutdown still available at the limit', async t => {
  const f = await fixture(t), tab = await f.open();
  await fillWindow(f, tab);
  const next = json(await f.post('logout', tab)).tab;
  f.advance(9_999);
  assert.equal((await f.post('ping', next)).status, 429);
  f.advance(1);
  assert.deepEqual(json(await f.post('ping', next)), { version: null });
  await fillWindow(f, next);
  assert.equal((await f.post('shutdown', next)).status, 200);
});
