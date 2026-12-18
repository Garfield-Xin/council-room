import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Plan, PlanError, completed } from '../lib/plan.mjs';
import { beginLogin, OAuthError } from '../lib/oauth.mjs';
import { identityFixture, resource } from './identity-fixture.mjs';

// Everything is in memory. No ambient login, model request or network socket.
const model = 'model-offline';
const redirectUri = 'http://127.0.0.1:43127/auth/callback';
const input = { model, instructions: '独立审阅。', prompt: '这段文字只发给受邀成员。' };
const catalog = () => Response.json({ models: [{ slug: model, visibility: 'list', display_name: '模型甲' }] });
const sse = event => 'data: ' + (typeof event === 'string' ? event : JSON.stringify(event)) + '\n\n';
const stream = data => new Response(data, { headers: { 'content-type': 'text/event-stream', 'x-request-id': 'req_123' } });
const message = text => ({
  type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }]
});
const finish = (changes = {}) => ({
  type: 'response.completed', response: {
    id: 'resp_1', status: 'completed', model, output: [message('完成。')], ...changes
  }
});
const response = () => stream(sse(finish()));
const failure = code => error => error instanceof PlanError && error.code === code &&
  !/sensitive|fake-a-|fake-r-|access_token/.test(error.stack + JSON.stringify(error.info));

function mock({ grant, list = catalog, reply = response } = {}) {
  const requests = [];
  const plan = new Plan(grant ?? { planEnabled: true, async bearer() { return 'fake-a-offline'; } },
    async (url, init) => {
      requests.push({ url, init });
      if (url === resource + '/models') return list(init);
      if (url === resource + '/responses') return reply(init);
      throw new Error('Unexpected endpoint');
    });
  return { plan, requests };
}

test('only the selected account catalog and one non-stored streaming inference request are sent', async () => {
  const { plan, requests } = mock();
  await assert.rejects(plan.ask(input), failure('input'));
  assert.equal(requests.length, 0);
  await plan.load();
  const result = await plan.ask({ ...input, context: 'sensitive', store: true, tools: ['shell'] });
  assert.deepEqual(result, { text: '完成。', turnId: 'resp_1', model });
  assert.deepEqual(requests.map(r => [r.url, r.init.method]), [
    ['https://api.openai.com/v1/models', 'GET'], ['https://api.openai.com/v1/responses', 'POST']
  ]);
  for (const { init } of requests) {
    assert.equal(init.headers.authorization, 'Bearer fake-a-offline');
    assert.equal(init.headers.cookie, undefined);
    assert.equal(init.headers['openai-organization'], undefined);
    assert.equal(init.redirect, 'error');
    assert.equal(init.cache, 'no-store');
    assert.ok(init.signal instanceof AbortSignal);
  }
  assert.equal(requests[0].init.body, undefined);
  assert.equal(requests[1].init.headers.accept, 'text/event-stream');
  assert.deepEqual(JSON.parse(requests[1].init.body), {
    model, instructions: input.instructions, stream: true, store: false,
    input: [{ role: 'user', content: input.prompt }]
  });
});

test('separate signed accounts cannot cross-use models, bearer tokens or a refreshed session', async () => {
  async function account(slug) {
    const f = identityFixture();
    const login = beginLogin({ hostId: 'urn:uuid:' + randomUUID(), redirectUri,
      now: f.now, fetchImpl: f.fetchImpl });
    const grant = await login.complete(f.callback(login.url, { sub: slug }));
    const { plan, requests } = mock({ grant,
      list: () => Response.json({ models: [{ slug, visibility: 'list' }] }),
      reply: () => stream(sse(finish({ model: slug }))) });
    await plan.load();
    return { plan, requests, f, grant };
  }
  const [a, b] = await Promise.all([account('one'), account('two')]);
  const bearerA = await a.grant.bearer(), bearerB = await b.grant.bearer();
  assert.notEqual(bearerA, bearerB);
  await assert.rejects(b.plan.ask({ ...input, model: 'one' }), failure('input'));
  a.f.advance(3_570_000);
  await Promise.all([a.plan.ask({ ...input, model: 'one' }), b.plan.ask({ ...input, model: 'two' })]);
  assert.equal(a.requests[1].init.headers.authorization, 'Bearer ' + await a.grant.bearer());
  assert.notEqual(a.requests[1].init.headers.authorization, 'Bearer ' + bearerA);
  assert.equal(b.requests[1].init.headers.authorization, 'Bearer ' + bearerB);
  a.plan.close();
  a.grant.clear();
  assert.deepEqual(a.plan.catalog, []);
  assert.deepEqual(b.plan.catalog, [{ id: 'two', name: 'two' }]);
});

test('catalog preserves list order, filters hidden, malformed and duplicated entries and is defensively copied', async () => {
  const models = [
    null, { slug: 'hidden', visibility: 'hide' }, { slug: 'missing' },
    { slug: 'sk-sensitive', visibility: 'list' }, { slug: 'bad slug', visibility: 'list' },
    { slug: 'second', visibility: 'list', display_name: '第二项' },
    { slug: 'first', visibility: 'list', display_name: '' },
    { slug: 'second', visibility: 'list', display_name: '重复' },
    ...Array.from({ length: 150 }, (_, i) => ({ slug: 'm-' + i, visibility: 'list' }))
  ];
  const { plan } = mock({ list: () => Response.json({ models }) });
  const rows = await plan.load();
  assert.equal(rows.length, 128);
  assert.deepEqual(rows.slice(0, 2), [{ id: 'second', name: '第二项' }, { id: 'first', name: 'first' }]);
  rows[0].id = 'other';
  plan.catalog.pop();
  assert.equal(plan.catalog[0].id, 'second');
  assert.equal(plan.catalog.length, 128);
  for (const data of [{ data: [] }, { models: [] }, { models: [{ slug: 'secret', visibility: 'hide' }] }]) {
    await assert.rejects(mock({ list: () => Response.json(data) }).plan.load(), failure('catalog'));
  }
});

test('no transport is used for disabled grants, API keys, invalid credentials or out-of-catalog inputs', async () => {
  for (const [planEnabled, value, code] of [
    [false, 'fake-a-offline', 'permission'], [true, 'sk-sensitive', 'session'],
    [true, 'token\nsensitive', 'session'], [true, '', 'session']
  ]) {
    const { plan, requests } = mock({ grant: { planEnabled, bearer: async () => value } });
    await assert.rejects(plan.load(), failure(code));
    assert.equal(requests.length, 0);
    assert.equal(plan.block, code);
  }
  const { plan, requests } = mock();
  await plan.load();
  for (const bad of [
    { model: 'unknown' }, { instructions: '' }, { instructions: 'x'.repeat(3001) },
    { prompt: {} }, { prompt: '  ' }, { prompt: 'x'.repeat(32_001) }
  ]) await assert.rejects(plan.ask({ ...input, ...bad }), failure('input'));
  assert.equal(requests.length, 1);
});

test('OAuth failures distinguish terminal sessions, missing permission and recoverable service errors', async () => {
  for (const [source, category, blocked] of [
    ['invalid_client', 'session', true], ['invalid_grant', 'session', true],
    ['signed_out', 'session', true], ['invalid_token', 'session', true],
    ['account_mismatch', 'session', true], ['plan_disabled', 'permission', true],
    ['unavailable', 'unavailable', false], ['timeout', 'timeout', false], ['network', 'network', false]
  ]) {
    let calls = 0;
    const grant = { planEnabled: true, async bearer() {
      if (++calls === 2) throw new OAuthError(source);
      return 'fake-a-offline';
    } };
    const { plan, requests } = mock({ grant });
    await plan.load();
    await assert.rejects(plan.ask(input), failure(category));
    assert.equal(requests.length, 1);
    assert.equal(plan.block, blocked ? category : '');
    if (blocked) {
      await assert.rejects(plan.ask(input), failure(category));
      assert.equal(calls, 2);
      assert.equal(requests.length, 1);
    } else {
      assert.equal((await plan.ask(input)).turnId, 'resp_1');
      assert.equal(calls, 3);
      assert.equal(requests.length, 2);
    }
  }
});

test('a signed offline grant losing plan scope at refresh cannot submit a new turn', async () => {
  const f = identityFixture();
  const login = beginLogin({ hostId: 'urn:uuid:' + randomUUID(), redirectUri, now: f.now, fetchImpl: f.fetchImpl });
  const grant = await login.complete(f.callback(login.url, { refreshToken: { scope: 'openid offline_access' } }));
  const { plan, requests } = mock({ grant });
  await plan.load();
  f.advance(3_570_000);
  await assert.rejects(plan.ask(input), failure('permission'));
  assert.equal(plan.block, 'permission');
  assert.equal(grant.planEnabled, false);
  assert.equal(requests.length, 1);
  assert.equal(f.requests.filter(req => req.kind === 'token').length, 2);
  assert.equal(await grant.revoke(), true);
});

test('SSE decoding handles every UTF-8 and CRLF byte split and preserves only final assistant text', async () => {
  const final = finish({ output: [
    { type: 'reasoning', summary: 'sensitive' }, message('第一条 🌐'),
    { ...message(''), content: [{ type: 'refusal', refusal: '第二条' }] }
  ] });
  const frames = [
    ': heartbeat\n\n', sse({ type: 'response.created', response: { id: 'resp_1' } }),
    sse({ type: 'response.output_text.delta', delta: 'unverified delta' }),
    'event: response.completed\ndata: ' + JSON.stringify(final).replace(',"response"', ',\ndata: "response"') + '\n\n'
  ].join('').replaceAll('\n', '\r\n');
  const bytes = Buffer.from(frames);
  const body = new ReadableStream({ start(c) {
    for (let i = 0; i < bytes.length; ++i) c.enqueue(bytes.subarray(i, i + 1));
    c.close();
  } });
  assert.deepEqual(await completed(stream(body)), { text: '第一条 🌐\n第二条', turnId: 'resp_1', model });
  for (const end of ['\n\n', '\r\n\r\n', '\r\r']) {
    assert.equal((await completed(stream(sse(finish()).replace('\n\n', end)))).text, '完成。');
  }
});

test('SIWC publishes only the completed final answer, never interim commentary, unlabelled drafts or reasoning', async () => {
  const interim = { ...message('sensitive [[赞同]]'), phase: 'commentary', id: 'msg_draft' };
  const final = { ...message('最后的判断。'), phase: 'final_answer', id: 'msg_final' };
  const output = [interim, { type: 'reasoning', summary: 'sensitive' }, message('sensitive'), final];
  const { plan, requests } = mock({ reply: () => stream(
    sse({ type: 'response.output_text.delta', item_id: interim.id, delta: 'sensitive' }) +
    sse({ type: 'response.output_item.done', item: interim }) + sse(finish({ output }))) });
  await plan.load();
  assert.deepEqual(await plan.ask(input), { text: '最后的判断。', turnId: 'resp_1', model });
  assert.equal(requests.length, 2);
  const refused = { ...final, content: [{ type: 'refusal', refusal: '无法处理。' }] };
  assert.equal((await completed(stream(sse(finish({ output: [interim, refused] }))))).text, '无法处理。');
  const legacy = { ...message('兼容回复'), phase: null };
  assert.equal((await completed(stream(sse(finish({ output: [legacy] }))))).text, '兼容回复');
});

test('SIWC rejects ambiguous phases and still validates ignored commentary for unsupported items', async () => {
  const interim = { ...message('sensitive'), phase: 'commentary' };
  const final = { ...message('完成。'), phase: 'final_answer' };
  for (const output of [
    [interim], [interim, message('sensitive')], [interim, { ...final, content: [] }],
    [final, final], [{ ...interim, phase: 'unknown' }, final], [{ ...interim, role: 'user' }, final],
    [{ ...interim, status: 'in_progress' }, final], [{ ...interim, content: [{ type: 'function_call' }] }, final],
    [interim, { type: 'web_search_call' }, final], [null, final]
  ]) await assert.rejects(completed(stream(sse(finish({ output })))), failure('stream'));
});

test('deltas, unfinished frames, mismatched identities, tools and malformed completion cannot publish a receipt', async () => {
  for (const body of [
    '', ': heartbeat\n\n', sse('[DONE]'), sse('{broken'),
    sse({ type: 'response.output_text.delta', delta: 'sensitive' }) + sse('[DONE]'),
    sse({ type: 'response.incomplete' }) + sse(finish()),
    sse({ type: 'response.created', response: { id: 'resp_other' } }) + sse(finish()),
    sse('[DONE]') + sse(finish()), sse(finish()).trimEnd(), sse(finish()).slice(0, -1),
    ...[
      { id: '' }, { status: 'failed' }, { error: { code: 'provider_error' } },
      { incomplete_details: { reason: 'max_tokens' } }, { output: [] },
      { output: [{ type: 'function_call' }] }, { output: [{ ...message('a'), role: 'user' }] },
      { output: [{ ...message('a'), status: 'in_progress' }] },
      { output: [{ ...message('a'), content: [{ type: 'audio' }] }] }, { output: [message(' ')] }
    ].map(changes => sse(finish(changes)))
  ]) await assert.rejects(completed(stream(body)), failure('stream'));
});

test('malformed encoding, oversize JSON, partial frames, streams and answers are bounded and never retried', async () => {
  const over = mock({ list: () => new Response('x'.repeat(3 * 1024 * 1024 + 1)) });
  await assert.rejects(over.plan.load(), PlanError);
  assert.equal(over.requests.length, 1);
  for (const body of [
    new Uint8Array([0xc3, 0x28]), new Uint8Array(6 * 1024 * 1024 + 1),
    'x'.repeat(2 * 1024 * 1024 + 1), sse(finish({ output: [message('a'.repeat(48_001))] })),
    sse({ type: 'response.output_text.delta', delta: 'a'.repeat(48_001) }) + sse(finish())
  ]) {
    const { plan, requests } = mock({ reply: () => stream(body) });
    await plan.load();
    await assert.rejects(plan.ask(input), PlanError);
    assert.equal(requests.length, 2);
  }
});

test('HTTP errors keep status, shape, safe fields and request ID while never returning raw provider text', async () => {
  for (const [status, code, category, blocked] of [
    [401, '', 'session', true], [403, '', 'permission', true], [503, '', 'unavailable', false],
    [403, 'subscription_sharing_user_not_eligible', 'eligibility', true],
    [429, 'subscription_sharing_usage_limit_exceeded', 'limit', true],
    [400, 'subscription_sharing_unsupported_capability', 'input', false]
  ]) {
    const error = code ? { error: { code, message: 'sensitive', param: 'model' } } : { detail: 'sensitive' };
    const { plan, requests } = mock({ reply: () => Response.json(error, { status, headers: { 'x-request-id': 'req_123' } }) });
    await plan.load();
    await assert.rejects(plan.ask(input), e => {
      assert.ok(failure(category)(e));
      assert.deepEqual(e.info, { status, shape: code ? 'error' : 'detail', code, param: code ? 'model' : '', request: 'req_123' });
      return true;
    });
    assert.equal(plan.block, blocked ? category : '');
    if (blocked) await assert.rejects(plan.ask(input), failure(category));
    assert.equal(requests.length, 2);
  }
  const unsafe = mock({ list: () => Response.json({ error: { code: 'sk-sensitive', param: 'sensitive?' } },
    { status: 403, headers: { 'x-request-id': 'sk-sensitive' } }) });
  await assert.rejects(unsafe.plan.load(), failure('permission'));
});

test('failed SSE responses preserve HTTP 200 and diagnostics and cannot be reversed by a later completed frame', async () => {
  for (const [code, category] of [
    ['subscription_sharing_usage_unavailable', 'unavailable'],
    ['subscription_sharing_user_unavailable', 'unavailable'],
    ['subscription_sharing_usage_limit_exceeded', 'limit'],
    ['subscription_sharing_invalid_user', 'session']
  ]) {
    const event = { type: 'response.failed', response: { id: 'resp_1', error: { code, message: 'sensitive' } } };
    const { plan, requests } = mock({ reply: () => stream(sse(event) + sse(finish())) });
    await plan.load();
    await assert.rejects(plan.ask(input), e => {
      assert.ok(failure(category)(e));
      assert.equal(e.info.status, 200);
      assert.equal(e.info.request, 'req_123');
      assert.equal(e.info.code, code);
      return true;
    });
    assert.equal(requests.length, 2);
  }
  await assert.rejects(completed(stream(sse({ type: 'error', code: 'provider_error', message: 'sensitive' }))), failure('rejected'));
});

test('a short or interrupted stream with partial words never produces a speech or triggers a second request', async () => {
  for (const kind of ['end', 'network', 'abort', 'close']) {
    let cancelled = false;
    const started = Promise.withResolvers(), controller = new AbortController();
    const { plan, requests } = mock({ reply: () => stream(new ReadableStream({
      start(c) {
        c.enqueue(Buffer.from(sse({ type: 'response.created', response: { id: 'resp_1' } }) +
          sse({ type: 'response.output_text.delta', delta: 'sensitive unfinished words' })));
      },
      pull(c) {
        if (kind === 'end') c.close();
        if (kind === 'network') c.error(new Error('sensitive'));
        started.resolve();
      },
      cancel() { cancelled = true; }
    })) });
    await plan.load();
    const pending = plan.ask({ ...input, signal: controller.signal });
    const result = assert.rejects(pending, kind === 'end' ? failure('stream') :
      kind === 'network' ? failure('network') : { name: 'AbortError' });
    await started.promise;
    if (kind === 'abort') controller.abort('sensitive');
    if (kind === 'close') plan.close();
    await result;
    if (kind === 'abort' || kind === 'close') assert.equal(cancelled, true);
    assert.equal(requests.length, 2);
  }
});

test('stalled stream is cancelled on deadline and pre-cancelled calls never reach the provider', async t => {
  const deadline = new AbortController();
  const started = Promise.withResolvers();
  const { plan, requests } = mock({ reply: () => stream(new ReadableStream({
    pull() { started.resolve(); }
  })) });
  await plan.load();
  await assert.rejects(plan.ask({ ...input, signal: AbortSignal.abort('sensitive') }), { name: 'AbortError' });
  assert.equal(requests.length, 1);
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 120_000);
    return deadline.signal;
  });
  const pending = plan.ask(input);
  await started.promise;
  await sleep(0);
  deadline.abort();
  await assert.rejects(pending, failure('timeout'));
  assert.equal(requests.length, 2);
  assert.equal(plan.block, '');
});

test('every byte split of a mixed SSE blank line is recognized without mistaking a single CRLF for two lines', async () => {
  const frame = sse(finish()).trimEnd();
  const lines = ['\n\n', '\n\r', '\n\r\n', '\r\r', '\r\r\n', '\r\n\n', '\r\n\r', '\r\n\r\n'];
  for (const ending of lines) {
    for (let i = 0; i <= ending.length; i++) {
      const body = new ReadableStream({ start(c) {
        c.enqueue(Buffer.from(frame + ending.slice(0, i)));
        c.enqueue(Buffer.from(ending.slice(i)));
        c.close();
      } });
      assert.equal((await completed(stream(body))).text, '完成。');
    }
  }
  for (const single of ['\r', '\n', '\r\n']) {
    await assert.rejects(completed(stream(frame + single)), failure('stream'));
  }
});

test('cancelling a hanging catalog or HTTP error body releases the reader and never publishes data', async () => {
  for (const status of [200, 403]) {
    let cancelled = false;
    const started = Promise.withResolvers(), controller = new AbortController();
    const { plan, requests } = mock({ list: () => new Response(new ReadableStream({
      start(c) { c.enqueue(Buffer.from('{"models":[')); },
      pull() { started.resolve(); },
      cancel() { cancelled = true; }
    }), { status }) });
    const pending = plan.load(controller.signal);
    await started.promise;
    controller.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    assert.equal(cancelled, true);
    assert.deepEqual(plan.catalog, []);
    assert.equal(plan.block, '');
    assert.equal(requests.length, 1);
  }
});
