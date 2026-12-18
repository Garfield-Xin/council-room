import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { request, Server } from 'node:http'
import { setImmediate as tick } from 'node:timers/promises'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import childProcess from 'node:child_process'
import { RoomCodex, CodexError, readCodexReply } from '../lib/codex.mjs'

// An in-process stdio peer exercises the actual ephemeral loopback gateway.
// No installed CLI, account, system credential or external network is used.
const base = { confirmed: true, source: 'codex', channel: 'hall|host', model: 'fixture-a',
  prompt: 'fixture-question', instructions: 'fixture-rules' }
const token = 'fixture-authorized-token'
const absent = 'fixture-must-never-leave'
const rejected = error => {
  assert.ok(error instanceof CodexError)
  assert.match(error.message, /\p{Script=Han}/u)
  assert.doesNotMatch(error.message, /fixture-|127\.0|https?:|secret|bearer|\/tmp/i)
  assert.equal(error.cause, undefined)
  return true
}
function configFrom(args) {
  const root = { plugins: {}, mcp_servers: {}, profiles: {}, marketplaces: {} }
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== '-c') continue
    const field = args[++i]
    const split = field.indexOf('=')
    const keys = field.slice(0, split).split('.')
    const key = keys.pop()
    let current = root
    for (const name of keys) current = current[name] ??= {}
    current[key] = JSON.parse(field.slice(split + 1))
  }
  return root
}
function upstream(model, n, edit = () => {}) {
  const item = { id: 'msg-' + n, type: 'message', role: 'assistant', phase: 'final_answer',
    status: 'completed', content: [{ type: 'output_text', text: 'fixture-answer-' + n }] }
  const last = { type: 'response.completed', response: {
    id: 'resp-' + n, model, status: 'completed', output: [item]
  } }
  const events = [last]
  edit(last.response, events)
  const body = events.map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('') + 'data: [DONE]\n\n'
  return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
}
function connect(peer, payload, changes = {}) {
  const url = new URL(peer.config.model_providers.openai_chatgpt_plan.base_url)
  assert.equal(url.hostname, '127.0.0.1')
  assert.equal(url.protocol, 'http:')
  assert.equal(url.pathname, '/v1')
  const headers = { authorization: 'Bearer ' + peer.options.env.ACCESS_TOKEN, originator: 'Council Room',
    'content-type': 'application/json', ...changes.headers }
  return new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: url.port, path: changes.path || '/v1/responses',
      method: changes.method || 'POST', headers, agent: false, signal: AbortSignal.timeout(4000) }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('error', reject)
      res.on('data', part => { text += part })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(payload))
  })
}

function fakeProcess(f, program, args, options) {
  const index = f.peers.length + 1
  const peer = Object.assign(new EventEmitter(), {
    program, args, options, config: configFrom(args), stdin: new PassThrough(), stdout: new PassThrough(),
    exitCode: null, signalCode: null, calls: [], turns: 0, history: [],
    id: '00000000-0000-7000-8000-' + String(index).padStart(12, '0'),
    kill(signal) {
      this.signalCode = signal
      queueMicrotask(() => this.emit('close', null, signal))
      return true
    }
  })
  f.peers.push(peer)
  peer.emitRPC = data => { if (!peer.signalCode) peer.stdout.write(JSON.stringify(data) + '\n') }
  async function rpc({ id, method, params }) {
    peer.calls.push({ method, params })
    const result = data => {
      f.editRPC?.(method, data)
      peer.emitRPC({ id, result: data })
    }
    if (method === 'initialize') return result({ codexHome: options.env.CODEX_HOME })
    if (method === 'initialized') return
    if (method === 'configRequirements/read') return result({ requirements: null })
    if (method === 'config/read') return result({ config: peer.config, layers: [
      { name: { type: 'sessionFlags' }, config: {} }, { name: { type: 'user' }, config: {} }
    ] })
    if (method === 'thread/start') {
      const { model, modelProvider, cwd } = params
      return result({ model, modelProvider, cwd, instructionSources: [], runtimeWorkspaceRoots: [],
        approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false },
        thread: { id: peer.id, ephemeral: true, environments: [], path: null, model, modelProvider, cwd } })
    }
    assert.equal(method, 'turn/start')
    assert.equal(params.threadId, peer.id)
    const turnId = 'turn-' + index + '-' + (++peer.turns)
    const msg = { type: 'message', role: 'user', content: [{ type: 'input_text', text: params.input[0].text }] }
    const body = { model: params.model, store: false, stream: true,
      client_metadata: { thread_id: peer.id, turn_id: turnId, installation: absent },
      tools: [{ type: 'function', name: 'forbidden' }], tool_choice: 'auto',
      input: [
        { type: 'additional_tools', role: 'developer', tools: [{ name: 'exec' }] },
        { type: 'message', role: 'developer', content: [{ type: 'input_text', text: absent }] },
        ...peer.history, msg
      ] }
    result({ turn: { id: turnId, status: 'inProgress' } })
    const event = (method, props) => peer.emitRPC({ method, params: { threadId: peer.id, ...props } })
    event('turn/started', { turn: { id: turnId, status: 'inProgress' } })
    if (f.beforeRequest) await f.beforeRequest(peer, body)
    if (peer.signalCode) return
    const response = await connect(peer, body)
    if (peer.signalCode) return
    assert.equal(response.status, 200)
    const frames = response.text.trim().split('\n\n').map(x => JSON.parse(x.slice(6)))
    const packet = frames.at(-1).response
    const output = packet.output[0]
    peer.history.push(msg, output)
    const item = { id: output.id, type: 'agentMessage', text: output.content[0].text, phase: output.phase }
    const done = { id: turnId, items: [item], status: 'completed' }
    f.beforeReply?.(item, done, peer)
    event('item/completed', { turnId, item })
    event('turn/completed', { turn: done })
  }
  peer.stdin.on('data', chunk => {
    rpc(JSON.parse(chunk.toString())).catch(error => {
      if (peer.signalCode && ['ECONNRESET', 'EPIPE', 'ECONNREFUSED'].includes(error.code)) return
      f.unexpected.push(error)
      peer.emit('error', error)
    })
  })
  return peer
}
function setup(t) {
  const folder = mkdtempSync(join(realpathSync(tmpdir()), 'council-test-native-'))
  const binary = join(folder, process.platform === 'win32' ? 'codex.exe' : 'codex')
  writeFileSync(binary, Buffer.from(process.platform === 'win32' ? '4d5a0000' : '7f454c46', 'hex'), { mode: 0o700 })
  const f = { peers: [], requests: [], unexpected: [], credentials: 0, token, binary }
  t.mock.method(childProcess, 'spawnSync', (program, args, opts) => {
    assert.equal(program, '/usr/bin/codesign')
    assert.equal(args.at(-1), binary)
    assert.deepEqual(opts.env, {})
    return { status: 0 }
  })
  t.mock.method(childProcess, 'spawn', (program, args, opts) => fakeProcess(f, program, args, opts))
  const grant = { planEnabled: true, async bearer(signal) {
    f.credentials++
    assert.ok(signal instanceof AbortSignal)
    return f.token
  } }
  const env = { ROOM_CODEX_CLI: binary, HOME: absent, CODEX_HOME: absent, CODEX_SQLITE_HOME: absent,
    OPENAI_API_KEY: absent, ACCESS_TOKEN: absent, HTTP_PROXY: absent, NODE_OPTIONS: absent, PATH: absent }
  const fetchImpl = async (url, options) => {
    const data = JSON.parse(options.body)
    f.requests.push({ url, options, data })
    if (f.onRequest) return f.onRequest(data, options)
    return upstream(data.model, f.requests.length, f.editResponse)
  }
  const codex = new RoomCodex({ grant, env, fetchImpl })
  t.after(async () => {
    try {
      await codex.close()
      if (f.unexpected.length) throw f.unexpected[0]
      for (const peer of f.peers) {
        assert.equal(peer.signalCode, 'SIGKILL')
        assert.equal(existsSync(dirname(peer.options.cwd)), false)
      }
    } finally { rmSync(folder, { recursive: true, force: true }) }
  })
  const ask = (changes = {}) => codex.ask({ ...base, ...changes })
  return Object.assign(f, { codex, ask, grant, env })
}

test('codex: a signed-in plan and explicit per-request approval are required before any secret or process access', async t => {
  const f = setup(t)
  assert.deepEqual(f.codex.list().map(x => [x.id, x.name, x.model, x.available]), [['codex', 'Codex', '', true]])
  for (const changes of [{ confirmed: false }, { confirmed: 'true' }, { source: 'gpt' }, { channel: '' },
    { model: 'bad model' }, { prompt: 'x'.repeat(32001) }, { signal: {} }, { signal: AbortSignal.abort() }]) {
    await assert.rejects(f.ask(changes), rejected)
  }
  f.grant.planEnabled = false
  await assert.rejects(f.ask(), rejected)
  assert.equal(f.credentials, 0)
  f.grant.planEnabled = true
  const unavailable = new RoomCodex({ grant: f.grant, env: { ROOM_CODEX_CLI: 'codex', PATH: dirname(f.binary) } })
  assert.equal(unavailable.list()[0].available, false)
  await assert.rejects(unavailable.ask(base), rejected)
  await unavailable.close()
  assert.equal(f.credentials, 0)
  f.token = 'sk-not-permitted'
  await assert.rejects(f.ask(), rejected)
  assert.equal(f.peers.length, 0)
  assert.equal(f.requests.length, 0)
})

test('codex: only approved text reaches the fixed SIWC endpoint and a channel reuses its temporary thread', async t => {
  const f = setup(t)
  const a = await f.ask()
  const b = await f.ask({ prompt: 'fixture-next', instructions: 'current-only' })
  assert.equal(a.threadId, b.threadId)
  assert.notEqual(a.turnId, b.turnId)
  assert.equal(b.text, 'fixture-answer-2')
  assert.equal(f.peers.length, 1)
  assert.equal(f.credentials, 2)
  const peer = f.peers[0]
  assert.deepEqual(peer.calls.map(x => x.method), ['initialize', 'initialized', 'configRequirements/read',
    'config/read', 'thread/start', 'turn/start', 'turn/start'])
  assert.equal(peer.calls[0].params.clientInfo.name, 'Council Room')
  const start = peer.calls.find(m => m.method === 'thread/start').params
  assert.equal(start.ephemeral, true)
  assert.equal(start.allowProviderModelFallback, false)
  assert.deepEqual(start.environments, [])
  assert.deepEqual(start.dynamicTools, [])
  assert.equal(peer.options.shell, false)
  assert.equal(peer.options.stdio[2], 'ignore')
  assert.equal(peer.config.sandbox_mode, 'read-only')
  assert.equal(peer.config.features.shell_tool, false)
  assert.equal(peer.config.features.apps, false)
  assert.equal(peer.config.features.hooks, false)
  assert.equal(peer.config.web_search, 'disabled')
  assert.equal(peer.config.model_providers.openai_chatgpt_plan.request_max_retries, 0)
  assert.notEqual(peer.options.env.ACCESS_TOKEN, token)
  assert.equal(JSON.stringify([peer.args, peer.options]).includes(token), false)
  assert.equal(JSON.stringify([peer.args, peer.options]).includes(absent), false)
  for (const { url, options, data } of f.requests) {
    assert.equal(url, 'https://api.openai.com/v1/responses')
    assert.equal(options.redirect, 'error')
    assert.equal(options.headers.authorization, 'Bearer ' + token)
    assert.equal(options.headers.originator, 'Council Room')
    assert.deepEqual(Object.keys(data).sort(), ['input', 'instructions', 'model', 'store', 'stream'])
    assert.equal(data.store, false)
    assert.equal(data.stream, true)
    assert.equal(JSON.stringify(data).includes(absent), false)
  }
  assert.equal(f.requests[1].data.instructions, 'current-only')
  assert.deepEqual(f.requests[1].data.input, [
    { role: 'user', content: base.prompt }, { role: 'assistant', phase: 'final_answer', content: a.text },
    { role: 'user', content: 'fixture-next' }
  ])
})

test('codex: private and shared channels are disjoint, switching credentials or models starts a clean thread', async t => {
  const f = setup(t)
  const one = await f.ask()
  const dm = await f.ask({ channel: 'dm:host|host', prompt: 'private-only' })
  const review = await f.ask({ channel: 'report|audit', prompt: 'review-only' })
  assert.equal(new Set([one.threadId, dm.threadId, review.threadId]).size, 3)
  assert.equal((await f.ask({ prompt: 'again' })).threadId, one.threadId)
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1).data), /private-only|review-only/)
  const switched = await f.ask({ model: 'fixture-b', prompt: 'new-model' })
  assert.notEqual(switched.threadId, one.threadId)
  assert.equal(f.requests.at(-1).data.input.length, 1)
  f.token = 'fixture-renewed-authorization'
  const renewed = await f.ask({ model: 'fixture-b', prompt: 'renewed' })
  assert.notEqual(renewed.threadId, switched.threadId)
  assert.equal(f.requests.at(-1).data.input.length, 1)
  assert.equal(f.requests.at(-1).options.headers.authorization, 'Bearer ' + f.token)
  assert.equal(new Set(f.peers.map(p => p.options.env.CODEX_HOME)).size, f.peers.length)
  assert.equal(new Set(f.peers.map(p => p.options.env.ACCESS_TOKEN)).size, f.peers.length)
})

test('codex: managed policies, mismatched paths, inherited configuration and sandbox downgrades stop before inference', async t => {
  const f = setup(t)
  for (const [target, patch] of [
    ['initialize', r => { r.codexHome = absent }],
    ['configRequirements/read', r => { r.requirements = {} }],
    ['config/read', r => r.layers.push({ name: { type: 'enterpriseManaged' }, config: {} })],
    ['config/read', r => r.layers.push({ name: { type: 'system' }, config: { profile: 'unexpected' } })],
    ['config/read', r => { r.config.features.shell_tool = true }],
    ['config/read', r => { r.config.mcp_servers.injected = {} }],
    ['config/read', r => { r.config.plugins.injected = {} }],
    ['config/read', r => { r.config.model_providers.openai_chatgpt_plan.base_url = 'https://other.invalid' }],
    ['config/read', r => { r.config.model_providers.openai_chatgpt_plan.requires_openai_auth = true }],
    ['thread/start', r => { r.thread.ephemeral = false }],
    ['thread/start', r => { r.thread.turns = [{}] }],
    ['thread/start', r => { r.thread.forkedFromId = 'other' }],
    ['thread/start', r => { r.thread.modelProvider = 'other' }],
    ['thread/start', r => { r.thread.model = 'other' }],
    ['thread/start', r => { r.instructionSources = [absent] }],
    ['thread/start', r => { r.thread.environments = [{}] }],
    ['thread/start', r => { r.sandbox.networkAccess = true }],
    ['thread/start', r => { r.sandbox.type = 'workspaceWrite' }]
  ]) {
    f.editRPC = (method, data) => { if (method === target) patch(data) }
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.peers.at(-1).calls.some(c => c.method === 'turn/start'), false)
  }
  assert.deepEqual(f.requests, [])
})

test('codex: the loopback endpoint rejects missing authorization, browser origins, host changes and unrelated routes', async t => {
  const f = setup(t)
  const statuses = []
  f.beforeRequest = async (peer, body) => {
    for (const patch of [
      { headers: { authorization: 'Bearer invalid' } },
      { headers: { host: 'other.invalid' } },
      { headers: { origin: 'https://other.invalid' } },
      { headers: { 'sec-fetch-site': 'cross-site' } },
      { headers: { originator: 'other' } },
      { path: '/v1/responses?debug=1' },
      { path: '/v1/models' }, { method: 'OPTIONS' }
    ]) statuses.push((await connect(peer, body, patch)).status)
  }
  assert.equal((await f.ask()).text, 'fixture-answer-1')
  assert.deepEqual(statuses, Array(8).fill(403))
  assert.equal(f.requests.length, 1)
})

test('codex: bound user input, model, identifiers, history and text-only content cannot be replaced by the child', async t => {
  const f = setup(t)
  for (const edit of [
    r => { r.model = 'other' },
    r => { r.store = true },
    r => { r.stream = false },
    r => { r.previous_response_id = 'other' },
    r => { r.client_metadata.thread_id = 'other' },
    r => { r.client_metadata.turn_id = 'other' },
    r => { r.input.at(-1).content[0].text = absent },
    r => { r.input.at(-1).content.push({ type: 'input_file', file_id: absent }) },
    r => { r.input.unshift({ type: 'message', role: 'system', content: [] }) },
    r => { r.input.push({ type: 'function_call_output', output: absent }) }
  ]) {
    f.beforeRequest = (p, body) => edit(body)
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.requests.length, 0)
  }
  f.beforeRequest = null
  await f.ask()
  f.beforeRequest = (peer, body) => { body.input.find(x => x.role === 'assistant').content[0].text = absent }
  await assert.rejects(f.ask({ prompt: 'next' }), rejected)
  assert.equal(f.requests.length, 1)
})

test('codex: approval requests, tool notifications and broken stdio cannot run commands or reach the provider', async t => {
  const f = setup(t)
  for (const action of [
    peer => peer.emitRPC({ id: 1, method: 'item/commandExecution/requestApproval', params: {} }),
    peer => peer.emitRPC({ id: 2, method: 'item/tool/call', params: {} }),
    peer => peer.emitRPC({ method: 'item/started', params: {
      threadId: peer.id, turnId: 'unexpected', item: { type: 'mcpToolCall' }
    } }),
    peer => peer.stdout.write('{malformed\n'),
    peer => peer.emit('error', Error(absent))
  ]) {
    f.beforeRequest = action
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.requests.length, 0)
  }
})

test('codex: duplicate loopback requests can consume at most one upstream request and cannot publish a false receipt', async t => {
  const f = setup(t)
  f.beforeRequest = async (peer, body) => {
    await Promise.allSettled([connect(peer, body), connect(peer, body)])
  }
  await assert.rejects(f.ask(), rejected)
  assert.ok(f.requests.length <= 1)
})

test('codex: in-memory phased response keeps the exact final item ID and discards all commentary', async () => {
  const signal = new AbortController().signal
  const response = upstream(base.model, 1, (r, events) => {
    const draft = { ...r.output[0], phase: 'commentary', id: 'msg-draft',
      content: [{ type: 'output_text', text: absent }] }
    events.unshift({ type: 'response.output_text.delta', item_id: draft.id, delta: absent },
      { type: 'response.output_item.done', item: draft })
    r.output.unshift(draft, { type: 'reasoning', summary: absent })
  })
  assert.deepEqual(await readCodexReply(response, base.model, signal), {
    text: 'fixture-answer-1', turnId: 'resp-1', model: base.model, itemId: 'msg-1'
  })
  const legacy = upstream(base.model, 2, r => { delete r.output[0].phase })
  assert.equal((await readCodexReply(legacy, base.model, signal)).itemId, 'msg-2')
})

test('codex: in-memory phased response cannot use a draft ID or hide tools in an ignored item', async () => {
  const signal = new AbortController().signal
  for (const edit of [
    (r, draft) => { r.output = [draft] },
    (r, draft) => { r.output.unshift(draft); delete r.output[1].id },
    (r, draft) => { r.output.unshift(draft); r.output[1].id = draft.id },
    (r, draft) => { r.output.unshift(draft); r.output[1].id = 'bad/id' },
    (r, draft) => { r.output.unshift(draft); r.output[1].phase = null },
    (r, draft) => { r.output.unshift(draft, { type: 'function_call' }) },
    (r, draft) => { r.output.unshift({ ...draft, content: [{ type: 'computer_call' }] }) },
    r => { r.output.push({ ...r.output[0], id: 'second' }) },
    r => { r.output.push({ ...r.output[0], id: 'second' }); r.output.forEach(x => { delete x.phase }) }
  ]) {
    const response = upstream(base.model, 1, r => edit(r, { ...r.output[0], id: 'msg-draft', phase: 'commentary' }))
    await assert.rejects(readCodexReply(response, base.model, signal), e =>
      rejected(e) && ['upstream', 'tools'].includes(e.code))
  }
  const broken = new Response('data: ' + absent + '\n\n', { headers: { 'content-type': 'text/event-stream' } })
  await assert.rejects(readCodexReply(broken, base.model, signal), rejected)
})

test('codex: tool attempts at any phase, missing receipts, malformed data and model changes never reach the child', async t => {
  const f = setup(t)
  const edits = [
    (response, events) => events.unshift({ type: 'response.function_call_arguments.delta', delta: absent }),
    (response, events) => events.unshift({ type: 'response.output_item.added', item: { type: 'function_call', name: 'exec' } }),
    response => response.output.push({ type: 'web_search_call' }),
    response => { response.output[0].role = 'user' },
    response => { response.output[0].id = '' },
    response => { response.output[0].phase = 'commentary' },
    response => { response.status = 'incomplete' },
    response => { response.model = 'different' },
    response => { response.id = '' }
  ]
  for (const edit of edits) {
    f.editResponse = edit
    const attempts = f.requests.length
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.requests.length, attempts + 1)
    assert.deepEqual(f.peers.at(-1).history, [])
  }
  for (const fail of [() => { throw Error(absent) },
    () => new Response(absent, { status: 502 }),
    () => new Response(absent, { status: 302, headers: { location: 'https://other.invalid' } }),
    () => new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })]) {
    f.onRequest = fail
    const attempts = f.requests.length
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.requests.length, attempts + 1)
  }
})

test('codex: split UTF-8, mixed SSE line endings and final markers produce one exact text receipt', async t => {
  const f = setup(t)
  const text = '中文测试 🐾\n保留换行'
  f.onRequest = data => {
    const response = { id: 'resp-mixed', model: data.model, status: 'completed',
      output: [{ id: 'item-mixed', role: 'assistant', type: 'message', content: [{ type: 'output_text', text }] }] }
    const raw = ': comment\r\n\r' +
      'data: {"type":"response.created","response":{"id":"resp-mixed"}}\n\r' +
      'event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"中文"}\r\r\n' +
      'data: {"type":"response.completed",\rdata: "response":' + JSON.stringify(response) + '}\n\r\n' +
      'data: [DONE]\r\n\n'
    const body = new ReadableStream({ start(controller) {
      for (const byte of Buffer.from(raw)) controller.enqueue(Uint8Array.of(byte))
      controller.close()
    } })
    return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } })
  }
  assert.equal((await f.ask()).text, text)
  assert.equal(f.requests.length, 1)
})

test('codex: subscription failures are classified without leaking server details or silently retrying', async t => {
  for (const [status, tag, expected] of [
    [429, '', 'limit'], [401, '', 'session'], [403, '', 'permission'],
    [403, 'subscription_sharing_user_not_eligible', 'eligibility'],
    [400, 'subscription_sharing_usage_limit_exceeded', 'limit'],
    [200, 'subscription_sharing_invalid_user', 'session'],
    [200, 'subscription_sharing_user_not_eligible', 'eligibility'],
    [200, 'subscription_sharing_usage_limit_exceeded', 'limit']
  ]) await t.test(status + ' ' + (tag || expected), async context => {
    const f = setup(context)
    f.onRequest = () => {
      const error = { code: tag, message: absent }
      if (status !== 200) return Response.json({ error }, { status })
      const event = { type: 'response.failed', response: { error, status: 'failed' } }
      return new Response('data: ' + JSON.stringify(event) + '\r\n\r', { headers: { 'content-type': 'text/event-stream' } })
    }
    await assert.rejects(f.ask(), e => rejected(e) && e.code === expected)
    assert.equal(f.codex.block, expected)
    assert.equal(f.codex.list()[0].available, false)
    await assert.rejects(f.ask({ channel: 'another' }), e => rejected(e) && e.code === expected)
    assert.equal(f.requests.length, 1)
    assert.equal(f.credentials, 1)
  })
})

test('codex: OAuth renewal failure is distinguished from a denied plan before local process creation', async t => {
  for (const [oauth, expected] of [['invalid_grant', 'session'], ['account_mismatch', 'session'],
    ['plan_disabled', 'permission'], ['timeout', 'timeout'], ['unavailable', 'unavailable']]) {
    await t.test(oauth, async context => {
      const f = setup(context)
      f.grant.bearer = async () => { throw Object.assign(Error(absent), { code: oauth }) }
      await assert.rejects(f.ask(), e => rejected(e) && e.code === expected)
      assert.equal(f.codex.block, ['permission', 'session'].includes(expected) ? expected : '')
      assert.equal(f.peers.length, 0)
      assert.equal(f.requests.length, 0)
    })
  }
})

test('codex: only a matching completed RPC turn and verified upstream answer count as a reply', async t => {
  const f = setup(t)
  for (const edit of [
    item => { item.text = absent },
    item => { item.id = 'wrong-id' },
    item => { item.phase = 'partial_answer' },
    (item, turn) => { turn.status = 'interrupted' },
    (item, turn) => { turn.status = 'failed' },
    (item, turn) => { turn.id = 'wrong-turn' },
    (item, turn) => { turn.items = [{ ...item, text: 'inconsistent' }] },
    (item, turn) => { turn.items.push({ type: 'commandExecution' }) }
  ]) {
    f.beforeReply = edit
    await assert.rejects(f.ask(), rejected)
    assert.equal(f.peers.at(-1).signalCode, 'SIGKILL')
  }
})

test('codex: a failed initial turn acknowledgement never authorizes a queued native request', async t => {
  const f = setup(t)
  f.editRPC = (method, result) => {
    if (method === 'turn/start') result.turn.status = 'failed'
  }
  await assert.rejects(f.ask(), rejected)
  assert.equal(f.requests.length, 0)
})

test('codex: stopping a pending turn cancels upstream and tears down that channel before continuing on a new thread', async t => {
  const f = setup(t)
  const ready = Promise.withResolvers()
  f.onRequest = (data, options) => new Promise((resolve, reject) => {
    ready.resolve(options.signal)
    options.signal.addEventListener('abort', () => reject(Error(absent)), { once: true })
  })
  const control = new AbortController()
  const stopped = assert.rejects(f.ask({ signal: control.signal }), rejected)
  const remote = await ready.promise
  await assert.rejects(f.ask(), rejected)
  assert.equal(f.requests.length, 1)
  const previous = f.peers[0]
  control.abort()
  await stopped
  assert.equal(remote.aborted, true)
  assert.equal(previous.signalCode, 'SIGKILL')
  f.onRequest = null
  const next = await f.ask({ prompt: 'after-stop' })
  assert.notEqual(next.threadId, previous.id)
  assert.deepEqual(f.requests.at(-1).data.input, [{ role: 'user', content: 'after-stop' }])
})

test('codex: logout interrupts authorization and all live channels, cleans private directories and closes listeners', async t => {
  const servers = t.mock.method(Server.prototype, 'listen')
  const f = setup(t)
  await Promise.all([f.ask(), f.ask({ channel: 'dm:other|other' })])
  const pending = Promise.withResolvers()
  f.grant.bearer = () => pending.promise
  const stopped = assert.rejects(f.ask({ channel: 'report|audit' }), rejected)
  await tick()
  const listeners = servers.mock.calls.map(entry => entry.this)
  assert.equal(listeners.length, 2)
  assert.ok(listeners.every(s => s.address().address === '127.0.0.1'))
  await f.codex.close()
  await stopped
  pending.resolve(token)
  await tick()
  assert.ok(listeners.every(s => !s.listening))
  assert.equal(f.codex.list()[0].available, false)
  await assert.rejects(f.ask(), rejected)
  assert.equal(f.requests.length, 2)
})
