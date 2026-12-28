import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMrtSession, normalizeAudioError } from './mrtSession.js';
import { liveMusic } from '../../services/apiMusic.js';

vi.mock('../../services/apiMusic.js', () => ({ liveMusic: vi.fn() }));
vi.mock('../../services/apiTracks.js', () => ({ trackAudioUrl: name => `/api/tracks/audio/${name}` }));

function makeAudioContextStub({ sampleRate = 48000, hasWorklet = true, inputByte = 160, outputByte = 192 } = {}) {
  const analysers = [];
  const createGain = () => ({ gain: { value: 1 }, connect: vi.fn() });
  const createAnalyser = () => {
    const idx = analysers.length;
    const node = {
      fftSize: 256,
      getByteTimeDomainData: vi.fn(buf => buf.fill(idx === 0 ? inputByte : outputByte)),
    };
    analysers.push(node);
    return node;
  };
  return {
    sampleRate,
    currentTime: 0,
    destination: {},
    audioWorklet: hasWorklet ? { addModule: vi.fn(async () => {}) } : undefined,
    resume: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    createGain,
    createAnalyser,
    createMediaStreamSource: vi.fn(() => ({ connect: vi.fn(() => ({ connect: vi.fn() })) })),
    createBufferSource: vi.fn(() => ({ buffer: null, connect: vi.fn(), start: vi.fn(), onended: null })),
    decodeAudioData: vi.fn(async () => ({ duration: 1 })),
  };
}

describe('normalizeAudioError', () => {
  it('maps permission, missing device, busy device, and security errors to plain guidance', () => {
    expect(normalizeAudioError({ name: 'NotAllowedError', message: 'Permission denied' }))
      .toMatch(/Allow microphone permission.*Retry/i);
    expect(normalizeAudioError({ name: 'NotFoundError', message: 'Requested device not found' }))
      .toMatch(/No microphone or audio input device was found/i);
    expect(normalizeAudioError({ name: 'NotReadableError', message: 'Could not start audio source' }))
      .toMatch(/microphone is busy/i);
    expect(normalizeAudioError({ name: 'SecurityError', message: 'Insecure context' }))
      .toMatch(/HTTPS or localhost/i);
  });
});

describe('createMrtSession', () => {
  const originalAudioContext = globalThis.AudioContext;
  const originalWorkletNode = globalThis.AudioWorkletNode;
  const originalMediaDevices = navigator.mediaDevices;

  afterEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    globalThis.AudioContext = originalAudioContext;
    globalThis.AudioWorkletNode = originalWorkletNode;
    Object.defineProperty(navigator, 'mediaDevices', { value: originalMediaDevices, configurable: true });
  });

  it('guards missing navigator.mediaDevices with plain HTTPS/localhost guidance', async () => {
    globalThis.AudioContext = vi.fn(function AudioContext() { return makeAudioContextStub(); });
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    const session = createMrtSession({ filename: '', role: 'bass', style: 'Warm bass', offset: 40, finish: vi.fn() });
    await expect(session.start()).rejects.toThrow(/secure browser context \(HTTPS or localhost\)/i);
  });

  it('guards unsupported 48 kHz AudioWorklet contexts with plain guidance', async () => {
    globalThis.AudioContext = vi.fn(function AudioContext() { return makeAudioContextStub({ sampleRate: 44100 }); });
    const session = createMrtSession({ filename: '', role: 'bass', style: 'Warm bass', offset: 40, finish: vi.fn() });
    await expect(session.start()).rejects.toThrow(/48 kHz real-time audio processing/i);
  });

  it('aborts warmup cooperatively, sends cancel action, and stops mic tracks', async () => {
    const trackStop = vi.fn();
    globalThis.AudioContext = vi.fn(function AudioContext() { return makeAudioContextStub(); });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: trackStop }] })) },
      configurable: true,
    });

    let startSignal;
    let startCommand;
    let rejectStart;
    liveMusic.mockImplementation((cmd, opts) => {
      if (cmd.action === 'start') {
        startCommand = cmd;
        startSignal = opts?.signal;
        return new Promise((_resolve, reject) => {
          rejectStart = reject;
          startSignal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return Promise.resolve({ supported: true, ready: true, busy: false });
    });

    const states = [];
    const finish = vi.fn();
    const session = createMrtSession({
      filename: '',
      role: 'bass',
      style: 'Warm bass',
      offset: 40,
      onState: s => states.push(s),
      finish,
    });

    const startPromise = session.start();
    await vi.waitFor(() => expect(states).toContain('warming_up'));
    await session.stop();
    await startPromise;

    expect(startSignal.aborted).toBe(true);
    expect(startCommand.startupToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(liveMusic).toHaveBeenCalledWith({ action: 'cancel', startupToken: startCommand.startupToken });
    expect(trackStop).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledWith(null, undefined);
    expect(rejectStart).toBeTypeOf('function');
  });

  it('emits elapsed time, remaining cap countdown, and input/accompaniment levels while recording', async () => {
    vi.useFakeTimers();
    globalThis.AudioContext = vi.fn(function AudioContext() { return makeAudioContextStub({ inputByte: 160, outputByte: 192 }); });
    globalThis.AudioWorkletNode = vi.fn(function AudioWorkletNode() { return { port: { onmessage: null } }; });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: vi.fn() }] })) },
      configurable: true,
    });
    liveMusic.mockResolvedValue({ session: '12345678-1234-1234-1234-123456789012' });

    const states = [];
    const metricsLog = [];
    const session = createMrtSession({
      filename: '',
      role: 'bass',
      style: 'Warm bass',
      offset: 40,
      onState: s => states.push(s),
      onMetrics: m => metricsLog.push(m),
      finish: vi.fn(),
    });

    await session.start();
    expect(states).toEqual(['starting_audio', 'warming_up', 'recording']);
    expect(metricsLog.length).toBeGreaterThanOrEqual(1);
    expect(metricsLog[0].inputLevel).toBeGreaterThan(0);
    expect(metricsLog[0].accompanimentLevel).toBeGreaterThan(0);

    vi.advanceTimersByTime(1000);
    const latest = metricsLog[metricsLog.length - 1];
    expect(latest.elapsedSec).toBeGreaterThanOrEqual(0.9);
    expect(latest.remainingSec).toBeLessThanOrEqual(299.1);
    expect(latest.maxDurationSec).toBe(300);

    await session.stop();
  });
});
