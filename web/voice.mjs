// User-triggered input only. Neither path sends a message or invokes the other.
// The UI discloses the browser's possible remote recognition before dictate().
const MAX_BYTES = 4 * 1024 * 1024;
const MAX_MS = 120_000;
const TYPES = ['audio/webm', 'audio/mp4', 'audio/ogg'];
const FORMATS = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus',
  'audio/mp4;codecs=mp4a.40.2', ...TYPES];
const tooLarge = '录音大小超过上限，请缩短后重录。';
const interrupted = '录音中断，请重新录制。';
const unplayable = '无法播放这段语音。';
const recognition = () => globalThis.SpeechRecognition || globalThis.webkitSpeechRecognition;
const mime = value => value.split(';', 1)[0].trim().toLowerCase();

function formats() {
  try {
    if (globalThis.isSecureContext === false || !globalThis.navigator?.mediaDevices?.getUserMedia ||
        typeof globalThis.MediaRecorder !== 'function') return [];
    return FORMATS.filter(type => MediaRecorder.isTypeSupported(type));
  } catch { return []; }
}

function release(stream) {
  for (const track of stream?.getTracks() || []) {
    try { track.stop(); } catch { /* Keep releasing other tracks. */ }
  }
}

function encode(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64();
  let result = '';
  // 24,576 is divisible by three. Only the final block can need padding.
  for (let i = 0; i < bytes.length; i += 24576) {
    result += btoa(String.fromCharCode(...bytes.subarray(i, i + 24576)));
  }
  return result;
}

function decode({ data, mime, duration }) {
  if (!TYPES.includes(mime) || typeof data !== 'string' || !data || data.length % 4 ||
      data.length > 4 * Math.ceil(MAX_BYTES / 3) ||
      !Number.isFinite(duration) || duration <= 0 || duration > MAX_MS / 1000) throw Error();
  const raw = atob(data);
  if (!raw.length || raw.length > MAX_BYTES || btoa(raw) !== data) throw Error();
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

export class Voice {
  #callbacks;
  #session;
  #closed = false;

  constructor({ onError, onText, onClip, onStatus } = {}) {
    this.#callbacks = { onError, onText, onClip, onStatus };
  }

  supported() {
    return { record: formats().length > 0, dictate: globalThis.isSecureContext !== false &&
      typeof recognition() === 'function' };
  }

  #status(s, status, seconds = 0) {
    if (this.#session !== s) return;
    s.status = status;
    this.#callbacks.onStatus?.(status, seconds);
  }

  #begin(kind) {
    if (this.#closed || globalThis.document?.hidden) return;
    this.stop();
    if (this.#session || this.#closed) return;
    const s = this.#session = { kind, chunks: [], size: 0 };
    s.hide = () => { if (globalThis.document?.hidden) this.#end(s); };
    s.leave = () => this.#end(s);
    globalThis.document?.addEventListener('visibilitychange', s.hide);
    globalThis.addEventListener?.('pagehide', s.leave);
    if (kind !== 'play') {
      s.limit = setTimeout(() => this.#end(s, '等待麦克风超时，请重新开始。'), 30_000);
      this.#status(s, 'starting');
    }
    if (this.#session === s) return s;
  }

  #end(s, message, result) {
    if (!s || this.#session !== s) return;
    // Invalidate first. A late permission, stop event or playback rejection
    // must never affect a new recording, another room or a closed controller.
    this.#session = null;
    clearTimeout(s.limit);
    clearInterval(s.tick);
    globalThis.document?.removeEventListener('visibilitychange', s.hide);
    globalThis.removeEventListener?.('pagehide', s.leave);
    const { recorder, engine, player } = s;
    if (recorder) {
      recorder.ondataavailable = recorder.onerror = recorder.onstop = null;
      try { if (recorder.state !== 'inactive') recorder.stop(); } catch { /* Stop tracks below. */ }
    }
    this.#release(s);
    s.chunks.length = 0;
    if (engine) {
      engine.onstart = engine.onresult = engine.onerror = engine.onend = null;
      try { if (!s.ended) engine.abort(); } catch { /* Already ended. */ }
    }
    if (player) {
      player.onended = player.onerror = player.ontimeupdate = null;
      try { player.pause(); player.removeAttribute('src'); player.load(); } catch { /* Detached. */ }
    }
    if (s.url) URL.revokeObjectURL(s.url);
    this.#callbacks.onStatus?.('idle', 0);
    if (this.#closed || this.#session) return;
    if (message) this.#callbacks.onError?.(message);
    else if (result && s.kind === 'record') this.#callbacks.onClip?.(result);
    else if (result && s.kind === 'dictate') this.#callbacks.onText?.(result);
  }

  #release(s) {
    const stream = s.stream;
    s.stream = null;
    for (const track of stream?.getTracks() || []) track.removeEventListener?.('ended', s.lost);
    release(stream);
  }

  #active(s, status) {
    if (s !== this.#session || s.status !== 'starting') return;
    clearTimeout(s.limit);
    s.started = performance.now();
    s.tick = setInterval(() => {
      const seconds = Math.floor((performance.now() - s.started) / 1000);
      this.#status(s, status, Math.min(120, seconds));
    }, 1000);
    // Leave a small margin for timer jitter. An oversleep never turns into a
    // longer recording reported as 120 seconds.
    s.limit = setTimeout(() => { if (s === this.#session) this.finish(); }, MAX_MS - 100);
    this.#status(s, status);
  }

  start() {
    const s = this.#begin('record');
    if (!s) return;
    const choices = formats();
    if (!choices.length) return this.#end(s, '当前页面不支持录音，请检查浏览器和安全连接。');
    this.#record(s, choices).catch(() => this.#end(s, '无法开始录音，请检查麦克风。'));
  }

  async #record(s, choices) {
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false }); }
    catch (error) {
      const message = error?.name === 'NotAllowedError' ? '未获得麦克风权限。' :
        error?.name === 'NotFoundError' ? '没有找到麦克风。' : '无法使用麦克风。';
      return this.#end(s, message);
    }
    // Browsers do not offer an abort signal for a pending permission request.
    if (s !== this.#session) return release(stream);
    s.stream = stream;
    if (globalThis.document?.hidden) return this.#end(s);
    s.lost = () => this.#end(s, interrupted);
    for (const track of stream.getTracks()) {
      if (track.readyState === 'ended') return s.lost();
      track.addEventListener?.('ended', s.lost);
    }
    for (const mimeType of choices) {
      try {
        s.recorder = new MediaRecorder(stream, { mimeType, audioBitsPerSecond: 64000 });
        s.mime = mime(mimeType);
        break;
      } catch (error) {
        if (error?.name !== 'NotSupportedError') throw error;
      }
    }
    const recorder = s.recorder;
    if (!recorder) return this.#end(s, '当前浏览器不支持所需的录音格式。');
    recorder.ondataavailable = ({ data }) => {
      if (s !== this.#session || !data?.size) return;
      if ((s.size += data.size) > MAX_BYTES) return this.#end(s, tooLarge);
      if (data.type && mime(data.type) !== s.mime) return s.lost();
      s.chunks.push(data);
    };
    recorder.onerror = s.lost;
    recorder.onstop = () => this.#clip(s).catch(() => s.lost());
    recorder.start(1000);
    this.#active(s, 'recording');
  }

  async #clip(s) {
    if (s !== this.#session) return;
    if (s.status !== 'processing' || !s.size || mime(s.recorder.mimeType || s.mime) !== s.mime) {
      return this.#end(s, interrupted);
    }
    const bytes = new Uint8Array(await new Blob(s.chunks).arrayBuffer());
    if (s !== this.#session) return;
    if (bytes.length !== s.size || bytes.length > MAX_BYTES) return this.#end(s, interrupted);
    this.#end(s, null, { mime: s.mime, data: encode(bytes), duration: s.duration });
  }

  dictate() {
    const s = this.#begin('dictate');
    if (!s) return;
    const Recognition = recognition();
    if (!this.supported().dictate) return this.#end(s, '当前浏览器不支持听写，可用键盘输入。');
    try {
      const engine = s.engine = new Recognition();
      engine.lang = 'zh-CN';
      engine.continuous = true;
      engine.interimResults = false;
      engine.onstart = () => this.#active(s, 'listening');
      engine.onresult = event => {
        if (s !== this.#session) return;
        // Each event contains the cumulative result list, not just a delta.
        s.text = Array.from(event.results).filter(r => r.isFinal)
          .map(r => r[0]?.transcript || '').join('').trim();
      };
      engine.onerror = ({ error }) => {
        const reason = {
          'not-allowed': '未获得听写权限。',
          'service-not-allowed': '浏览器已停用听写服务。',
          'no-speech': '没有听到语音，请重试。',
          'audio-capture': '无法使用麦克风。',
          'network': '听写服务暂不可用。',
          'language-not-supported': '当前浏览器不支持中文听写。'
        };
        this.#end(s, Object.hasOwn(reason, error) ? reason[error] : '听写中断，请重新开始。');
      };
      engine.onend = () => {
        s.ended = true;
        this.#end(s, s.text ? null : '没有识别出文字，请重新听写。', s.text);
      };
      engine.start();
    } catch { this.#end(s, '无法开始听写，请检查浏览器权限。'); }
  }

  finish() {
    const s = this.#session;
    if (!s || s.kind === 'play' || s.status === 'processing') return;
    if (s.status === 'starting') return this.#end(s, '尚未开始，请在授权后重试。');
    const elapsed = performance.now() - s.started;
    if (s.kind === 'record') {
      if (elapsed < 350) return this.#end(s, '语音太短，请重新录制。');
      if (!Number.isFinite(elapsed) || elapsed > MAX_MS) return this.#end(s, '语音最长两分钟，请缩短后重录。');
      s.duration = Math.round(elapsed) / 1000;
    }
    clearInterval(s.tick);
    clearTimeout(s.limit);
    s.limit = setTimeout(() => this.#end(s, '处理语音超时，请重试。'), 5000);
    this.#status(s, 'processing', Math.floor(elapsed / 1000));
    if (s !== this.#session) return;
    try {
      if (s.engine) s.engine.stop();
      else { s.recorder.stop(); this.#release(s); }
    } catch { this.#end(s, '语音处理失败，请重试。'); }
  }

  play(clip) {
    if (this.#session?.kind === 'play' && this.#session.data === clip?.data) return this.stop();
    const s = this.#begin('play');
    if (!s) return;
    try {
      const blob = decode(clip);
      s.data = clip.data;
      s.url = URL.createObjectURL(blob);
      const player = s.player = new Audio(s.url);
      player.onended = () => this.#end(s);
      player.onerror = () => this.#end(s, unplayable);
      player.ontimeupdate = () => {
        const seconds = Math.floor(player.currentTime);
        if (seconds !== s.seconds) this.#status(s, 'playing', s.seconds = seconds);
      };
      s.limit = setTimeout(() => this.#end(s, unplayable), MAX_MS + 5000);
      this.#status(s, 'playing', s.seconds = 0);
      if (s === this.#session) Promise.resolve(player.play()).catch(() => this.#end(s, unplayable));
    } catch { this.#end(s, unplayable); }
  }

  stop() { if (this.#session?.kind === 'play') this.#end(this.#session); }
  cancel() { this.#end(this.#session); }
  close() { this.#closed = true; this.cancel(); this.#callbacks = {}; }
}
