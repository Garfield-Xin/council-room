// Only the opt-in, pinned DeepSeek Harness core can run. The host owns one
// loopback request. Node permissions limit trusted code, not malicious code.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, openSync, fstatSync, readFileSync, closeSync, lstatSync } from 'node:fs';
import { mkdtemp, realpath, rm, writeFile, mkdir } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { isAbsolute, join, dirname } from 'node:path';

// Hash of the exact worker and executable files from adapters/harness-lock.json.
// The operator's pin must also match. A new release requires an explicit review.
export const harnessDigest = '6d0ee345c2fd4c02d6ffc59d1c35f0caeefca674af68479e003ea207a1b14b67';
const limit = 256 * 1024;
const failed = '本机 Harness 没有返回完整回复。';
const offline = note => ({ model: '', available: false, note });
const setup = '请按源码中的 Harness 指南配置本机内核、端口和离线模型。';

function archive(path) {
  if (!isAbsolute(path) || !path.endsWith('.dsh.json') || /^[\\/]{2}/.test(path) ||
      !lstatSync(path).isFile()) throw Error();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size < 1 || stat.size > 8 * 1024 * 1024) throw Error();
    const data = readFileSync(fd);
    if (createHash('sha256').update(data).digest('hex') !== harnessDigest) throw Error();
    return data;
  } finally { closeSync(fd); }
}

// Read only an explicitly supplied archive, once. Discovery never probes a
// model port, starts the worker or reads another application's configuration.
export function localHarness(env) {
  if (!Object.hasOwn(env, 'ROOM_HARNESS_ENABLED') || env.ROOM_HARNESS_ENABLED !== '1') return offline(setup);
  if (Number(process.versions.node.split('.')[0]) < 26 || !process.allowedNodeEnvironmentFlags.has('--allow-net')) {
    return offline('本机 Harness 需要 Node.js 26 或更高版本。');
  }
  const read = key => Object.hasOwn(env, key) && typeof env[key] === 'string' ? env[key] : '';
  const model = read('ROOM_HARNESS_MODEL'), port = read('ROOM_HARNESS_LOCAL_PORT');
  if (!/^[a-z0-9][\w.:/-]{0,127}$/i.test(model) || /^sk-/i.test(model) ||
      model.includes('://') || model.includes('..') || /(?:^|[:/._-])cloud(?:[:/._-]|$)/i.test(model) ||
      !/^[1-9][0-9]{3,4}$/.test(port) || +port < 1024 || +port > 65535) return offline(setup);
  const bad = '请重新核对本机 Harness 内核文件、版本和 SHA-256。';
  if (read('ROOM_HARNESS_SHA256').toLowerCase() !== harnessDigest) return offline(bad);
  try {
    const source = archive(read('ROOM_HARNESS_ARCHIVE'));
    return {
      model, available: true, note: '请确认指定端口只运行本机模型，且没有向外转发。',
      invoke: request => run(source, +port, model, request)
    };
  } catch { return offline(bad); }
}

async function unpack(dir, source, signal) {
  const { format, worker, files } = JSON.parse(source.toString('utf8'));
  if (format !== 'room.dsh-core/1' || !worker || !Array.isArray(files)) throw Error();
  const root = join(dir, 'node_modules');
  for (const [name, relative, text] of files) {
    signal.throwIfAborted();
    const file = join(root, name, relative);
    if (!file.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) throw Error();
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, text, { flag: 'wx', mode: 0o600 });
  }
  const script = join(dir, 'worker.mjs');
  await writeFile(script, worker, { flag: 'wx', mode: 0o600 });
  return script;
}

function exact(record, expected) {
  return record && Object.keys(record).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => record[key] === value);
}

// No URL parsing, redirects, credentials, proxies or SDK-controlled HTTP data.
// The operator must still verify that this local service does not forward calls.
async function inferLocal(port, model, instructions, prompt, signal) {
  const body = JSON.stringify({ model, messages: [
    { role: 'system', content: instructions }, { role: 'user', content: prompt }
  ], stream: false, max_tokens: 1024 });
  const response = await new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1', port, family: 4, agent: false, signal,
      path: '/v1/chat/completions', method: 'POST', maxHeaderSize: 16384,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store',
        'content-length': Buffer.byteLength(body) }
    }, resolve);
    req.on('error', reject);
    req.end(body);
  });
  if (response.statusCode !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] || '')) {
    response.destroy();
    throw new Error(failed);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of response) {
    size += chunk.length;
    if (size > limit) throw new Error(failed);
    chunks.push(chunk);
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  const choice = data?.choices?.[0], message = choice?.message;
  if (!Array.isArray(data?.choices) || data.choices.length !== 1 || data.error ||
      (data.model != null && data.model !== model) || choice?.finish_reason !== 'stop' ||
      message?.role !== 'assistant' || message.function_call != null || message.refusal ||
      (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length)) ||
      typeof message.content !== 'string' || !message.content.trim() || message.content.length > 48_000) throw new Error(failed);
  return message.content;
}

// One JSON record per line. Adapter -> ready, app -> ask, adapter -> result,
// then exit 0. No prompt before ready, no credentials or tools in either direction.
function exchange(child, model, instructions, prompt, stop, port) {
  return new Promise((resolve, reject) => {
    const protocol = 'room.harness-core/1';
    const transport = new AbortController();
    const sessionId = randomUUID();
    const ready = { protocol, type: 'ready', model, localOnly: true, tools: false, billing: false, persistent: false };
    const request = { protocol, type: 'ask', model, sessionId, prompt };
    let phase = 'ready', completion, answer, invalid = false, received = 0, pending = '';
    function fail() {
      invalid = true;
      transport.abort();
      child.kill('SIGKILL');
    }
    stop.addEventListener('abort', fail, { once: true });
    child.once('error', fail);
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      received += Buffer.byteLength(chunk);
      if (invalid || received > limit || answer) return fail();
      pending += chunk;
      const end = pending.indexOf('\n');
      if (end === -1) return;
      if (end !== pending.length - 1) return fail();
      let message;
      try {
        message = JSON.parse(pending);
      } catch {
        return fail();
      }
      pending = '';
      if (phase === 'ready') {
        if (!exact(message, ready)) return fail();
        phase = 'infer';
        const line = JSON.stringify(request) + '\n';
        child.stdin.write(line);
        return;
      }
      if (phase === 'infer') {
        if (!exact(message, { protocol, type: 'infer', model, sessionId })) return fail();
        phase = 'pending';
        inferLocal(port, model, instructions, prompt, transport.signal).then(text => {
          if (invalid || transport.signal.aborted) return;
          completion = text;
          phase = 'result';
          child.stdin.end(JSON.stringify({ protocol, type: 'completion', model, sessionId, text }) + '\n');
        }).catch(fail);
        return;
      }
      if (phase !== 'result') return fail();
      const { text, turnId } = message || {};
      if (!exact(message, { protocol, type: 'result', model, sessionId, text, turnId }) ||
          text !== completion ||
          typeof text !== 'string' || !text.trim() || typeof turnId !== 'string' ||
          !/^[a-z0-9_.:-]{1,256}$/i.test(turnId)) return fail();
      answer = { text, turnId, model };
    });
    child.once('close', code => {
      transport.abort();
      stop.removeEventListener('abort', fail);
      if (invalid || code !== 0 || !answer || pending) reject(new Error(failed));
      else resolve(answer);
    });
    if (stop.aborted) fail();
  });
}

async function run(source, port, model, request) {
  const { instructions, prompt, signal } = request;
  if (request.confirmed !== true || request.model !== model || !signal || signal.aborted ||
      typeof instructions !== 'string' || !instructions.trim() || instructions.length > 3000 ||
      typeof prompt !== 'string' || !prompt.trim() || prompt.length > 32_000) throw Error(failed);
  let dir;
  try {
    dir = await mkdtemp(join(await realpath(tmpdir()), 'room-core-'));
    const script = await unpack(dir, source, signal);
    signal.throwIfAborted();
    const child = spawn(process.execPath, [
      '--permission', '--no-addons', '--disallow-code-generation-from-strings',
      '--no-global-search-paths', '--allow-fs-read=' + dir, script
    ], {
      cwd: dir, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'ignore'],
      env: { HOME: dir, USERPROFILE: dir, TMPDIR: dir, TEMP: dir, TMP: dir,
        DSH_HOME: dir, ROOM_HARNESS_MODEL: model }
    });
    return await exchange(child, model, instructions, prompt, signal, port);
  } catch { throw Error(failed); }
  finally {
    if (dir) {
      try { await rm(dir, { recursive: true, force: true, maxRetries: 2 }); }
      catch { throw Error('本机 Harness 临时目录清理失败。'); }
    }
  }
}
