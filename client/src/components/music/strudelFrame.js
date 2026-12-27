/**
 * The sandboxed players behind the Music Designer's "Code" engine (CodePanel).
 *
 * The LLM writes the track as Strudel or Tone.js code, and that code is
 * arbitrary JavaScript. It never runs in the PortOS origin. The panel mounts
 * `buildStrudelFrameDoc()` or `buildToneFrameDoc()` as the `srcdoc` of an
 * `<iframe sandbox="allow-scripts">` (no `allow-same-origin`), so the frame has
 * an opaque origin: no PortOS cookies, storage, or DOM. Both documents' CSP
 * adds `connect-src 'none'`, so code in the frame can't call the PortOS API
 * (which sends no CORS restrictions) or anything else over fetch, XHR,
 * WebSocket, or beacon. The only script either may load is its own pinned
 * bundle, checked against its SRI hash. Strudel is AGPL-3.0, so it is fetched
 * at runtime from the CDN rather than vendored into this repository; Tone.js
 * is MIT but is fetched the same way for one consistent, auditable path.
 *
 * Protocol (postMessage; every message carries `source: CODE_FRAME_SOURCE`,
 * shared by both frame documents):
 *   panel → frame  { type: 'play', code } · { type: 'update', code } · { type: 'stop' }
 *                  { type: 'record', code, seconds, recordingId }
 *                  { type: 'palette', sounds }           Strudel only; local WAV ArrayBuffers
 *   frame → panel  { type: 'ready' }
 *                  { type: 'state', state: 'playing' | 'stopped' | 'recording' | 'blocked' }
 *                  { type: 'error', message }
 *                  { type: 'warning', message }
 *                  { type: 'progress', seconds }       while recording
 *                  { type: 'meter', bins, lo, hi, time, sampleRate }  about 16 times a second while
 *                                  there is sound: byte spectrum bins, the output's min and max
 *                                  sample, and the audio clock, for the studio deck
 *                  { type: 'recorded', wav, durationSec, recordingId }  wav: a transferred ArrayBuffer
 *
 * Recording taps the frame's audio graph. Before either bundle loads, the
 * frame wraps `AudioNode.prototype.connect` so every connection into an
 * AudioContext's destination is mirrored into a capture node. That node
 * collects real-time PCM, and the frame encodes it as a 16-bit stereo WAV.
 * The tap works for any Web Audio library, which is what lets the same
 * bootstrap serve both Strudel and Tone.js without change.
 */

import { CODE_PALETTE_SCHEME } from './codePalette';

export const STRUDEL_VERSION = '1.3.0';
export const STRUDEL_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/@strudel/web@${STRUDEL_VERSION}/dist/index.js`;
// sha384 of STRUDEL_BUNDLE_URL. Bump it together with STRUDEL_VERSION.
export const STRUDEL_BUNDLE_INTEGRITY = 'sha384-Be7toEZy01lox8utUZEOBM2nCd1jVX8R9A3YwfZ7j5kBTv/MKy+LlCbTWqE97W8x';

export const TONE_VERSION = '15.5.42';
export const TONE_BUNDLE_URL = `https://cdn.jsdelivr.net/npm/tone@${TONE_VERSION}/build/Tone.js`;
// sha384 of TONE_BUNDLE_URL. Bump it together with TONE_VERSION.
export const TONE_BUNDLE_INTEGRITY = 'sha384-rpNzF3PRX6H+JanjHDJjUnsohhGj57xP3C6y5EZqp7BC7RBHSzYPW7NHGl0hPrul';

export const CODE_FRAME_SOURCE = 'portos-code-frame';

// Both frame documents share this policy shape. Scripts may run (and `eval`,
// which Strudel's transpiler needs and Tone.js code is run through; `data:`
// covers Strudel's bundled AudioWorklet modules), but nothing may reach the
// network except the one pinned bundle for that language.
const buildFrameCsp = (bundleUrl) => [
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' data: ${bundleUrl}`,
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const FRAME_CSP = buildFrameCsp(STRUDEL_BUNDLE_URL);
const TONE_FRAME_CSP = buildFrameCsp(TONE_BUNDLE_URL);

/** How often a frame reports its spectrum and output level to the studio deck. */
export const FRAME_METER_MS = 60;

const CAPTURE_WORKLET_NAME = 'portos-pcm-capture';
const CAPTURE_WORKLET_SOURCE = `
class PortosPcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.active = false;
    this.id = 0;
    this.remaining = 0;
    this.batchSize = 4096;
    this.left = null;
    this.right = null;
    this.offset = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === 'start') {
        this.id = msg.id || 0;
        this.remaining = Math.max(0, Number(msg.limit) || 0);
        this.active = this.remaining > 0;
        this.left = null;
        this.right = null;
        this.offset = 0;
      } else if (msg.type === 'stop') {
        this.active = false;
        this.remaining = 0;
        this.left = null;
        this.right = null;
        this.offset = 0;
      }
    };
  }
  flush() {
    if (this.offset <= 0 || !this.left || !this.right) return;
    const left = this.offset === this.left.length ? this.left : this.left.slice(0, this.offset);
    const right = this.offset === this.right.length ? this.right : this.right.slice(0, this.offset);
    this.left = null;
    this.right = null;
    this.offset = 0;
    this.port.postMessage({ id: this.id, left, right }, [left.buffer, right.buffer]);
  }
  process(inputs, outputs) {
    if (!this.active) return true;
    const input = inputs[0];
    const srcL = input && input.length > 0 ? input[0] : null;
    const srcR = input && input.length > 1 && input[1] ? input[1] : srcL;
    const quantum = (srcL && srcL.length) || (outputs && outputs[0] && outputs[0][0] && outputs[0][0].length) || 128;
    const total = Math.min(quantum, this.remaining);
    let pos = 0;
    while (pos < total) {
      if (!this.left) {
        const size = Math.min(this.batchSize, this.remaining);
        this.left = new Float32Array(size);
        this.right = new Float32Array(size);
        this.offset = 0;
      }
      const take = Math.min(total - pos, this.left.length - this.offset);
      if (srcL) {
        this.left.set(srcL.subarray(pos, pos + take), this.offset);
        this.right.set(srcR.subarray(pos, pos + take), this.offset);
      }
      this.offset += take;
      this.remaining -= take;
      pos += take;
      if (this.offset === this.left.length) this.flush();
    }
    if (this.remaining <= 0) {
      this.flush();
      this.active = false;
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(CAPTURE_WORKLET_NAME)}, PortosPcmCaptureProcessor);
`;

// Runs inside the frame BEFORE the bundle, so the destination tap is in place
// before Strudel builds its audio graph. Kept as plain ES2020 source text.
const FRAME_BOOTSTRAP = `
(() => {
  'use strict';
  const SOURCE = ${JSON.stringify(CODE_FRAME_SOURCE)};
  const WORKLET_NAME = ${JSON.stringify(CAPTURE_WORKLET_NAME)};
  const WORKLET_URL = 'data:text/javascript,' + encodeURIComponent(${JSON.stringify(CAPTURE_WORKLET_SOURCE)});
  const post = (msg, transfer) => parent.postMessage({ source: SOURCE, ...msg }, '*', transfer || []);
  const origConnect = AudioNode.prototype.connect;
  const taps = new WeakMap();
  const worklets = new WeakMap();
  let capture = null;
  let captureSeq = 0;

  const tapFor = (ctx) => {
    let tap = taps.get(ctx);
    if (tap) return tap;
    tap = ctx.createGain();
    // The studio deck draws from these: a spectrum and the output's swing, posted while there is sound.
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    origConnect.call(tap, analyser);
    const bins = new Uint8Array(analyser.frequencyBinCount);
    const wave = new Float32Array(analyser.fftSize);
    let quiet = 0;
    setInterval(() => {
      if (ctx.state !== 'running') return;
      analyser.getFloatTimeDomainData(wave);
      let lo = 0;
      let hi = 0;
      for (let i = 0; i < wave.length; i += 1) {
        if (wave[i] < lo) lo = wave[i];
        else if (wave[i] > hi) hi = wave[i];
      }
      quiet = hi - lo < 0.0001 ? quiet + 1 : 0;
      if (quiet > 30) return;
      analyser.getByteFrequencyData(bins);
      post({ type: 'meter', bins: bins.slice(), lo, hi, time: ctx.currentTime, sampleRate: ctx.sampleRate });
    }, ${FRAME_METER_MS});
    taps.set(ctx, tap);
    return tap;
  };

  const ensureWorklet = (ctx, tap) => {
    let entry = worklets.get(ctx);
    if (entry) return entry;
    if (!ctx.audioWorklet || typeof ctx.audioWorklet.addModule !== 'function') {
      return Promise.reject(new Error('AudioWorklet is not supported in this browser.'));
    }
    entry = ctx.audioWorklet.addModule(WORKLET_URL).then(() => {
      const node = new AudioWorkletNode(ctx, WORKLET_NAME, {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      const mute = ctx.createGain();
      mute.gain.value = 0;
      origConnect.call(tap, node);
      origConnect.call(node, mute);
      origConnect.call(mute, ctx.destination);
      node.port.onmessage = (event) => {
        const data = event.data;
        if (!capture || capture.ctx !== ctx || !data || data.id !== capture.id || !data.left || !data.right) return;
        const n = Math.min(data.left.length, capture.limit - capture.frames);
        if (n <= 0) return;
        capture.left.push(n === data.left.length ? data.left : data.left.subarray(0, n));
        capture.right.push(n === data.right.length ? data.right : data.right.subarray(0, n));
        capture.frames += n;
      };
      return node;
    }).catch((err) => {
      worklets.delete(ctx);
      throw err;
    });
    worklets.set(ctx, entry);
    return entry;
  };

  AudioNode.prototype.connect = function connect(destination, ...rest) {
    const result = origConnect.call(this, destination, ...rest);
    if (destination instanceof AudioDestinationNode) origConnect.call(this, tapFor(destination.context), rest[0] || 0);
    return result;
  };

  window.__portosCapture = {
    post,
    async start(ctx, seconds) {
      const seq = ++captureSeq;
      const tap = tapFor(ctx);
      const node = await ensureWorklet(ctx, tap);
      if (seq !== captureSeq) return null;
      const limit = Math.round(seconds * ctx.sampleRate);
      capture = { id: seq, ctx, node, left: [], right: [], frames: 0, limit };
      node.port.postMessage({ type: 'start', id: seq, limit });
      return capture;
    },
    cancel() {
      captureSeq += 1;
      if (capture && capture.node) capture.node.port.postMessage({ type: 'stop' });
      capture = null;
    },
    finish() {
      captureSeq += 1;
      const done = capture;
      if (done && done.node) done.node.port.postMessage({ type: 'stop' });
      capture = null;
      return done;
    },
  };
})();
`;

// Runs inside the Strudel frame BEFORE the bundle, right next to the audio tap.
// Answers only local `portos-palette:` URLs from parent-posted WAV buffers;
// every other URL delegates to the original `fetch`, which `connect-src 'none'`
// rejects. Tone.js never loads this script.
const STRUDEL_PALETTE_BOOTSTRAP = `
(() => {
  'use strict';
  const SCHEME = ${JSON.stringify(CODE_PALETTE_SCHEME)};
  const buffers = new Map();
  const origFetch = typeof window.fetch === 'function' ? window.fetch.bind(window) : null;

  window.fetch = function fetch(input, init) {
    const url = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.href : (input && typeof input.url === 'string' ? input.url : ''));
    if (url.startsWith(SCHEME)) {
      const name = url.slice(SCHEME.length);
      const buf = buffers.get(name);
      if (!buf) return Promise.reject(new TypeError('Unknown local palette sound: ' + name));
      return Promise.resolve(new Response(buf.slice(0), { status: 200, headers: { 'Content-Type': 'audio/wav' } }));
    }
    if (!origFetch) return Promise.reject(new TypeError('fetch is not available'));
    return origFetch(input, init);
  };

  window.__portosPalette = {
    scheme: SCHEME,
    set(sounds) {
      buffers.clear();
      if (!sounds || typeof sounds !== 'object') return;
      for (const [name, buf] of Object.entries(sounds)) {
        if (buf instanceof ArrayBuffer && buf.byteLength > 44) buffers.set(name, buf);
      }
    },
    hasAny() { return buffers.size > 0; },
    names() { return Array.from(buffers.keys()); },
  };
})();
`;

// Runs after either bundle and owns the panel protocol and audio lifecycle.
const FRAME_CONTROLLER = `
  const encodeWav = (take) => {
    const frames = take.frames;
    const buffer = new ArrayBuffer(44 + frames * 4);
    const view = new DataView(buffer);
    const text = (offset, value) => { for (let i = 0; i < value.length; i += 1) view.setUint8(offset + i, value.charCodeAt(i)); };
    const rate = take.ctx.sampleRate;
    text(0, 'RIFF'); view.setUint32(4, 36 + frames * 4, true); text(8, 'WAVE');
    text(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 2, true);
    view.setUint32(24, rate, true); view.setUint32(28, rate * 4, true); view.setUint16(32, 4, true); view.setUint16(34, 16, true);
    text(36, 'data'); view.setUint32(40, frames * 4, true);
    let offset = 44;
    let peak = 0;
    for (let c = 0; c < take.left.length; c += 1) {
      const left = take.left[c];
      const right = take.right[c];
      for (let i = 0; i < left.length; i += 1) {
        const l = Math.max(-1, Math.min(1, left[i]));
        const r = Math.max(-1, Math.min(1, right[i]));
        peak = Math.max(peak, Math.abs(l), Math.abs(r));
        view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true);
        view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true);
        offset += 4;
      }
    }
    return { buffer, peak };
  };

const mount = (createEngine) => {
  const { post, start, cancel, finish } = window.__portosCapture;
  const statusEl = document.getElementById('status');
  const unlockEl = document.getElementById('unlock');
  const show = (text) => { statusEl.textContent = text; };
  const messageOf = (err) => {
    const text = String((err && err.message) || err || 'Unknown error');
    const locLine = err && typeof err === 'object' ? (err.loc?.line ?? err.lineNumber) : null;
    const withLine = Number.isInteger(locLine) && locLine > 0 && !/\\bline\\s*:?\\s*\\d+\\b|\\(\\d+:\\d+\\)|:\\d+:\\d+\\b/i.test(text)
      ? text + ' (line ' + locLine + ')'
      : text;
    return withLine.slice(0, 600);
  };
  const fail = (err) => {
    const message = messageOf(err);
    show('Error: ' + message);
    post({ type: 'error', message });
  };
  const setState = (state) => { post({ type: 'state', state }); };

  window.addEventListener('error', (event) => fail(event.error || event.message));
  window.addEventListener('unhandledrejection', (event) => fail(event.reason));

  let recording = null;
  const engine = createEngine({ post, show, fail, setState, isRecording: () => recording !== null });
  if (!engine) return;

  // Some browsers require a gesture in the frame itself. Keep the latest
  // pending action for the unlock button and discard it on Stop.
  let pending = null;
  const whenAudible = async (action) => {
    await engine.ready;
    const ctx = engine.context();
    if (ctx.state !== 'running') {
      await Promise.race([engine.resume().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 800))]);
    }
    if (ctx.state === 'running') return action();
    pending = action;
    unlockEl.hidden = false;
    show('Click here to allow audio');
    setState('blocked');
  };
  unlockEl.addEventListener('click', async () => {
    try {
      await engine.resume();
      unlockEl.hidden = true;
      const action = pending;
      pending = null;
      await action?.();
    } catch (err) { fail(err); }
  });

  const stopRecording = () => {
    if (!recording) return;
    clearInterval(recording.timer);
    recording = null;
    cancel();
  };

  const play = (code) => whenAudible(async () => {
    stopRecording();
    show('Playing');
    await engine.play(code);
  });

  const stop = () => {
    pending = null;
    unlockEl.hidden = true;
    stopRecording();
    engine.stop();
    show('Stopped');
    setState('stopped');
  };

  const record = (code, seconds, recordingId) => whenAudible(async () => {
    stopRecording();
    engine.stop();
    const ctx = engine.context();
    const current = { timer: 0 };
    recording = current;
    let take;
    try {
      take = await start(ctx, seconds);
    } catch (err) {
      if (recording === current) {
        recording = null;
        fail(err);
        setState('stopped');
      }
      return;
    }
    if (recording !== current || !take) return;
    const startedAt = Date.now();
    setState('recording');
    show('Recording');
    let played;
    try {
      played = await engine.evaluate(code);
    } catch (err) {
      if (recording === current) fail(err);
    }
    if (recording !== current) return;
    if (!played) {
      stopRecording();
      engine.stop();
      setState('stopped');
      return;
    }
    current.timer = setInterval(() => {
      post({ type: 'progress', seconds: take.frames / ctx.sampleRate });
      const stalled = Date.now() - startedAt > (seconds + 15) * 1000;
      if (take.frames < take.limit && !stalled) return;
      clearInterval(current.timer);
      recording = null;
      engine.stop();
      const done = finish();
      if (stalled || !done || done.frames === 0) { fail('The recording stalled before it finished. Try again.'); setState('stopped'); return; }
      const { buffer, peak } = encodeWav(done);
      if (peak < 0.0005) { fail('The code played only silence, so there is nothing to save.'); setState('stopped'); return; }
      show('Recorded');
      post({ type: 'recorded', wav: buffer, durationSec: done.frames / ctx.sampleRate, recordingId }, [buffer]);
      setState('stopped');
    }, 250);
  });

  window.addEventListener('message', async (event) => {
    if (event.source !== parent) return;
    const msg = event.data || {};
    const code = typeof msg.code === 'string' ? msg.code : '';
    try {
      switch (msg.type) {
        case 'palette': engine.palette?.(msg.sounds); return;
        case 'stop': stop(); return;
        case 'update': await engine.update?.(code); return;
        case 'play':
        case 'record':
          if (!code.trim()) { fail('There is no code to run.'); return; }
          if (msg.type === 'play') await play(code);
          else await record(code, Math.max(1, Math.min(600, Number(msg.seconds) || 30)), msg.recordingId);
          return;
      }
    } catch (err) { fail(err); }
  });

  Promise.resolve(engine.ready).then(() => { show('Ready'); post({ type: 'ready' }); }, fail);
};
`;

const STRUDEL_ENGINE = `
mount(({ post, show, fail, setState, isRecording }) => {
  let failed = false;
  const onEvalError = (err) => {
    failed = true;
    fail(err);
  };
  // Strudel reports scheduler and sound errors through its logger, not by throwing.
  document.addEventListener('strudel.log', (event) => {
    const detail = event.detail || {};
    if (detail.type === 'error' || /\\berror\\b/i.test(String(detail.message || ''))) onEvalError(detail.message);
  });

  const lib = window.strudel;
  if (!lib || typeof lib.initStrudel !== 'function') {
    fail('Could not load the Strudel engine from cdn.jsdelivr.net. Check the network connection and reload.');
    return;
  }

  let playing = false;
  let evalSeq = 0;
  const ready = lib.initStrudel({
    onEvalError,
    onToggle: (started) => {
      playing = !isRecording() && !!started;
      if (!isRecording()) setState(started ? 'playing' : 'stopped');
    },
  });

  const localPalette = window.__portosPalette;
  let paletteRegistered = false;
  const ensurePaletteRegistered = async () => {
    if (paletteRegistered || !localPalette || !localPalette.hasAny()) return;
    if (typeof lib.samples !== 'function') return;
    const map = {};
    for (const name of localPalette.names()) {
      const url = localPalette.scheme + name;
      map[name] = name === 'pluck' ? { c3: url } : url;
    }
    try {
      await lib.samples(map);
      paletteRegistered = true;
    } catch {
      paletteRegistered = true;
      post({ type: 'warning', message: 'Local drum and pluck sounds could not be loaded; built-in synths still work.' });
    }
  };

  const evaluate = async (code) => {
    failed = false;
    await ensurePaletteRegistered();
    try {
      await lib.evaluate(code, true);
    } catch (err) {
      if (!failed) onEvalError(err);
    }
    return !failed;
  };

  return {
    ready,
    context: () => lib.getAudioContext(),
    resume: () => lib.getAudioContext().resume(),
    evaluate,
    async play(code) {
      const wasPlaying = playing;
      evalSeq += 1;
      if (await evaluate(code)) {
        playing = true;
        setState('playing');
      } else if (!wasPlaying) {
        playing = false;
        lib.hush();
        setState('stopped');
      }
    },
    async update(code) {
      if (!playing || isRecording()) return;
      if (!code.trim()) { fail('There is no code to run.'); return; }
      const seq = ++evalSeq;
      if (await evaluate(code)) {
        if (seq !== evalSeq || !playing || isRecording()) return;
        show('Playing');
        setState('playing');
      }
    },
    stop() {
      evalSeq += 1;
      playing = false;
      lib.hush();
    },
    palette(sounds) {
      if (!localPalette) return;
      localPalette.set(sounds);
      paletteRegistered = false;
    },
  };
});
`;

const controllerScript = (engine) => `<script>(() => {
  'use strict';
  ${FRAME_CONTROLLER}
  ${engine}
})();</script>`;

const buildFrameDoc = ({ csp, status, bootstrap = '', bundle, integrity, engine }) => `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style>
  html, body { margin: 0; height: 100%; background: transparent; color: #9ca3af; font: 12px/1.4 ui-sans-serif, system-ui, sans-serif; }
  body { display: flex; align-items: center; gap: 8px; padding: 0 8px; overflow: hidden; }
  #status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  #unlock { font: inherit; padding: 4px 10px; border-radius: 6px; border: 1px solid #6b7280; background: #1f2937; color: #fff; cursor: pointer; }
</style></head>
<body>
<button id="unlock" type="button" hidden>Enable audio</button>
<span id="status">${status}</span>
<script>${FRAME_BOOTSTRAP}</script>${bootstrap}
<script src="${bundle}" integrity="${integrity}" crossorigin="anonymous"></script>
${controllerScript(engine)}
</body></html>`;

// Tone has no built-in reset. Reuse its AudioContext and Transport and
// dispose the nodes tracked through the constructor proxy before each run.

const TONE_ENGINE = `
mount(({ fail, setState }) => {
  const Tone = window.Tone;
  if (!Tone || typeof Tone.getTransport !== 'function') {
    fail('Could not load the Tone.js engine from cdn.jsdelivr.net. Check the network connection and reload.');
    return;
  }

  // Every instance the sandboxed code constructs through this proxy is
  // tracked so the NEXT run can dispose it; property access that is not a
  // "new"-able class (functions, Transport, getContext, ...) passes through.
  const created = new Set();
  const ctorProxies = new WeakMap();
  const trackedTone = new Proxy(Tone, {
    get(target, prop) {
      const value = target[prop];
      if (typeof value !== 'function' || typeof value.prototype?.dispose !== 'function') return value;
      let proxy = ctorProxies.get(value);
      if (!proxy) {
        proxy = new Proxy(value, {
          construct(ctor, args, newTarget) {
            const instance = Reflect.construct(ctor, args, newTarget);
            created.add(instance);
            return instance;
          },
        });
        ctorProxies.set(value, proxy);
      }
      return proxy;
    },
  });

  const disposePrevious = () => {
    for (const instance of created) { try { instance.dispose(); } catch (err) { /* already disposed */ } }
    created.clear();
  };

  const resetTransport = () => {
    const transport = Tone.getTransport();
    transport.stop(0);
    transport.cancel(0);
    transport.position = 0;
  };

  // The Function constructor decides what can run. A classic worker can
  // report a missing source line without introducing declarations in the
  // player. If its wrapper compiles, the leading throw stops it before
  // any song statements can execute, even if the wrapper closes early.
  const probeSyntaxLine = (code) => {
    const source = 'throw 0; (function anonymous(Tone\\n) {\\n' + code + '\\n})';
    let worker;
    try {
      worker = new Worker('data:text/javascript,' + encodeURIComponent(source));
    } catch {
      return undefined;
    }
    return new Promise((resolve) => {
      const finish = (line) => {
        clearTimeout(timeout);
        worker.terminate();
        resolve(line);
      };
      // Some browsers report only a generic Event when a worker fails to load.
      const timeout = setTimeout(finish, 1000);
      worker.addEventListener('error', (event) => {
        event.preventDefault();
        finish(event.lineno);
      });
    });
  };

  let evaluation = 0;
  const evaluate = async (code) => {
    const current = ++evaluation;
    disposePrevious();
    resetTransport();
    let song;
    try {
      song = new Function('Tone', code);
    } catch (err) {
      // Both Function and the probe put the song after two wrapper lines.
      // A diagnostic on the closing wrapper belongs to the last song line.
      const firstSongLine = 3;
      const isSongLine = (line) => Number.isInteger(line) && line >= firstSongLine;
      let line = err.lineNumber ?? err.line;
      if (err instanceof SyntaxError && !isSongLine(line)) line = await probeSyntaxLine(code);
      if (current === evaluation) {
        const lastSongLine = code.split(/\\r\\n?|\\n|[\\u2028\\u2029]/).length;
        fail({ message: err.message, lineNumber: isSongLine(line) ? Math.min(line - firstSongLine + 1, lastSongLine) : undefined });
      }
      return false;
    }
    try {
      song(trackedTone);
      return true;
    } catch (err) {
      fail(err);
      return false;
    }
  };

  return {
    // The pinned Tone bundle wraps Web Audio in standardized-audio-context.
    // Capture must use the same native context as the destination tap above.
    context: () => {
      const context = Tone.getContext();
      // The frame blocks blob workers. Chromium can report that asynchronously,
      // too late for Tone's synchronous clock fallback to schedule any notes.
      if (context.clockSource === 'worker') context.clockSource = 'timeout';
      const raw = context.rawContext;
      return raw._nativeAudioContext ?? raw;
    },
    resume: () => Tone.start(),
    evaluate,
    async play(code) {
      const result = evaluate(code);
      const current = evaluation;
      const played = await result;
      if (current !== evaluation) return;
      if (!played) resetTransport();
      setState(played ? 'playing' : 'stopped');
    },
    stop() {
      evaluation += 1;
      resetTransport();
    },
  };
});
`;

/** The complete `srcdoc` for the sandboxed Strudel player frame. */
export function buildStrudelFrameDoc() {
  return buildFrameDoc({
    csp: FRAME_CSP,
    status: `Loading Strudel ${STRUDEL_VERSION}…`,
    bootstrap: `\n<script>${STRUDEL_PALETTE_BOOTSTRAP}</script>`,
    bundle: STRUDEL_BUNDLE_URL,
    integrity: STRUDEL_BUNDLE_INTEGRITY,
    engine: STRUDEL_ENGINE,
  });
}

/** The complete `srcdoc` for the sandboxed Tone.js player frame. */
export function buildToneFrameDoc() {
  return buildFrameDoc({
    csp: TONE_FRAME_CSP,
    status: `Loading Tone.js ${TONE_VERSION}…`,
    bundle: TONE_BUNDLE_URL,
    integrity: TONE_BUNDLE_INTEGRITY,
    engine: TONE_ENGINE,
  });
}
