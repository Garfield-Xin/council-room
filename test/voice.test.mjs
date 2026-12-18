import test from 'node:test';
import assert from 'node:assert/strict';
import { Voice } from '../web/voice.mjs';
import { readClip } from '../lib/clip.mjs';

const limit = 4 * 1024 * 1024;
const webm = Buffer.from('1a45dfa3001122334455ff01', 'hex');
const sample = { mime: 'audio/webm', data: webm.toString('base64'), duration: 1.8 };
const flush = () => new Promise(resolve => setImmediate(resolve));
const blob = (bytes = webm, type = 'audio/webm;codecs=opus') =>
  new Blob([new Uint8Array(bytes)], { type });

function replace(t, key, value) {
  const prior = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, key, prior);
    else delete globalThis[key];
  });
}

// No browser hardware, network, outside files or real playback. Every object
// touched by the controller is backed by a disposable in-memory test double.
function setup(t) {
  const f = {
    recordings: [], devices: [], asks: [], engines: [], players: [], urls: new Map(), revoked: [],
    statuses: [], errors: [], clips: [], texts: [], calls: [], document: new EventTarget(), page: new EventTarget(),
    types: ['audio/webm;codecs=opus'], clock: 0, timers: new Map(), lastTimer: 0
  };
  f.device = () => {
    const track = Object.assign(new EventTarget(), { stopped: 0, stop() { this.stopped++; } });
    const stream = { track, getTracks: () => [track] };
    f.devices.push(stream);
    return stream;
  };
  const devices = { getUserMedia(constraints) {
    f.asks.push(constraints);
    return f.permission ? f.permission() : Promise.resolve(f.device());
  } };
  class Recorder {
    static isTypeSupported(type) { return f.types.includes(type); }
    constructor(stream, options) {
      if (options.mimeType === f.rejectType) throw new DOMException('private details', 'NotSupportedError');
      this.stream = stream;
      this.mimeType = options.mimeType;
      this.state = 'inactive';
      f.recordings.push(this);
    }
    start() {
      if (f.startError) throw Error('private details');
      this.state = 'recording';
    }
    chunk(data) { this.ondataavailable?.({ data }); }
    stop() {
      if (f.stopError) throw Error('private details');
      this.state = 'inactive';
      if (f.holdStop) return;
      queueMicrotask(() => {
        if (f.tail) this.chunk(f.tail);
        this.onstop?.();
      });
    }
  }
  class Recognition {
    constructor() { f.engines.push(this); }
    start() {
      if (f.startError) throw Error('private details');
      if (!f.holdStart) this.onstart?.();
    }
    words(...pairs) {
      this.onresult?.({ results: pairs.map(([transcript, isFinal = true]) =>
        Object.assign([{ transcript }], { isFinal })) });
    }
    stop() { this.stopped = true; }
    abort() { this.aborted = true; this.onend?.(); }
  }
  class Player {
    constructor(url) { this.src = url; f.players.push(this); }
    play() { this.started = true; return f.playResult?.(); }
    pause() { this.paused = true; }
    removeAttribute(name) { delete this[name]; }
    load() { this.detached = true; }
  }
  const timer = (fn, ms, repeat = false) => {
    const id = ++f.lastTimer;
    f.timers.set(id, { fn, ms, repeat, at: f.clock + ms });
    return id;
  };
  f.advance = ms => {
    const until = f.clock + ms;
    for (;;) {
      const next = [...f.timers.entries()].filter(([, item]) => item.at <= until)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, item] = next;
      f.clock = item.at;
      if (item.repeat) item.at += item.ms;
      else f.timers.delete(id);
      item.fn();
    }
    f.clock = until;
  };
  replace(t, 'setTimeout', (fn, ms) => timer(fn, ms));
  replace(t, 'setInterval', (fn, ms) => timer(fn, ms, true));
  replace(t, 'clearTimeout', id => f.timers.delete(id));
  replace(t, 'clearInterval', id => f.timers.delete(id));
  replace(t, 'performance', { now: () => f.clock });
  replace(t, 'isSecureContext', true);
  replace(t, 'navigator', { mediaDevices: devices });
  replace(t, 'MediaRecorder', Recorder);
  replace(t, 'SpeechRecognition', Recognition);
  replace(t, 'webkitSpeechRecognition', undefined);
  replace(t, 'Audio', Player);
  replace(t, 'document', f.document);
  replace(t, 'addEventListener', f.page.addEventListener.bind(f.page));
  replace(t, 'removeEventListener', f.page.removeEventListener.bind(f.page));
  replace(t, 'URL', {
    createObjectURL(value) {
      const url = 'blob:test-' + (f.urls.size + f.revoked.length);
      f.urls.set(url, value);
      return url;
    },
    revokeObjectURL(url) { f.revoked.push(url); f.urls.delete(url); }
  });
  const voice = f.voice = new Voice({
    onStatus(state, seconds) { f.statuses.push([state, seconds]); f.calls.push(state); },
    onClip(clip) { f.clips.push(clip); f.calls.push('clip'); },
    onText(text) { f.texts.push(text); f.calls.push('text'); },
    onError(error) { f.errors.push(error); f.calls.push('error'); }
  });
  f.record = async () => { voice.start(); await flush(); return f.recordings.at(-1); };
  f.hidden = () => { f.document.hidden = true; f.document.dispatchEvent(new Event('visibilitychange')); };
  t.after(() => {
    voice.close();
    assert.equal(f.urls.size, 0);
    assert.equal(f.timers.size, 0);
    assert.ok(f.devices.every(d => d.track.stopped === 1));
    assert.ok(f.errors.every(e => typeof e === 'string' && /[\u4e00-\u9fff]/.test(e) && !e.includes('private')));
  });
  return f;
}

test('capability discovery never requests permission, starts recognition or plays audio', t => {
  const f = setup(t);
  assert.deepEqual(f.voice.supported(), { record: true, dictate: true });
  assert.deepEqual(f.calls, []);
  assert.deepEqual([f.asks.length, f.engines.length, f.players.length, f.timers.size], [0, 0, 0, 0]);
  globalThis.isSecureContext = false;
  assert.deepEqual(f.voice.supported(), { record: false, dictate: false });
  f.voice.start(); f.voice.dictate();
  assert.equal(f.errors.length, 2);
  assert.equal(f.asks.length + f.engines.length, 0);
  globalThis.isSecureContext = true;
  f.types = ['audio/wav'];
  globalThis.SpeechRecognition = undefined;
  assert.deepEqual(f.voice.supported(), { record: false, dictate: false });
});

test('original audio is delivered once as a draft after the final recorder chunk', async t => {
  const f = setup(t);
  const recorder = await f.record();
  f.voice.start(); f.voice.dictate(); f.voice.play(sample);
  assert.deepEqual(f.asks, [{ audio: true, video: false }]);
  assert.equal(f.engines.length + f.players.length, 0);
  recorder.chunk(blob(webm.subarray(0, -1)));
  f.tail = blob([1]);
  f.advance(1800);
  f.voice.finish(); f.voice.finish();
  assert.equal(f.devices[0].track.stopped, 1);
  assert.equal(f.clips.length, 0);
  await flush();
  assert.deepEqual(f.clips, [sample]);
  assert.deepEqual(readClip(f.clips[0]), sample);
  assert.deepEqual(f.statuses, [['starting', 0], ['recording', 0], ['recording', 1], ['processing', 1], ['idle', 0]]);
  assert.deepEqual(f.calls.slice(-2), ['idle', 'clip']);
  assert.deepEqual(f.texts, []);
  assert.deepEqual(f.errors, []);
});

test('release before permission and stale denial cannot revive or overwrite a later turn', async t => {
  const f = setup(t);
  const stale = Promise.withResolvers();
  f.permission = () => stale.promise;
  f.voice.start(); f.voice.finish();
  assert.deepEqual(f.statuses.at(-1), ['idle', 0]);
  assert.equal(f.timers.size, 0);
  const denied = Promise.withResolvers();
  f.permission = () => denied.promise;
  f.voice.start(); f.voice.cancel();
  f.permission = null;
  await f.record();
  const late = f.device();
  stale.resolve(late);
  denied.reject(Error('private details'));
  await flush();
  assert.equal(late.track.stopped, 1);
  assert.equal(f.recordings.length, 1);
  assert.equal(f.errors.length, 1);
  assert.equal(f.statuses.at(-1)[0], 'recording');
  f.voice.cancel();
  assert.deepEqual(f.clips, []);
});

test('cancel during processing, device removal, page hiding and close discard all pending output', async t => {
  const f = setup(t);
  let recorder = await f.record();
  recorder.chunk(blob()); f.advance(500); f.voice.finish();
  f.voice.cancel();
  await flush();
  recorder = await f.record();
  recorder.stream.track.dispatchEvent(new Event('ended'));
  assert.equal(f.errors.length, 1);
  recorder = await f.record();
  recorder.chunk(blob()); f.hidden();
  f.voice.start(); f.voice.dictate();
  assert.equal(f.asks.length, 3);
  f.document.hidden = false;
  const pending = Promise.withResolvers();
  f.permission = () => pending.promise;
  f.voice.start(); f.voice.close(); f.voice.close();
  const count = f.calls.length;
  pending.resolve(f.device());
  await flush();
  f.voice.play(sample); f.voice.start(); f.voice.dictate(); f.voice.finish();
  assert.equal(f.calls.length, count);
  assert.equal(f.asks.length, 4);
  assert.deepEqual(f.clips, []);
  assert.deepEqual(f.texts, []);
});

test('only supported containers survive, with standard padding even without native toBase64', async t => {
  const f = setup(t);
  const original = Object.getOwnPropertyDescriptor(Uint8Array.prototype, 'toBase64');
  if (original) {
    Object.defineProperty(Uint8Array.prototype, 'toBase64', { value: undefined, configurable: true });
    t.after(() => Object.defineProperty(Uint8Array.prototype, 'toBase64', original));
  }
  f.types.push('audio/mp4;codecs=mp4a.40.2');
  f.rejectType = f.types[0];
  const bytes = Buffer.alloc(24577, 255);
  bytes.write('ftyp', 4);
  let recorder = await f.record();
  recorder.chunk(blob(bytes, f.types[1]));
  f.advance(350); f.voice.finish(); await flush();
  assert.deepEqual(f.clips[0], { mime: 'audio/mp4', data: bytes.toString('base64'), duration: 0.35 });
  f.types = ['audio/ogg'];
  recorder = await f.record();
  const ogg = Buffer.from('OggS012345');
  recorder.chunk(blob(ogg, 'audio/ogg'));
  f.advance(520); f.voice.finish(); await flush();
  assert.deepEqual(f.clips[1], { mime: 'audio/ogg', data: ogg.toString('base64'), duration: 0.52 });
  for (const clip of f.clips) assert.deepEqual(readClip(clip), clip);
  recorder = await f.record();
  recorder.chunk(blob([255], 'audio/wav'));
  assert.equal(f.errors.length, 1);
  assert.equal(f.clips.length, 2);
});

test('exact size limit works, cumulative overflow including the final chunk is discarded', async t => {
  const f = setup(t);
  const payload = new Blob([webm, new Uint8Array(limit - webm.length)]);
  let recorder = await f.record();
  recorder.chunk(payload);
  f.advance(1000); f.voice.finish(); await flush();
  assert.equal(Buffer.from(readClip(f.clips[0]).data, 'base64').length, limit);
  recorder = await f.record();
  recorder.chunk(payload);
  f.tail = blob([1]);
  f.advance(1000); f.voice.finish(); await flush();
  assert.equal(f.clips.length, 1);
  assert.equal(f.errors.length, 1);
});

test('silence, short press, overrun, missing stop event and missing permission never strand the recorder', async t => {
  const f = setup(t);
  await f.record(); f.advance(600); f.voice.finish(); await flush();
  await f.record(); f.advance(349); f.voice.finish();
  await f.record(); f.clock += 121000; f.voice.finish();
  f.holdStop = true;
  await f.record(); f.advance(1000); f.voice.finish(); f.advance(5000);
  f.permission = () => new Promise(() => {});
  f.voice.start(); f.advance(30000);
  assert.equal(f.errors.length, 5);
  assert.deepEqual(f.statuses.at(-1), ['idle', 0]);
  assert.equal(f.clips.length, 0);
});

test('two-minute guard turns a valid clip into a single draft and stops all tracks', async t => {
  const f = setup(t);
  const recorder = await f.record();
  recorder.chunk(blob());
  f.advance(120000);
  await flush();
  f.voice.finish();
  assert.equal(f.clips.length, 1);
  assert.ok(f.clips[0].duration <= 120 && f.clips[0].duration > 119);
  assert.equal(f.devices[0].track.stopped, 1);
});

test('permission, startup and runtime failures are safe and never fall back to dictation', async t => {
  const f = setup(t);
  f.permission = async () => { throw new DOMException('private details', 'NotAllowedError'); };
  await f.record();
  f.permission = null; f.startError = true;
  await f.record();
  f.startError = false;
  const recorder = await f.record(); recorder.onerror();
  f.stopError = true; await f.record(); f.advance(600); f.voice.finish();
  assert.equal(f.errors.length, 4);
  assert.equal(f.engines.length + f.clips.length, 0);
});

test('Chinese dictation emits final text only, once, including late results after finish', t => {
  const f = setup(t);
  globalThis.webkitSpeechRecognition = globalThis.SpeechRecognition;
  globalThis.SpeechRecognition = undefined;
  f.voice.dictate(); f.voice.start(); f.voice.dictate();
  const [engine] = f.engines;
  assert.equal(f.engines.length, 1);
  assert.equal(engine.lang, 'zh-CN');
  assert.equal(engine.interimResults, false);
  assert.equal(engine.continuous, true);
  engine.words(['先讨论'], ['猜测', false]);
  f.advance(1150); f.voice.finish(); f.voice.finish();
  assert.equal(engine.stopped, true);
  assert.deepEqual(f.texts, []);
  engine.words(['先讨论'], ['再决定'], ['未定稿', false]);
  engine.onend();
  assert.deepEqual(f.texts, ['先讨论再决定']);
  assert.deepEqual(f.calls.slice(-2), ['idle', 'text']);
  assert.equal(f.asks.length + f.clips.length, 0);
  assert.equal(f.errors.length, 0);
});

test('cancel, page exit and permission delays abort dictation without publishing results', t => {
  const f = setup(t);
  f.voice.dictate();
  const engine = f.engines[0];
  engine.words(['取消']);
  const stale = engine.onend;
  f.voice.cancel();
  assert.ok(engine.aborted);
  f.voice.dictate(); stale();
  assert.equal(f.statuses.at(-1)[0], 'listening');
  f.page.dispatchEvent(new Event('pagehide'));
  assert.ok(f.engines[1].aborted);
  f.holdStart = true;
  f.voice.dictate(); f.voice.finish();
  assert.ok(f.engines[2].aborted);
  assert.equal(f.texts.length, 0);
  assert.equal(f.errors.length, 1);
});

test('interim text, recognition errors and timed out stops do not become messages or recordings', t => {
  const f = setup(t);
  f.voice.dictate(); f.engines[0].words(['临时', false]); f.engines[0].onend();
  f.voice.dictate(); f.engines[1].onerror({ error: 'private details' });
  f.voice.dictate(); f.voice.finish(); f.advance(5000);
  assert.deepEqual(f.texts, []);
  assert.equal(f.errors.length, 3);
  assert.equal(f.asks.length, 0);
});

test('playback uses only local Blob URLs and revokes on toggle, replacement, end, error and close', async t => {
  const f = setup(t);
  f.voice.play(sample);
  const [first] = f.players;
  assert.ok(first.started);
  assert.deepEqual(Buffer.from(await f.urls.get(first.src).arrayBuffer()), webm);
  first.currentTime = 1.2; first.ontimeupdate();
  assert.deepEqual(f.statuses.at(-1), ['playing', 1]);
  f.voice.play({ ...sample });
  assert.ok(first.paused && first.detached);
  f.voice.play(sample); f.voice.play({ ...sample, data: '/w==' });
  f.players[2].onended();
  f.voice.play(sample); f.players[3].onerror();
  f.voice.play(sample); f.voice.stop();
  f.voice.play(sample); f.voice.close();
  assert.equal(f.revoked.length, 6);
  assert.equal(f.errors.length, 1);
  assert.equal(f.asks.length, 0);
  assert.equal(f.urls.size, 0);
});

test('invalid previews never reach a player and a late autoplay rejection cannot stop a recording', async t => {
  const f = setup(t);
  for (const change of [
    { mime: 'audio/wav' }, { data: 'data:audio/webm;base64,AP8B' }, { data: 'AP8B    ' },
    { data: '/x==' }, { data: 'AP8' }, { data: 'A'.repeat(4 * Math.ceil(limit / 3)) },
    { duration: 121 }, { duration: NaN }, { duration: 0 }
  ]) f.voice.play({ ...sample, ...change });
  assert.equal(f.players.length, 0);
  const deferred = Promise.withResolvers();
  f.playResult = () => deferred.promise;
  f.voice.play(sample);
  await f.record();
  deferred.reject(Error('private details'));
  await flush();
  assert.equal(f.statuses.at(-1)[0], 'recording');
  assert.equal(f.errors.length, 9);
  assert.equal(f.revoked.length, 1);
  f.voice.cancel();
});
