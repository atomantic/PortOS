import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { buildStrudelFrameDoc, buildToneFrameDoc } from './strudelFrame';

const source = 'portos-code-frame';
const frames = [
  {
    name: 'Strudel',
    build: buildStrudelFrameDoc,
    bundle: 'https://cdn.jsdelivr.net/npm/@strudel/web@1.3.0/dist/index.js',
    integrity: 'sha384-Be7toEZy01lox8utUZEOBM2nCd1jVX8R9A3YwfZ7j5kBTv/MKy+LlCbTWqE97W8x',
    code: 'note("c3")',
  },
  {
    name: 'Tone.js',
    build: buildToneFrameDoc,
    bundle: 'https://cdn.jsdelivr.net/npm/tone@15.5.42/build/Tone.js',
    integrity: 'sha384-rpNzF3PRX6H+JanjHDJjUnsohhGj57xP3C6y5EZqp7BC7RBHSzYPW7NHGl0hPrul',
    code: 'Tone.getTransport().start()',
  },
];

it.each(frames)('runs the $name document with its pinned policy and message protocol', async ({ name, build, bundle, integrity, code }) => {
  const audioNode = function AudioNode() {};
  audioNode.prototype.connect = vi.fn();
  const processors = new Map();
  let activeProcessor = null;
  const portMessages = [];
  const createPortPair = () => {
    const mainPort = { onmessage: null, postMessage: (data) => { portMessages.push(data); workletPort.onmessage?.({ data }); } };
    const workletPort = { onmessage: null, postMessage: (data) => { mainPort.onmessage?.({ data }); } };
    return { mainPort, workletPort };
  };
  const audioWorkletAddModule = vi.fn(async (url) => {
    expect(url).toMatch(/^data:text\/javascript,/);
    const sourceText = decodeURIComponent(url.slice('data:text/javascript,'.length));
    let pendingPort = null;
    class MockAudioWorkletProcessor {
      constructor() { this.port = pendingPort; }
    }
    const workletScope = createContext({
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      Float32Array,
      registerProcessor: (processorName, ProcessorCtor) => {
        processors.set(processorName, (port) => {
          pendingPort = port;
          const instance = new ProcessorCtor();
          pendingPort = null;
          return instance;
        });
      },
    });
    runInContext(sourceText, workletScope);
  });
  const audioWorkletNode = vi.fn(function AudioWorkletNode(_ctx, processorName) {
    const { mainPort, workletPort } = createPortPair();
    const factory = processors.get(processorName);
    expect(factory).toBeTypeOf('function');
    activeProcessor = factory(workletPort);
    const node = new audioNode();
    node.port = mainPort;
    return node;
  });
  const ctx = {
    state: 'running',
    sampleRate: 2,
    destination: new audioNode(),
    audioWorklet: { addModule: audioWorkletAddModule },
    createGain: () => Object.assign(new audioNode(), { gain: {} }),
    createAnalyser: () => Object.assign(new audioNode(), { frequencyBinCount: 1 }),
  };
  const toneContext = {
    clockSource: 'worker',
    rawContext: { state: ctx.state, createGain: ctx.createGain, _nativeAudioContext: ctx },
  };
  const transport = { start: vi.fn(), stop: vi.fn(), cancel: vi.fn() };
  const evaluate = vi.fn();
  const html = build();
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const replies = [];
  const parent = { postMessage: (msg) => replies.push(msg) };
  const frame = new EventTarget();
  const errors = vi.fn();
  frame.addEventListener('error', errors);
  frame.addEventListener('unhandledrejection', errors);
  Object.assign(frame, {
    Tone: { getTransport: () => transport, getContext: () => toneContext },
    strudel: { initStrudel: async () => {}, getAudioContext: () => ctx, evaluate, hush: vi.fn() },
  });
  const intervals = new Map();
  const sandbox = createContext({
    window: frame, document: doc, parent, AudioNode: audioNode, AudioWorkletNode: audioWorkletNode, setTimeout,
    setInterval: (callback, ms) => { intervals.set(ms, callback); return ms; },
    clearInterval: (ms) => intervals.delete(ms),
  });
  // Compare the actual markup, including attribute bytes. Keep these expectations
  // independent of the production constants so a changed policy fails here.
  expect(html.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/g)).toEqual([
    `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: ${bundle}; style-src 'unsafe-inline'; connect-src 'none'; form-action 'none'; base-uri 'none'">`,
  ]);
  expect(html.match(/<script src="[^"]+"[^>]*>/g)).toEqual([
    `<script src="${bundle}" integrity="${integrity}" crossorigin="anonymous">`,
  ]);
  // Execute all inline scripts against the generated DOM. The two pinned
  // external bundles are represented by the engine fakes above.
  for (const script of doc.querySelectorAll('script:not([src])')) {
    runInContext(script.textContent, sandbox);
  }
  const drain = () => new Promise((resolve) => setTimeout(resolve, 0));
  const send = async (data) => {
    frame.dispatchEvent(new MessageEvent('message', { source: parent, data }));
    await drain();
  };
  await drain();
  expect(replies.splice(0)).toEqual([{ source, type: 'ready' }]);

  await send({ type: 'play', code });
  expect(replies.splice(0)).toEqual([{ source, type: 'state', state: 'playing' }]);
  expect(audioWorkletAddModule).not.toHaveBeenCalled();
  expect(audioWorkletNode).not.toHaveBeenCalled();
  if (name === 'Strudel') expect(evaluate).toHaveBeenCalledWith(code, true);
  else {
    expect(transport.start).toHaveBeenCalledOnce();
    expect(toneContext.clockSource).toBe('timeout');
  }

  await send({ type: 'stop' });
  expect(replies.splice(0)).toEqual([{ source, type: 'state', state: 'stopped' }]);

  await send({ type: 'unknown' });
  if (name === 'Tone.js') await send({ type: 'palette', sounds: {} });
  expect(replies.splice(0)).toEqual([]);
  expect(errors).not.toHaveBeenCalled();

  await send({ type: 'record', code, seconds: 1, recordingId: 7 });
  expect(audioWorkletAddModule).toHaveBeenCalledOnce();
  expect(audioWorkletNode).toHaveBeenCalledOnce();
  expect(replies.splice(0)).toContainEqual({ source, type: 'state', state: 'recording' });
  activeProcessor.process([[new Float32Array([0.5, -0.5])]], [[new Float32Array(2), new Float32Array(2)]]);
  intervals.get(250)();
  expect(replies).toEqual([
    { source, type: 'progress', seconds: 1 },
    { source, type: 'recorded', wav: expect.anything(), durationSec: 1, recordingId: 7 },
    { source, type: 'state', state: 'stopped' },
  ]);
  const wav = new DataView(replies[1].wav);
  expect(wav.getUint32(0)).toBe(0x52494646); // RIFF
  expect(wav.getUint16(22, true)).toBe(2); // stereo
  expect(wav.getInt16(44, true)).toBe(16383);
  expect(wav.getInt16(50, true)).toBe(-16384);
  replies.length = 0;

  if (name === 'Tone.js') {
    for (const broken of [
      'Tone.getTransport().start();\nconst broken = ;',
      'Tone.getTransport().start();\n}\nTone.getTransport().start();',
    ]) {
      await send({ type: 'play', code: broken });
      expect(replies.splice(0)).toEqual([
        { source, type: 'error', message: expect.stringMatching(/^Unexpected .+/) },
        { source, type: 'state', state: 'stopped' },
      ]);
    }
    expect(transport.start).toHaveBeenCalledTimes(2);

    const diagnostic = new EventTarget();
    diagnostic.terminate = vi.fn();
    sandbox.Worker = function Worker() { return diagnostic; };
    sandbox.clearTimeout = clearTimeout;
    await send({ type: 'play', code: 'const broken = ;' });
    expect(replies).toEqual([]);
    await send({ type: 'stop' });
    await send({ type: 'play', code });
    const error = new Event('error', { cancelable: true });
    error.lineno = 3;
    diagnostic.dispatchEvent(error);
    await drain();
    expect(error.defaultPrevented).toBe(true);
    expect(diagnostic.terminate).toHaveBeenCalledOnce();
    expect(replies.splice(0)).toEqual([
      { source, type: 'state', state: 'stopped' },
      { source, type: 'state', state: 'playing' },
    ]);
    expect(transport.start).toHaveBeenCalledTimes(3);
  }
});

it.each(frames)('caches the $name capture worklet, batches stereo PCM, and stops cleanly on cancel', async ({ build, code }) => {
  const audioNode = function AudioNode() {};
  audioNode.prototype.connect = vi.fn();
  const processors = new Map();
  let activeProcessor = null;
  const toWorklet = [];
  const toMain = [];
  const createPortPair = () => {
    const mainPort = { onmessage: null, postMessage: (data) => { toWorklet.push(data); workletPort.onmessage?.({ data }); } };
    const workletPort = { onmessage: null, postMessage: (data) => { toMain.push(data); mainPort.onmessage?.({ data }); } };
    return { mainPort, workletPort };
  };
  const audioWorkletAddModule = vi.fn(async (url) => {
    const sourceText = decodeURIComponent(url.slice('data:text/javascript,'.length));
    let pendingPort = null;
    class MockAudioWorkletProcessor {
      constructor() { this.port = pendingPort; }
    }
    const workletScope = createContext({
      AudioWorkletProcessor: MockAudioWorkletProcessor,
      Float32Array,
      registerProcessor: (processorName, ProcessorCtor) => {
        processors.set(processorName, (port) => {
          pendingPort = port;
          const instance = new ProcessorCtor();
          pendingPort = null;
          return instance;
        });
      },
    });
    runInContext(sourceText, workletScope);
  });
  const audioWorkletNode = vi.fn(function AudioWorkletNode(_ctx, processorName) {
    const { mainPort, workletPort } = createPortPair();
    activeProcessor = processors.get(processorName)(workletPort);
    const node = new audioNode();
    node.port = mainPort;
    return node;
  });
  const ctx = {
    state: 'running',
    sampleRate: 4200,
    destination: new audioNode(),
    audioWorklet: { addModule: audioWorkletAddModule },
    createGain: () => Object.assign(new audioNode(), { gain: {} }),
    createAnalyser: () => Object.assign(new audioNode(), { frequencyBinCount: 1 }),
  };
  const toneContext = {
    clockSource: 'worker',
    rawContext: { state: ctx.state, createGain: ctx.createGain, _nativeAudioContext: ctx },
  };
  const transport = { start: vi.fn(), stop: vi.fn(), cancel: vi.fn() };
  const doc = new DOMParser().parseFromString(build(), 'text/html');
  const replies = [];
  const parent = { postMessage: (msg) => replies.push(msg) };
  const frame = new EventTarget();
  Object.assign(frame, {
    Tone: { getTransport: () => transport, getContext: () => toneContext },
    strudel: { initStrudel: async () => {}, getAudioContext: () => ctx, evaluate: vi.fn(), hush: vi.fn() },
  });
  const intervals = new Map();
  const sandbox = createContext({
    window: frame, document: doc, parent, AudioNode: audioNode, AudioWorkletNode: audioWorkletNode, setTimeout,
    setInterval: (callback, ms) => { intervals.set(ms, callback); return ms; },
    clearInterval: (ms) => intervals.delete(ms),
  });
  for (const script of doc.querySelectorAll('script:not([src])')) {
    runInContext(script.textContent, sandbox);
  }
  const drain = () => new Promise((resolve) => setTimeout(resolve, 0));
  const send = async (data) => {
    frame.dispatchEvent(new MessageEvent('message', { source: parent, data }));
    await drain();
  };
  await drain();
  replies.length = 0;

  // 1s at 4200 Hz = 4200 frames -> one full 4096-frame batch + one final 104-frame flush.
  await send({ type: 'record', code, seconds: 1, recordingId: 11 });
  expect(audioWorkletAddModule).toHaveBeenCalledOnce();
  replies.length = 0;
  toMain.length = 0;
  for (let i = 0; i < 33; i += 1) {
    const left = new Float32Array(128).fill(0.5);
    const right = new Float32Array(128).fill(-0.25);
    activeProcessor.process([[left, right]], [[new Float32Array(128), new Float32Array(128)]]);
  }
  expect(toMain.map((chunk) => chunk.left.length)).toEqual([4096, 104]);
  intervals.get(250)();
  expect(replies[1]).toEqual({ source, type: 'recorded', wav: expect.anything(), durationSec: 1, recordingId: 11 });
  const wav = new DataView(replies[1].wav);
  expect(wav.byteLength).toBe(44 + 4200 * 4);
  expect(wav.getInt16(44, true)).toBe(16383);
  expect(wav.getInt16(46, true)).toBe(-8192);
  replies.length = 0;

  // Second recording reuses the cached worklet module and node; stopping early halts worklet traffic.
  await send({ type: 'record', code, seconds: 1, recordingId: 12 });
  expect(audioWorkletAddModule).toHaveBeenCalledOnce();
  expect(audioWorkletNode).toHaveBeenCalledOnce();
  expect(intervals.has(250)).toBe(true);
  replies.length = 0;
  toMain.length = 0;
  await send({ type: 'stop' });
  expect(intervals.has(250)).toBe(false);
  expect(toWorklet.at(-1)).toEqual({ type: 'stop' });
  expect(replies.splice(0)).toEqual([{ source, type: 'state', state: 'stopped' }]);
  activeProcessor.process([[new Float32Array(128).fill(0.5)]], [[new Float32Array(128), new Float32Array(128)]]);
  expect(toMain).toEqual([]);
});
