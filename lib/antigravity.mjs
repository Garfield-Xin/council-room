// Optional, explicitly provisioned Google Antigravity SDK. Only this trusted
// Python environment and its vendor-supplied localharness are executable.
// No desktop/CLI login, shell invocation, cloud credentials or provider fallback.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const windows = process.platform === 'win32';
const agent = fileURLToPath(new URL('./antigravity_agent.py', import.meta.url));
const version = '0.1.24';
const source = 'antigravity';
const messages = {
  disabled: '请在主机用独立 Python 3.10+ 环境安装 google-antigravity 0.1.24，再启用本机模型和端口。',
  setup: '请检查主机的 Antigravity SDK 0.1.24、专用 Python 环境、本机模型和端口。',
  consent: '请先确认本轮发送给 Antigravity 本机模型的内容。',
  input: '请核对已配置的 Antigravity 模型和消息长度。',
  failed: 'Antigravity 未返回完整回复，请检查本机模型服务和 SDK。未自动重试。',
  timeout: 'Antigravity 等待超时，已停止本轮请求。',
  cleanup: 'Antigravity 临时目录清理失败，请检查主机的临时文件权限。'
};

export class AntigravityError extends Error {
  constructor(code = 'failed') {
    if (typeof code !== 'string' || !Object.hasOwn(messages, code)) code = 'failed';
    super(messages[code]);
    this.name = 'AntigravityError';
    this.code = code;
  }
}
const cancelled = () => new DOMException('本轮已停止', 'AbortError');
const fail = code => { throw new AntigravityError(code); };

function regular(path) {
  if (!lstatSync(path).isFile()) fail('setup');
  return path;
}
function directory(path) {
  if (!lstatSync(path).isDirectory()) fail('setup');
  return path;
}
// A virtual environment normally links to a native Python executable. Reject
// shell shims and command scripts. The installation itself must be trusted.
function checkInterpreter(path) {
  const target = regular(realpathSync(path));
  if (!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(basename(target))) fail('setup');
  accessSync(target, constants.X_OK);
  const fd = openSync(target, 'r'), head = Buffer.alloc(4);
  try { readSync(fd, head, 0, 4, 0); } finally { closeSync(fd); }
  const magic = head.toString('hex');
  if (windows ? !magic.startsWith('4d5a') :
      !['7f454c46', 'cffaedfe', 'feedfacf', 'cafebabe', 'cafebabf'].includes(magic)) fail('setup');
}
function usableModel(model) {
  return typeof model === 'string' && /^[a-z0-9][a-z0-9_.:-]*(?:\/[a-z0-9][a-z0-9_.:-]*)*$/i.test(model) &&
    model.length <= 128 && !/^(?:sk-|AIza|https?:)|(?:^|[:/._-])cloud(?:[:/._-]|$)/i.test(model);
}

// Synchronous discovery reads only installation metadata in the explicitly
// selected venv. It never runs Python, probes a service or searches the PATH.
function installation(settings) {
  const { enabled, venv, port, model } = settings;
  if (enabled !== '1') fail('disabled');
  if (typeof venv !== 'string' || !isAbsolute(venv) || /^[\\/]{2}/.test(venv) ||
      /[\x00-\x1f]/.test(venv) || !usableModel(model) || typeof port !== 'string' ||
      !/^[1-9]\d{3,4}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) fail('setup');
  try {
    const root = realpathSync(directory(venv));
    const metadata = regular(join(root, 'pyvenv.cfg'));
    if (lstatSync(metadata).size > 16_384) fail('setup');
    const cfg = readFileSync(metadata, 'utf8');
    const minor = /^version(?:_info)?\s*=\s*3\.(\d+)(?:\.|\s*$)/im.exec(cfg)?.[1];
    if (!minor || Number(minor) < 10 || !/^include-system-site-packages\s*=\s*false\s*$/im.test(cfg)) fail('setup');
    const python = join(root, windows ? 'Scripts/python.exe' : 'bin/python');
    checkInterpreter(python);
    const library = directory(join(root, windows ? 'Lib' : 'lib'));
    const base = windows ? library : directory(join(library, 'python3.' + minor));
    const site = directory(join(base, 'site-packages'));
    const info = directory(join(site, 'google_antigravity-' + version + '.dist-info'));
    const manifest = regular(join(info, 'METADATA'));
    if (lstatSync(manifest).size > 1024 * 1024) fail('setup');
    const text = readFileSync(manifest, 'utf8').split(/\r?\n\r?\n/, 1)[0];
    if (!/^Name: google-antigravity$/im.test(text) || !text.split(/\r?\n/).includes('Version: ' + version)) fail('setup');
    const google = directory(join(site, 'google'));
    const sdk = directory(join(google, 'antigravity'));
    regular(join(sdk, '__init__.py'));
    const binary = regular(join(directory(join(sdk, 'bin')), windows ? 'localharness.exe' : 'localharness'));
    accessSync(binary, constants.X_OK);
    regular(agent);
    return { python, site, port: Number(port), model };
  } catch { fail('setup'); }
}

function workerEnvironment(home) {
  const env = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home,
    XDG_CACHE_HOME: home, XDG_STATE_HOME: home, PATH: '', NO_PROXY: '127.0.0.1,localhost',
    OTEL_SDK_DISABLED: 'true'
  };
  if (windows) env.SystemRoot = process.env.SystemRoot;
  return env;
}

async function bounded(stream, max) {
  const buffers = [];
  let bytes = 0;
  for await (const chunk of stream) {
    if ((bytes += chunk.length) > max) fail('failed');
    buffers.push(chunk);
  }
  if (!stream.complete) fail('failed');
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(buffers));
}

// The native 0.1.24 harness can treat an early HTTP EOF as a finished answer.
// Validate both completion markers before passing any content to the harness.
function checkedStream(raw, model) {
  let stopped = false, done = false, id, text = '';
  const normalized = raw.replace(/\r\n?/gu, '\n');
  const frames = normalized.split(/\n{2,}/u, 32769);
  if (frames.length > 32768 || !normalized.endsWith('\n\n')) fail('failed');
  for (const frame of frames) {
    if (frame.length > 512 * 1024) fail('failed');
    const data = [];
    for (const line of frame.split('\n')) {
      if (!line || line[0] === ':') continue;
      if (!line.startsWith('data:')) fail('failed');
      data.push(line.slice(5).trimStart());
    }
    if (!data.length) continue;
    if (done) fail('failed');
    const value = data.join('\n').trim();
    if (value === '[DONE]') { done = true; continue; }
    const item = JSON.parse(value);
    if (item.error || (item.model != null && item.model !== model) ||
        !Array.isArray(item.choices) || item.choices.length > 1) fail('failed');
    if (item.id != null) {
      if (typeof item.id !== 'string' || (id != null && id !== item.id)) fail('failed');
      id = item.id;
    }
    if (!item.choices.length && item.usage && stopped) continue;
    const choice = item.choices[0], delta = choice?.delta;
    if (stopped || !delta || typeof delta !== 'object' || Array.isArray(delta) ||
        choice.index !== 0 || delta.function_call || delta.tool_calls ||
        (delta.role != null && delta.role !== 'assistant') ||
        (delta.content != null && typeof delta.content !== 'string') ||
        (choice.finish_reason != null && choice.finish_reason !== 'stop')) fail('failed');
    text += delta.content ?? '';
    if (text.length > 48_000) fail('failed');
    stopped = choice.finish_reason === 'stop';
  }
  if (!done || !stopped || !text.trim()) fail('failed');
  // Return only the validated text. Drop untrusted extensions and tool fields.
  const base = { id: randomUUID(), object: 'chat.completion.chunk', model, created: Math.floor(Date.now() / 1000) };
  const event = (delta, finish_reason) => 'data: ' + JSON.stringify({
    ...base, choices: [{ index: 0, delta, finish_reason }]
  }) + '\n\n';
  const chars = Array.from(text);
  let sse = event({ role: 'assistant' }, null);
  for (let i = 0; i < chars.length; i += 4096) sse += event({ content: chars.slice(i, i + 4096).join('') }, null);
  return { text: text.trim(), sse: sse + event({}, 'stop') + 'data: [DONE]\n\n' };
}

// One ephemeral, unguessable loopback route per worker. Never forward a
// redirect, authorization header, arbitrary URL, tool request or second turn.
async function oneTurn(install, home, stop) {
  const route = randomUUID(), life = new AbortController();
  const signal = AbortSignal.any([stop, life.signal]);
  let used = false, accepted;
  const server = createServer({ maxHeaderSize: 8192 }, async (req, res) => {
    if (used || req.method !== 'POST' || req.url !== '/' + route + '/v1/chat/completions' ||
        req.headers.origin || req.headers.authorization ||
        req.headers.host !== '127.0.0.1:' + server.address()?.port) {
      res.writeHead(403).end();
      return;
    }
    used = true;
    try {
      const body = JSON.parse(await bounded(req, 512 * 1024));
      if (body.model !== install.model || body.stream !== true || body.tool_choice !== 'none' ||
          body.tools || body.functions || body.function_call ||
          !Array.isArray(body.messages) || body.messages.length !== 2) fail('failed');
      const messages = body.messages.map(({ role, content }, i) => {
        if (role !== (i ? 'user' : 'system') || typeof content !== 'string') fail('failed');
        return { role, content: content.replaceAll(home, '[workspace]') };
      });
      const payload = JSON.stringify({ model: install.model, messages, stream: true,
        max_completion_tokens: 8192, tool_choice: 'none' });
      const response = await new Promise((resolve, reject) => {
        const upstream = httpRequest({
          hostname: '127.0.0.1', port: install.port, method: 'POST', path: '/v1/chat/completions',
          agent: false, signal, headers: { accept: 'text/event-stream', 'content-type': 'application/json',
            'content-length': Buffer.byteLength(payload) }
        }, resolve);
        upstream.once('error', reject);
        upstream.end(payload);
      });
      if (response.statusCode !== 200 || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers['content-type'] || '')) {
        response.destroy();
        fail('failed');
      }
      const answer = checkedStream(await bounded(response, 6 * 1024 * 1024), install.model);
      signal.throwIfAborted();
      accepted = answer.text;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).end(answer.sse);
    } catch {
      if (!res.headersSent && !res.destroyed) res.writeHead(502).end();
      else res.destroy();
    }
  });
  server.maxConnections = 4;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    port: server.address().port, route,
    matches: text => accepted !== undefined && accepted === text,
    close() { life.abort(); server.close(); server.closeAllConnections(); }
  };
}

function runWorker(install, home, request, stop) {
  return new Promise((resolve, reject) => {
    // -I -S ignores user packages, Python environment and .pth startup scripts.
    // The prompt never appears in argv, PATH, stderr or the process environment.
    const child = spawn(install.python, ['-I', '-B', '-S', '-X', 'utf8', agent, install.site], {
      cwd: home, env: workerEnvironment(home), shell: false, detached: !windows,
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
    });
    let ready = false, bad = false, result, buffer = '', size = 0;
    function abort() {
      if (bad) return;
      bad = true;
      if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
      try {
        // localharness inherits the POSIX worker group. On Windows the worker
        // creates a kill-on-close job before it imports the SDK.
        if (windows) child.kill('SIGKILL');
        else process.kill(-child.pid, 'SIGKILL');
      } catch { child.kill('SIGKILL'); }
    }
    stop.addEventListener('abort', abort, { once: true });
    child.on('error', abort);
    child.stdin.on('error', abort);
    child.stdout.on('error', abort);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      size += Buffer.byteLength(chunk);
      if (bad || result || size > 320 * 1024) return abort();
      buffer += chunk;
      if (!buffer.includes('\n')) return;
      if (buffer.indexOf('\n') !== buffer.length - 1) return abort();
      let msg;
      try { msg = JSON.parse(buffer); } catch { return abort(); }
      buffer = '';
      if (!ready) {
        if (msg?.ready !== version || Object.keys(msg).length !== 1) return abort();
        ready = true;
        child.stdin.end(JSON.stringify(request) + '\n');
        return;
      }
      if (msg?.id !== request.id || msg.model !== request.model || Object.keys(msg).length !== 4 ||
          typeof msg.turnId !== 'string' || !/^[a-z0-9-]{32,128}$/i.test(msg.turnId) ||
          typeof msg.text !== 'string' || !msg.text.trim() || msg.text.length > 48_000) return abort();
      result = { text: msg.text.trim(), turnId: msg.turnId, model: msg.model };
    });
    child.once('close', code => {
      stop.removeEventListener('abort', abort);
      if (bad || code !== 0 || !result || buffer) reject(new AntigravityError());
      else resolve(result);
    });
    if (stop.aborted) abort();
  });
}

export class Antigravity {
  #settings;
  #life = new AbortController();
  constructor({ env = process.env } = {}) {
    this.#settings = {
      enabled: env.ROOM_ANTIGRAVITY_ENABLED, venv: env.ROOM_ANTIGRAVITY_VENV,
      port: env.ROOM_ANTIGRAVITY_PORT, model: env.ROOM_ANTIGRAVITY_MODEL
    };
  }

  list() {
    const entry = { id: source, name: 'Antigravity', model: '本机模型', available: false, note: messages.disabled };
    try {
      if (!this.#life.signal.aborted) {
        entry.model = installation(this.#settings).model;
        entry.available = true;
        entry.note = 'Google Antigravity SDK 使用指定的本机模型。请确认其服务已关闭云端转发。';
      }
    } catch (error) { entry.note = error instanceof AntigravityError ? error.message : messages.setup; }
    return [entry];
  }

  async ask({ source: selected, model, instructions, prompt, signal, confirmed } = {}) {
    if (this.#life.signal.aborted || signal?.aborted) throw cancelled();
    if (confirmed !== true) fail('consent');
    const install = installation(this.#settings);
    if (selected !== source || model !== install.model ||
        typeof instructions !== 'string' || !instructions.trim() || instructions.length > 3000 ||
        typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32_000) fail('input');
    const deadline = AbortSignal.timeout(120_000);
    const stop = AbortSignal.any([signal, this.#life.signal, deadline].filter(Boolean));
    let home, result, gate;
    try {
      home = await mkdtemp(join(await realpath(tmpdir()), 'council-antigravity-'));
      stop.throwIfAborted();
      gate = await oneTurn(install, home, stop);
      stop.throwIfAborted();
      result = await runWorker(install, home, { id: randomUUID(), port: gate.port, route: gate.route,
        model, instructions, prompt }, stop);
      if (!gate.matches(result.text)) fail('failed');
    } catch {
      if (this.#life.signal.aborted || signal?.aborted) throw cancelled();
      if (deadline.aborted) fail('timeout');
      fail('failed');
    } finally {
      gate?.close();
      if (home) {
        try { await rm(home, { recursive: true, force: true, maxRetries: 3 }); }
        catch { fail('cleanup'); }
      }
    }
    if (this.#life.signal.aborted || signal?.aborted) throw cancelled();
    if (deadline.aborted) fail('timeout');
    return result;
  }

  close() { this.#life.abort(); }
}
