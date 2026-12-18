import test from 'node:test';
import assert from 'node:assert/strict';
import { ExternalProviders, ProviderError } from '../lib/providers.mjs';

const keys = { deepseek: 'fixture-only-deepseek', openai: 'fixture-only-openai' };
const defaults = { deepseek: 'deepseek-flash', openai: 'gpt-6.3-astra' };
const env = () => ({ ROOM_ENABLE_API: '1', ROOM_DEEPSEEK_KEY: keys.deepseek, ROOM_OPENAI_KEY: keys.openai });
const turn = (source, changes) => ({
  source, model: defaults[source], instructions: '就事论事', prompt: '请整理意见。', confirmed: true, ...changes
});
const deep = () => ({
  id: 'received-deepseek', choices: [{ finish_reason: 'stop',
    message: { role: 'assistant', reasoning_content: 'internal', content: '文字一' } }]
});
const open = () => ({
  id: 'received-openai', status: 'completed', output: [
    { type: 'reasoning', summary: 'internal' },
    { type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text: '文字二' }] }
  ]
});
const denied = code => e => e instanceof ProviderError && e.code === code &&
  !e.cause && !/fixture-only|secret|example\.invalid|sensitive/i.test(e.message + JSON.stringify(e));

function fixture(t, configuration = env(), respond) {
  const calls = [];
  const api = new ExternalProviders({ env: configuration, fetchImpl: async (url, options) => {
    calls.push({ url, ...options });
    if (respond) return respond(url, options);
    return Response.json(url.includes('deepseek.com') ? deep() : open());
  } });
  t.after(() => api.close());
  return { api, calls };
}

test('discovery is passive, opt-in and never reads unrelated account settings', async t => {
  const reads = [];
  const disabled = new Proxy({ ...env(), ROOM_ENABLE_API: '0' }, {
    ownKeys() { assert.fail('must not enumerate environment variables'); },
    get(target, key) {
      reads.push(key);
      assert.ok(['ROOM_ENABLE_API', 'ROOM_HARNESS_ENABLED'].includes(key));
      return target[key];
    }
  });
  const { api, calls } = fixture(t, disabled);
  assert.deepEqual(api.list().map(m => [m.id, m.name, m.model, m.available]), [
    ['deepseek', 'DeepSeek API', defaults.deepseek, false],
    ['openai', 'OpenAI API', defaults.openai, false],
    ['harness', 'DeepSeek Harness', '', false]
  ]);
  assert.ok(api.list().every(row => row.note && !('key' in row)));
  assert.deepEqual(reads, ['ROOM_ENABLE_API']);
  for (const source of ['deepseek', 'openai', 'harness', 'unknown']) {
    await assert.rejects(api.ask(turn(source)), denied('source'));
  }
  assert.equal(calls.length, 0);
  const other = fixture(t, { ROOM_ENABLE_API: '1', OPENAI_API_KEY: keys.openai, DEEPSEEK_API_KEY: keys.deepseek });
  assert.ok(other.api.list().every(r => !r.available));
  const crossed = fixture(t, { ...env(), ROOM_DEEPSEEK_MODEL: keys.openai }).api.list();
  assert.equal(crossed[0].available, false);
  assert.equal(crossed[1].available, true);
  assert.ok(!JSON.stringify(crossed).includes(keys.openai));
});

test('only explicit per-service settings are snapshotted, no discovery probes or shared mutable rows', async t => {
  const input = { ...env(), ROOM_DEEPSEEK_MODEL: 'deepseek-v4-pro', ROOM_OPENAI_MODEL: 'invalid model' };
  const { api, calls } = fixture(t, input);
  input.ROOM_DEEPSEEK_KEY = 'someone-else';
  const rows = api.list();
  assert.equal(calls.length, 0);
  assert.equal(rows[0].available, true);
  assert.equal(rows[0].model, 'deepseek-v4-pro');
  assert.equal(rows[1].available, false);
  rows[0].model = 'mutated';
  assert.equal(api.list()[0].model, 'deepseek-v4-pro');
  await assert.rejects(api.ask(turn('deepseek')), denied('model'));
  await assert.rejects(api.ask(turn('openai')), denied('source'));
  await api.ask(turn('deepseek', { model: 'deepseek-v4-pro' }));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.authorization, 'Bearer ' + keys.deepseek);
  assert.ok(!JSON.stringify([api, api.list()]).includes('fixture-only'));
});

test('one confirmed request per service, independent keys, fixed HTTPS and role separation', async t => {
  const { api, calls } = fixture(t);
  const left = turn('deepseek'), right = turn('openai');
  const answer = await Promise.all([api.ask(left), api.ask(right)]);
  assert.deepEqual(answer, [
    { text: '文字一', model: left.model, turnId: 'received-deepseek' },
    { text: '文字二', model: right.model, turnId: 'received-openai' }
  ]);
  assert.deepEqual(calls.map(c => c.url), ['https://api.deepseek.com/chat/completions', 'https://api.openai.com/v1/responses']);
  for (const [i, source] of ['deepseek', 'openai'].entries()) {
    const call = calls[i];
    assert.equal(call.method, 'POST');
    assert.equal(call.redirect, 'error');
    assert.equal(call.cache, 'no-store');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.authorization, 'Bearer ' + keys[source]);
    assert.equal(call.headers['content-type'], 'application/json');
    assert.equal(call.headers.cookie, undefined);
    assert.ok(call.signal instanceof AbortSignal);
    assert.ok(!call.body.includes('fixture-only'));
  }
  assert.deepEqual(JSON.parse(calls[0].body), { model: left.model, stream: false, max_tokens: 8192, messages: [
    { role: 'system', content: left.instructions }, { role: 'user', content: left.prompt }
  ] });
  assert.deepEqual(JSON.parse(calls[1].body), { model: right.model, stream: false, store: false,
    max_output_tokens: 8192, instructions: right.instructions, input: [{ role: 'user', content: right.prompt }] });
});

test('manual configuration is per owner, memory only, atomic on error and cleared on close', async t => {
  const input = env();
  const { api, calls } = fixture(t, input);
  const fresh = fixture(t, {}).api;
  const model = 'manual-model', key = 'fixture-only-manual';
  const row = api.configure({ source: 'openai', key, model });
  assert.deepEqual(row, api.list()[1]);
  assert.equal(row.model, model);
  assert.ok(!JSON.stringify(row).includes(key));
  assert.deepEqual(input, env());
  assert.equal(fresh.list()[1].available, false);
  for (const bad of [
    { source: 'harness', model, key }, { source: 'unknown', model, key },
    { key: 'short', model }, { key: 'invalid\nheader', model }, { key, model: key },
    { key, model: keys.deepseek }, { key, model: 'https://example.invalid' }, { key, model: 'sk-not-a-model' }
  ]) assert.throws(() => api.configure({ source: 'openai', ...bad }), ProviderError);
  await assert.rejects(api.ask(turn('openai')), denied('model'));
  await api.ask(turn('openai', { model }));
  assert.equal(calls[0].headers.authorization, 'Bearer ' + key);
  assert.equal(calls.length, 1);
  api.close();
  api.close();
  assert.ok(api.list().every(item => !item.available));
  assert.ok(!JSON.stringify(api.list()).includes(model));
  await assert.rejects(api.ask(turn('deepseek')), denied('closed'));
  assert.throws(() => api.configure({ source: 'openai', key, model }), denied('closed'));
  assert.equal(fresh.configure({ source: 'deepseek', key }).model, defaults.deepseek);
});

test('no confirmation, unselected model, invalid input and a cancelled request do not get dispatched', async t => {
  const { api, calls } = fixture(t);
  for (const confirmed of [undefined, 1, 'true', false, null]) {
    await assert.rejects(api.ask(turn('openai', { confirmed })), denied('confirm'));
  }
  for (const model of [undefined, '', defaults.deepseek, 'other']) {
    await assert.rejects(api.ask(turn('openai', { model })), denied('model'));
  }
  for (const bad of [{ prompt: '' }, { prompt: 'x'.repeat(32001) }, { instructions: ' ' },
    { instructions: 'x'.repeat(3001) }, { audio: {} }, { prompt: keys.deepseek }, { signal: {} }]) {
    await assert.rejects(api.ask(turn('openai', bad)), denied('input'));
  }
  await assert.rejects(api.ask(turn('deepseek', { signal: AbortSignal.abort(Error('sensitive')) })), denied('cancelled'));
  assert.equal(calls.length, 0);
});

test('upstream errors never disclose remote details, follow redirects, retry or switch keys', async t => {
  const statuses = new Map([[301, 'rejected'], [400, 'rejected'], [401, 'key'], [402, 'balance'],
    [403, 'key'], [429, 'limit'], [502, 'network']]);
  for (const [status, code] of statuses) {
    const { api, calls } = fixture(t, env(), () => new Response('sensitive', {
      status, headers: { location: 'https://example.invalid' }
    }));
    await assert.rejects(api.ask(turn('deepseek')), denied(code));
    assert.equal(calls.length, 1);
  }
  const { api, calls } = fixture(t, env(), () => { throw Error('secret ' + keys.openai); });
  await assert.rejects(api.ask(turn('openai')), denied('network'));
  assert.equal(calls.length, 1);
});

test('only complete assistant text with a receipt can cross the adapter boundary', async t => {
  const one = deep().choices[0], message = open().output[1];
  for (const [source, values] of [
    ['deepseek', [
      { ...deep(), id: '' }, { ...deep(), error: {} }, { ...deep(), choices: [one, one] },
      { ...deep(), choices: [{ ...one, finish_reason: 'length' }] },
      { ...deep(), choices: [{ ...one, message: { role: 'assistant', content: 'x', tool_calls: [{}] } }] },
      { ...deep(), choices: [{ ...one, message: { role: 'assistant', content: keys.openai } }] }
    ]],
    ['openai', [
      { ...open(), status: 'incomplete' }, { ...open(), id: keys.openai },
      { ...open(), output: [message, { type: 'function_call' }] },
      { ...open(), output: [{ ...message, status: 'in_progress' }] },
      { ...open(), output: [{ ...message, role: 'user' }] },
      { ...open(), output: [{ ...message, content: [{ type: 'output_text', text: 'a'.repeat(48001) }] }] }
    ]]
  ]) {
    for (const value of values) {
      const { api } = fixture(t, env(), () => Response.json(value));
      await assert.rejects(api.ask(turn(source)), denied('invalid'));
    }
  }
});

test('unexpected MIME, malformed UTF-8, invalid JSON and excessive bytes fail closed', async t => {
  const headers = { 'content-type': 'application/json' };
  for (const response of [
    new Response(JSON.stringify(open())), new Response(Buffer.of(0xff), { headers }),
    new Response('{', { headers }), new Response(' '.repeat(2 * 1024 * 1024 + 1), { headers }),
    Response.json(open(), { headers: { 'content-length': String(3 * 1024 * 1024) } })
  ]) {
    const { api } = fixture(t, env(), () => response);
    await assert.rejects(api.ask(turn('openai')), denied('invalid'));
  }
});

test('caller, owner change, reconfiguration and timeout cancel an unfinished body', async t => {
  for (const action of ['stop', 'close', 'replace', 'timeout']) {
    const limit = new AbortController(), stop = new AbortController();
    const timer = t.mock.method(AbortSignal, 'timeout', ms => { assert.equal(ms, 120000); return limit.signal; });
    const reading = Promise.withResolvers();
    let cancelled = 0;
    const { api, calls } = fixture(t, env(), () => new Response(new ReadableStream({
      pull() { reading.resolve(); }, cancel() { cancelled++; }
    }), { headers: { 'content-type': 'application/json' } }));
    const work = api.ask(turn('openai', { signal: stop.signal }));
    await reading.promise;
    if (action === 'close') api.close();
    if (action === 'replace') api.configure({ source: 'openai', key: 'fixture-only-replacement' });
    if (action === 'stop') stop.abort(Error('sensitive'));
    if (action === 'timeout') limit.abort();
    await assert.rejects(work, denied(action === 'timeout' ? 'timeout' : 'cancelled'));
    assert.equal(calls.length, 1);
    assert.equal(cancelled, 1);
    timer.mock.restore();
  }
});

const clip = { mime: 'audio/webm', data: 'AQIDBA==', duration: 1.25 };

test('audio availability follows the configured OpenAI model only, including replacement and close', async t => {
  const { api, calls } = fixture(t, {});
  const audio = () => api.list().map(r => r.audio);
  assert.deepEqual(audio(), [false, false, false]);
  api.configure({ source: 'deepseek', key: keys.deepseek, model: defaults.openai });
  assert.equal(api.configure({ source: 'openai', key: keys.openai }).audio, true);
  assert.deepEqual(audio(), [false, true, false]);
  await assert.rejects(api.ask(turn('deepseek', { model: defaults.openai, audio: clip })), denied('audio'));
  const model = 'gpt-6.3-astra-other';
  api.configure({ source: 'openai', key: keys.openai, model });
  assert.deepEqual(audio(), [false, false, false]);
  await assert.rejects(api.ask(turn('openai', { model, audio: clip })), denied('audio'));
  await assert.rejects(api.ask(turn('openai', { audio: clip })), denied('model'));
  api.close();
  assert.deepEqual(audio(), [false, false, false]);
  assert.equal(calls.length, 0);
});

test('an approved recording goes inline in a single non-stored response, with optional text', async t => {
  const { api, calls } = fixture(t);
  for (const [i, mime] of ['audio/webm', 'audio/mp4', 'audio/ogg'].entries()) {
    const audio = { ...clip, mime };
    const prompt = ['结合原声分析。', '', undefined][i];
    const answer = await api.ask(turn('openai', { prompt, audio }));
    assert.equal(answer.text, '文字二');
    assert.equal(calls.length, i + 1);
    assert.equal(calls[i].url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(calls[i].body);
    const part = { type: 'input_audio', audio_url: 'data:' + mime + ';base64,' + audio.data };
    assert.deepEqual(body.input, [{ role: 'user', content: prompt ? [{ type: 'input_text', text: prompt }, part] : [part] }]);
    assert.equal(body.store, false);
    assert.equal(body.stream, false);
    assert.equal(body.model, defaults.openai);
    assert.equal(body.instructions, turn('openai').instructions);
  }
});

test('original audio requires confirmation and canonical data, matching MIME and a finite duration', async t => {
  const { api, calls } = fixture(t);
  await assert.rejects(api.ask(turn('openai', { audio: clip, confirmed: false })), denied('confirm'));
  await assert.rejects(api.ask(turn('openai', { audio: clip, signal: AbortSignal.abort() })), denied('cancelled'));
  await assert.rejects(api.ask(turn('deepseek', { audio: clip })), denied('audio'));
  for (const change of [
    ...['audio/mpeg', 'audio/mp4;codecs=aac', 'video/webm', 'text/plain', '', null].map(mime => ({ mime })),
    ...['', 'AQIDBA', 'AR==', 'A QD', '_w==', 'data:audio/webm;base64,AQIDBA==', null, {}].map(data => ({ data })),
    ...[0, -1, 120.001, NaN, Infinity, undefined, '10'].map(duration => ({ duration }))
  ]) {
    await assert.rejects(api.ask(turn('openai', { audio: { ...clip, ...change } })), denied('input'));
  }
  assert.equal(calls.length, 0);
});

test('the 4 MiB audio boundary is measured after decoding, even with identical encoded sizes', async t => {
  const { api, calls } = fixture(t);
  const max = 4 * 1024 * 1024;
  const data = Buffer.alloc(max).toString('base64');
  const tooLarge = Buffer.alloc(max + 1).toString('base64');
  assert.equal(tooLarge.length, data.length);
  await assert.rejects(api.ask(turn('openai', { audio: { ...clip, data: tooLarge } })), denied('input'));
  assert.equal(calls.length, 0);
  await api.ask(turn('openai', { audio: { ...clip, duration: 120, data } }));
  assert.equal(calls.length, 1);
  assert.ok(JSON.parse(calls[0].body).input[0].content[1].audio_url.endsWith(data));
});

test('a rejected recording is never reissued, transcribed or sent to a secondary route', async t => {
  const { api, calls } = fixture(t, env(), () => new Response(clip.data, { status: 400 }));
  await assert.rejects(api.ask(turn('openai', { audio: clip })), e =>
    denied('rejected')(e) && !e.stack.includes(clip.data));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses');
});

test('OpenAI API only accepts a final message without ambiguous progress', async t=>{
  const final={...open().output[1],phase:'final_answer'}
  const progress={...final,phase:'commentary',content:[{type:'output_text',text:'in progress'}]}
  const request=output=>fixture(t,env(),()=>Response.json({...open(),output})).api.ask(turn('openai'))
  assert.equal((await request([progress,final])).text,'文字二')
  for(const result of [[progress],[progress,open().output[1]],[final,final],[{...final,phase:'partial'}]]){
    await assert.rejects(request(result),denied('invalid'))
  }
})
