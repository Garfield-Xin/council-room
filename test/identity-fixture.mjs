// Offline identity provider for tests. Never use this recorder with real tokens.
import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';

export const issuer = 'https://auth.openai.com';
export const resource = 'https://api.openai.com/v1';
export const fullScope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const encode = object => Buffer.from(JSON.stringify(object)).toString('base64url');
const paths = {
  [issuer + '/api/accounts/oauth/token']: 'token',
  [issuer + '/.well-known/jwks.json']: 'keys',
  [issuer + '/.well-known/openid-configuration']: 'discovery',
  [issuer + '/api/accounts/oauth/revoke']: 'revoke'
};
let pair;
export function identityFixture() {
  pair ??= generateKeyPairSync('rsa', { modulusLength: 2048 });
  const kid = randomUUID();
  const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid, use: 'sig', alg: 'RS256' };
  const codes = new Map(), refreshes = new Map(), requests = [];
  const clientId = 'oaiapp_' + randomUUID();
  let clock = Date.now();
  const now = () => clock;

  function jwt(claims, header = {}) {
    const msg = encode({ typ: 'JWT', alg: 'RS256', kid, ...header }) + '.' + encode(claims);
    return msg + '.' + sign('RSA-SHA256', Buffer.from(msg), pair.privateKey).toString('base64url');
  }

  function callback(url, options = {}) {
    const auth = new URL(url).searchParams;
    const code = randomUUID();
    const fresh = auth.get('client_id') === 'dynamic_agent_client';
    const id = options.clientId ?? (fresh ? clientId : auth.get('client_id'));
    const params = new URLSearchParams({ code, state: auth.get('state'), iss: issuer, scope: fullScope });
    if (fresh || options.clientId) params.set('client_id', id);
    codes.set(code, { auth, options, clientId: id });
    return params;
  }

  function respond({ kind, form }) {
    if (kind === 'discovery') return Response.json({ issuer, revocation_endpoint: issuer + '/api/accounts/oauth/revoke' });
    if (kind === 'keys') return Response.json({ keys: [jwk] });
    if (kind === 'revoke') {
      refreshes.delete(form.token);
      return new Response(null, { status: 200 });
    }
    const refresh = form.grant_type === 'refresh_token';
    const entry = refresh ? refreshes.get(form.refresh_token) : codes.get(form.code);
    if (!entry || entry.clientId !== form.client_id || form.resource !== resource) {
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    const { auth, options } = entry;
    if (!refresh) {
      const challenge = createHash('sha256').update(form.code_verifier).digest('base64url');
      if (challenge !== auth.get('code_challenge') || form.redirect_uri !== auth.get('redirect_uri')) {
        return Response.json({ error: 'invalid_grant' }, { status: 400 });
      }
      codes.delete(form.code);
    } else {
      refreshes.delete(form.refresh_token);
    }
    const issued = Math.floor(now() / 1000);
    const claims = {
      iss: issuer, aud: entry.clientId, sub: options.sub ?? 'offline-subject', iat: issued,
      nbf: issued, exp: issued + 3600, email: options.email ?? 'offline@example.invalid',
      ...(!refresh && { nonce: auth.get('nonce') }), ...options.claims, ...(refresh && options.refreshClaims)
    };
    const response = {
      token_type: 'Bearer', expires_in: 3600, scope: options.scope ?? fullScope,
      refresh_token: 'fake-r-' + randomUUID(), access_token: 'fake-a-' + randomUUID(),
      ...((!refresh || options.refreshClaims) && { id_token: jwt(claims, options.header) }),
      ...options.token, ...(refresh && options.refreshToken)
    };
    if (response.refresh_token) refreshes.set(response.refresh_token, entry);
    return Response.json(response);
  }

  async function fetchImpl(url, init) {
    if (!Object.hasOwn(paths, url)) throw new Error('Unrecognized offline endpoint');
    const record = { url, kind: paths[url], init, form: Object.fromEntries(new URLSearchParams(init.body)) };
    requests.push(record);
    return fixture.hook ? fixture.hook(record, () => respond(record)) : respond(record);
  }

  const fixture = {
    fetchImpl, now, callback, requests, clientId, jwt, jwk, hook: null,
    advance(ms) { clock += ms; }
  };
  return fixture;
}
