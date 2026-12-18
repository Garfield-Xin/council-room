// Public, loopback-only Sign in with ChatGPT client. No client secret, API
// key, platform credential, filesystem, environment or browser token storage.
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
import { constants, createHash, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const ISSUER = 'https://auth.openai.com';
const DISCOVERY = ISSUER + '/.well-known/openid-configuration';
const JWKS = ISSUER + '/.well-known/jwks.json';
const AUTHORIZE = ISSUER + '/api/accounts/authorize';
const TOKEN = ISSUER + '/api/accounts/oauth/token';
const REVOKE = ISSUER + '/api/accounts/oauth/revoke';
const DYNAMIC = 'dynamic_agent_client';
const RESOURCE = 'https://api.openai.com/v1';
const DIRECT = 'chatgpt.tokens.use.direct';
const SCOPES = 'openid profile email offline_access resource.invoke ' + DIRECT;
const LOGIN_TTL = 10 * 60_000;

const messages = Object.freeze({
  invalid_config: '本机登录配置无效。',
  invalid_state: '登录请求不匹配，请从当前浏览器重新开始。',
  invalid_callback: '登录回调无效，请重新登录。',
  expired: '登录请求已过期，请重新登录。',
  used: '登录请求已使用，请重新登录。',
  access_denied: '未同意本次授权。',
  invalid_grant: '授权已失效，请重新登录。',
  invalid_client: '登录注册信息无效，请检查所选账户。',
  account_mismatch: '登录账户与所选注册不匹配，未切换账户。',
  invalid_token: '未能验证登录凭据，请重新登录。',
  plan_disabled: '尚未授权使用 ChatGPT 计划。',
  signed_out: '当前登录已结束，请重新登录。',
  unavailable: '登录服务暂时不可用，请稍后重试。',
  network: '无法连接登录服务，请检查网络后重试。',
  timeout: '登录服务响应超时，请稍后重试。',
  aborted: '登录操作已取消。',
  protocol: '登录服务响应异常，操作已停止。'
});

export class OAuthError extends Error {
  constructor(code) {
    if (typeof code !== 'string' || !Object.hasOwn(messages, code)) code = 'protocol';
    super(messages[code]);
    this.name = 'OAuthError';
    this.code = code;
  }
}

const fail = code => { throw new OAuthError(code); };
const check = (ok, code = 'invalid_token') => { if (!ok) fail(code); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = text => createHash('sha256').update(text).digest();
const random = () => randomBytes(32).toString('base64url');
const visible = (text, max) => typeof text === 'string' && text.length <= max && /^[\x21-\x7e]+$/.test(text);
const issued = id => visible(id, 255) && /^[a-zA-Z0-9._:~-]+$/.test(id) && id !== DYNAMIC && !/^sk-/i.test(id);
const equal = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// An individual waiter may leave a shared refresh without rolling it back.
function waitFor(promise, signal) {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => reject(new OAuthError('aborted'));
    signal.addEventListener('abort', abort, { once: true });
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
  });
}

async function readBody(response, limit, signal) {
  if (Number(response.headers.get('content-length')) > limit) {
    response.body?.cancel().catch(() => {});
    fail('protocol');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const cancel = () => { reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  const parts = [];
  let bytes = 0;
  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) { cancel(); fail('protocol'); }
      parts.push(value);
    }
    try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)); }
    catch { fail('protocol'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    reader.releaseLock();
  }
}

const terminalRefreshErrors = new Set([
  'invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired',
  'refresh_token_invalidated', 'refresh_token_reused'
]);

// No endpoint is ever supplied by a callback, a JWT, or an unrestricted
// discovery response. No provider error body or arbitrary exception escapes.
async function request(fetchImpl, endpoint, signal, form, timeout = 10_000) {
  check(!signal?.aborted, 'aborted');
  const deadline = AbortSignal.timeout(timeout);
  const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
  try {
    const options = {
      method: form ? 'POST' : 'GET', redirect: 'error', credentials: 'omit',
      cache: 'no-store', referrerPolicy: 'no-referrer', signal: stop,
      headers: { accept: 'application/json' }
    };
    if (form) {
      options.headers['content-type'] = 'application/x-www-form-urlencoded';
      options.body = new URLSearchParams(form).toString();
    }
    const response = await waitFor(fetchImpl(endpoint, options), stop);
    if (response.redirected || (response.url && response.url !== endpoint) ||
        response.status >= 300 && response.status < 400) {
      response.body?.cancel().catch(() => {});
      fail('protocol');
    }
    if (response.status >= 500 || response.status === 429) {
      response.body?.cancel().catch(() => {});
      if (response.status === 429 && (endpoint === DISCOVERY || endpoint === REVOKE)) fail('protocol');
      fail('unavailable');
    }
    const raw = await waitFor(readBody(response, endpoint === JWKS ? 128 * 1024 : 64 * 1024, stop), stop);
    if (endpoint === REVOKE) return response.status === 200 && raw.length === 0;
    let body;
    try { body = JSON.parse(raw); } catch { fail('protocol'); }
    check(object(body), 'protocol');
    if (response.status !== 200 || Object.hasOwn(body, 'error')) {
      const code = typeof body.error === 'string' ? body.error : body.error?.code;
      if (endpoint === TOKEN && terminalRefreshErrors.has(code)) fail('invalid_grant');
      if (endpoint === TOKEN && code === 'invalid_client') fail('invalid_client');
      fail('protocol');
    }
    return body;
  } catch (error) {
    if (signal?.aborted) fail('aborted');
    if (deadline.aborted) fail('timeout');
    if (error instanceof OAuthError) throw error;
    fail('network');
  }
}

async function revokeRemote(fetchImpl, clientId, token, signal) {
  let discovered = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (attempt) await sleep(150 * 2 ** (attempt - 1), undefined, { signal });
      if (!discovered) {
        const config = await request(fetchImpl, DISCOVERY, signal, null, 3_000);
        if (config.issuer !== ISSUER || config.revocation_endpoint !== REVOKE) return false;
        discovered = true;
      }
      return await request(fetchImpl, REVOKE, signal,
        { client_id: clientId, token_type_hint: 'refresh_token', token }, 3_000);
    } catch (error) {
      if (!['network', 'timeout', 'unavailable'].includes(error.code)) return false;
    }
  }
  return false;
}

function decode(str) {
  check(/^[a-zA-Z0-9_-]+$/.test(str));
  const buf = Buffer.from(str, 'base64url');
  check(buf.toString('base64url') === str);
  return buf;
}

function jwtObject(segment) {
  try {
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decode(segment)));
    check(object(value));
    return value;
  } catch { fail('invalid_token'); }
}

async function signingKey(fetchImpl, kid, signal) {
  const { keys } = await request(fetchImpl, JWKS, signal);
  check(Array.isArray(keys));
  const matching = keys.filter(key => object(key) && key.kid === kid);
  check(matching.length === 1);
  const jwk = matching[0];
  check(jwk.kty === 'RSA' && !Object.hasOwn(jwk, 'd') &&
    (jwk.use === undefined || jwk.use === 'sig') && (jwk.alg === undefined || jwk.alg === 'RS256') &&
    (jwk.key_ops === undefined || Array.isArray(jwk.key_ops) && jwk.key_ops.length === 1 && jwk.key_ops[0] === 'verify'));
  check(visible(jwk.n, 1400) && visible(jwk.e, 12) && decode(jwk.n).length >= 256 && decode(jwk.e).length <= 8);
  try {
    const key = createPublicKey({ format: 'jwk', key: { kty: 'RSA', n: jwk.n, e: jwk.e } });
    const { modulusLength: bits, publicExponent: exponent } = key.asymmetricKeyDetails;
    check(key.asymmetricKeyType === 'rsa' && bits >= 2048 && bits <= 8192 &&
      exponent >= 3n && exponent % 2n === 1n);
    return key;
  } catch { fail('invalid_token'); }
}

async function verifyIdentity(raw, context, signal, started, refresh = false) {
  const { nonce, clientId, fetchImpl, now, subjectHash } = context;
  check(visible(raw.id_token, 32_768));
  const parts = raw.id_token.split('.');
  check(parts.length === 3);
  const [head, payload, signature] = parts;
  const header = jwtObject(head);
  check(header.alg === 'RS256' && visible(header.kid, 255) &&
    (header.typ === undefined || header.typ === 'JWT') &&
    !['crit', 'jku', 'jwk', 'x5u', 'b64'].some(k => Object.hasOwn(header, k)));
  const sig = decode(signature);
  const key = await signingKey(fetchImpl, header.kid, signal);
  try {
    check(verify('RSA-SHA256', Buffer.from(head + '.' + payload),
      { key, padding: constants.RSA_PKCS1_PADDING }, sig));
  } catch { fail('invalid_token'); }
  const claims = jwtObject(payload);
  const seconds = Math.floor(now() / 1000);
  // There is one trusted audience. A JWT for an additional app is not ours.
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  check(claims.iss === ISSUER && aud.length === 1 && aud[0] === clientId &&
    (claims.azp === undefined || claims.azp === clientId) && visible(claims.sub, 255));
  check(Number.isSafeInteger(claims.exp) && claims.exp > seconds &&
    Number.isSafeInteger(claims.iat) && claims.iat > 0 && claims.iat <= seconds + 5 &&
    claims.iat >= Math.floor(started / 1000) - 60 &&
    (claims.nbf === undefined || Number.isSafeInteger(claims.nbf) && claims.nbf >= 0 && claims.nbf <= seconds + 5));
  check((refresh && claims.nonce === undefined) || equal(claims.nonce, nonce));
  if (claims.at_hash !== undefined) {
    check(equal(claims.at_hash, digest(raw.access_token).subarray(0, 16).toString('base64url')));
  }
  const hash = digest(ISSUER + '\0' + claims.sub).toString('hex');
  if (subjectHash && !equal(hash, subjectHash)) fail('account_mismatch');
  const email = claims.email_verified !== false && typeof claims.email === 'string' && claims.email.length <= 320 &&
    /^[^\s@"<>\x00-\x1f\x7f]+@[^\s@"<>\x00-\x1f\x7f]+$/.test(claims.email) ? claims.email : '';
  return { subjectHash: hash, email };
}

function tokenSet(raw, started, previous) {
  check(typeof raw.token_type === 'string' && /^bearer$/i.test(raw.token_type) &&
    visible(raw.access_token, 32_768) && !/^sk-/i.test(raw.access_token) && /^[a-zA-Z0-9._~+/-]+=*$/.test(raw.access_token) &&
    Number.isSafeInteger(raw.expires_in) && raw.expires_in > 0 && raw.expires_in <= 3600);
  let scopes = previous?.scopes ?? new Set();
  if (raw.scope !== undefined) {
    check(typeof raw.scope === 'string' && raw.scope.length <= 4096 &&
      (raw.scope === '' || /^[\x21\x23-\x5b\x5d-\x7e]+(?: [\x21\x23-\x5b\x5d-\x7e]+)*$/.test(raw.scope)));
    scopes = new Set(raw.scope.split(' ').filter(Boolean));
    if (previous) check([...scopes].every(scope => previous.scopes.has(scope)));
  }
  const refresh = raw.refresh_token;
  if (previous || scopes.has('offline_access') || refresh !== undefined) {
    check(visible(refresh, 32_768) && refresh !== previous?.refresh);
  }
  const life = raw.expires_in * 1000;
  const expires = started + life;
  let renew = expires - Math.min(60_000, Math.floor(life / 5));
  if (raw.earliest_refresh_at != null) {
    const value = raw.earliest_refresh_at;
    const earliest = typeof value === 'string' ? Date.parse(value) :
      Number.isSafeInteger(value) ? (value < 1e12 ? value * 1000 : value) : NaN;
    check(Number.isFinite(earliest));
    renew = Math.max(renew, earliest);
  }
  return { access: raw.access_token, refresh, scopes, expires, renew };
}

function makeGrant(context, initial, identity) {
  const { clientId, fetchImpl, now } = context;
  const { subjectHash, email } = identity;
  const lifecycle = new AbortController();
  let tokens = initial, closed = false, inflight, revoking, pending;
  // Keep the active generation in one slot. In particular a JWKS outage after
  // rotation must never cause a second submission of the spent refresh token.
  function clear() {
    closed = true;
    tokens = pending = null;
    lifecycle.abort();
  }

  async function renew() {
    const signal = lifecycle.signal;
    try {
      if (!pending) {
        const started = now();
        const raw = await request(fetchImpl, TOKEN, signal, {
          grant_type: 'refresh_token', client_id: clientId, refresh_token: tokens.refresh, resource: RESOURCE
        });
        check(!signal.aborted, 'signed_out');
        pending = { started, raw };
      }
      const { started, raw } = pending;
      const replacement = tokenSet(raw, started, tokens);
      if (raw.id_token !== undefined) {
        await verifyIdentity(raw, { ...context, subjectHash }, signal, started, true);
      }
      check(!signal.aborted, 'signed_out');
      check(replacement.expires > now());
      tokens = replacement;
      pending = null;
    } catch (error) {
      if (signal.aborted) fail('signed_out');
      if (['invalid_grant', 'invalid_client', 'invalid_token', 'account_mismatch'].includes(error.code)) clear();
      throw error;
    }
  }

  function usable() {
    check(!closed && tokens, 'signed_out');
    check(tokens.scopes.has(DIRECT), 'plan_disabled');
  }

  async function bearer(signal) {
    check(!signal?.aborted, 'aborted');
    usable();
    if (pending || inflight || tokens.refresh && tokens.scopes.has('offline_access') && now() >= tokens.renew) {
      inflight ??= renew().finally(() => { inflight = undefined; });
      await waitFor(inflight, signal);
    }
    check(!signal?.aborted, 'aborted');
    usable();
    if (now() >= tokens.expires) {
      if (tokens.refresh && tokens.scopes.has('offline_access')) fail('unavailable');
      clear();
      fail('invalid_grant');
    }
    return tokens.access;
  }

  function revoke() {
    if (revoking) return revoking;
    if (closed) return Promise.resolve(false);
    closed = true;
    revoking = (async () => {
      try {
        // A refresh already sent may rotate the credential while signing out.
        if (inflight) await inflight.catch(() => {});
        if (!tokens?.refresh || pending || lifecycle.signal.aborted) return false;
        return await revokeRemote(fetchImpl, clientId, tokens.refresh, lifecycle.signal);
      } finally { clear(); }
    })();
    return revoking;
  }

  return Object.freeze({
    clientId, subjectHash, email, get noRenewal() { return !closed && !tokens.refresh; },
    get planEnabled() { return !closed && tokens.scopes.has(DIRECT); },
    bearer, clear, revoke
  });
}

export function beginLogin({ hostId, redirectUri, registration = null, reconsent = false, retryClientId = null,
  fetchImpl = fetch, now = Date.now } = {}) {
  const target = typeof redirectUri === 'string' && /^http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/auth\/callback$/.exec(redirectUri);
  check(target && Number(target[1]) <= 65535 && typeof hostId === 'string' &&
    /^urn:uuid:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(hostId) &&
    typeof fetchImpl === 'function' && typeof now === 'function' && typeof reconsent === 'boolean', 'invalid_config');
  check(retryClientId === null || registration === null && !reconsent && issued(retryClientId), 'invalid_config');
  const selected = registration?.clientId ?? retryClientId;
  const subjectHash = registration?.subjectHash;
  check(registration === null || object(registration) && issued(selected) &&
    typeof subjectHash === 'string' && /^[0-9a-f]{64}$/.test(subjectHash), 'invalid_config');
  const started = now(), expiresAt = started + LOGIN_TTL;
  const state = random(), nonce = random();
  let verifier = random();
  const params = new URLSearchParams({
    client_id: selected ?? DYNAMIC, ext_agent_host_id: hostId, redirect_uri: redirectUri,
    response_type: 'code', scope: SCOPES, resource: RESOURCE, state, nonce,
    code_challenge_method: 'S256', code_challenge: digest(verifier).toString('base64url')
  });
  if (!selected) params.set('agent_name_hint', 'Council Room');
  if (selected && reconsent) params.set('prompt', 'consent');

  // The caller owns the HTTP listener, Host and browser-session binding.
  // Unrelated, invalid state cannot consume another tab's pending request.
  async function complete(callback, signal) {
    check(verifier !== null, 'used');
    check(now() < expiresAt, 'expired');
    check(callback instanceof URLSearchParams && callback.size <= 32, 'invalid_callback');
    check(callback.getAll('state').length === 1 && equal(callback.get('state'), state), 'invalid_state');
    const codeVerifier = verifier;
    verifier = null;
    check(!signal?.aborted, 'aborted');
    const keys = new Set(callback.keys());
    check(keys.size === callback.size && callback.toString().length <= 16_384 &&
      !['access_token', 'id_token', 'refresh_token', 'code_verifier'].some(key => keys.has(key)) &&
      (!keys.has('iss') || callback.get('iss') === ISSUER), 'invalid_callback');
    if (keys.has('error')) {
      if (callback.get('error') === 'access_denied') fail('access_denied');
      fail('invalid_callback');
    }
    const code = callback.get('code');
    const clientId = callback.get('client_id') ?? selected;
    check(issued(clientId) && visible(code, 4096), 'invalid_callback');
    check(!selected || clientId === selected, 'account_mismatch');
    const context = { clientId, subjectHash, nonce, fetchImpl, now };
    const exchanged = now();
    const raw = await request(fetchImpl, TOKEN, signal, {
      grant_type: 'authorization_code', client_id: clientId, code, code_verifier: codeVerifier,
      redirect_uri: redirectUri, resource: RESOURCE
    });
    const tokens = tokenSet(raw, exchanged);
    const identity = await verifyIdentity(raw, context, signal, started);
    check(!signal?.aborted, 'aborted');
    check(now() < expiresAt, 'expired');
    check(tokens.expires > now());
    return makeGrant(context, tokens, identity);
  }

  return Object.freeze({ url: AUTHORIZE + '?' + params, state, expiresAt, complete });
}
