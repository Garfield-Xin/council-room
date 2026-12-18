import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { beginLogin, OAuthError } from '../lib/oauth.mjs';
import { identityFixture, issuer, resource, fullScope } from './identity-fixture.mjs';

const hostId = 'urn:uuid:' + randomUUID();
const redirectUri = 'http://127.0.0.1:39417/auth/callback';
const digest = text => createHash('sha256').update(text).digest();
const subjectHash = digest(issuer + '\0offline-subject').toString('hex');
const args = f => ({ hostId, redirectUri, fetchImpl: f.fetchImpl, now: f.now });
const attempt = (f, options = {}) => beginLogin({ ...args(f), ...options });
function login(f, options, config) {
  const a = attempt(f, config);
  return a.complete(f.callback(a.url, options));
}
function denied(code) {
  return error => error instanceof OAuthError && error.code === code &&
    !error.cause && !/sensitive|fake-[ar]-|example.invalid|https?:\/\//.test(error.stack);
}
const status = (code, error) => Response.json({ error, error_description: 'sensitive' }, { status: code });
const requests = (f, kind) => f.requests.filter(req => req.kind === kind);
const changes = 3_570_000;

test('authorization uses the public dynamic client, exact host, fresh PKCE and no credential hints', async () => {
  const f = identityFixture(), a = attempt(f), b = attempt(f);
  const u = new URL(a.url), p = u.searchParams;
  assert.equal(f.requests.length, 0);
  assert.equal(u.origin + u.pathname, issuer + '/api/accounts/authorize');
  assert.equal(a.expiresAt - f.now(), 600_000);
  assert.deepEqual(Object.fromEntries(p), {
    client_id: 'dynamic_agent_client', ext_agent_host_id: hostId, redirect_uri: redirectUri,
    response_type: 'code', resource, scope: fullScope, agent_name_hint: 'Council Room',
    state: a.state, nonce: p.get('nonce'), code_challenge_method: 'S256', code_challenge: p.get('code_challenge')
  });
  for (const key of ['nonce', 'state', 'code_challenge']) {
    assert.match(p.get(key), /^[a-zA-Z0-9_-]{43}$/);
    assert.notEqual(p.get(key), new URL(b.url).searchParams.get(key));
  }
  const callback = f.callback(a.url);
  const grant = await a.complete(callback);
  const [exchange, keys] = f.requests;
  assert.equal(exchange.kind, 'token');
  assert.equal(keys.kind, 'keys');
  assert.equal(exchange.init.method, 'POST');
  assert.equal(keys.init.method, 'GET');
  assert.deepEqual(exchange.form, {
    grant_type: 'authorization_code', client_id: f.clientId, code: callback.get('code'),
    code_verifier: exchange.form.code_verifier, redirect_uri: redirectUri, resource
  });
  assert.equal(digest(exchange.form.code_verifier).toString('base64url'), p.get('code_challenge'));
  assert.ok(!a.url.includes(exchange.form.code_verifier));
  for (const { init } of f.requests) {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.cache, 'no-store');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.equal(init.headers.authorization, undefined);
    assert.ok(init.signal instanceof AbortSignal);
  }
  assert.equal(grant.subjectHash, subjectHash);
  assert.equal(grant.clientId, f.clientId);
  assert.equal(grant.email, 'offline@example.invalid');
  assert.equal(grant.planEnabled, true);
  assert.match(await grant.bearer(), /^fake-a-/);
  assert.ok(!JSON.stringify(grant).includes('fake-'));
  assert.ok(Object.isFrozen(grant));
  grant.clear();
  assert.equal(grant.planEnabled, false);
  await assert.rejects(grant.bearer(), denied('signed_out'));
});

test('only the intended canonical IPv4 callback and stable registration form are accepted', () => {
  const f = identityFixture();
  for (const target of [
    'http://localhost:1234/auth/callback', 'http://127.1:1234/auth/callback',
    'http://127.0.0.1.evil.test:1234/auth/callback', 'https://127.0.0.1:1234/auth/callback',
    'http://user@127.0.0.1:1234/auth/callback', 'http://127.0.0.1:65536/auth/callback',
    'http://127.0.0.1:0/auth/callback', 'http://127.0.0.1:1477/callback',
    redirectUri + '?state=a', redirectUri + '#x', redirectUri + '/..', redirectUri + '\n'
  ]) assert.throws(() => attempt(f, { redirectUri: target }), denied('invalid_config'));
  for (const config of [
    { hostId: 'user-name' }, { registration: {} },
    { registration: { clientId: 'dynamic_agent_client', subjectHash } },
    { registration: { clientId: f.clientId, subjectHash: 'invalid' } }
  ]) assert.throws(() => attempt(f, config), denied('invalid_config'));
  assert.equal(f.requests.length, 0);
});

test('wrong or duplicated state does not claim an attempt, matching state is single-use even in parallel', async () => {
  const f = identityFixture(), a = attempt(f);
  const correct = f.callback(a.url), bad = new URLSearchParams(correct);
  bad.set('state', 'wrong');
  await assert.rejects(a.complete(bad), denied('invalid_state'));
  bad.append('state', a.state);
  await assert.rejects(a.complete(bad), denied('invalid_state'));
  const first = a.complete(correct);
  await assert.rejects(a.complete(correct), denied('used'));
  assert.equal((await first).clientId, f.clientId);
  const expired = attempt(f);
  f.advance(600_000);
  await assert.rejects(expired.complete(f.callback(expired.url)), denied('expired'));
  assert.equal(requests(f, 'token').length, 1);
});

test('callback errors, ambiguities and injection are stopped before any exchange', async () => {
  const f = identityFixture();
  for (const mutate of [
    p => p.delete('client_id'), p => p.set('client_id', 'dynamic_agent_client'),
    p => p.delete('code'), p => p.set('code', ' '), p => p.set('iss', 'https://wrong.test'),
    p => p.set('access_token', 'sensitive'), p => p.set('id_token', 'sensitive'),
    p => p.set('code', 'a'.repeat(5000)), p => p.append('scope', 'other'),
    p => p.append('code', p.get('code')), p => p.append('client_id', f.clientId),
    p => p.append('error', 'sensitive')
  ]) {
    const a = attempt(f), params = f.callback(a.url);
    mutate(params);
    await assert.rejects(a.complete(params), denied('invalid_callback'));
  }
  const a = attempt(f), params = f.callback(a.url);
  params.set('error', 'access_denied');
  params.set('error_description', 'sensitive');
  await assert.rejects(a.complete(params), denied('access_denied'));
  await assert.rejects(a.complete(params), denied('used'));
  assert.equal(f.requests.length, 0);
});

test('returning account is bound to saved issuer, subject and client, independent of email or mutable input', async () => {
  const f = identityFixture();
  const registration = { clientId: f.clientId, subjectHash };
  const a = attempt(f, { registration, reconsent: true });
  const p = new URL(a.url).searchParams;
  assert.equal(p.get('client_id'), f.clientId);
  assert.equal(p.get('prompt'), 'consent');
  for (const field of ['agent_name_hint', 'force_reconsent', 'id_token_hint', 'login_hint']) assert.equal(p.has(field), false);
  assert.equal(new URL(attempt(f, { registration }).url).searchParams.has('prompt'), false);
  const c = f.callback(a.url, { email: 'changed@example.invalid' });
  assert.equal(c.has('client_id'), false);
  const config = { registration: { ...registration } };
  registration.subjectHash = '0'.repeat(64);
  registration.clientId = 'changed';
  assert.equal((await a.complete(c)).email, 'changed@example.invalid');
  const count = f.requests.length;
  await assert.rejects(login(f, { clientId: 'oaiapp_other' }, config), denied('account_mismatch'));
  assert.equal(f.requests.length, count);
  await assert.rejects(login(f, { sub: 'another-owner' }, config), denied('account_mismatch'));
  const unverified = await login(f, { claims: { email_verified: false } }, config);
  assert.equal(unverified.email, '');
  assert.equal(unverified.subjectHash, subjectHash);
});

test('ID token signature, issuer, audience, time, nonce, subject and optional access hash are all bound', async () => {
  const f = identityFixture(), now = Math.floor(f.now() / 1000);
  for (const claims of [
    { iss: 'https://wrong.test' }, { aud: 'wrong' }, { aud: [f.clientId, 'wrong'] }, { aud: [] },
    { azp: 'other' }, { sub: '' }, { sub: 'a\0b' }, { sub: 'a'.repeat(256) }, { sub: null },
    { iat: now + 6 }, { iat: now - 500 }, { iat: String(now) }, { iat: undefined },
    { exp: now }, { exp: undefined }, { exp: now + 0.5 }, { nbf: now + 6 }, { nbf: 'invalid' },
    { nonce: 'wrong' }, { nonce: undefined }, { at_hash: 'wrong' }
  ]) await assert.rejects(login(f, { claims }), denied('invalid_token'));
  const access_token = 'fake-a-positive';
  const claims = { aud: [f.clientId], azp: f.clientId, iat: now + 2, nbf: now + 2,
    at_hash: digest(access_token).subarray(0, 16).toString('base64url') };
  assert.equal(await (await login(f, { claims, token: { access_token } })).bearer(), access_token);
  for (const header of [
    { alg: 'none' }, { alg: 'HS256' }, { typ: 'at+jwt' }, { kid: undefined }, { kid: 'unknown' },
    { crit: ['b64'] }, { jwk: f.jwk }, { jku: 'https://wrong.test' }, { x5u: 'https://wrong.test' }
  ]) await assert.rejects(login(f, { header }), denied('invalid_token'));
  f.hook = async ({ kind }, reply) => {
    if (kind !== 'token') return reply();
    const response = await reply().json();
    const parts = response.id_token.split('.');
    parts[1] = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(parts[1], 'base64url')), sub: 'tampered' })).toString('base64url');
    return Response.json({ ...response, id_token: parts.join('.') });
  };
  await assert.rejects(login(f), denied('invalid_token'));
});

test('key selection requires one exact RSA signing key and no alternate verification route', async () => {
  const f = identityFixture();
  for (const keys of [[], [f.jwk, f.jwk], ...[
    { kty: 'oct' }, { use: 'enc' }, { alg: 'PS256' }, { d: 'sensitive' },
    { key_ops: ['sign'] }, { n: 'AA' }, { e: '%' }, { e: 'AQ' }
  ].map(changes => [{ ...f.jwk, ...changes }])]) {
    f.hook = ({ kind }, reply) => kind === 'keys' ? Response.json({ keys }) : reply();
    await assert.rejects(login(f), denied('invalid_token'));
  }
});

test('plan permission comes only from the exact granted token scope, never the callback or ID claims', async () => {
  const f = identityFixture();
  for (const scope of ['', 'openid profile', 'openid chatgpt.tokens.use.directly', undefined]) {
    const grant = await login(f, { claims: { scope: fullScope }, token: { scope } });
    assert.equal(grant.planEnabled, false);
    await assert.rejects(grant.bearer(), denied('plan_disabled'));
  }
  const noRenew = await login(f, { token: {
    scope: 'openid resource.invoke chatgpt.tokens.use.direct', refresh_token: undefined
  } });
  assert.match(await noRenew.bearer(), /^fake-a-/);
  f.advance(3_600_000);
  await assert.rejects(noRenew.bearer(), denied('invalid_grant'));
  for (const token of [
    { token_type: 'Basic' }, { access_token: 'sk-sensitive' }, { access_token: 'sensitive\n' },
    { expires_in: -1 }, { expires_in: '3600' },
    { refresh_token: '' }, { scope: null }, { scope: 'openid\tchatgpt.tokens.use.direct' },
    { id_token: 'a.b.c' }, { id_token: 'abc' }, { id_token: '.e30.' }, { earliest_refresh_at: 'invalid' }
  ]) await assert.rejects(login(f, { token }), denied('invalid_token'));
});

test('an unrequested refresh token does not silently override absence of offline_access', async () => {
  const f = identityFixture();
  const grant = await login(f, { scope: 'openid resource.invoke chatgpt.tokens.use.direct' });
  const token = await grant.bearer();
  f.advance(changes);
  assert.equal(await grant.bearer(), token);
  f.advance(31_000);
  await assert.rejects(grant.bearer(), denied('invalid_grant'));
  assert.equal(requests(f, 'token').length, 1);
});

test('redirects, bad JSON, HTTP errors and oversize streams fail without disclosing provider data', async () => {
  const f = identityFixture();
  for (const [code, respond] of [
    ['network', () => { throw new Error('sensitive'); }],
    ['invalid_grant', () => status(400, 'invalid_grant')],
    ['invalid_client', () => status(401, { code: 'invalid_client' })],
    ['unavailable', () => status(503, 'sensitive')],
    ['protocol', () => status(400, 'sensitive')],
    ['protocol', () => Response.redirect('https://wrong.test/')],
    ['protocol', () => new Response('sensitive')],
    ['protocol', () => new Response('x', { headers: { 'content-length': '999999' } })],
    ['protocol', () => new Response(new ReadableStream({ start(c) {
      c.enqueue(new Uint8Array(40_000)); c.enqueue(new Uint8Array(40_000)); c.close();
    } }))]
  ]) {
    f.hook = respond;
    await assert.rejects(login(f), denied(code));
  }
  assert.equal(requests(f, 'keys').length, 0);
  assert.equal(new OAuthError('sensitive').code, 'protocol');
});

test('request cancellation covers pending HTTP headers, bodies and non-cooperating transports', async t => {
  const f = identityFixture();
  const a = attempt(f);
  await assert.rejects(a.complete(f.callback(a.url), AbortSignal.abort('sensitive')), denied('aborted'));
  assert.equal(f.requests.length, 0);
  const controller = new AbortController(), b = attempt(f);
  f.hook = () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('{')); } }));
  const waiting = b.complete(f.callback(b.url), controller.signal);
  await new Promise(resolve => setImmediate(resolve));
  controller.abort(new Error('sensitive'));
  await assert.rejects(waiting, denied('aborted'));
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  f.hook = () => new Promise(() => {});
  const stalled = login(f);
  timeout.abort();
  await assert.rejects(stalled, denied('timeout'));
});

test('parallel renewal rotates once, honors earliest refresh, omits scope and isolates waiter cancellation', async () => {
  const f = identityFixture();
  const grant = await login(f, { token: { earliest_refresh_at: Math.floor(f.now() / 1000) + 3580 },
    refreshToken: { scope: undefined } });
  const original = await grant.bearer();
  f.advance(changes);
  assert.equal(await grant.bearer(), original);
  f.advance(15_000);
  const gate = Promise.withResolvers();
  f.hook = async (req, reply) => { await gate.promise; return reply(); };
  const controller = new AbortController();
  const leaving = grant.bearer(controller.signal);
  const others = Promise.all(Array.from({ length: 36 }, () => grant.bearer()));
  assert.equal(requests(f, 'token').length, 2);
  controller.abort();
  await assert.rejects(leaving, denied('aborted'));
  gate.resolve();
  const values = await others;
  assert.equal(new Set(values).size, 1);
  assert.notEqual(values[0], original);
  const { form } = requests(f, 'token')[1];
  assert.deepEqual(form, { grant_type: 'refresh_token', client_id: f.clientId, refresh_token: form.refresh_token, resource });
  f.advance(changes);
  assert.notEqual(await grant.bearer(), values[0]);
  assert.notEqual(requests(f, 'token')[2].form.refresh_token, form.refresh_token);
});

test('revoked permission, renewed identity or unusable refresh token never silently switch profiles', async () => {
  const f = identityFixture();
  for (const error of ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
    'refresh_token_invalidated', 'refresh_token_reused', 'invalid_client']) {
    f.hook = null;
    const grant = await login(f);
    f.advance(changes);
    f.hook = () => status(400, { code: error });
    await assert.rejects(grant.bearer(), denied(error === 'invalid_client' ? error : 'invalid_grant'));
    await assert.rejects(grant.bearer(), denied('signed_out'));
    assert.equal(grant.planEnabled, false);
  }
  f.hook = null;
  for (const [options, code] of [
    [{ refreshClaims: { sub: 'other' } }, 'account_mismatch'],
    [{ refreshClaims: { nonce: 'foreign' } }, 'invalid_token'],
    [{ refreshToken: { scope: fullScope + ' new-scope' } }, 'invalid_token'],
    [{ refreshToken: { refresh_token: undefined } }, 'invalid_token'],
    [{ refreshToken: { scope: 'openid offline_access' } }, 'plan_disabled']
  ]) {
    const grant = await login(f, options);
    f.advance(changes);
    await assert.rejects(grant.bearer(), denied(code));
    assert.equal(grant.planEnabled, false);
  }
});

test('transient outages retain credentials and a failed JWKS lookup never replays an already rotated token', async () => {
  const f = identityFixture(), grant = await login(f, { refreshClaims: {} });
  f.advance(changes);
  f.hook = () => status(503, 'sensitive');
  await assert.rejects(grant.bearer(), denied('unavailable'));
  assert.equal(grant.planEnabled, true);
  f.hook = ({ kind }, reply) => kind === 'keys' ? status(503, 'sensitive') : reply();
  await assert.rejects(grant.bearer(), denied('unavailable'));
  f.hook = null;
  assert.match(await grant.bearer(), /^fake-a-/);
  assert.equal(requests(f, 'token').length, 3);
  assert.equal(requests(f, 'keys').length, 3);
});

test('sign-out waits for rotation, disallows further use and revokes only the latest credential', async () => {
  const f = identityFixture(), grant = await login(f);
  f.advance(changes);
  const gate = Promise.withResolvers();
  let rotated;
  f.hook = async ({ kind }, reply) => {
    if (kind !== 'token') return reply();
    await gate.promise;
    const body = await reply().json();
    rotated = body.refresh_token;
    return Response.json(body);
  };
  const pending = grant.bearer();
  const signout = grant.revoke();
  const repeated = grant.revoke();
  assert.equal(grant.planEnabled, false);
  await assert.rejects(grant.bearer(), denied('signed_out'));
  gate.resolve();
  await assert.rejects(pending, denied('signed_out'));
  assert.deepEqual(await Promise.all([signout, repeated]), [true, true]);
  assert.equal(requests(f, 'revoke').length, 1);
  assert.deepEqual(requests(f, 'revoke')[0].form, {
    token: rotated, token_type_hint: 'refresh_token', client_id: f.clientId
  });
  await assert.rejects(grant.bearer(), denied('signed_out'));
});

test('clear aborts an in-flight refresh and a late response cannot reactivate the grant', async () => {
  const f = identityFixture(), grant = await login(f);
  f.advance(changes);
  const gate = Promise.withResolvers();
  f.hook = async (_, reply) => { await gate.promise; return reply(); };
  const pending = grant.bearer();
  grant.clear();
  assert.equal(requests(f, 'token').at(-1).init.signal.aborted, true);
  gate.resolve();
  await assert.rejects(pending, denied('signed_out'));
  await assert.rejects(grant.bearer(), denied('signed_out'));
  assert.equal(await grant.revoke(), false);
});

test('revocation retries network and server errors, with a finite bound even under extended outages', async () => {
  for (const eventual of [true, false]) {
    const f = identityFixture(), grant = await login(f);
    let tries = 0;
    f.hook = ({ kind }, reply) => {
      if (kind !== 'revoke') return reply();
      if (++tries === 1) throw new Error('sensitive');
      return eventual && tries === 3 ? reply() : status(502, 'sensitive');
    };
    assert.equal(await grant.revoke(), eventual);
    assert.equal(tries, 3);
    assert.equal(requests(f, 'discovery').length, 1);
    await assert.rejects(grant.bearer(), denied('signed_out'));
  }
});

test('discovery cannot change origin, path or issuer; only an empty HTTP 200 confirms remote sign-out', async () => {
  for (const [kind, respond] of [
    ['discovery', () => Response.json({ issuer, revocation_endpoint: 'https://wrong.test/' })],
    ['discovery', () => Response.json({ issuer, revocation_endpoint: issuer + '/wrong' })],
    ['discovery', () => Response.json({ issuer: 'https://wrong.test/', revocation_endpoint: issuer + '/api/accounts/oauth/revoke' })],
    ['revoke', () => new Response(null, { status: 204 })],
    ['revoke', () => status(400, 'sensitive')],
    ['revoke', () => status(429, 'sensitive')],
    ['revoke', () => Response.json({})]
  ]) {
    const f = identityFixture(), grant = await login(f);
    f.hook = (req, reply) => req.kind === kind ? respond() : reply();
    assert.equal(await grant.revoke(), false);
    assert.equal(requests(f, 'revoke').length, kind === 'revoke' ? 1 : 0);
    assert.equal(grant.planEnabled, false);
    await assert.rejects(grant.bearer(), denied('signed_out'));
  }
});

async function offlineDesk(t){
  const {Desk,randomSecret}=await import('../lib/desk.mjs')
  const fs=await import('node:fs')
  const {tmpdir}=await import('node:os')
  const {join}=await import('node:path')
  const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'desk-identity-')))
  const launch=randomSecret(),f=identityFixture()
  const desk=new Desk({root,launch,now:f.now,fetchImpl:f.fetchImpl})
  desk.origin='http://127.0.0.1:34567'
  t.after(async()=>{await desk.close();fs.rmSync(root,{recursive:true,force:true})})
  let {tab}=desk.claim(launch)
  const call=async(name,body={})=>{
    const value=await desk.dispatch(name,body,tab)
    if(value.tab)tab=value.tab
    return value
  }
  return {desk,f,call}
}

test('identity-only login can explicitly request consent when no renewable grant exists',async t=>{
  const {desk,f,call}=await offlineDesk(t)
  const {url}=await call('login')
  assert.ok(await desk.callback(f.callback(url,{token:{scope:'openid profile',refresh_token:undefined}})))
  assert.equal((await call('status')).account.enabled,false)
  await assert.rejects(call('catalog'))
  const out=await call('logout')
  assert.equal(out.noRenewal,true)
  assert.equal(out.revoked,false)
  assert.equal(requests(f,'revoke').length,0)
  f.advance(2000)
  const {list}=await call('status')
  const repeat=await call('login',{id:list[0].id,reconsent:true})
  const next=new URL(repeat.url).searchParams
  assert.equal(next.get('client_id'),f.clientId)
  assert.equal(next.get('prompt'),'consent')
  assert.ok(await desk.callback(f.callback(repeat.url)))
  assert.ok((await call('status')).account.enabled)
})

test('an expired first code offers a short-lived explicit retry with fresh PKCE and zero saved profiles',async t=>{
  const {desk,f,call}=await offlineDesk(t)
  const first=await call('login')
  f.hook=()=>status(400,'invalid_grant')
  assert.equal(await desk.callback(f.callback(first.url)),false)
  assert.equal((await call('status')).retry,true)
  assert.deepEqual((await call('status')).list,[])
  f.advance(2000)
  const second=await call('login',{retry:true,clientId:'not-accepted'})
  const initial=new URL(first.url).searchParams,next=new URL(second.url).searchParams
  assert.equal(next.get('client_id'),f.clientId)
  for(const field of ['state','nonce','code_challenge'])assert.notEqual(next.get(field),initial.get(field))
  f.hook=null
  assert.ok(await desk.callback(f.callback(second.url)))
  await call('logout')
  assert.equal((await call('status')).list.length,1)
  f.advance(2000)
  await assert.rejects(call('login',{retry:true}))
})

test('a failed initial registration leaves no reusable client ID after two minutes',async t=>{
  const {desk,f,call}=await offlineDesk(t)
  const {url}=await call('login')
  f.hook=()=>status(400,'invalid_grant')
  assert.equal(await desk.callback(f.callback(url)),false)
  f.advance(120001)
  assert.ok(!(await call('status')).retry)
  await assert.rejects(call('login',{retry:true}))
  assert.deepEqual((await call('status')).list,[])
  assert.equal(new URL((await call('login')).url).searchParams.get('client_id'),'dynamic_agent_client')
})
