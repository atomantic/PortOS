import { FakeAudioContext, FakeAudioWorkletNode, audio } from './voiceClient.testFixtures.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';

let voiceClient;

let voiceAudioContext;

describe('iOS audio session and interrupted-context playback recovery', () => {
  let previousAudioSession;

  beforeAll(async () => {
    voiceClient = await import('./voiceClient.js');
    voiceAudioContext = await import('./voiceAudioContext.js');
  });

  beforeEach(() => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    window.AudioContext = FakeAudioContext;
    previousAudioSession = Object.getOwnPropertyDescriptor(navigator, 'audioSession');
    Object.defineProperty(navigator, 'audioSession', {
      configurable: true,
      value: { type: 'auto' },
    });
  });

  afterEach(() => {
    voiceClient.interrupt();
    vi.unstubAllGlobals();
    if (previousAudioSession) Object.defineProperty(navigator, 'audioSession', previousAudioSession);
    else delete navigator.audioSession;
  });

  it('holds the iOS playback audio session across queued TTS chunks and releases it on drain or cancel', async () => {
    const ctx = voiceAudioContext.getVoiceAudioContext();
    ctx.state = 'running';
    const before = audio.sources.length;

    const first = voiceClient.playWav(new ArrayBuffer(16));
    const second = voiceClient.playWav(new ArrayBuffer(16));
    await Promise.all([first, second]);

    await vi.waitFor(() => expect(audio.sources.length).toBe(before + 1));
    expect(navigator.audioSession.type).toBe('playback');

    // Finishing the first chunk while the second is queued keeps `playback` active.
    audio.sources[before].onended();
    await vi.waitFor(() => expect(audio.sources.length).toBe(before + 2));
    expect(navigator.audioSession.type).toBe('playback');

    // Draining the last chunk releases back to `auto`.
    audio.sources[before + 1].onended();
    await voiceClient.whenPlaybackDrained();
    expect(navigator.audioSession.type).toBe('auto');

    // Cancelling mid-playback also releases back to `auto`.
    await voiceClient.playWav(new ArrayBuffer(16));
    await vi.waitFor(() => expect(audio.sources.length).toBe(before + 3));
    expect(navigator.audioSession.type).toBe('playback');
    voiceClient.interrupt();
    expect(navigator.audioSession.type).toBe('auto');
  });

  it('awaits resume on an iOS interrupted AudioContext before starting playback', async () => {
    const ctx = voiceAudioContext.getVoiceAudioContext();
    let resolveResume;
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise((resolve) => {
      resolveResume = () => {
        ctx.state = 'running';
        resolve();
      };
    }));
    ctx.state = 'interrupted';
    const before = audio.sources.length;

    try {
      await voiceClient.playWav(new ArrayBuffer(16));
      await vi.waitFor(() => expect(resumeSpy).toHaveBeenCalled());
      // Must not start a BufferSource while the clock is still interrupted.
      expect(audio.sources.length).toBe(before);
      expect(navigator.audioSession.type).toBe('playback');

      resolveResume();
      await vi.waitFor(() => expect(audio.sources.length).toBe(before + 1));
      expect(audio.sources[before].start).toHaveBeenCalledOnce();
      audio.sources[before].onended();
      await voiceClient.whenPlaybackDrained();
      expect(navigator.audioSession.type).toBe('auto');
    } finally {
      ctx.state = 'running';
      resumeSpy.mockRestore();
    }
  });

  it('skips playback and drains cleanly without deadlocking when iOS blocks resume()', async () => {
    vi.useFakeTimers();
    const ctx = voiceAudioContext.getVoiceAudioContext();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // WebKit outside a user gesture returns a never-settling resume() promise.
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise(() => {}));
    ctx.state = 'suspended';
    const before = audio.sources.length;

    try {
      await voiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      await voiceClient.whenPlaybackDrained();

      expect(audio.sources.length).toBe(before);
      expect(navigator.audioSession.type).toBe('auto');
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('audio context is suspended'));
    } finally {
      ctx.state = 'running';
      resumeSpy.mockRestore();
      warnSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('primes a suspended AudioContext with a silent buffer during prepareVoicePlayback()', async () => {
    const ctx = voiceAudioContext.getVoiceAudioContext();
    const silentBuffer = {};
    ctx.createBuffer = vi.fn(() => silentBuffer);
    const resumeSpy = vi.spyOn(ctx, 'resume').mockResolvedValue(undefined);
    ctx.state = 'suspended';
    const before = audio.sources.length;

    try {
      voiceClient.prepareVoicePlayback();
      expect(ctx.createBuffer).toHaveBeenCalledWith(1, 1, 22050);
      expect(audio.sources.length).toBe(before + 1);
      expect(audio.sources[before].buffer).toBe(silentBuffer);
      expect(audio.sources[before].start).toHaveBeenCalledWith(0);
      expect(resumeSpy).toHaveBeenCalled();
    } finally {
      ctx.state = 'running';
      delete ctx.createBuffer;
      resumeSpy.mockRestore();
    }
  });

  it('falls back to the unlocked HTMLAudioElement when Web Audio stays blocked on iPadOS Safari', async () => {
    vi.useFakeTimers();
    const listeners = new Map();
    const fakeEl = {
      playsInline: false,
      preload: '',
      muted: false,
      volume: 1,
      src: '',
      currentTime: 0,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      load: vi.fn(),
      removeAttribute: vi.fn((attr) => { if (attr === 'src') fakeEl.src = ''; }),
      addEventListener: vi.fn((ev, fn) => { listeners.set(ev, fn); }),
      removeEventListener: vi.fn((ev, fn) => { if (listeners.get(ev) === fn) listeners.delete(ev); }),
    };
    const AudioCtor = vi.fn(function FakeAudio() { return fakeEl; });
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    globalThis.Audio = AudioCtor;
    URL.createObjectURL = vi.fn(() => 'blob:ipad-fallback-wav');
    URL.revokeObjectURL = vi.fn();

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise(() => {}));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // User tap unlocks the reusable HTMLAudioElement UNMUTED with a valid silent WAV.
      freshVoiceClient.prepareVoicePlayback();
      await Promise.resolve();
      expect(AudioCtor).toHaveBeenCalledTimes(1);
      expect(fakeEl.playsInline).toBe(true);
      expect(fakeEl.muted).toBe(false);
      expect(fakeEl.src).toBe(freshVoiceAudioContext.SILENT_WAV_DATA_URI);
      expect(fakeEl.play).toHaveBeenCalledTimes(1);

      // Web Audio stays suspended outside the gesture; playback must route to HTMLAudioElement.
      ctx.state = 'suspended';
      fakeEl.play.mockClear();
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);

      expect(fakeEl.src).toBe('blob:ipad-fallback-wav');
      expect(fakeEl.muted).toBe(false);
      expect(fakeEl.play).toHaveBeenCalledTimes(1);
      expect(navigator.audioSession.type).toBe('playback');
      expect(warnSpy).not.toHaveBeenCalled();

      // Finishing the audio element drains cleanly without calling load()/removeAttribute('src')
      // (resetting src via load() can re-arm WebKit autoplay gating).
      listeners.get('ended')?.();
      await freshVoiceClient.whenPlaybackDrained();
      expect(fakeEl.removeAttribute).not.toHaveBeenCalled();
      expect(fakeEl.load).not.toHaveBeenCalled();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ipad-fallback-wav');
      expect(navigator.audioSession.type).toBe('auto');

      // Interrupting mid-fallback playback stops the element and drains immediately.
      fakeEl.play.mockClear();
      URL.revokeObjectURL.mockClear();
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      expect(fakeEl.play).toHaveBeenCalledTimes(1);
      freshVoiceClient.interrupt();
      await freshVoiceClient.whenPlaybackDrained();
      expect(fakeEl.pause).toHaveBeenCalled();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:ipad-fallback-wav');
      expect(navigator.audioSession.type).toBe('auto');
    } finally {
      freshVoiceClient.interrupt();
      ctx.state = 'running';
      resumeSpy.mockRestore();
      warnSpy.mockRestore();
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      vi.useRealTimers();
    }
  });

  it('resumes an interrupted voice AudioContext right after push-to-talk mic capture opens', async () => {
    const ctx = voiceAudioContext.getVoiceAudioContext();
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(async () => {
      ctx.state = 'running';
    });
    const track = { stop: vi.fn() };
    const prevMediaDevices = navigator.mediaDevices;
    const prevMediaRecorder = window.MediaRecorder;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          // Simulate iOS/iPadOS Safari interrupting existing AudioContexts when mic opens.
          ctx.state = 'interrupted';
          return { getTracks: () => [track] };
        }),
      },
    });
    window.MediaRecorder = class FakeRecorder {
      static isTypeSupported() { return true; }
      constructor() { this._listeners = new Map(); }
      addEventListener(ev, fn) { this._listeners.set(ev, fn); }
      start() {}
      stop() { this._listeners.get('stop')?.(); }
    };

    try {
      await voiceClient.startCapture();
      expect(resumeSpy).toHaveBeenCalled();
      expect(ctx.state).toBe('running');
      await voiceClient.stopCapture({ submit: false });
    } finally {
      ctx.state = 'running';
      resumeSpy.mockRestore();
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: prevMediaDevices });
      window.MediaRecorder = prevMediaRecorder;
    }
  });

  it('ships a spec-valid silent WAV data URI for WebKit HTMLAudioElement unlock', () => {
    const prefix = 'data:audio/wav;base64,';
    expect(voiceAudioContext.SILENT_WAV_DATA_URI.startsWith(prefix)).toBe(true);
    const bytes = Buffer.from(voiceAudioContext.SILENT_WAV_DATA_URI.slice(prefix.length), 'base64');
    expect(bytes.toString('ascii', 0, 4)).toBe('RIFF');
    expect(bytes.readUInt32LE(4)).toBe(bytes.length - 8);
    expect(bytes.toString('ascii', 8, 12)).toBe('WAVE');
    expect(bytes.toString('ascii', 36, 40)).toBe('data');
    const dataSize = bytes.readUInt32LE(40);
    expect(dataSize).toBeGreaterThan(0);
    expect(dataSize).toBe(bytes.length - 44);
    expect(bytes.subarray(44).every((b) => b === 0)).toBe(true);
  });

  it('hands off to the unlocked HTMLAudioElement when a running AudioContext clock stalls', async () => {
    vi.useFakeTimers();
    const elListeners = new Map();
    const fakeEl = {
      playsInline: false,
      preload: '',
      muted: true,
      volume: 0,
      src: '',
      currentTime: 0,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      addEventListener: vi.fn((ev, fn) => { elListeners.set(ev, fn); }),
      removeEventListener: vi.fn((ev, fn) => { if (elListeners.get(ev) === fn) elListeners.delete(ev); }),
    };
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const prevDecodeImpl = audio.decodeImpl;
    globalThis.Audio = vi.fn(function FakeAudio() { return fakeEl; });
    URL.createObjectURL = vi.fn(() => 'blob:stalled-fallback-wav');
    URL.revokeObjectURL = vi.fn();
    const sampleRate = 16000;
    const pcm = new Float32Array(sampleRate * 1.5);
    for (let i = sampleRate / 2; i < sampleRate; i++) pcm[i] = .2 * Math.sin(2 * Math.PI * 800 * i / sampleRate);
    audio.decodeImpl = () => Promise.resolve({
      duration: 1.5, sampleRate, numberOfChannels: 1, length: pcm.length,
      copyFromChannel: (out, _channel, start) => out.set(pcm.subarray(start, start + out.length)),
    });

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    ctx.state = 'running';
    ctx.audioWorklet = undefined;
    const { sampleVoiceRigSpeech, subscribeVoiceRigSpeech } = await import('./voiceRigAudio.js');
    const off = subscribeVoiceRigSpeech(vi.fn());

    try {
      freshVoiceClient.prepareVoicePlayback();
      await Promise.resolve();
      fakeEl.play.mockClear();

      const beforeSources = audio.sources.length;
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.waitFor(() => expect(audio.sources.length).toBe(beforeSources + 1));

      // `ctx.currentTime` stays frozen at 2 — after the 350 ms stall probe,
      // Web Audio is stopped and playback hands off to HTMLAudioElement.
      await vi.advanceTimersByTimeAsync(400);
      expect(audio.sources[beforeSources].stop).toHaveBeenCalledOnce();
      expect(fakeEl.src).toBe('blob:stalled-fallback-wav');
      expect(fakeEl.play).toHaveBeenCalledOnce();

      expect(sampleVoiceRigSpeech()).toEqual({});
      fakeEl.currentTime = .7;
      expect(sampleVoiceRigSpeech().jaw_drop).toBeGreaterThan(.4);
      fakeEl.muted = true;
      expect(sampleVoiceRigSpeech()).toEqual({});
      fakeEl.muted = false;
      elListeners.get('ended')?.();
      await freshVoiceClient.whenPlaybackDrained();
      expect(sampleVoiceRigSpeech()).toEqual({});
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:stalled-fallback-wav');
    } finally {
      off();
      freshVoiceClient.interrupt();
      audio.decodeImpl = prevDecodeImpl;
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      vi.useRealTimers();
    }
  });

  it('suppresses open-air RMS barge-in during HTMLAudioElement fallback and its echo tail, then resumes VAD', async () => {
    vi.useFakeTimers();
    const elListeners = new Map();
    const fakeEl = {
      playsInline: false,
      preload: '',
      muted: true,
      volume: 0,
      src: '',
      currentTime: 0,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      addEventListener: vi.fn((ev, fn) => { elListeners.set(ev, fn); }),
      removeEventListener: vi.fn((ev, fn) => { if (elListeners.get(ev) === fn) elListeners.delete(ev); }),
    };
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const prevMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    globalThis.Audio = vi.fn(function FakeAudio() { return fakeEl; });
    URL.createObjectURL = vi.fn(() => 'blob:ipad-barge-in-wav');
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn(), getSettings: () => ({ deviceId: 'mic-1' }) }] }),
        enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'audioinput', deviceId: 'mic-1', groupId: 'g1', label: 'iPad Microphone' }]),
      },
    });

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise(() => {}));
    const onSpeechStart = vi.fn();

    try {
      freshVoiceClient.prepareVoicePlayback();
      await Promise.resolve();
      fakeEl.play.mockClear();
      fakeEl.pause.mockClear();

      await freshVoiceClient.startContinuous({ onSpeechStart });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      // Finish 600 ms quiet calibration (onRms = 0.010).
      now = 1700;
      frame({ data: new Float32Array(128) });

      // Start fallback HTMLAudioElement playback (ctx stays suspended).
      ctx.state = 'suspended';
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      expect(fakeEl.play).toHaveBeenCalledTimes(1);

      // Sustained loud speaker bleed (0.4 RMS for ~400 ms) must NOT self-interrupt fallback playback.
      for (let i = 0; i < 160; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.4) });
      }
      expect(onSpeechStart).not.toHaveBeenCalled();
      expect(fakeEl.pause).not.toHaveBeenCalled();

      // Finish fallback playback; echo tail (700 ms) must also suppress bleed.
      elListeners.get('ended')?.();
      await freshVoiceClient.whenPlaybackDrained();
      for (let i = 0; i < 60; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.4) });
      }
      expect(onSpeechStart).not.toHaveBeenCalled();

      // Once the 700 ms fallback echo tail expires, normal speech triggers VAD.
      now += 800;
      for (let i = 0; i < 40; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.05) });
      }
      expect(onSpeechStart).toHaveBeenCalledOnce();
    } finally {
      await freshVoiceClient.stopContinuous();
      freshVoiceClient.interrupt();
      ctx.state = 'running';
      resumeSpy.mockRestore();
      nowSpy.mockRestore();
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      if (prevMediaDevices) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevices);
      else delete navigator.mediaDevices;
      vi.useRealTimers();
    }
  });

  it('keeps barge-in active on a confirmed headset even during HTMLAudioElement fallback', async () => {
    vi.useFakeTimers();
    const elListeners = new Map();
    const fakeEl = {
      playsInline: false,
      preload: '',
      muted: true,
      volume: 0,
      src: '',
      currentTime: 0,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      addEventListener: vi.fn((ev, fn) => { elListeners.set(ev, fn); }),
      removeEventListener: vi.fn((ev, fn) => { if (elListeners.get(ev) === fn) elListeners.delete(ev); }),
    };
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    const prevMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    globalThis.Audio = vi.fn(function FakeAudio() { return fakeEl; });
    URL.createObjectURL = vi.fn(() => 'blob:headset-fallback-wav');
    URL.revokeObjectURL = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn(), getSettings: () => ({ deviceId: 'airpods-mic' }) }] }),
        enumerateDevices: vi.fn().mockResolvedValue([
          { kind: 'audioinput', deviceId: 'airpods-mic', groupId: 'airpods-group', label: 'AirPods Pro' },
          { kind: 'audiooutput', deviceId: 'airpods-out', groupId: 'airpods-group', label: 'AirPods Pro' },
        ]),
      },
    });

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise(() => {}));
    const onSpeechStart = vi.fn();

    try {
      freshVoiceClient.prepareVoicePlayback();
      await Promise.resolve();
      fakeEl.play.mockClear();
      fakeEl.pause.mockClear();

      await freshVoiceClient.startContinuous({ onSpeechStart });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      now = 1700;
      frame({ data: new Float32Array(128) });

      ctx.state = 'suspended';
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      expect(fakeEl.play).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 40; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.05) });
      }
      expect(onSpeechStart).toHaveBeenCalledOnce();
      expect(fakeEl.pause).toHaveBeenCalled();
    } finally {
      await freshVoiceClient.stopContinuous();
      freshVoiceClient.interrupt();
      ctx.state = 'running';
      resumeSpy.mockRestore();
      nowSpy.mockRestore();
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      if (prevMediaDevices) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevices);
      else delete navigator.mediaDevices;
      vi.useRealTimers();
    }
  });

  it('rejects open-air speaker bleed during Web Audio TTS while still allowing deliberate barge-in', async () => {
    const prevMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    let now = 1000;
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => now);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn(), getSettings: () => ({ deviceId: 'mic-1' }) }] }),
        enumerateDevices: vi.fn().mockResolvedValue([{ kind: 'audioinput', deviceId: 'mic-1', groupId: 'g1', label: 'iPad Microphone' }]),
      },
    });

    const ctx = voiceAudioContext.getVoiceAudioContext();
    ctx.state = 'running';
    const onSpeechStart = vi.fn();

    try {
      await voiceClient.startContinuous({ onSpeechStart });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      now = 1700;
      frame({ data: new Float32Array(128) });

      const beforeSources = audio.sources.length;
      await voiceClient.playWav(new ArrayBuffer(16));
      await vi.waitFor(() => expect(audio.sources.length).toBe(beforeSources + 1));

      // Moderate speaker bleed (0.05 RMS — well above old 0.025 threshold, below 0.08 floor) must not barge in.
      for (let i = 0; i < 160; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.05) });
      }
      expect(onSpeechStart).not.toHaveBeenCalled();
      expect(audio.sources[beforeSources].stop).not.toHaveBeenCalled();

      // Deliberate loud speech (0.25 RMS for > 320 ms) still triggers barge-in.
      for (let i = 0; i < 130; i += 1) {
        now += 3;
        frame({ data: new Float32Array(128).fill(0.25) });
      }
      expect(onSpeechStart).toHaveBeenCalledOnce();
      expect(audio.sources[beforeSources].stop).toHaveBeenCalledOnce();
    } finally {
      await voiceClient.stopContinuous();
      voiceClient.interrupt();
      nowSpy.mockRestore();
      if (prevMediaDevices) Object.defineProperty(navigator, 'mediaDevices', prevMediaDevices);
      else delete navigator.mediaDevices;
    }
  });

  it('does not let an interrupted fallback chunk cleanup kill a newer fallback chunk', async () => {
    vi.useFakeTimers();
    const elListeners = new Map();
    const fakeEl = {
      playsInline: false,
      preload: '',
      muted: true,
      volume: 0,
      src: '',
      currentTime: 0,
      play: vi.fn(() => Promise.resolve()),
      pause: vi.fn(),
      addEventListener: vi.fn((ev, fn) => { elListeners.set(ev, fn); }),
      removeEventListener: vi.fn((ev, fn) => { if (elListeners.get(ev) === fn) elListeners.delete(ev); }),
    };
    const origAudio = globalThis.Audio;
    const origCreateUrl = URL.createObjectURL;
    const origRevokeUrl = URL.revokeObjectURL;
    let urlSeq = 0;
    globalThis.Audio = vi.fn(function FakeAudio() { return fakeEl; });
    URL.createObjectURL = vi.fn(() => `blob:fallback-${++urlSeq}`);
    URL.revokeObjectURL = vi.fn();

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    const resumeSpy = vi.spyOn(ctx, 'resume').mockImplementation(() => new Promise(() => {}));

    try {
      freshVoiceClient.prepareVoicePlayback();
      await Promise.resolve();
      fakeEl.play.mockClear();
      fakeEl.pause.mockClear();

      ctx.state = 'suspended';
      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      expect(fakeEl.src).toBe('blob:fallback-1');

      // Interrupt chunk 1 and immediately queue chunk 2 before chunk 1's async finally runs.
      freshVoiceClient.interrupt();
      fakeEl.pause.mockClear();
      URL.revokeObjectURL.mockClear();

      await freshVoiceClient.playWav(new ArrayBuffer(16));
      await vi.advanceTimersByTimeAsync(1600);
      expect(fakeEl.src).toBe('blob:fallback-2');
      expect(fakeEl.pause).not.toHaveBeenCalled();
      expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:fallback-2');

      elListeners.get('ended')?.();
      await freshVoiceClient.whenPlaybackDrained();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:fallback-2');
    } finally {
      freshVoiceClient.interrupt();
      ctx.state = 'running';
      resumeSpy.mockRestore();
      globalThis.Audio = origAudio;
      URL.createObjectURL = origCreateUrl;
      URL.revokeObjectURL = origRevokeUrl;
      vi.useRealTimers();
    }
  });
});
