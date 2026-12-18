import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, realpathSync, rmSync } from 'node:fs'
import childProcess from 'node:child_process'
import { completed, PlanError } from './plan.mjs'

const name = 'Council Room'
const version = '0.4.0-beta.1'
const provider = 'openai_chatgpt_plan'
const endpoint = 'https://api.openai.com/v1/responses'
const blocking = new Set(['limit', 'session', 'permission', 'eligibility'])
const code = Object.freeze({
  install: '未找到可信的 Codex 原生程序。请检查安装和系统权限。',
  approval: '请明确确认本次 Codex 投递。',
  permission: '当前授权或工作区不允许使用此方案，请检查授权。',
  session: '登录已失效，请退出并重新授权。',
  eligibility: '此账号或工作区暂时不能使用方案授权。',
  input: '该模型不支持本次请求，未切换模型或计费方式。',
  unavailable: '服务暂时不可用，未自动重试。',
  busy: '此成员正在发言，请等待本轮结束。',
  stop: '本次 Codex 会话已中止，下次将新建临时会话。',
  timeout: 'Codex 响应超时，未自动重发。',
  isolation: '无法确认本机 Codex 的隔离设置，已停止这次会话。',
  protocol: '无法核对本次 Codex 线程或回复，未自动重发。',
  content: '仅允许本次已确认的文字与同一临时会话的记录。',
  tools: '本次出现不支持的工具请求，已停止会话。',
  limit: '已达方案或应用的用量限制，请在 ChatGPT 设置中核对。',
  upstream: '未收到该模型的完整文字答复，未重试或切换计费。'
})
export class CodexError extends Error {
  constructor(key) {
    const kind = Object.hasOwn(code, key) ? key : 'protocol'
    super(code[kind])
    this.code = kind
    this.name = 'CodexError'
  }
}
function check(ok, reason = 'protocol') { if (!ok) throw new CodexError(reason) }
const sanitized = e => e instanceof CodexError ? e : new CodexError('protocol')
function authError(err) {
  if (blocking.has(err?.code)) return new CodexError(err.code)
  if (['invalid_client', 'invalid_grant', 'invalid_token', 'signed_out', 'account_mismatch'].includes(err?.code))
    return new CodexError('session')
  if (err?.code === 'plan_disabled') return new CodexError('permission')
  if (err?.code === 'timeout') return new CodexError('timeout')
  return new CodexError('unavailable')
}
function httpFailure(status, tag) {
  if (status === 429 || tag === 'subscription_sharing_usage_limit_exceeded') return 'limit'
  if (status === 401 || tag === 'subscription_sharing_invalid_user') return 'session'
  if (tag === 'subscription_sharing_user_not_eligible') return 'eligibility'
  if (status === 403) return 'permission'
  if (status === 400 || tag === 'subscription_sharing_unsupported_capability') return 'input'
  if (status >= 500 || ['subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable'].includes(tag))
    return 'unavailable'
  return 'upstream'
}
const hash = text => createHash('sha256').update(text).digest('hex')
const identifier = v => typeof v === 'string' && /^[\w.\/:-]{1,140}$/.test(v) && !/^sk-/i.test(v)
const receiptId = v => identifier(v) && !v.includes('/')
const threadId = v => typeof v === 'string' && /^[\da-f]{8}-[\da-f]{4}-7[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(v)
const empty = value => value != null && typeof value === 'object' && !Object.keys(value).length
const bounded = (v, n) => typeof v === 'string' && v.trim() && v.length <= n && v.isWellFormed()
const finished = (p, signal) => new Promise((ok, fail) => {
  const stop = () => fail(new CodexError(signal.reason?.name === 'TimeoutError' ? 'timeout' : 'stop'))
  if (signal.aborted) stop()
  else signal.addEventListener('abort', stop, { once: true })
  Promise.resolve(p).then(ok, fail).finally(() => signal.removeEventListener('abort', stop))
})

// Never search PATH or invoke an npm/shell launcher. On macOS also verify the
// OpenAI signing identity. Other systems require explicit native binary selection.
const bundled = [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/ChatGPT.app/Contents/Resources/codex',
  '/Applications/Codex.app/Contents/Resources/codex'
]
const inspected = new Map()
export function locate(explicit) {
  const paths = explicit !== undefined ? [explicit] : process.platform === 'darwin' ? bundled : []
  for (const path of paths) {
    try {
      if (typeof path !== 'string' || !isAbsolute(path) || /[\0\r\n]/.test(path) ||
          process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(path)) continue
      const local = realpathSync.native(path)
      if (local !== resolve(path) || lstatSync(path).isSymbolicLink()) continue
      const st = lstatSync(local, { bigint: true })
      if (!st.isFile() || process.platform !== 'win32' &&
        ((st.mode & 0o022n) || !(st.mode & 0o111n) || ![0n, BigInt(process.getuid())].includes(st.uid))) continue
      const stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join('-')
      if (inspected.get(local) === stamp) return local
      if (process.platform === 'darwin') {
        const signed = childProcess.spawnSync('/usr/bin/codesign', ['--verify', '--strict',
          '-R=anchor apple generic and certificate leaf[subject.OU] = "2DC432GLL2" and identifier "codex"', local],
        { env: {}, cwd: '/', timeout: 5000, stdio: 'ignore', shell: false })
        if (signed.status !== 0 || signed.error || !lstatSync('/usr/bin/sandbox-exec').isFile()) continue
      } else {
        const fd = openSync(local, 'r')
        const prefix = Buffer.alloc(4)
        try { readSync(fd, prefix, 0, 4, 0) } finally { closeSync(fd) }
        if (process.platform === 'win32' ? prefix.readUInt16LE() !== 0x5a4d : prefix.toString('hex') !== '7f454c46') continue
      }
      if (inspected.size >= 8) inspected.clear()
      inspected.set(local, stamp)
      return local
    } catch { /* Do not surface OS paths or diagnostics. */ }
  }
  return null
}

const disabled = ['shell_tool', 'shell_snapshot', 'apps', 'hooks', 'multi_agent', 'memories', 'goals',
  'view_image', 'remote_plugin', 'skill_mcp_dependency_install', 'enable_request_compression',
  'tool_suggest', 'api_key_model_discovery', 'auth_elicitation', 'mcp_connection_sharing', 'mentions_v2']
function options(url) {
  const values = {
    model_provider: provider, sandbox_mode: 'read-only', approval_policy: 'never', web_search: 'disabled',
    cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file', check_for_update_on_startup: false,
    'analytics.enabled': false, 'feedback.enabled': false, 'history.persistence': 'none',
    'shell_environment_policy.inherit': 'none', 'shell_environment_policy.ignore_default_excludes': false,
    'shell_environment_policy.experimental_use_profile': false, allow_login_shell: false,
    include_environment_context: false, include_environment_context_time: false,
    include_permissions_instructions: false, include_collaboration_mode_instructions: false,
    include_apps_instructions: false, project_doc_max_bytes: 0,
    'skills.bundled.enabled': false, 'skills.include_instructions': false
  }
  for (const k of disabled) values['features.' + k] = false
  const providerOptions = {
    name: 'ChatGPT plan', base_url: url, env_key: 'ACCESS_TOKEN', wire_api: 'responses',
    requires_openai_auth: false, supports_websockets: false, request_max_retries: 0, stream_max_retries: 0
  }
  for (const [key, value] of Object.entries(providerOptions)) values['model_providers.' + provider + '.' + key] = value
  return values
}
function verifyConfig(info, requirements, url) {
  check(requirements?.requirements === null && Array.isArray(info?.layers), 'isolation')
  // Do not replace or work around any managed settings. Reject a nonempty
  // inherited configuration, even when the overridden fields look harmless.
  check(info.layers.every(x => x.name?.type === 'sessionFlags' ||
    ['user', 'system'].includes(x.name?.type) && empty(x.config)), 'isolation')
  const c = info.config
  for (const [path, expected] of Object.entries(options(url))) {
    const actual = path.split('.').reduce((v, key) => v?.[key], c)
    check(actual === expected, 'isolation')
  }
  const p = c.model_providers[provider]
  check(['auth', 'aws', 'credential_file', 'gateway_oauth', 'experimental_bearer_token', 'http_headers',
    'env_http_headers', 'query_params', 'model_catalog_url', 'usage_url'].every(key => p[key] == null), 'isolation')
  check(['plugins', 'mcp_servers', 'marketplaces', 'profiles'].every(k => empty(c[k])) &&
    !c.hooks && !c.instructions && !c.developer_instructions && !c.notify && !c.shell_environment_policy.set, 'isolation')
}

// The CLI gets a per-process capability for this one loopback socket. It never
// receives the grant, the upstream access token, an API key, or inherited env.
function launch(executable, root, url, secret) {
  const create = name => {
    const path = join(root, name)
    mkdirSync(path, { mode: 0o700 })
    return path
  }
  const home = create('home'), state = create('state'), work = create('work'), tmp = create('tmp')
  const env = { HOME: home, USERPROFILE: home, CODEX_HOME: state, CODEX_SQLITE_HOME: state, PATH: home,
    TMPDIR: tmp, TEMP: tmp, TMP: tmp, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_STATE_HOME: home,
    XDG_CACHE_HOME: home, APPDATA: home, LOCALAPPDATA: home, ACCESS_TOKEN: secret }
  if (process.platform !== 'win32') env.SHELL = '/bin/sh'
  const args = ['app-server', '--listen', 'stdio://', '--strict-config',
    ...Object.entries(options(url)).flatMap(([k, v]) => ['-c', k + '=' + JSON.stringify(v)])]
  let program = executable
  if (process.platform === 'darwin') {
    const profile = '(version 1)(allow default)(deny network*)(allow network-outbound (remote ip "localhost:' +
      new URL(url).port + '"))(deny file-read* (subpath "/Users") (subpath "/Volumes"))' +
      '(allow file-read* (literal ' + JSON.stringify(executable) + ') (subpath ' + JSON.stringify(root) + '))' +
      '(deny file-write*)(allow file-write* (subpath ' + JSON.stringify(root) + ') (literal "/dev/null"))' +
      '(deny process-exec)(allow process-exec (literal ' + JSON.stringify(executable) + '))(deny process-fork)'
    program = '/usr/bin/sandbox-exec'
    args.unshift('-p', profile, executable)
  }
  const child = childProcess.spawn(program, args, {
    cwd: work, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  return { child, state, work }
}

async function readBytes(stream, limit, signal) {
  const chunks = []
  let size = 0
  for await (const part of stream) {
    check(!signal.aborted, 'stop')
    size += part.length
    check(size <= limit, 'content')
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}
const decode = b => new TextDecoder('utf-8', { fatal: true }).decode(b)

// Verify the entire Codex conversation against the approved turn digests.
// Never relay raw SDK-generated JSON, tool definitions, files, hidden platform
// metadata or synthesized instructions. Only text from this channel can pass.
function requestBody(native, session, turn) {
  const metadata = native?.client_metadata
  check(native?.model === session.model && native.stream === true && native.store === false &&
    Array.isArray(native.input) && metadata?.thread_id === session.threadId &&
    metadata?.turn_id === turn.id && !native.previous_response_id, 'content')
  const messages = []
  for (const item of native.input) {
    if (item?.role === 'developer' && (item.type === 'message' || item.type === 'additional_tools')) continue
    const user = messages.length % 2 === 0
    check(item?.type === 'message' && item.role === (user ? 'user' : 'assistant') &&
      Array.isArray(item.content) && item.content.length === 1, 'content')
    const [part] = item.content
    check(part?.type === (user ? 'input_text' : 'output_text') && typeof part.text === 'string', 'content')
    const index = messages.length
    check(index < session.history.length ? hash(part.text) === session.history[index] :
      index === session.history.length && part.text === turn.prompt, 'content')
    // Only verified final answers enter history. Never trust a phase supplied
    // by the native peer to relabel an earlier response as commentary.
    messages.push(user ? { role: 'user', content: part.text } :
      { role: 'assistant', phase: 'final_answer', content: part.text })
  }
  check(messages.length === session.history.length + 1, 'content')
  // Bound carry-over cost without splitting a past exchange.
  let start = messages.length - 1, length = 0
  while (start >= 2 && messages.length - start < 9) {
    length += messages[start - 2].content.length + messages[start - 1].content.length
    if (length > 12000) break
    start -= 2
  }
  return { model: session.model, instructions: turn.instructions, input: messages.slice(start), store: false, stream: true }
}

async function official(fetchImpl, data, turn) {
  const signal = turn.controller.signal
  const response = await fetchImpl(endpoint, { method: 'POST', redirect: 'error', cache: 'no-store', signal,
    headers: { authorization: 'Bearer ' + turn.token, accept: 'text/event-stream', 'content-type': 'application/json',
      originator: name, 'user-agent': name + '/' + version }, body: JSON.stringify(data) })
  if (!response.ok) {
    let tag
    try {
      const info = JSON.parse(decode(await readBytes(response.body, 32768, signal)))
      tag = info?.error?.code || info?.code
    } catch { /* Status still determines the failure when there is no JSON body. */ }
    throw new CodexError(httpFailure(response.status, tag))
  }
  return readCodexReply(response, data.model, signal)
}

// Keep validation independent of the local transport. Only the final text
// and its own item ID may be put back into the ephemeral Codex thread.
export async function readCodexReply(response, model, signal) {
  try { return await parseCodexReply(response, model, signal) }
  catch (err) {
    if (err instanceof PlanError && blocking.has(err.code)) throw new CodexError(err.code)
    throw err instanceof CodexError ? err : new CodexError('upstream')
  }
}

async function parseCodexReply(response, model, signal) {
  if (!response.ok || response.redirected || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel().catch(() => {})
    throw new CodexError('upstream')
  }
  const bytes = await readBytes(response.body, 6 * 1024 * 1024, signal)
  const sse = decode(bytes).replace(/\r\n?/gu, '\n')
  let complete = false
  for (const frame of sse.split('\n\n')) {
    const value = frame.split('\n').filter(x => x.startsWith('data:')).map(x => x.slice(5).trimStart()).join('\n')
    if (!value || value === '[DONE]') continue
    const event = JSON.parse(value)
    check(!complete && typeof event.type === 'string', 'upstream')
    check(!/tool|function|mcp|web_search|computer|code_interpreter|file_search|image_generation|_call/i.test(event.type), 'tools')
    if (event.type === 'error' || event.type === 'response.failed') {
      throw new CodexError(httpFailure(200, event.response?.error?.code || event.error?.code || event.code))
    }
    for (const out of [event.item, ...(event.response?.output || [])]) {
      if (out == null || out.type === 'reasoning') continue
      check(out.type === 'message' && out.role === 'assistant' &&
        (!out.content || out.content.every(p => ['output_text', 'refusal'].includes(p.type))), 'tools')
    }
    if (event.type === 'response.completed') complete = true
  }
  check(complete, 'upstream')
  const parsed = await completed(new Response(sse), signal, { singleItem: true })
  check(parsed.model === model && receiptId(parsed.turnId) && receiptId(parsed.itemId) && bounded(parsed.text, 48000), 'upstream')
  return parsed
}
// Reframe the verified final assistant item only. Nothing supplied by a
// provider can ask the child process to execute a tool, even transiently.
function replyStream(answer) {
  const item = { type: 'message', id: answer.itemId, role: 'assistant', phase: 'final_answer', status: 'completed',
    content: [{ type: 'output_text', text: answer.text }] }
  const response = { id: answer.turnId, model: answer.model, output: [item], status: 'completed' }
  return [
    { type: 'response.created', response: { ...response, output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
    { type: 'response.output_text.delta', item_id: item.id, output_index: 0, content_index: 0, delta: answer.text },
    { type: 'response.output_item.done', output_index: 0, item },
    { type: 'response.completed', response }
  ].map(x => 'data: ' + JSON.stringify(x) + '\n\n').join('')
}

class Channel {
  pending = new Map()
  history = []
  sequence = 0
  partial = ''
  closed = false
  disposed = Promise.withResolvers()
  secret = randomBytes(32).toString('base64url')

  constructor(executable, model, fingerprint, fetchImpl) {
    Object.assign(this, { executable, model, fingerprint, fetchImpl })
  }

  async open(signal) {
    this.root = mkdtempSync(join(realpathSync(tmpdir()), 'council-codex-'))
    this.server = createServer({ requestTimeout: 10000, headersTimeout: 5000, maxHeaderSize: 16384 },
      (req, res) => this.relay(req, res).catch(e => this.stop(sanitized(e))))
    this.server.maxConnections = 8
    this.server.on('error', () => this.stop(new CodexError('isolation')))
    this.server.listen(0, '127.0.0.1')
    await finished(once(this.server, 'listening'), signal)
    check(!this.closed && !signal.aborted, 'stop')
    this.host = '127.0.0.1:' + this.server.address().port
    const url = 'http://' + this.host + '/v1'
    check(locate(this.executable) === this.executable, 'install')
    const { child, state, work } = launch(this.executable, this.root, url, this.secret)
    this.child = child
    child.once('error', () => this.stop(new CodexError('install')))
    child.once('close', () => { this.stop(); this.cleanup() })
    child.stdin.on('error', () => this.stop())
    child.stdout.on('error', () => this.stop())
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      if (this.closed) return
      try {
        this.partial += chunk
        check(this.partial.length <= 2 * 1024 * 1024)
        const lines = this.partial.split('\n')
        this.partial = lines.pop()
        for (const line of lines) if (line.trim() && !this.closed) this.message(JSON.parse(line))
      } catch (e) { this.stop(sanitized(e)) }
    })
    const hello = await this.rpc('initialize', { clientInfo: { name, title: name, version },
      capabilities: { experimentalApi: true, explicitGatewayOauth: true, requestAttestation: false } })
    check(hello?.codexHome === state, 'isolation')
    this.write({ method: 'initialized', params: {} })
    const requirements = await this.rpc('configRequirements/read', {})
    const config = await this.rpc('config/read', { cwd: work, includeLayers: true })
    verifyConfig(config, requirements, url)
    const active = await this.rpc('thread/start', {
      model: this.model, modelProvider: provider, allowProviderModelFallback: false, cwd: work,
      approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true, environments: [],
      runtimeWorkspaceRoots: [work], dynamicTools: [], selectedCapabilityRoots: [],
      baseInstructions: 'Text analysis only.', developerInstructions: 'Do not execute tools or read files.'
    })
    const thread = active?.thread
    check(threadId(thread?.id) && thread.ephemeral === true && !thread.path && !thread.turns?.length &&
      !thread.parentThreadId && !thread.attachedToThreadId && !thread.forkedFromId &&
      thread.cwd === work && active.cwd === work && active.modelProvider === provider &&
      thread.modelProvider === provider && active.model === this.model && thread.model === this.model &&
      active.approvalPolicy === 'never' && active.sandbox?.type === 'readOnly' && active.sandbox.networkAccess === false &&
      Array.isArray(thread.environments) && !thread.environments.length &&
      Array.isArray(active.instructionSources) && !active.instructionSources.length &&
      Array.isArray(active.runtimeWorkspaceRoots) && active.runtimeWorkspaceRoots.every(p => p === work), 'isolation')
    this.threadId = thread.id
  }

  write(message) {
    check(!this.closed && this.child?.stdin.writable)
    this.child.stdin.write(JSON.stringify(message) + '\n')
  }
  rpc(method, params) {
    const id = ++this.sequence
    const wait = Promise.withResolvers()
    this.pending.set(id, wait)
    try { this.write({ id, method, params }) }
    catch (err) { this.pending.delete(id); wait.reject(sanitized(err)) }
    return wait.promise
  }

  message({ id, method, result, error, params }) {
    if (id !== undefined) {
      check(!method, 'tools') // No server-originated RPCs, approvals, elicitation or credential requests.
      const waiter = this.pending.get(id)
      check(waiter)
      this.pending.delete(id)
      if (error || !result) waiter.reject(new CodexError('protocol'))
      else waiter.resolve(result)
      return
    }
    check(method !== 'error')
    if (!['item/started', 'item/completed', 'turn/started', 'turn/completed'].includes(method)) return
    const turn = this.active
    check(turn && params?.threadId === this.threadId)
    const incoming = params.turn?.id || params.turnId
    check(receiptId(incoming) && (!turn.id || incoming === turn.id))
    turn.id = incoming
    if (method === 'turn/started') {
      check(params.turn.status === 'inProgress')
      return
    }
    if (method === 'turn/completed') {
      check(params.turn.status === 'completed' && !params.turn.error && turn.verified && turn.received)
      check(!params.turn.items?.some(item => !['userMessage', 'agentMessage'].includes(item.type)), 'tools')
      const messages = params.turn.items?.filter(x => x.type === 'agentMessage') || []
      check(!messages.length || messages.length === 1 && messages[0].id === turn.verified.itemId &&
        messages[0].text?.trim() === turn.verified.text)
      turn.done.resolve()
      return
    }
    const item = params.item
    if (item?.type === 'userMessage') return
    check(item?.type === 'agentMessage', 'tools')
    if (method === 'item/completed') {
      const answer = turn.verified
      check(!turn.received && answer && item.id === answer.itemId && item.phase === 'final_answer' &&
        item.text?.trim() === answer.text)
      turn.received = true
    }
  }

  async relay(req, res) {
    const turn = this.active
    const h = req.headers
    const auth = Buffer.from(h.authorization || '')
    const expected = Buffer.from('Bearer ' + this.secret)
    if (!turn || this.closed || req.socket.remoteAddress !== '127.0.0.1' || req.method !== 'POST' ||
        req.url !== '/v1/responses' || h.host !== this.host || h.origin || h['sec-fetch-site'] ||
        h.originator !== name || h['content-type'] !== 'application/json' || h['content-encoding'] ||
        req.headersDistinct.host?.length !== 1 || req.headersDistinct.authorization?.length !== 1 ||
        auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(403, { connection: 'close' })
      res.end()
      return
    }
    check(!turn.used && !turn.controller.signal.aborted)
    turn.used = true
    const packet = await readBytes(req, 4 * 1024 * 1024, turn.controller.signal)
    await turn.started.promise
    check(this.active === turn && !turn.controller.signal.aborted && !this.closed, 'stop')
    const request = requestBody(JSON.parse(decode(packet)), this, turn)
    const answer = await official(this.fetchImpl, request, turn).catch(err => {
      throw err instanceof CodexError ? err : new CodexError('upstream')
    })
    check(this.active === turn && !turn.controller.signal.aborted && !this.closed, 'stop')
    turn.verified = answer
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.end(replyStream(answer))
  }

  async ask({ instructions, prompt }, token) {
    check(!this.active && !this.closed)
    const turn = this.active = { instructions, prompt, token, controller: new AbortController(),
      started: Promise.withResolvers(), done: Promise.withResolvers() }
    turn.done.promise.catch(() => {})
    try {
      const started = await this.rpc('turn/start', { threadId: this.threadId, model: this.model,
        input: [{ type: 'text', text: prompt, text_elements: [] }], environments: [],
        approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false } })
      check(receiptId(started?.turn?.id) && started.turn.status === 'inProgress' &&
        (!turn.id || turn.id === started.turn.id))
      turn.id = started.turn.id
      turn.started.resolve()
      await turn.done.promise
      check(!this.closed && turn.verified && turn.received)
      this.history.push(hash(prompt), hash(turn.verified.text))
      return { text: turn.verified.text, turnId: turn.id, threadId: this.threadId, model: this.model }
    } finally {
      turn.token = null
      turn.started.resolve()
      this.active = null
    }
  }

  cleanup() {
    if (this.root) {
      try { rmSync(this.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 }) }
      catch { this.disposed.resolve(false); return }
      this.root = null
    }
    this.disposed.resolve(true)
  }

  stop(failure = new CodexError('protocol')) {
    if (this.closed) return this.disposed.promise
    this.closed = true
    this.secret = ''
    this.history = []
    this.partial = ''
    if (this.active) {
      this.active.token = null
      this.active.controller.abort()
      this.active.started.resolve()
      this.active.done.reject(failure)
    }
    for (const waiter of this.pending.values()) waiter.reject(failure)
    this.pending.clear()
    this.server?.close()
    this.server?.closeAllConnections()
    if (this.child) {
      if (this.child.exitCode === null && this.child.signalCode === null) {
        try { this.child.kill('SIGKILL') } catch {}
      }
    } else this.cleanup()
    return this.disposed.promise
  }
}

export class RoomCodex {
  #grant
  #path
  #fetch
  #channels = new Map()
  #busy = new Set()
  #life = new AbortController()
  #closing = new Set()
  #cleanupFailed = false
  #blocked = ''

  constructor({ grant, env = process.env, fetchImpl = fetch } = {}) {
    this.#grant = grant
    this.#path = env.ROOM_CODEX_CLI
    this.#fetch = fetchImpl
  }
  get block() { return this.#blocked }
  list() {
    const available = !this.#blocked && !this.#life.signal.aborted && this.#grant?.planEnabled === true && !!locate(this.#path)
    return [{ id: 'codex', name: 'Codex', model: '', available, note: this.#blocked ? code[this.#blocked] : available
      ? '使用当前授权方案。按成员和房间隔离的临时 Codex 线程，退出或中断后重建。'
      : '请安装 ChatGPT 桌面版，或将 ROOM_CODEX_CLI 指向可信的 Codex 原生程序。' }]
  }
  #drop(key, channel, error) {
    if (this.#channels.get(key) === channel) this.#channels.delete(key)
    const closed = channel.stop(error)
    this.#closing.add(closed)
    closed.then(clean => {
      if (!clean) this.#cleanupFailed = true
      this.#closing.delete(closed)
    })
  }
  async ask(input = {}) {
    check(input && typeof input === 'object' && !Array.isArray(input), 'content')
    const { source, confirmed, channel, prompt, instructions, model, signal } = input
    check(signal == null || signal instanceof AbortSignal, 'content')
    check(source === 'codex' && confirmed === true, 'approval')
    check(!this.#life.signal.aborted && !signal?.aborted, 'stop')
    check(!this.#blocked, this.#blocked)
    check(this.#grant?.planEnabled === true, 'permission')
    check(identifier(model) && bounded(channel, 256) && bounded(instructions, 3000) && bounded(prompt, 32000), 'content')
    const key = hash(channel)
    check(!this.#busy.has(key), 'busy')
    const executable = locate(this.#path)
    check(executable, 'install')
    const stop = AbortSignal.any([this.#life.signal, AbortSignal.timeout(120000), ...(signal ? [signal] : [])])
    this.#busy.add(key)
    let client = this.#channels.get(key)
    const cancel = () => {
      if (client) this.#drop(key, client, new CodexError(stop.reason?.name === 'TimeoutError' ? 'timeout' : 'stop'))
    }
    stop.addEventListener('abort', cancel, { once: true })
    try {
      let token
      try { token = await finished(this.#grant.bearer(stop), stop) }
      catch (err) { throw authError(err) }
      check(!stop.aborted && this.#grant?.planEnabled === true, 'permission')
      check(bounded(token, 32768) && !/[\s\p{C}]/u.test(token) && !/^sk-/i.test(token), 'session')
      const fingerprint = hash(token)
      if (client && (client.closed || client.model !== model || client.fingerprint !== fingerprint ||
          client.executable !== executable)) {
        this.#drop(key, client)
        client = null
      }
      if (!client) {
        if (this.#channels.size >= 10) {
          const stale = [...this.#channels].find(([id]) => !this.#busy.has(id))
          check(stale, 'busy')
          this.#drop(...stale)
        }
        client = new Channel(executable, model, fingerprint, (...args) => {
          check(!this.#blocked, this.#blocked)
          check(!this.#life.signal.aborted && this.#grant?.planEnabled === true, 'permission')
          return this.#fetch(...args)
        })
        this.#channels.set(key, client)
        await client.open(stop)
      }
      check(!stop.aborted && !client.closed, 'stop')
      const output = await client.ask({ prompt, instructions }, token)
      check(!stop.aborted && !this.#life.signal.aborted, 'stop')
      this.#channels.delete(key)
      this.#channels.set(key, client)
      return output
    } catch (err) {
      if (client) this.#drop(key, client)
      if (stop.aborted) throw new CodexError(stop.reason?.name === 'TimeoutError' ? 'timeout' : 'stop')
      if (err instanceof CodexError && blocking.has(err.code)) this.#blocked = err.code
      throw sanitized(err)
    } finally {
      stop.removeEventListener('abort', cancel)
      this.#busy.delete(key)
    }
  }

  async close() {
    this.#life.abort()
    this.#grant = null
    for (const [key, channel] of this.#channels) this.#drop(key, channel, new CodexError('stop'))
    const results = await Promise.all(this.#closing)
    check(!this.#cleanupFailed && results.every(Boolean), 'isolation')
  }
}
