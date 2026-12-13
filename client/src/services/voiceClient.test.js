import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';

const { socket, listeners, audio, FakeAudioContext } = vi.hoisted(() => {
  const listeners = new Map();
  const audio = {
    decodeCalls: 0,
    decodeImpl: () => Promise.resolve({}),
    sources: [],
  };
  const socket = {
    connected: false,
    on: vi.fn((event, handler) => {
      const handlers = listeners.get(event) || [];
      handlers.push(handler);
      listeners.set(event, handlers);
      return socket;
    }),
    off: vi.fn((event, handler) => {
      listeners.set(event, (listeners.get(event) || []).filter((fn) => fn !== handler));
      return socket;
    }),
    emit: vi.fn(),
  };
  class FakeAudioContext {
    constructor() {
      this.destination = {};
      this.state = 'running';
      this.sampleRate = 48_000;
      this.currentTime = 2;
      this.audioWorklet = { addModule: vi.fn(() => Promise.resolve()) };
    }

    resume() {
      return Promise.resolve();
    }

    decodeAudioData(bytes) {
      audio.decodeCalls++;
      return audio.decodeImpl(bytes);
    }

    createBufferSource() {
      const source = {
        buffer: null,
        connect: vi.fn(),
        onended: null,
        start: vi.fn(),
        stop: vi.fn(),
      };
      audio.sources.push(source);
      return source;
    }

    createMediaStreamSource() {
      return { connect: vi.fn((target) => target), disconnect: vi.fn() };
    }

    createGain() {
      return { gain: { value: 1 }, connect: vi.fn((target) => target) };
    }

    close() {
      this.state = 'closed';
      return Promise.resolve();
    }
  }
  return { socket, listeners, audio, FakeAudioContext };
});

const audioRecorderStub = vi.hoisted(() => ({ blobToWav16k: null, float32ToWav16k: null }));

vi.mock('../lib/audioRecorder.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    float32ToWav16k: (...args) => audioRecorderStub.float32ToWav16k
      ? audioRecorderStub.float32ToWav16k(...args)
      : actual.float32ToWav16k(...args),
    blobToWav16k: (...args) => audioRecorderStub.blobToWav16k
      ? audioRecorderStub.blobToWav16k(...args)
      : actual.blobToWav16k(...args),
  };
});

vi.mock('./socket', () => ({ default: socket }));

let voiceClient;
let voiceAudioContext;
let recognition;
class FakeSpeechRecognition {
  constructor() {
    recognition = this;
    this.startCalls = 0;
    this.stopCalls = 0;
  }
  start() { this.startCalls += 1; }
  stop() { this.stopCalls += 1; }
  abort() { this.stop(); }
}

class FakeAudioWorkletNode {
  constructor() {
    this.port = { onmessage: null };
    this.disconnect = vi.fn();
    FakeAudioWorkletNode.last = this;
  }

  connect(target) { return target; }
}

class FakeMediaRecorder {
  static isTypeSupported() { return true; }

  constructor(stream, { mimeType }) {
    this.stream = stream;
    this.mimeType = mimeType;
    this.handlers = new Map();
    this.state = 'inactive';
    FakeMediaRecorder.last = this;
  }

  addEventListener(event, handler) {
    const handlers = this.handlers.get(event) || [];
    handlers.push(handler);
    this.handlers.set(event, handlers);
  }

  dispatch(event, payload) {
    for (const handler of this.handlers.get(event) || []) handler(payload);
  }

  start() { this.state = 'recording'; }

  stop() {
    this.state = 'inactive';
    this.dispatch('dataavailable', { data: { size: 1_000 } });
    this.dispatch('stop');
  }
}

const recognizeFinal = (text) => recognition.onresult({
  resultIndex: 0,
  results: [Object.assign([{ transcript: text }], { isFinal: true })],
});

const trigger = (event, payload) => {
  for (const handler of listeners.get(event) || []) handler(payload);
};

// Turn records are module state, so every test names its turns afresh.
let turnSeq = 0;
const nextTurnId = () => `turn-${++turnSeq}`;
const startServerTurn = (turnId = nextTurnId()) => {
  trigger('voice:transcript', { turnId, text: 'example request' });
  return turnId;
};

// A frame with no turnId is what an older server sends.
const emitTtsAudio = (sentence, turnId) => trigger('voice:tts:audio', {
  sentence,
  wav: new ArrayBuffer(8),
  ...(turnId && { turnId }),
});

describe('voice playback cancellation', () => {
  beforeAll(async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    window.AudioContext = FakeAudioContext;
    window.SpeechRecognition = FakeSpeechRecognition;
    voiceClient = await import('./voiceClient.js');
    voiceAudioContext = await import('./voiceAudioContext.js');
  });

  beforeEach(() => {
    // Leaves no turn current and nothing playing, as after a barge-in.
    voiceClient.interrupt();
    audio.decodeCalls = 0;
    audio.decodeImpl = () => Promise.resolve({});
    audio.sources.length = 0;
    socket.emit.mockClear();
    audioRecorderStub.blobToWav16k = null;
    audioRecorderStub.float32ToWav16k = null;
    voiceClient.disposeCaptureOwner();
  });

  afterEach(() => {
    voiceClient.disposeCaptureOwner();
    voiceClient.stopWebSpeechCapture();
    trigger('voice:output:detached');
    vi.restoreAllMocks();
  });

  afterAll(() => {
    vi.unstubAllGlobals();
  });

  it('stops active and queued audio when a provider timeout is signaled', async () => {
    const turnId = startServerTurn();
    emitTtsAudio('first sentence', turnId);
    emitTtsAudio('second sentence', turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));

    const activeSource = audio.sources[0];
    trigger('voice:tts:cancel', { turnId, reason: 'timeout' });

    expect(activeSource.stop).toHaveBeenCalledTimes(1);
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);

    // The old queue can finish after cancellation. It must not decrement the
    // newly reset depth or create the queued stale source.
    activeSource.onended?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(audio.sources).toHaveLength(1);
  });

  it('drops a frame whose decode finishes after cancellation', async () => {
    let resolveDecode;
    audio.decodeImpl = () => new Promise((resolve) => { resolveDecode = resolve; });

    const turnId = startServerTurn();
    emitTtsAudio('late sentence', turnId);
    await vi.waitFor(() => expect(audio.decodeCalls).toBe(1));

    trigger('voice:tts:cancel', { turnId, reason: 'timeout' });
    resolveDecode({});
    await vi.waitFor(() => expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true));

    expect(audio.sources).toHaveLength(0);
  });

  it('drops a cancelled turn\'s frames until a new turn id arrives', async () => {
    const cancelled = startServerTurn();
    trigger('voice:tts:cancel', { turnId: cancelled, reason: 'timeout' });
    emitTtsAudio('stale sentence', cancelled);
    await Promise.resolve();
    expect(audio.decodeCalls).toBe(0);

    trigger('voice:idle', { turnId: cancelled, reason: 'turn-complete' });
    emitTtsAudio('still stale after server idle', cancelled);
    expect(audio.decodeCalls).toBe(0);

    // Audio names its own turn, so it plays even before the transcript is seen.
    emitTtsAudio('fresh sentence', nextTurnId());
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
  });

  it('plays an older server\'s frames without a turnId as part of the current turn', async () => {
    emitTtsAudio('no turn yet');
    expect(audio.decodeCalls).toBe(0);

    startServerTurn();
    emitTtsAudio('legacy sentence');
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));

    trigger('voice:tts:cancel', { reason: 'timeout' });
    emitTtsAudio('legacy frame after its cancel');
    expect(audio.decodeCalls).toBe(1);

    // A barge-in leaves no named turn, so a legacy frame waits for the next transcript.
    startServerTurn();
    voiceClient.interrupt();
    emitTtsAudio('legacy frame after barge-in');
    expect(audio.decodeCalls).toBe(1);

    // A server older still sends its transcript without an id; it opens the turn too.
    trigger('voice:transcript', { text: 'untagged request' });
    emitTtsAudio('reply to the untagged transcript');
    await vi.waitFor(() => expect(audio.decodeCalls).toBe(2));
  });

  it.each([
    ['the user barges in before turn B starts', true],
    ['turn B starts without a barge-in', false],
  ])('never plays turn A audio delivered after turn B\'s transcript when %s', async (_case, bargeIn) => {
    const turnA = startServerTurn();
    emitTtsAudio('turn A first sentence', turnA);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
    if (bargeIn) {
      voiceClient.sendText('a new question');
      // Frames of the replaced turn still in flight are dropped at once.
      emitTtsAudio('turn A in flight', turnA);
      expect(audio.decodeCalls).toBe(1);
    }

    const turnB = startServerTurn();
    // Turn A's remaining events arrive late, in any order.
    trigger('voice:tts:cancel', { turnId: turnA, reason: 'error' });
    emitTtsAudio('turn A late sentence', turnA);
    trigger('voice:transcript', { turnId: turnA, text: 'turn A transcript again' });
    emitTtsAudio('turn A after its replayed transcript', turnA);
    expect(audio.decodeCalls).toBe(1);

    emitTtsAudio('turn B sentence', turnB);
    await vi.waitFor(() => expect(audio.decodeCalls).toBe(2));
    if (!bargeIn) {
      // Turn A's late cancel did not silence the turn that replaced it.
      expect(audio.sources[0].stop).not.toHaveBeenCalled();
      audio.sources[0].onended();
    }
    await vi.waitFor(() => expect(audio.sources).toHaveLength(2));
    audio.sources[1].onended();
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
  });

  it('names each submitted turn and drops a replaced request\'s events even when none had arrived', async () => {
    voiceClient.sendText('first question');
    const [, first] = socket.emit.mock.calls.find(([event]) => event === 'voice:text');
    expect(first.turnId).toEqual(expect.any(String));
    // The user barges in before any event of the first request arrived.
    voiceClient.interrupt();
    trigger('voice:transcript', { turnId: first.turnId, text: 'first question' });
    emitTtsAudio('reply to the replaced request', first.turnId);
    expect(audio.decodeCalls).toBe(0);

    socket.emit.mockClear();
    voiceClient.sendText('second question');
    const [, second] = socket.emit.mock.calls.find(([event]) => event === 'voice:text');
    expect(second.turnId).not.toBe(first.turnId);
    emitTtsAudio('reply to the second request', second.turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
  });

  it('stops the current turn\'s remaining audio when another tab takes over voice output', async () => {
    const turnId = startServerTurn();
    emitTtsAudio('first sentence', turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
    trigger('voice:output:primary');
    trigger('voice:output:detached');
    expect(audio.sources[0].stop).toHaveBeenCalledTimes(1);
    emitTtsAudio('second sentence', turnId);
    expect(audio.decodeCalls).toBe(1);
  });

  it('plays proactive speech after cancellation and ownership detach without admitting server chunks', async () => {
    const onSpeech = vi.fn();
    const unsubscribe = voiceClient.onProactiveSpeech(onSpeech);
    trigger('voice:output:primary');
    trigger('voice:speak', { sentence: 'first alert', wav: new ArrayBuffer(8), ts: 123 });
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
    expect(onSpeech).toHaveBeenCalledWith({
      sentence: 'first alert', priority: 'normal', source: 'cos', ts: 123,
    });

    trigger('voice:output:detached');
    expect(audio.sources[0].stop).toHaveBeenCalledTimes(1);
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
    audio.sources[0].onended();
    trigger('voice:output:primary');
    trigger('voice:speak', { sentence: 'next alert', wav: new ArrayBuffer(8) });
    await vi.waitFor(() => expect(audio.sources).toHaveLength(2));
    emitTtsAudio('canceled server chunk');
    expect(audio.decodeCalls).toBe(2);
    audio.sources[1].onended();
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
    unsubscribe();
  });

  it('queues preview audio after cancellation without reopening server admission', async () => {
    await expect(voiceClient.playWav(new ArrayBuffer(8))).resolves.toBeUndefined();
    expect(audio.sources).toHaveLength(1);
    emitTtsAudio('canceled server chunk');
    expect(audio.decodeCalls).toBe(1);
    audio.sources[0].onended();
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
  });

  it('supersedes an older synthetic fetch without admitting the replaced turn\'s frames', async () => {
    const replaced = startServerTurn();
    // The fast path interrupts before it speaks a local reply.
    voiceClient.interrupt();
    let resolveOldWav;
    const oldWav = new Promise((resolve) => { resolveOldWav = resolve; });
    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({ ok: true, arrayBuffer: () => oldWav })
      .mockResolvedValueOnce({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    const oldReply = voiceClient.speakSynthesized('old reply');
    await expect(voiceClient.speakSynthesized('new reply')).resolves.toBe(true);
    expect(audio.sources).toHaveLength(1);
    emitTtsAudio('replaced turn frame', replaced);
    emitTtsAudio('legacy frame with no turn named');
    expect(audio.decodeCalls).toBe(1);
    emitTtsAudio('next server turn', nextTurnId());
    await vi.waitFor(() => expect(audio.decodeCalls).toBe(2));
    resolveOldWav(new ArrayBuffer(8));
    await expect(oldReply).resolves.toBe(false);
    expect(audio.decodeCalls).toBe(2);
    audio.sources[0].onended();
    await vi.waitFor(() => expect(audio.sources).toHaveLength(2));
    audio.sources[1].onended();
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
  });

  it('cancels a pending synthetic fetch even when a new server turn begins', async () => {
    let resolveResponse;
    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(() => new Promise((resolve) => { resolveResponse = resolve; }));
    const reply = voiceClient.speakSynthesized('pending reply');
    voiceClient.interrupt();
    const turnId = startServerTurn();
    resolveResponse({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) });
    await expect(reply).resolves.toBe(false);
    expect(audio.decodeCalls).toBe(0);
    emitTtsAudio('fresh server reply', turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
  });

  it('keeps already-decoding synthetic audio when only the synthesis generation advances', async () => {
    let resolveDecode;
    audio.decodeImpl = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveDecode = resolve; }))
      .mockResolvedValue({});
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true, arrayBuffer: async () => new ArrayBuffer(8),
    });
    const decodingReply = voiceClient.speakSynthesized('already fetched');
    await vi.waitFor(() => expect(audio.decodeCalls).toBe(1));
    await expect(voiceClient.speakSynthesized('new fetch')).resolves.toBe(true);
    resolveDecode({});
    await expect(decodingReply).resolves.toBe(true);
    // Fetch invalidation leaves decode/queue work intact: the later-decoded
    // audio follows the playing reply even though its fetch began first.
    audio.sources[0].onended();
    await vi.waitFor(() => expect(audio.sources).toHaveLength(2));
    audio.sources[1].onended();
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
  });

  it('drains the captured queue after playback ends, independently of server idle and decoding', async () => {
    let resolveDecode;
    audio.decodeImpl = () => new Promise((resolve) => { resolveDecode = resolve; });
    const preview = voiceClient.playWav(new ArrayBuffer(8));
    await expect(voiceClient.whenPlaybackDrained()).resolves.toBe(true);
    resolveDecode({});
    await preview;
    const drained = vi.fn();
    const drain = voiceClient.whenPlaybackDrained().then(drained);
    trigger('voice:idle');
    await Promise.resolve();
    expect(drained).not.toHaveBeenCalled();
    audio.sources[0].onended();
    await drain;
    expect(drained).toHaveBeenCalledWith(true);
  });

  it('lets call animation prepare and cancels it without playing a stale output', async () => {
    const { promise: ready, resolve: resume } = Promise.withResolvers();
    const animation = { ready, start: vi.fn(), stop: vi.fn() };
    const prepare = vi.fn(() => animation);
    const unbind = voiceClient.bindVoiceOutputVisualizer(prepare);
    try {
      emitTtsAudio('assistant audio', startServerTurn());
      await vi.waitFor(() => expect(prepare).toHaveBeenCalledTimes(1));
      expect(audio.sources).toHaveLength(0);
      voiceClient.interrupt();
      expect(animation.stop).toHaveBeenCalledOnce();
      resume();
      await voiceClient.whenVoiceTurnAudioDrained();
      expect(animation.start).not.toHaveBeenCalled();
      expect(audio.sources).toHaveLength(0);
      await voiceClient.playWav(new ArrayBuffer(4));
      expect(prepare).toHaveBeenCalledTimes(1);
    } finally {
      unbind();
    }
  });

  it.each([
    ['auto', 'fr-CA', 'fr-CA'],
    ['auto', '', 'en-US'],
    ['es', 'fr-CA', 'es-ES'],
    ['ru', 'fr-CA', 'ru'],
    ['en-GB', 'fr-CA', 'en-GB'],
  ])('resolves Web Speech language %s with browser locale "%s" to %s', (language, locale, expected) => {
    vi.spyOn(navigator, 'language', 'get').mockReturnValue(locale);
    voiceClient.startWebSpeechCapture({ language });
    expect(recognition.lang).toBe(expected);
  });

  it('suppresses Web Speech during playback and the 700ms tail, and clears the tail on cancellation', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const routeFinal = vi.fn();
    voiceClient.startWebSpeechCapture({ routeFinal });
    const turnId = startServerTurn();
    emitTtsAudio('spoken response', turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
    recognizeFinal('wait');
    expect(routeFinal).not.toHaveBeenCalled();
    audio.sources[0].onended();
    await voiceClient.whenPlaybackDrained();
    now = 1699;
    recognizeFinal('wait');
    expect(routeFinal).not.toHaveBeenCalled();
    now = 1700;
    recognizeFinal('wait');
    expect(routeFinal).toHaveBeenCalledTimes(1);

    emitTtsAudio('another response', turnId);
    await vi.waitFor(() => expect(audio.sources).toHaveLength(2));
    audio.sources[1].onended();
    trigger('voice:tts:cancel', { turnId, reason: 'error' });
    recognizeFinal('stop');
    expect(routeFinal).toHaveBeenLastCalledWith('stop');
    expect(routeFinal).toHaveBeenCalledTimes(2);
  });

  it('arms the echo tail after proactive audio too, while no turn is current', async () => {
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const routeFinal = vi.fn();
    voiceClient.startWebSpeechCapture({ routeFinal });
    trigger('voice:speak', { sentence: 'proactive alert', wav: new ArrayBuffer(8) });
    await vi.waitFor(() => expect(audio.sources).toHaveLength(1));
    recognizeFinal('wait');
    expect(routeFinal).not.toHaveBeenCalled();
    audio.sources[0].onended();
    await voiceClient.whenPlaybackDrained();
    now = 1699;
    recognizeFinal('wait');
    expect(routeFinal).not.toHaveBeenCalled();
    now = 1700;
    recognizeFinal('wait');
    expect(routeFinal).toHaveBeenCalledWith('wait');
  });

  it('drops recorder callbacks and releases the mic when its owner is disposed', async () => {
    const previousRecorder = window.MediaRecorder;
    const previousGlobalRecorder = globalThis.MediaRecorder;
    const previousMediaDevices = navigator.mediaDevices;
    const track = { stop: vi.fn() };
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [track] });
    window.MediaRecorder = FakeMediaRecorder;
    globalThis.MediaRecorder = FakeMediaRecorder;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia },
    });

    await voiceClient.startCapture();
    const activeRecorder = FakeMediaRecorder.last;
    voiceClient.disposeCaptureOwner();
    activeRecorder.dispatch('dataavailable', { data: { size: 1_000 } });

    expect(track.stop).toHaveBeenCalledOnce();
    expect(voiceClient.isCapturing()).toBe(false);
    expect(socket.emit).not.toHaveBeenCalledWith('voice:turn', expect.anything());

    window.MediaRecorder = previousRecorder;
    if (previousGlobalRecorder === undefined) delete globalThis.MediaRecorder;
    else globalThis.MediaRecorder = previousGlobalRecorder;
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: previousMediaDevices,
    });
  });

  it('sends capped screenshots and resolves oversized captures as unavailable', async () => {
    const { MAX_VOICE_AUDIO_BYTES } = await import('../lib/audioRecorder.js');
    const prefix = 'data:image/jpeg;base64,';
    const capped = prefix + 'A'.repeat(MAX_VOICE_AUDIO_BYTES - prefix.length);
    voiceClient.sendScreenshotResult('example-capture', capped);
    expect(socket.emit).toHaveBeenLastCalledWith('voice:screenshot:result', { requestId: 'example-capture', dataUrl: capped });
    voiceClient.sendScreenshotResult('example-capture', capped + 'A');
    expect(socket.emit).toHaveBeenLastCalledWith('voice:screenshot:result', { requestId: 'example-capture', dataUrl: null });
  });

  it('refuses an over-cap WAV locally through the voice error subscription and accepts the cap', async () => {
    const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    const previousGlobalRecorder = globalThis.MediaRecorder;
    globalThis.MediaRecorder = FakeMediaRecorder;
    const previousRecorder = window.MediaRecorder;
    window.MediaRecorder = FakeMediaRecorder;
    const onError = vi.fn();
    const unsubscribe = voiceClient.onVoiceEvent('voice:error', onError);
    try {
      const { MAX_VOICE_AUDIO_BYTES, RECORDING_TOO_LONG_MESSAGE } = await import('../lib/audioRecorder.js');
      for (const size of [MAX_VOICE_AUDIO_BYTES + 1, MAX_VOICE_AUDIO_BYTES]) {
        audioRecorderStub.blobToWav16k = vi.fn(async () => ({ wav: new ArrayBuffer(size), peak: 0.5 }));
        await voiceClient.startCapture();
        FakeMediaRecorder.last.dispatch('dataavailable', { data: new Blob(['x'.repeat(1000)]) });
        const result = await voiceClient.stopCapture();
        if (size > MAX_VOICE_AUDIO_BYTES) {
          expect(result).toBeNull();
          expect(socket.emit).not.toHaveBeenCalledWith('voice:turn', expect.anything());
          expect(onError).toHaveBeenCalledWith({ stage: 'turn', message: RECORDING_TOO_LONG_MESSAGE });
        } else {
          expect(result.size).toBe(size);
          expect(socket.emit).toHaveBeenCalledWith('voice:turn', expect.objectContaining({ audio: expect.any(ArrayBuffer) }));
        }
      }
      expect(track.stop).toHaveBeenCalledTimes(2);
    } finally {
      unsubscribe();
      window.MediaRecorder = previousRecorder;
      if (previousGlobalRecorder === undefined) delete globalThis.MediaRecorder;
      else globalThis.MediaRecorder = previousGlobalRecorder;
      if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
      else delete navigator.mediaDevices;
    }
  });

  it('does not emit captured audio when the owner is disposed during WAV conversion', async () => {
    const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }), enumerateDevices: vi.fn().mockResolvedValue([]) },
    });
    let resolveConversion;
    audioRecorderStub.blobToWav16k = vi.fn(() => new Promise((resolve) => { resolveConversion = resolve; }));
    const previousRecorder = window.MediaRecorder;
    const previousGlobalRecorder = globalThis.MediaRecorder;
    window.MediaRecorder = FakeMediaRecorder;
    globalThis.MediaRecorder = FakeMediaRecorder;

    try {
      await voiceClient.startCapture();
      FakeMediaRecorder.last.dispatch('dataavailable', { data: new Blob(['x'.repeat(1_000)]) });
      const pending = voiceClient.stopCapture();
      await vi.waitFor(() => expect(audioRecorderStub.blobToWav16k).toHaveBeenCalledOnce());
      voiceClient.disposeCaptureOwner();
      resolveConversion({ wav: new ArrayBuffer(16), peak: 0.5 });

      await expect(pending).resolves.toBeNull();
      expect(socket.emit).not.toHaveBeenCalledWith('voice:turn', expect.anything());
      expect(track.stop).toHaveBeenCalledOnce();
    } finally {
      window.MediaRecorder = previousRecorder;
      if (previousGlobalRecorder === undefined) delete globalThis.MediaRecorder;
      else globalThis.MediaRecorder = previousGlobalRecorder;
      if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
      else delete navigator.mediaDevices;
    }
  });

  it.each(['push-to-talk', 'continuous'])('keeps a newer %s permission request guarded when an older request rejects', async (mode) => {
    const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    const oldRequest = (() => {
      let resolve;
      let reject;
      const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
      return { promise, resolve, reject };
    })();
    const currentRequest = (() => {
      let resolve;
      const promise = new Promise((yes) => { resolve = yes; });
      return { promise, resolve };
    })();
    const getUserMedia = vi.fn().mockReturnValueOnce(oldRequest.promise).mockReturnValueOnce(currentRequest.promise);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia, enumerateDevices: vi.fn().mockResolvedValue([]) },
    });
    const previousRecorder = window.MediaRecorder;
    const previousGlobalRecorder = globalThis.MediaRecorder;
    window.MediaRecorder = FakeMediaRecorder;
    globalThis.MediaRecorder = FakeMediaRecorder;

    const start = mode === 'continuous' ? voiceClient.startContinuous : voiceClient.startCapture;
    try {
      const staleStart = start();
      const staleRejected = expect(staleStart).rejects.toMatchObject({ message: 'old permission denied' });
      voiceClient.disposeCaptureOwner();
      const currentStart = start();
      oldRequest.reject(new Error('old permission denied'));
      await staleRejected;

      await start();
      expect(getUserMedia).toHaveBeenCalledTimes(2);

      const track = { stop: vi.fn() };
      currentRequest.resolve({ getTracks: () => [track] });
      await currentStart;
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      if (mode === 'continuous') expect(voiceClient.isContinuous()).toBe(true);
      else expect(voiceClient.isCapturing()).toBe(true);
    } finally {
      voiceClient.disposeCaptureOwner();
      await voiceClient.stopContinuous();
      window.MediaRecorder = previousRecorder;
      if (previousGlobalRecorder === undefined) delete globalThis.MediaRecorder;
      else globalThis.MediaRecorder = previousGlobalRecorder;
      if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
      else delete navigator.mediaDevices;
    }
  });

  it('settles a continuous turn locally when its converted WAV exceeds the cap', async () => {
    const { MAX_VOICE_AUDIO_BYTES, RECORDING_TOO_LONG_MESSAGE } = await import('../lib/audioRecorder.js');
    const previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
    });
    let now = 1000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    audioRecorderStub.float32ToWav16k = vi.fn(async () => ({ wav: new ArrayBuffer(MAX_VOICE_AUDIO_BYTES + 1), peak: 0.5 }));
    const onError = vi.fn();
    const onSubmit = vi.fn();
    const unsubscribe = voiceClient.onVoiceEvent('voice:error', onError);
    try {
      await voiceClient.startContinuous({ onSubmit });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      now = 1700;
      frame({ data: new Float32Array(128) });
      for (let i = 0; i < 40; i++) frame({ data: new Float32Array(128).fill(0.5) });
      now = 18000;
      frame({ data: new Float32Array(128).fill(0.5) });
      await vi.waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ submitted: false, peak: 0.5 }));
      expect(onError).toHaveBeenCalledWith({ stage: 'turn', message: RECORDING_TOO_LONG_MESSAGE });
      expect(socket.emit).not.toHaveBeenCalledWith('voice:turn', expect.anything());
    } finally {
      unsubscribe();
      if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
      else delete navigator.mediaDevices;
    }
  });

  describe('persisted vad thresholds', () => {
    // 800ms of trailing silence: past the built-in 600ms turn end, short of a custom 2000ms.
    const speakThenPause = async (vad) => {
      const onSpeechEnd = vi.fn();
      await voiceClient.startContinuous({ onSpeechEnd, vad });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      let now = 1700;
      performance.now.mockImplementation(() => now);
      frame({ data: new Float32Array(128) });
      for (let i = 0; i < 40; i++) {
        now += 5;
        frame({ data: new Float32Array(128).fill(0.5) });
      }
      now += 20;
      frame({ data: new Float32Array(128) });
      now += 800;
      frame({ data: new Float32Array(128) });
      await voiceClient.stopContinuous();
      return onSpeechEnd;
    };

    beforeEach(() => {
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) },
      });
      vi.spyOn(performance, 'now').mockImplementation(() => 1000);
    });

    it('ends the turn after the built-in 600ms without overrides', async () => {
      expect(await speakThenPause(undefined)).toHaveBeenCalled();
    });

    it('honors a longer vad.endOfSpeechMs', async () => {
      expect(await speakThenPause({ endOfSpeechMs: 2000, minUtteranceMs: 250 })).not.toHaveBeenCalled();
    });
  });

  it('ignores VAD worklet frames and async submissions after owner disposal', async () => {
    const previousMediaDevices = navigator.mediaDevices;
    const track = { stop: vi.fn() };
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [track] }) },
    });
    const onSpeechStart = vi.fn();
    const onSubmit = vi.fn();

    await voiceClient.startContinuous({ onSpeechStart, onSubmit });
    const lateFrame = FakeAudioWorkletNode.last.port.onmessage;
    voiceClient.disposeCaptureOwner();
    lateFrame?.({ data: new Float32Array([1, 1, 1, 1]) });

    expect(track.stop).toHaveBeenCalledOnce();
    expect(voiceClient.isContinuous()).toBe(false);
    expect(onSpeechStart).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();
    expect(socket.emit).not.toHaveBeenCalledWith('voice:turn', expect.anything());

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: previousMediaDevices,
    });
  });

  describe('continuous startup rollback', () => {
    let previousMediaDevices;
    let previousAudioSession;
    let tracks;
    let getUserMedia;

    beforeEach(() => {
      previousMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
      previousAudioSession = Object.getOwnPropertyDescriptor(navigator, 'audioSession');
      tracks = [{ stop: vi.fn() }, { stop: vi.fn() }];
      getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => tracks });
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: { getUserMedia },
      });
      Object.defineProperty(navigator, 'audioSession', {
        configurable: true,
        value: { type: 'auto' },
      });
    });

    afterEach(async () => {
      await voiceClient.stopContinuous();
      if (previousMediaDevices) Object.defineProperty(navigator, 'mediaDevices', previousMediaDevices);
      else delete navigator.mediaDevices;
      if (previousAudioSession) Object.defineProperty(navigator, 'audioSession', previousAudioSession);
      else delete navigator.audioSession;
    });

    it('keeps a remounted capture active while the previous context is still closing', async () => {
      const oldContext = new FakeAudioContext();
      let finishClose;
      vi.spyOn(oldContext, 'close').mockImplementation(() => new Promise((resolve) => { finishClose = resolve; }));
      vi.spyOn(window, 'AudioContext').mockImplementationOnce(function () { return oldContext; });
      await voiceClient.startContinuous();
      const oldFrame = FakeAudioWorkletNode.last.port.onmessage;

      const stopping = voiceClient.stopContinuous();
      expect(voiceClient.isContinuous()).toBe(false);
      await vi.waitFor(() => expect(finishClose).toBeTypeOf('function'));
      const newTrack = { stop: vi.fn() };
      getUserMedia.mockResolvedValueOnce({ getTracks: () => [newTrack] });
      await voiceClient.startContinuous();
      oldFrame?.({ data: new Float32Array([1, 1, 1, 1]) });

      finishClose();
      await stopping;
      expect(tracks.every((track) => track.stop.mock.calls.length === 1)).toBe(true);
      expect(newTrack.stop).not.toHaveBeenCalled();
      expect(voiceClient.isContinuous()).toBe(true);
      expect(navigator.audioSession.type).toBe('play-and-record');
    });

    it('starts synchronous owner disposal before releasing its audio session', async () => {
      const context = new FakeAudioContext();
      const close = vi.spyOn(context, 'close').mockImplementation(() => {
        expect(navigator.audioSession.type).toBe('play-and-record');
        return Promise.resolve();
      });
      vi.spyOn(window, 'AudioContext').mockImplementationOnce(function () { return context; });
      await voiceClient.startContinuous();

      voiceClient.disposeCaptureOwner();

      expect(close).toHaveBeenCalledOnce();
      expect(navigator.audioSession.type).toBe('auto');
      tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
    });

    // Each stage leaves a different set of acquired resources to unwind.
    it.each(['constructor', 'source', 'worklet node', 'connection', 'resume', 'module'])(
      'releases the microphone and permits retry after a %s failure', async (stage) => {
        const error = new Error(`${stage} failed`);
        const fail = () => { throw error; };
        const context = new FakeAudioContext();
        const close = vi.spyOn(context, 'close');
        vi.spyOn(window, 'AudioContext').mockImplementationOnce(function () {
          if (stage === 'constructor') throw error;
          return context;
        });
        if (stage === 'source') vi.spyOn(context, 'createMediaStreamSource').mockImplementationOnce(fail);
        if (stage === 'worklet node') {
          vi.spyOn(globalThis, 'AudioWorkletNode').mockImplementationOnce(function () { throw error; });
        }
        if (stage === 'connection') vi.spyOn(FakeAudioWorkletNode.prototype, 'connect').mockImplementationOnce(fail);
        if (stage === 'resume') {
          context.state = 'suspended';
          vi.spyOn(context, 'resume').mockRejectedValueOnce(error);
        }
        if (stage === 'module') context.audioWorklet.addModule.mockRejectedValueOnce(error);
        const createUrl = vi.spyOn(URL, 'createObjectURL');
        const revokeUrl = vi.spyOn(URL, 'revokeObjectURL');

        await expect(voiceClient.startContinuous()).rejects.toBe(error);

        tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce());
        expect(navigator.audioSession.type).toBe('auto');
        expect(voiceClient.isContinuous()).toBe(false);
        expect(close).toHaveBeenCalledTimes(stage === 'constructor' ? 0 : 1);
        createUrl.mock.results.forEach(({ value }) => expect(revokeUrl).toHaveBeenCalledWith(value));
        await voiceClient.stopContinuous();
        tracks.forEach((track) => expect(track.stop).toHaveBeenCalledOnce());

        const retryTrack = { stop: vi.fn() };
        getUserMedia.mockResolvedValueOnce({ getTracks: () => [retryTrack] });
        await voiceClient.startContinuous();
        expect(getUserMedia).toHaveBeenCalledTimes(2);
        expect(voiceClient.isContinuous()).toBe(true);
        expect(navigator.audioSession.type).toBe('play-and-record');
        expect(retryTrack.stop).not.toHaveBeenCalled();
        await voiceClient.stopContinuous();
        expect(retryTrack.stop).toHaveBeenCalledOnce();
        expect(navigator.audioSession.type).toBe('auto');
      },
    );

    it('starts a restarted capture calibrating and idle after the previous one stopped mid-speech', async () => {
      let now = 1000;
      vi.spyOn(performance, 'now').mockImplementation(() => now);
      const loud = () => new Float32Array(128).fill(0.5);
      const onFirstSpeech = vi.fn();
      await voiceClient.startContinuous({ onSpeechStart: onFirstSpeech });
      const firstFrame = FakeAudioWorkletNode.last.port.onmessage;
      now = 1700;
      firstFrame({ data: new Float32Array(128) });
      for (let i = 0; i < 40; i++) firstFrame({ data: loud() });
      expect(onFirstSpeech).toHaveBeenCalledOnce();
      await voiceClient.stopContinuous();

      const onSpeechStart = vi.fn();
      await voiceClient.startContinuous({ onSpeechStart });
      const frame = FakeAudioWorkletNode.last.port.onmessage;
      // Still inside the new capture's calibration window: loud frames only
      // feed the noise-floor estimate, never a speech onset.
      for (let i = 0; i < 40; i++) frame({ data: loud() });
      expect(onSpeechStart).not.toHaveBeenCalled();
      // Past the window the detector is live again, starting from idle.
      now = 1700 + 700;
      frame({ data: new Float32Array(128) });
      for (let i = 0; i < 40; i++) frame({ data: loud() });
      expect(onSpeechStart).toHaveBeenCalledOnce();
    });

    it.each(['resolve', 'reject'])('does not stop a retry when a disposed startup later %ss', async (outcome) => {
      let resolveModule;
      let rejectModule;
      const context = new FakeAudioContext();
      context.audioWorklet.addModule.mockImplementationOnce(() => new Promise((resolve, reject) => {
        resolveModule = resolve;
        rejectModule = reject;
      }));
      vi.spyOn(window, 'AudioContext').mockImplementationOnce(function () { return context; });
      const pending = voiceClient.startContinuous();
      await vi.waitFor(() => expect(context.audioWorklet.addModule).toHaveBeenCalledOnce());
      voiceClient.disposeCaptureOwner();
      const retryTrack = { stop: vi.fn() };
      getUserMedia.mockResolvedValueOnce({ getTracks: () => [retryTrack] });
      await voiceClient.startContinuous();

      if (outcome === 'reject') {
        const error = new Error('old module failed');
        const rejection = expect(pending).rejects.toBe(error);
        rejectModule(error);
        await rejection;
      } else {
        resolveModule();
        await expect(pending).resolves.toBeNull();
      }
      expect(voiceClient.isContinuous()).toBe(true);
      expect(navigator.audioSession.type).toBe('play-and-record');
      expect(retryTrack.stop).not.toHaveBeenCalled();
    });
  });

  it('ignores Web Speech results and restart errors after owner disposal', () => {
    const routeFinal = vi.fn();
    const onError = vi.fn();
    voiceClient.startWebSpeechCapture({ routeFinal, onError });
    const oldRecognition = recognition;
    voiceClient.disposeCaptureOwner();

    oldRecognition.onresult?.({
      resultIndex: 0,
      results: [Object.assign([{ transcript: 'late result' }], { isFinal: true })],
    });
    oldRecognition.onerror?.({ error: 'not-allowed' });

    expect(oldRecognition.stopCalls).toBe(1);
    expect(routeFinal).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(voiceClient.isWebSpeechCapturing()).toBe(false);
  });
});

describe('screen-share capture teardown', () => {
  let client;
  const makeStream = () => {
    const track = { stop: vi.fn(), addEventListener: vi.fn() };
    return { track, active: true, getTracks: () => [track], getVideoTracks: () => [track] };
  };

  beforeAll(async () => {
    client = await import('./voiceClient.js');
  });

  afterEach(() => {
    client.disableVisionCapture();
    delete navigator.mediaDevices;
  });

  const pendingPicker = () => {
    let resolve;
    const picker = new Promise((r) => { resolve = r; });
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getDisplayMedia: vi.fn(() => picker) },
    });
    return resolve;
  };

  it.each([
    ['disableVisionCapture', () => client.disableVisionCapture()],
    ['disposeCaptureOwner', () => client.disposeCaptureOwner()],
  ])('stops a stream that resolves after %s ran while the picker was open', async (_name, teardown) => {
    const resolvePicker = pendingPicker();
    const enabling = client.enableVisionCapture();
    teardown();
    const stream = makeStream();
    resolvePicker(stream);
    await expect(enabling).resolves.toBe(false);
    expect(stream.track.stop).toHaveBeenCalledTimes(1);
    expect(client.isVisionCaptureEnabled()).toBe(false);
  });

  it('keeps a stream that resolves with no teardown in between', async () => {
    const resolvePicker = pendingPicker();
    const enabling = client.enableVisionCapture();
    const stream = makeStream();
    resolvePicker(stream);
    await expect(enabling).resolves.toBe(true);
    expect(stream.track.stop).not.toHaveBeenCalled();
    expect(client.isVisionCaptureEnabled()).toBe(true);
  });
});

// The module now loads lazily, the first time voice is on, which is usually
// after the socket connected: the `connect` handler that used to register the
// tab has already been missed by then.
describe('voice output candidacy at module load', () => {
  let savedListeners;
  let savedHasFocus;

  beforeEach(() => {
    savedListeners = new Map([...listeners].map(([event, handlers]) => [event, [...handlers]]));
    savedHasFocus = document.hasFocus;
    socket.connected = true;
    socket.emit.mockClear();
    vi.resetModules();
  });

  afterEach(() => {
    socket.connected = false;
    document.hasFocus = savedHasFocus;
    listeners.clear();
    for (const [event, handlers] of savedListeners) listeners.set(event, handlers);
  });

  const emittedEvents = () => socket.emit.mock.calls.map(([event]) => event);

  it('announces and claims output when loaded into the focused tab of a connected socket', async () => {
    document.hasFocus = () => true;
    await import('./voiceClient.js');
    expect(emittedEvents()).toEqual(['voice:output:available', 'voice:output:claim']);
  });

  it('only announces from an unfocused tab, so it cannot take output from the foreground one', async () => {
    document.hasFocus = () => false;
    await import('./voiceClient.js');
    expect(emittedEvents()).toEqual(['voice:output:available']);
  });

  it('joins again on reconnect', async () => {
    document.hasFocus = () => true;
    await import('./voiceClient.js');
    socket.emit.mockClear();
    listeners.get('connect').at(-1)();
    expect(emittedEvents()).toEqual(['voice:output:available', 'voice:output:claim']);
  });
});

describe('speakSynthesized error envelope handling', () => {
  let client;

  beforeAll(async () => {
    client = await import('./voiceClient.js');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('redirects to /login on 401 AUTH_REQUIRED and preserves API error fields', async () => {
    const replace = vi.fn();
    vi.stubGlobal('window', { location: { pathname: '/voice', search: '?tab=1', replace } });
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: 'Sign in required', code: 'AUTH_REQUIRED' }),
    });

    await expect(client.speakSynthesized('hello')).rejects.toMatchObject({
      message: 'Sign in required',
      code: 'AUTH_REQUIRED',
      status: 401,
    });
    expect(replace).toHaveBeenCalledWith('/login?next=%2Fvoice%3Ftab%3D1');
  });

  it.each([
    {
      status: 400,
      body: { error: 'Text is required', code: 'VALIDATION_ERROR', context: { field: 'text' } },
    },
    {
      status: 403,
      body: { error: 'Voice synthesis disabled', code: 'FORBIDDEN', context: { feature: 'voice' } },
    },
    {
      status: 503,
      body: { error: 'TTS runtime unavailable', code: 'TTS_UNAVAILABLE', context: { engine: 'qwen3-tts' } },
    },
  ])('propagates message, code, status, and context on HTTP $status errors', async ({ status, body }) => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce({
      ok: false,
      status,
      json: async () => body,
    });

    await expect(client.speakSynthesized('hello')).rejects.toMatchObject({
      message: body.error,
      code: body.code,
      status,
      context: body.context,
    });
  });
});

describe('voiceClient output volume and mute controls', () => {
  it('clamps volume, persists preferences, notifies subscribers, and routes playback through gain', async () => {
    const snapshots = [];
    const unsub = voiceClient.onVoiceAudioPrefs((prefs) => snapshots.push(prefs));
    try {
      voiceClient.setVoiceVolume(0.4);
      expect(voiceClient.getVoiceVolume()).toBe(0.4);
      expect(localStorage.getItem('portos.voice.volume')).toBe('0.4');

      voiceClient.setVoiceVolume(2.5);
      expect(voiceClient.getVoiceVolume()).toBe(1);

      voiceClient.setVoiceMuted(true);
      expect(voiceClient.isVoiceMuted()).toBe(true);
      expect(localStorage.getItem('portos.voice.muted')).toBe('1');
      expect(voiceClient.getVoiceOutputLevel()).toBe(0);

      voiceClient.setVoiceMuted(false);
      expect(voiceClient.isVoiceMuted()).toBe(false);
      expect(localStorage.getItem('portos.voice.muted')).toBe('0');
      expect(snapshots.at(-1)).toEqual({ volume: 1, muted: false });
    } finally {
      unsub();
      voiceClient.setVoiceVolume(0.85);
      voiceClient.setVoiceMuted(false);
    }
  });
});

describe('iOS audio session and interrupted-context playback recovery', () => {
  let previousAudioSession;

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
    audio.decodeImpl = () => Promise.resolve({ duration: 1.5 });

    vi.resetModules();
    const freshVoiceAudioContext = await import('./voiceAudioContext.js');
    const freshVoiceClient = await import('./voiceClient.js');
    const ctx = freshVoiceAudioContext.getVoiceAudioContext();
    ctx.state = 'running';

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

      elListeners.get('ended')?.();
      await freshVoiceClient.whenPlaybackDrained();
      expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:stalled-fallback-wav');
    } finally {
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
