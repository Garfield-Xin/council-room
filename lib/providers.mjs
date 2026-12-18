// Server-side only. Each owner gets a new instance. No ambient SDK profile,
// account token, base URL override, credential discovery or automatic retry.
import { localHarness } from './harness.mjs';

const routes = new Map([
  ['deepseek', { name: 'DeepSeek API', model: 'deepseek-flash', url: 'https://api.deepseek.com/chat/completions' }],
  ['openai', { name: 'OpenAI API', model: 'gpt-6.3-astra', url: 'https://api.openai.com/v1/responses' }]
]);
const help = '请输入自己的 API 密钥和模型，仅本次会话使用。';
const messages = Object.freeze({
  closed: '会话已结束，请重新打开。',
  source: '请选择已配置的服务。',
  config: '请检查 API 密钥和模型名称。',
  model: '模型设置已变化，请重新确认。',
  confirm: '请先确认服务、发送内容和可能产生的费用。',
  input: '请检查文字、录音格式和内容长度。',
  audio: '该来源或模型不接收原声，录音未发送。',
  key: '服务拒绝了认证，请核对密钥和账号权限。',
  balance: '请核对该服务的余额或付款设置。',
  limit: '已达到该服务的用量或频率限制，请稍后再试。',
  rejected: '服务拒绝了请求，请核对模型和权限。',
  invalid: '未收到完整的文字回复。',
  network: '服务连接失败，未自动重发。',
  harness: '本机 Harness 没有完成请求，请核对本机模型和端口。',
  cancelled: '已停止。',
  timeout: '服务应答超时，未自动重发。'
});

export class ProviderError extends Error {
  constructor(code) {
    const safe = Object.hasOwn(messages, code) ? code : 'network';
    super(messages[safe]);
    this.name = safe === 'cancelled' ? 'AbortError' : 'ProviderError';
    this.code = safe;
    this.stack = this.name + ': ' + this.message;
  }
}
const fail = code => { throw new ProviderError(code); };
const clean = value => typeof value === 'string' ? value.trim() : '';
const identifier = value => typeof value === 'string' && /^[a-z0-9][\w.:-]{0,127}$/i.test(value) && !/^sk-/i.test(value);
const validKey = value => typeof value === 'string' && /^[A-Za-z0-9_~.+/=-]{8,1024}$/.test(value);

const canHear = (source, model) => source === 'openai' && model === 'gpt-6.3-astra';
const audioTypes = new Set(['audio/webm', 'audio/mp4', 'audio/ogg']);
const maxAudio = 4 * 1024 * 1024;

function audioPart(audio) {
  if (!audio || typeof audio !== 'object' || Array.isArray(audio)) fail('input');
  const { mime, data, duration } = audio;
  if (!audioTypes.has(mime) || !Number.isFinite(duration) || duration <= 0 || duration > 120 ||
      typeof data !== 'string' || !data || data.length % 4 || data.length > 4 * Math.ceil(maxAudio / 3)) fail('input');
  // The decoder also accepts whitespace and URL-safe variants. Only canonical
  // Base64 survives a round trip. Check the decoded size, including padding.
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > maxAudio || bytes.toString('base64') !== data) fail('input');
  return { type: 'input_audio', audio_url: 'data:' + mime + ';base64,' + data };
}

function cloudBody(source, model, instructions, prompt, audio) {
  const user = { role: 'user', content: prompt };
  if (audio) {
    user.content = prompt.trim() ? [{ type: 'input_text', text: prompt }, audio] : [audio];
  }
  if (source === 'deepseek') {
    return { model, stream: false, max_tokens: 8192, messages: [{ role: 'system', content: instructions }, user] };
  }
  return { model, instructions, store: false, stream: false, max_output_tokens: 8192, input: [user] };
}

function parseAnswer(source, value, model) {
  if (!value || value.error || typeof value.id !== 'string' || !/^[\w.:-]{1,256}$/.test(value.id) ||
      /^sk-/i.test(value.id)) fail('invalid');
  let text;
  if (source === 'deepseek') {
    if (!Array.isArray(value.choices) || value.choices.length !== 1) fail('invalid');
    const result = value.choices[0], message = result?.message;
    if (result?.finish_reason !== 'stop' || message?.role !== 'assistant' ||
        message.function_call != null || message.refusal ||
        (message.tool_calls != null && (!Array.isArray(message.tool_calls) || message.tool_calls.length))) fail('invalid');
    text = message.content;
  } else {
    if (value.status !== 'completed' || value.incomplete_details || !Array.isArray(value.output)) fail('invalid');
    const parts = [];
    let answer = false, progress = false;
    for (const item of value.output) {
      if (item?.type === 'reasoning') continue;
      if (item?.type !== 'message' || item.role !== 'assistant' ||
          (item.status != null && item.status !== 'completed') || !Array.isArray(item.content)) fail('invalid');
      if (answer) fail('invalid');
      if (item.phase === 'commentary') { progress = true; continue; }
      if (item.phase !== 'final_answer' && (item.phase != null || progress)) fail('invalid');
      answer = true;
      for (const part of item.content) {
        if (part?.type !== 'output_text' || typeof part.text !== 'string') fail('invalid');
        parts.push(part.text);
      }
    }
    text = parts.join('\n');
  }
  if (typeof text !== 'string' || !text.trim() || text.length > 48_000) fail('invalid');
  return { text: text.trim(), turnId: value.id, model };
}

// Count bytes after decompression. Do not read, log or forward an error page.
async function responseJSON(response, signal) {
  const max = 2 * 1024 * 1024;
  const reader = response?.body?.getReader();
  const cancel = () => { reader?.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (response?.status !== 200) {
      const status = response?.status;
      if (status === 401 || status === 403) fail('key');
      if (status === 402) fail('balance');
      if (status === 429) fail('limit');
      fail(status >= 500 ? 'network' : 'rejected');
    }
    if (!reader || response.redirected || !/^application\/json(?:;|$)/i.test(response.headers.get('content-type') || '') ||
        Number(response.headers.get('content-length')) > max) fail('invalid');
    let size = 0;
    const chunks = [];
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if ((size += value.byteLength) > max) fail('invalid');
      chunks.push(value);
    }
    try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { fail('invalid'); }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

export class ExternalProviders {
  #fetch;
  #cloud = new Map();
  #core;
  #life = new AbortController();

  constructor({ env = process.env, fetchImpl = fetch } = {}) {
    this.#fetch = fetchImpl;
    const read = k => Object.hasOwn(env, k) ? env[k] : undefined;
    const settings = [];
    if (read('ROOM_ENABLE_API') === '1') {
      for (const [source] of routes) {
        const prefix = 'ROOM_' + source.toUpperCase();
        const key = read(prefix + '_KEY'), model = read(prefix + '_MODEL');
        if (key || model) settings.push({ source, key, model });
      }
    }
    // A value pasted into the wrong field must not surface as another model.
    const keys = settings.map(row => clean(row.key)).filter(validKey);
    for (const row of settings) {
      try {
        if (keys.some(k => clean(row.model).includes(k))) fail('config');
        this.configure(row);
      } catch { this.#cloud.set(row.source, { note: messages.config }); }
    }
    this.#core = localHarness(env);
    if (keys.some(k => this.#core.model.includes(k))) {
      this.#core = { model: '', available: false, note: messages.config };
    }
  }

  list() {
    const result = [];
    for (const [id, route] of routes) {
      const item = this.#cloud.get(id), model = item?.model || route.model, available = !!item?.key;
      result.push({
        id, name: route.name, model, available, audio: available && canHear(id, model),
        note: this.#life.signal.aborted ? messages.closed : item?.note || (item?.key ? '已配置，调用可能单独计费。' : help)
      });
    }
    const { model = '', available = false, note = messages.closed } = this.#core || {};
    result.push({ id: 'harness', name: 'DeepSeek Harness', model, available, audio: false, note });
    return result;
  }

  configure(data) {
    if (this.#life.signal.aborted) fail('closed');
    const source = data?.source, route = routes.get(source);
    if (!route) fail('source');
    const model = data.model === undefined ? route.model : clean(data.model);
    const key = clean(data.key);
    if (!validKey(key) || !identifier(model) || model.includes(key) || this.#containsKey(model) ||
        this.list().some(item => item.model.includes(key))) fail('config');
    this.#cloud.get(source)?.life?.abort();
    this.#cloud.set(source, { key, model, life: new AbortController() });
    return this.list().find(item => item.id === source);
  }

  #containsKey(...values) {
    for (const { key } of this.#cloud.values()) {
      if (key && values.some(value => value.includes(key))) return true;
    }
    return false;
  }

  close() {
    this.#life.abort();
    this.#cloud.clear();
    this.#core = null;
    this.#fetch = null;
  }

  async ask(data) {
    if (this.#life.signal.aborted) fail('closed');
    if (data?.confirmed !== true) fail('confirm');
    const { source, model, instructions, prompt = '', signal, audio } = data;
    const route = routes.get(source), item = this.#cloud.get(source);
    if (!(route && item?.key) && !(source === 'harness' && this.#core?.available)) fail('source');
    if (model !== (route ? item.model : this.#core.model)) fail('model');
    if (audio != null && !canHear(source, model)) fail('audio');
    if (typeof instructions !== 'string' || !instructions.trim() || instructions.length > 3000 ||
        typeof prompt !== 'string' || (!prompt.trim() && audio == null) || prompt.length > 32_000 ||
        this.#containsKey(instructions, prompt) || (signal != null && !(signal instanceof AbortSignal))) fail('input');
    const timer = AbortSignal.timeout(120_000);
    const stop = AbortSignal.any([this.#life.signal, item?.life.signal, signal, timer].filter(Boolean));
    try {
      stop.throwIfAborted();
      let result;
      if (route) {
        const response = await this.#fetch(route.url, {
          method: 'POST', signal: stop, redirect: 'error', credentials: 'omit', cache: 'no-store',
          headers: { authorization: 'Bearer ' + item.key, accept: 'application/json', 'content-type': 'application/json' },
          body: JSON.stringify(cloudBody(source, model, instructions, prompt, audio == null ? null : audioPart(audio)))
        });
        result = parseAnswer(source, await responseJSON(response, stop), model);
      } else {
        result = await this.#core.invoke({ model, instructions, prompt, signal: stop, confirmed: true });
      }
      stop.throwIfAborted();
      if (this.#containsKey(result.text, result.turnId, result.model)) fail('invalid');
      return result;
    } catch (error) {
      if (signal?.aborted || this.#life.signal.aborted || item?.life.signal.aborted) fail('cancelled');
      if (timer.aborted) fail('timeout');
      if (error instanceof ProviderError) fail(error.code);
      fail(route ? 'network' : 'harness');
    }
  }
}
