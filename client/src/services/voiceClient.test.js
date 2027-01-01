import { FakeAudioContext, FakeAudioWorkletNode, FakeSpeechRecognition, audio, audioRecorderStub, emitTtsAudio, nextTurnId, socket, startServerTurn, trigger } from './voiceClient.testFixtures.js';
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';

let voiceClient;

describe('voice playback cancellation', () => {
  beforeAll(async () => {
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('SpeechRecognition', FakeSpeechRecognition);
    vi.stubGlobal('AudioWorkletNode', FakeAudioWorkletNode);
    window.AudioContext = FakeAudioContext;
    window.SpeechRecognition = FakeSpeechRecognition;
    voiceClient = await import('./voiceClient.js');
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

  it('plays the short trailing packet after the first and drops remaining audio on interruption', async () => {
    const first = Promise.withResolvers();
    audio.decodeImpl = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ id: 2 });
    const turn = startServerTurn();
    emitTtsAudio('One streamed sentence.', turn);
    emitTtsAudio('', turn);
    await Promise.resolve();
    expect(audio.sources).toHaveLength(0);
    first.resolve({ id: 1 });
    await vi.waitFor(() => expect(audio.sources[0]?.buffer.id).toBe(1));
    audio.sources[0].onended();
    await vi.waitFor(() => expect(audio.sources[1]?.buffer.id).toBe(2));
    voiceClient.interrupt();
    expect(audio.sources[1].stop).toHaveBeenCalledOnce();
    emitTtsAudio('', turn);
    await Promise.resolve();
    expect(audio.sources).toHaveLength(2);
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
