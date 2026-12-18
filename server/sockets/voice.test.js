import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Force the enabled-gate open so the validation tests below deterministically
// exercise the size/text guards (ensureEnabled runs BEFORE every guard; with
// the real config loader the file read fails in this harness and its error
// would mask the guard under test).
vi.mock(import('../services/voice/config.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getVoiceConfig: vi.fn(async () => ({ enabled: true })),
  };
});

vi.mock('../services/auth.js', async (importOriginal) => ({
  ...(await importOriginal()),
  isAuthEnabled: vi.fn(async () => false),
  verifyRequestSession: vi.fn(async () => false),
}));

// The call host speaks its opening line through the real TTS entry point;
// stub it so the suite never loads a speech model.
vi.mock('../services/voice/tts.js', () => ({
  synthesize: vi.fn(async (text) => ({ wav: Buffer.from(`wav:${text}`), latencyMs: 1 })),
}));
// The opening line speaks in the on-air channel's voice; with no channel
// overrides that is plain `synthesize`, minus the settings read.
vi.mock('../services/voice/channelAgent.js', async () => {
  const { synthesize: speak } = await import('../services/voice/tts.js');
  return { synthesizeAgentSpeech: (text, opts) => speak(text, opts) };
});
// Meeting capture transcribes over the network (whisper.cpp's HTTP server);
// stub it so the capture-routing tests below run offline and deterministically.
vi.mock('../services/voice/stt.js', () => ({ transcribe: vi.fn() }));
// The call-host audio path (runCallUtterance) drives the full LLM/tools
// pipeline; stub it so the barge-in test below can observe exactly what
// signal a call turn was given without a real STT/LLM/TTS round trip.
vi.mock('../services/voice/pipeline.js', () => ({
  runTurn: vi.fn(async () => ({})),
  warmPromptPrefix: vi.fn(async () => ({})),
  describeAttachedImage: vi.fn(async () => ({ text: 'synthetic description', model: 'example-vision' })),
}));
vi.mock('../services/voice/realtimeSession.js', () => ({
  openRealtimeCall: vi.fn(async () => ({ pushAudio: vi.fn(), interrupt: vi.fn(), cut: vi.fn(), close: vi.fn() })),
}));
// Partial-mock the call session so one test can make detachHost() reject the
// way a failing teardown does. endCall()'s own hangup/journal/mind steps are
// each internally guarded, so no dependency seam can force that rejection from
// the outside. Only detachHost is wrapped, and its default implementation is
// still the real one, so every other case in this file exercises the genuine
// session.
vi.mock(import('../services/voice/callSession.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, detachHost: vi.fn(actual.detachHost) };
});

// Partial-mock the endpointer factory so the frame-alignment tests can observe
// exactly which sample views voice:call:audio handed to endpointer.push().
// The default implementation is still the real endpointer, so every other case
// in this file exercises genuine endpointing.
vi.mock(import('../services/voice/callEndpointing.js'), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, createCallEndpointer: vi.fn(actual.createCallEndpointer) };
});

const { truncateOnWordBoundary, registerVoiceHandlers } = await import('./voice.js');
const { createCallEndpointer } = await import('../services/voice/callEndpointing.js');
const {
  getVoiceOutputSocket,
  emitVoiceOutput,
  __resetVoiceOutput,
} = await import('../services/voice/voiceOutput.js');
const { transcribe } = await import('../services/voice/stt.js');
const { synthesize } = await import('../services/voice/tts.js');
const { runTurn, warmPromptPrefix, describeAttachedImage } = await import('../services/voice/pipeline.js');
const { openRealtimeCall } = await import('../services/voice/realtimeSession.js');
const { isAuthEnabled, verifyRequestSession } = await import('../services/auth.js');
const { PEER_SOCKET_ROOM } = await import('../services/socketIo.js');
const { getVoiceConfig } = await import('../services/voice/config.js');
const {
  attachHost: attachCallHost,
  __resetCallSession,
  __setCallSessionDeps,
  detachHost,
  getCallState,
  pollCall,
  startCall,
} = await import('../services/voice/callSession.js');
const {
  __resetCaptureSession,
  __setCaptureSessionDeps,
  getCaptureState,
} = await import('../services/voice/captureSession.js');

// Minimal fake socket: records on() handlers so tests can fire inbound events,
// and captures emit() calls. No real Socket.IO needed — the voice:ui:index /
// voice:ui:read-response handlers are pure state mutations.
const makeFakeSocket = () => {
  const handlers = new Map();
  const emitted = [];
  return {
    on: (event, fn) => { handlers.set(event, fn); },
    emit: (event, payload) => { emitted.push({ event, payload }); },
    fire: (event, payload) => handlers.get(event)?.(payload),
    has: (event) => handlers.has(event),
    emitted,
  };
};

describe('truncateOnWordBoundary', () => {
  it('returns input untouched when shorter than the cap', () => {
    expect(truncateOnWordBoundary('hello world', 100)).toBe('hello world');
  });

  it('returns input untouched when exactly the cap', () => {
    const s = 'a'.repeat(10);
    expect(truncateOnWordBoundary(s, 10)).toBe(s);
  });

  it('truncates on the last space and appends an ellipsis', () => {
    // 'one two three four' length=18; cap=11 → 'one two thr' → last space at 7 → 'one two…'
    const out = truncateOnWordBoundary('one two three four', 11);
    expect(out).toBe('one two…');
  });

  it('falls back to a hard cut when there is no space before the cap', () => {
    // No spaces in the prefix → can't find a word boundary, hard-cut.
    const out = truncateOnWordBoundary('abcdefghij more words', 5);
    expect(out).toBe('abcde…');
  });

  // The client's extractVisibleText joins blocks with '\n\n', so the
  // truncation must find the LAST whitespace of any kind — not just a
  // literal space. Without this, a newline-separated block boundary
  // landing before the cap would still hard-cut mid-token.
  it('truncates on a newline boundary when no later space exists', () => {
    // 'block one\n\nblock two longword' — cap=15 → 'block one\n\nbloc'
    // The last whitespace before the partial 'bloc' is the second \n
    // at index 10. Slice(0,10) = 'block one\n', then '…'.
    const text = 'block one\n\nblock two longword';
    const out = truncateOnWordBoundary(text, 15);
    expect(out.endsWith('…')).toBe(true);
    // Tail (before the ellipsis) is not a partial token from "block two".
    expect(out).not.toMatch(/bloc…$/);
    expect(out.startsWith('block one')).toBe(true);
  });

  it('truncates on a tab boundary when present', () => {
    const text = 'col1\tcol2\tcol3-very-long-cell';
    const out = truncateOnWordBoundary(text, 12);
    expect(out.endsWith('…')).toBe(true);
    // Whatever the tail is, it should not be a partial 'col3-very-long-cell' token.
    expect(out).not.toMatch(/col3-…$/);
  });

  it('matches the documented ~8 KB end-to-end cap', () => {
    // Build a long string of 5-char words separated by spaces.
    const word = 'aaaaa';
    const text = Array(2000).fill(word).join(' ');
    const out = truncateOnWordBoundary(text, 8000);
    // Output never exceeds cap + ellipsis (1 char).
    expect(out.length).toBeLessThanOrEqual(8001);
    expect(out.endsWith('…')).toBe(true);
    // Tail isn't a partial token — character before the ellipsis is in the word charset.
    expect(out[out.length - 2]).toMatch(/[a]/);
  });
});

describe('voice:ui lazy-text socket handlers', () => {
  it('registers the lazy read-response handler', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(socket.has('voice:ui:index')).toBe(true);
    expect(socket.has('voice:ui:read-response')).toBe(true);
  });

  it('accepts a lazy index (no text, textOnDemand:true) without throwing', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(() => socket.fire('voice:ui:index', {
      path: '/tasks',
      title: 'Tasks',
      elements: [{ ref: 0, kind: 'button', label: 'Add' }],
      textOnDemand: true,
    })).not.toThrow();
  });

  it('tolerates malformed / unmatched read-response payloads', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    // Establish a ui snapshot first.
    socket.fire('voice:ui:index', { path: '/x', title: 'X', elements: [], textOnDemand: true });
    expect(() => socket.fire('voice:ui:read-response', null)).not.toThrow();
    expect(() => socket.fire('voice:ui:read-response', 'nope')).not.toThrow();
    // Unmatched requestId — no waiter to resolve, must not throw.
    expect(() => socket.fire('voice:ui:read-response', { requestId: 'missing', text: 'hi' })).not.toThrow();
  });
});

describe('voice inbound payload contracts', () => {
  const stateAfterTurn = async (socket) => {
    await socket.fire('voice:text', { text: 'hello' });
    return runTurn.mock.calls.at(-1)[0].state;
  };

  it('ignores a UI index whose elements are not an array and accepts a well-formed one', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    socket.fire('voice:ui:index', { path: '/x', elements: 'nope' });
    expect((await stateAfterTurn(socket)).ui).toBeNull();
    socket.fire('voice:ui:index', { path: '/x', title: null, elements: [{ ref: 1, label: 'Save' }] });
    expect((await stateAfterTurn(socket)).ui).toMatchObject({ path: '/x', title: null, elements: [{ ref: 1, label: 'Save' }] });
  });

  it('treats a non-boolean debug-timing flag as off', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    socket.fire('voice:debug:timing', { enabled: 'yes' });
    expect((await stateAfterTurn(socket)).timingDebug).toBe(false);
    socket.fire('voice:debug:timing', { enabled: true });
    expect((await stateAfterTurn(socket)).timingDebug).toBe(true);
  });

  it('ignores a malformed dictation request instead of changing dictation state', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:dictation:set', { enabled: 'maybe' });
    await socket.fire('voice:dictation:set', null);
    expect(socket.emitted.filter((e) => e.event === 'voice:dictation')).toEqual([]);
    await socket.fire('voice:dictation:set', { enabled: false, date: null });
    expect(socket.emitted.filter((e) => e.event === 'voice:dictation')).toEqual([
      { event: 'voice:dictation', payload: { enabled: false, date: null } },
    ]);
  });
});

describe('voice:screenshot:result socket handler', () => {
  it('registers the screenshot-result handler', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(socket.has('voice:screenshot:result')).toBe(true);
  });

  it('tolerates malformed / unmatched screenshot-result payloads', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(() => socket.fire('voice:screenshot:result', null)).not.toThrow();
    expect(() => socket.fire('voice:screenshot:result', 'nope')).not.toThrow();
    // Unmatched requestId — no waiter parked for it, must not throw (and must
    // not resolve a stale waiter, which is the whole point of the id keying).
    expect(() => socket.fire('voice:screenshot:result', { requestId: 'missing', dataUrl: 'data:image/png;base64,AAAA' })).not.toThrow();
  });
});

describe('voice:turn validation', () => {
  it('emits voice:error when audio exceeds MAX_AUDIO_BYTES', async () => {
    // MAX_AUDIO_BYTES = 8 * 1024 * 1024. Build a Buffer just over the limit.
    const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    const oversized = Buffer.alloc(MAX_AUDIO_BYTES + 1);
    await socket.fire('voice:turn', { audio: oversized, mimeType: 'audio/wav' });
    const errors = socket.emitted.filter((e) => e.event === 'voice:error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload.stage).toBe('turn');
    expect(errors[0].payload.message).toBe(`audio too large (${MAX_AUDIO_BYTES + 1} > ${MAX_AUDIO_BYTES} bytes)`);
  });

  it('emits voice:error when audio is missing', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:turn', { mimeType: 'audio/wav' });
    const errors = socket.emitted.filter((e) => e.event === 'voice:error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toEqual({ stage: 'turn', message: 'audio is required' });
  });

  it.each([null, 'invalid'])('treats malformed %s payload as missing audio without logging', async (payload) => {
    const socket = makeFakeSocket();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      registerVoiceHandlers(socket);
      await socket.fire('voice:turn', payload);
      expect(socket.emitted.filter((e) => e.event === 'voice:error')).toEqual([{
        event: 'voice:error', payload: { stage: 'turn', message: 'audio is required' },
      }]);
      expect(error).not.toHaveBeenCalled();
    } finally {
      error.mockRestore();
    }
  });
});

describe('voice:text validation', () => {
  it('emits voice:error for text exceeding MAX_TEXT_LEN', async () => {
    const MAX_TEXT_LEN = 4000;
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    const longText = 'x'.repeat(MAX_TEXT_LEN + 1);
    await socket.fire('voice:text', { text: longText });
    const errors = socket.emitted.filter((e) => e.event === 'voice:error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload.stage).toBe('text');
    expect(errors[0].payload.message).toBe(`text too long (${MAX_TEXT_LEN + 1} > ${MAX_TEXT_LEN} chars)`);
  });

  it('emits voice:error for empty text payload', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', { text: '' });
    const errors = socket.emitted.filter((e) => e.event === 'voice:error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toEqual({ stage: 'text', message: 'text is required' });
  });

  it('emits voice:error when text field is absent', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', {});
    const errors = socket.emitted.filter((e) => e.event === 'voice:error');
    expect(errors).toHaveLength(1);
    expect(errors[0].payload).toEqual({ stage: 'text', message: 'text is required' });
  });
});

describe('voice:text turn recovery', () => {
  afterEach(() => {
    runTurn.mockClear();
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockReset();
  });

  it.each([
    ['remote password-free', false, false, false, false],
    ['local password-free', false, true, false, true],
    ['delegated operator', true, false, true, true],
    ['expired operator session', true, true, false, false],
  ])('rechecks host authority when a turn requests a write for %s', async (_kind, authEnabled, local, session, allowed) => {
    const socket = makeFakeSocket();
    socket.data = { portosLocalConnection: local };
    socket.handshake = { headers: { authorization: 'Bearer example-session' } };
    vi.mocked(isAuthEnabled).mockResolvedValue(authEnabled);
    vi.mocked(verifyRequestSession).mockResolvedValue(session);
    registerVoiceHandlers(socket);
    const write = vi.fn();
    runTurn.mockImplementationOnce(async ({ hasHostControl }) => {
      if (await hasHostControl()) {
        write();
        return {};
      }
      throw Object.assign(new Error('Host control required'), { code: 'HOST_CONTROL_FORBIDDEN' });
    });

    await socket.fire('voice:text', { text: 'Example journal entry', source: 'voice' });
    expect(write).toHaveBeenCalledTimes(allowed ? 1 : 0);
    if (allowed) {
      expect(socket.emitted.some(({ event }) => event === 'voice:error')).toBe(false);
    } else {
      const { turnId } = runTurn.mock.calls.at(-1)[0];
      expect(socket.emitted).toContainEqual({
        event: 'voice:error', payload: { turnId, stage: 'text', code: 'HOST_CONTROL_FORBIDDEN', message: 'Host control required' },
      });
      expect(socket.emitted).toContainEqual({ event: 'voice:idle', payload: { turnId, reason: 'error' } });
    }
  });

  it('keeps a cut-off turn\'s unanswered words through a barge-in and drops them on any other interrupt', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', { text: 'Example question', source: 'voice' });
    const { state } = runTurn.mock.calls.at(-1)[0];
    const words = { text: 'Example question', at: Date.now() };

    state.unansweredSpeech = words;
    socket.fire('voice:interrupt', { bargeIn: true });
    expect(state.unansweredSpeech).toBe(words);

    socket.fire('voice:interrupt');
    expect(state.unansweredSpeech).toBeNull();

    state.unansweredSpeech = words;
    socket.fire('voice:reset');
    expect(state.unansweredSpeech).toBeNull();
  });

  it('emits voice:error and voice:idle when the LLM deadline expires', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    runTurn.mockImplementationOnce(async () => {
      throw new Error('Voice LLM request timed out');
    });

    socket.fire('voice:text', { text: 'hello' });
    await vi.waitFor(() => expect(socket.emitted.filter((e) => e.event === 'voice:idle')).toHaveLength(1));

    // The failed turn's own error and idle carry the id the turn ran under.
    const { turnId } = runTurn.mock.calls.at(-1)[0];
    expect(turnId).toEqual(expect.any(String));
    expect(socket.emitted.filter((e) => e.event === 'voice:error')).toEqual([{
      event: 'voice:error',
      payload: { turnId, stage: 'text', message: 'Voice LLM request timed out' },
    }]);
    expect(socket.emitted.filter((e) => e.event === 'voice:idle')).toEqual([{
      event: 'voice:idle',
      payload: { turnId, reason: 'error' },
    }]);
  });

  it.each([
    ['text', 'text'],
    ['voice', 'voice'],
    ['unknown', undefined],
    [{ unexpected: true }, undefined],
  ])('forwards only supported input source %j', async (inputSource, expectedSource) => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', { text: 'hello', source: inputSource });
    expect(runTurn).toHaveBeenCalledWith(expect.objectContaining({ source: expectedSource }));
  });

  it.each([
    ['runs a turn under the id the browser named it', 'c-example_1', 'c-example_1'],
    ['names a turn itself when the requested id is not a short token', 'bad id\n[injected]', undefined],
    ['names a turn itself when no id was requested', undefined, undefined],
  ])('%s', async (_case, requested, expected) => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', { text: 'hello', ...(requested !== undefined && { turnId: requested }) });
    const { turnId } = runTurn.mock.calls.at(-1)[0];
    if (expected) expect(turnId).toBe(expected);
    else expect(turnId).toMatch(/^[0-9a-f]{8}$/);
  });

  it('tags a refused text request\'s error with its turn id', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:text', { text: 'x'.repeat(4001), turnId: 'c-too-long' });
    expect(runTurn).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({
      event: 'voice:error', payload: { turnId: 'c-too-long', stage: 'text', message: 'text too long (4001 > 4000 chars)' },
    });
  });

  it('sanitizes UI index elements to bounded DOM-index fields', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    socket.fire('voice:ui:index', {
      elements: [{
        ref: 1, kind: 'k'.repeat(40), label: 'l'.repeat(170), guard: 'confirm', active: true,
        type: 't'.repeat(40), value: 'v'.repeat(170), checked: false,
        options: ['o'.repeat(130), 3, ...Array.from({ length: 31 }, (_, i) => `option${i}`)], extra: 'drop me',
      }, { ref: Infinity, label: 'invalid ref' }],
    });
    runTurn.mockImplementationOnce(async ({ state }) => {
      expect(state.ui.elements).toEqual([{
        ref: 1, kind: 'k'.repeat(32), label: 'l'.repeat(160), guard: 'confirm', active: true,
        type: 't'.repeat(32), value: 'v'.repeat(160), checked: false,
        options: ['o'.repeat(120), ...Array.from({ length: 29 }, (_, i) => `option${i}`)],
      }]);
      return {};
    });
    await socket.fire('voice:text', { text: 'hello' });
  });
});

describe('voice:output single-recipient wiring', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
  const makeIo = (...sockets) => ({
    emit: vi.fn(),
    sockets: {
      sockets: new Map(sockets.map((socket, index) => {
        Object.assign(socket, { id: String(index), data: { portosLocalConnection: true } });
        socket.rooms ??= new Set();
        return [socket.id, socket];
      })),
    },
  });
  beforeEach(() => __resetVoiceOutput());

  it('registers a candidate only after the tab announces voice:output:available', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(socket.has('voice:output:available')).toBe(true);
    expect(socket.has('voice:output:claim')).toBe(true);
    // A bare connection is NOT a candidate — a non-browser socket (e.g. a peer
    // relay) that never announces must never be elected to receive audio.
    expect(getVoiceOutputSocket()).toBe(null);
    // After announcing, it becomes the (sole) lazily-eligible recipient.
    socket.fire('voice:output:available');
    expect(getVoiceOutputSocket()).toBe(socket);
  });

  it('a relay that never announces receives no output belonging to the primary', async () => {
    const relay = makeFakeSocket();
    relay.rooms = new Set([PEER_SOCKET_ROOM]);
    const tab = makeFakeSocket();
    registerVoiceHandlers(relay);
    registerVoiceHandlers(tab);
    tab.fire('voice:output:available');
    // Even though the relay connected, output routes to the real tab.
    const io = makeIo(relay, tab);
    await emitVoiceOutput(io, 'voice:speak', { sentence: 'ping' });
    expect(io.emit).not.toHaveBeenCalled();
    expect(relay.emitted.filter((e) => e.event === 'voice:speak')).toHaveLength(0);
    expect(tab.emitted.filter((e) => e.event === 'voice:speak')).toHaveLength(1);
  });

  it('claiming routes proactive output to the claiming tab, not another', async () => {
    const a = makeFakeSocket();
    const b = makeFakeSocket();
    registerVoiceHandlers(a);
    registerVoiceHandlers(b);
    a.fire('voice:output:available');
    b.fire('voice:output:available');
    // b is the active tab and claims output.
    b.fire('voice:output:claim');
    await flush();

    const io = makeIo(a, b);
    await emitVoiceOutput(io, 'voice:speak', { sentence: 'ping' });
    expect(io.emit).not.toHaveBeenCalled();
    expect(a.emitted.filter((e) => e.event === 'voice:speak')).toHaveLength(0);
    expect(b.emitted.filter((e) => e.event === 'voice:speak')).toHaveLength(1);
  });

  it('disconnecting the primary promotes another announced tab', async () => {
    const a = makeFakeSocket();
    const b = makeFakeSocket();
    registerVoiceHandlers(a);
    registerVoiceHandlers(b);
    a.fire('voice:output:available');
    b.fire('voice:output:available');
    a.fire('voice:output:claim');
    await flush();
    expect(getVoiceOutputSocket()).toBe(a);

    a.fire('disconnect');
    expect(getVoiceOutputSocket()).toBe(b);
  });

  it('does not elect a primary while voice is disabled, but remembers focus for later', async () => {
    getVoiceConfig.mockResolvedValue({ enabled: false });
    const focused = makeFakeSocket();
    const background = makeFakeSocket();
    registerVoiceHandlers(focused);
    registerVoiceHandlers(background);
    focused.fire('voice:output:available');
    background.fire('voice:output:available');
    focused.fire('voice:output:claim');
    await flush();
    expect(focused.emitted.filter((e) => e.event === 'voice:output:primary')).toHaveLength(0);

    // Voice enabled with no further focus change: the first election picks the
    // tab the user focused, not the later-connected background tab.
    getVoiceConfig.mockResolvedValue({ enabled: true });
    expect(getVoiceOutputSocket()).toBe(focused);
  });

  it('a claim while voice is disabled releases a stale primary held by another tab', async () => {
    const a = makeFakeSocket();
    const b = makeFakeSocket();
    registerVoiceHandlers(a);
    registerVoiceHandlers(b);
    a.fire('voice:output:available');
    b.fire('voice:output:available');
    a.fire('voice:output:claim');
    await flush();
    expect(getVoiceOutputSocket()).toBe(a);

    // Voice disabled, user moves to b, then re-enables voice without refocusing.
    getVoiceConfig.mockResolvedValue({ enabled: false });
    b.fire('voice:output:claim');
    await flush();
    expect(a.emitted.some((e) => e.event === 'voice:output:detached')).toBe(true);
    getVoiceConfig.mockResolvedValue({ enabled: true });
    expect(getVoiceOutputSocket()).toBe(b);
  });

  it('drops a claim from a tab that disconnected while the config was read', async () => {
    const a = makeFakeSocket();
    registerVoiceHandlers(a);
    a.fire('voice:output:claim');
    a.connected = false;
    await flush();
    expect(a.emitted.filter((e) => e.event === 'voice:output:primary')).toHaveLength(0);
    expect(getVoiceOutputSocket()).toBe(null);
  });

  it('survives a config read failure without electing a primary', async () => {
    getVoiceConfig.mockRejectedValueOnce(new Error('settings unreadable'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const a = makeFakeSocket();
    registerVoiceHandlers(a);
    a.fire('voice:output:claim');
    await flush();
    expect(a.emitted.filter((e) => e.event === 'voice:output:primary')).toHaveLength(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('settings unreadable'));
    errSpy.mockRestore();
  });
});

describe('call host opening line', () => {
  const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

  beforeEach(() => {
    // The failure cases below install rejecting implementations; restore the
    // shared stub so ordering between cases cannot matter.
    synthesize.mockReset();
    synthesize.mockImplementation(async (text) => ({ wav: Buffer.from(`wav:${text}`), latencyMs: 1 }));
    __resetCallSession();
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
  });

  it('speaks the line into the call once the far end picks up, and only once', async () => {
    // This is the end of the mind's call path: without it a placed call
    // connects to silence and the user hears nothing at all.
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');

    await startCall({ openingLine: 'This is PortOS about your backups.', origin: 'mind' });
    await pollCall();
    await flush();

    const spoken = host.emitted.filter((e) => e.event === 'voice:call:tts');
    expect(spoken).toHaveLength(1);
    expect(spoken[0].payload.sentence).toBe('This is PortOS about your backups.');

    // Every state transition re-broadcasts; the line must not be repeated.
    await pollCall();
    await flush();
    expect(host.emitted.filter((e) => e.event === 'voice:call:tts')).toHaveLength(1);
  });

  it('retries the line on the next state broadcast when synthesis fails, and speaks it exactly once', async () => {
    // A call bridge fails TTS routinely (provider down, rate-limited, timed
    // out). Consuming the line before synthesize resolved left the call
    // connected to permanent silence, because every later state emit found
    // nothing pending to say.
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');

    synthesize.mockRejectedValueOnce(new Error('tts provider unavailable'));

    await startCall({ openingLine: 'This is PortOS about your backups.', origin: 'mind' });
    await pollCall();
    await flush();
    await pollCall();
    await flush();

    const spoken = host.emitted.filter((e) => e.event === 'voice:call:tts');
    expect(spoken).toHaveLength(1);
    expect(spoken[0].payload.sentence).toBe('This is PortOS about your backups.');
    // recordTurn ran only for the attempt that actually emitted the audio —
    // the failed attempt must not leave a spoken turn in the transcript.
    expect(getCallState().turns).toBe(1);
  });

  it('gives up on the line after three failed attempts rather than hammering a dead provider', async () => {
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');

    synthesize.mockRejectedValue(new Error('tts provider unavailable'));

    await startCall({ openingLine: 'This is PortOS about your backups.', origin: 'mind' });
    await pollCall();
    await flush();
    await pollCall();
    await flush();

    expect(synthesize).toHaveBeenCalledTimes(3);
    expect(host.emitted.filter((e) => e.event === 'voice:call:tts')).toHaveLength(0);
    expect(getCallState().turns).toBe(0);
  });

  it('says nothing extra on a call the user placed themselves', async () => {
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');

    await startCall();
    await pollCall();
    await flush();

    expect(host.emitted.filter((e) => e.event === 'voice:call:tts')).toHaveLength(0);
  });
});

describe('voice:call:hangup', () => {
  beforeEach(() => {
    __resetCallSession();
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
  });

  it('ends the active call from any connected socket, not just the one carrying the audio', async () => {
    // The Mind tab's hang-up button is not the call-host tab — this is the
    // socket path it uses instead of a raw facetimeBridge.hangup() call, so
    // the session is cleaned up (journal, mind handoff, state reset) the same
    // way any other end-of-call is.
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');
    await startCall();
    expect(getCallState().active).toBe(true);

    const mindTab = makeFakeSocket();
    registerVoiceHandlers(mindTab);
    await mindTab.fire('voice:call:hangup');

    expect(getCallState().active).toBe(false);
  });

  it('is a no-op when nothing is active', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await expect(socket.fire('voice:call:hangup')).resolves.not.toThrow();
    expect(getCallState().active).toBe(false);
  });
});

describe('voice:call:detach', () => {
  beforeEach(() => {
    __resetCallSession();
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
  });

  afterEach(() => detachHost.mockClear());

  it('logs and still emits call state when the teardown throws, instead of rejecting out of the listener', async () => {
    // Socket.IO never awaits a listener's promise, so a rejection escaping
    // this handler is an unhandled rejection — process-fatal on Node >= 15,
    // which would take every agent run, PTY session and media job down with
    // the whole server. Detaching during a live call funnels into endCall(),
    // the same teardown voice:call:hangup guards for exactly this reason.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');
    await startCall();
    host.emitted.length = 0;

    detachHost.mockRejectedValueOnce(new Error('teardown exploded'));
    await expect(host.fire('voice:call:detach')).resolves.not.toThrow();

    const logged = errorSpy.mock.calls.map(([msg]) => String(msg));
    expect(logged.some((msg) => msg.includes('voice:call:detach failed'))).toBe(true);
    // The client's call widget is left in a "detaching" state until a state
    // frame arrives, so the failure path still has to send one.
    expect(host.emitted.filter((e) => e.event === 'voice:call:state')).toHaveLength(1);
    errorSpy.mockRestore();
  });

  it('emits the detached state on the success path', async () => {
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');
    host.emitted.length = 0;

    await host.fire('voice:call:detach');

    const states = host.emitted.filter((e) => e.event === 'voice:call:state');
    expect(states.length).toBeGreaterThanOrEqual(1);
    expect(states.at(-1).payload.hostAttached).toBe(false);
  });

  it('warms the prompt prefix when a call starts, not on attach alone', async () => {
    warmPromptPrefix.mockClear();
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    await host.fire('voice:call:attach');
    await vi.waitFor(() => expect(host.emitted.some((e) => e.event === 'voice:call:state')).toBe(true));
    expect(warmPromptPrefix).not.toHaveBeenCalled();

    await startCall();

    await vi.waitFor(() => expect(warmPromptPrefix).toHaveBeenCalledWith({ reason: 'call' }));
    await host.fire('voice:call:hangup');
  });
});

// A source scan rather than a runtime case per event: the failure mode this
// guards is "someone adds handler #11 without the guard", which only a scan
// catches. Scoped to this one file so it cannot fail on unrelated modules.
describe('async socket handlers in voice.js are all guarded', () => {
  it('opens every `socket.on(..., async ...)` body with a try block', async () => {
    const { readFile } = await import('node:fs/promises');
    const source = await readFile(new URL('./voice.js', import.meta.url), 'utf8');
    // Every async registration, regardless of how its parameter list is
    // written...
    const asyncHandlers = [...source.matchAll(/socket\.on\('([^']+)',\s*async\b/g)];
    // ...versus the ones this scan can actually parse a body out of.
    const registrations = [...source.matchAll(/socket\.on\('([^']+)',\s*async\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{/g)];

    // Guards the regex itself. A vacuous pass is the one way this scan fails
    // silently, so an unrecognized handler shape (a bare `async payload =>`,
    // an `async function () {}`) must fail loudly rather than be skipped.
    expect(asyncHandlers.length).toBeGreaterThanOrEqual(7);
    expect(registrations.map((match) => match[1])).toEqual(asyncHandlers.map((match) => match[1]));

    const unguarded = registrations
      .filter((match) => {
        const body = source.slice(match.index + match[0].length);
        // Skip leading blank lines and line comments to find the first real statement.
        const firstStatement = body
          .split('\n')
          .map((line) => line.trim())
          .find((line) => line && !line.startsWith('//'));
        return firstStatement !== 'try {';
      })
      .map((match) => match[1]);

    expect(unguarded).toEqual([]);
  });
});

describe('voice:capture socket handlers (meeting capture)', () => {
  // ~20 ms of 16 kHz mono, matching the call-host page's frame size (see
  // callAudioBridge.js CALL_FRAME_SAMPLES). Loud enough to clear the
  // endpointer's RMS threshold (0.015) and long enough, over several frames,
  // to clear its 250 ms minimum-utterance floor; the silent run after it
  // clears the 700 ms trailing-silence endpoint.
  const FRAME_SAMPLES = 320;
  const loudFrame = () => {
    const frame = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = Math.round(Math.sin(i / 8) * 20000);
    return frame;
  };
  const silentFrame = () => new Int16Array(FRAME_SAMPLES);
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  let appendJournal;
  let createInboxLog;

  beforeEach(() => {
    __resetCallSession();
    __resetCaptureSession();
    appendJournal = vi.fn().mockResolvedValue({});
    createInboxLog = vi.fn().mockResolvedValue({ id: 'inbox-1' });
    __setCaptureSessionDeps({
      appendJournal,
      getToday: vi.fn().mockResolvedValue('2026-08-29'),
      createInboxLog,
      now: Date.now,
    });
    transcribe.mockReset();
  });

  afterEach(() => {
    __resetCallSession();
    __resetCaptureSession();
  });

  it('registers the capture start/stop handlers', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(socket.has('voice:capture:start')).toBe(true);
    expect(socket.has('voice:capture:stop')).toBe(true);
  });

  it('claims the single capture-host slot and refuses a second tab', async () => {
    const first = makeFakeSocket();
    const second = makeFakeSocket();
    registerVoiceHandlers(first);
    registerVoiceHandlers(second);

    await first.fire('voice:capture:start');
    await second.fire('voice:capture:start');

    const refusal = second.emitted.find((e) => e.event === 'voice:capture:state');
    expect(refusal.payload).toMatchObject({ error: 'host-taken' });
  });

  it('reports the active state when the host repeats capture start', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');
    await socket.fire('voice:capture:start');
    expect(socket.emitted.filter((e) => e.event === 'voice:capture:state').at(-1).payload)
      .toMatchObject({ active: true, state: 'listening', error: 'capture-in-progress' });
  });

  it('refuses to start a capture on a tab already hosting a FaceTime call', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    attachCallHost(socket); // same tab already owns the call-host slot

    await socket.fire('voice:capture:start');

    const state = socket.emitted.find((e) => e.event === 'voice:capture:state');
    expect(state.payload).toMatchObject({ error: 'call-active' });
  });

  it('passes persisted voice.vad thresholds to the capture and call endpointers', async () => {
    getVoiceConfig.mockResolvedValue({ enabled: true, vad: { endOfSpeechMs: 1500, minUtteranceMs: 400 } });
    createCallEndpointer.mockClear();
    const capture = makeFakeSocket();
    registerVoiceHandlers(capture);
    await capture.fire('voice:capture:start');
    expect(createCallEndpointer).toHaveBeenLastCalledWith({ silenceMs: 1500, minUtteranceMs: 400 });
    __resetCaptureSession();

    createCallEndpointer.mockClear();
    const call = makeFakeSocket();
    registerVoiceHandlers(call);
    await call.fire('voice:call:attach');
    expect(createCallEndpointer).toHaveBeenLastCalledWith({ silenceMs: 1500, minUtteranceMs: 400 });
  });

  it('falls back to endpointer defaults when voice.vad is absent', async () => {
    getVoiceConfig.mockResolvedValue({ enabled: true });
    createCallEndpointer.mockClear();
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');
    expect(createCallEndpointer).toHaveBeenLastCalledWith({});
  });

  it('refuses to attach a call host on a tab already capturing', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');

    await socket.fire('voice:call:attach');

    const state = socket.emitted.find((e) => e.event === 'voice:call:state');
    expect(state.payload).toMatchObject({ error: 'capture-active' });
  });

  it('transcribes meeting audio through STT only — never the LLM/tools pipeline — and files the journal + inbox on stop', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    transcribe.mockResolvedValue({ text: 'let’s ship the capture mode', latencyMs: 5 });

    await socket.fire('voice:capture:start');
    expect(getCaptureState()).toMatchObject({ active: true });

    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();

    // One STT call for the one utterance — routed away from runTurn entirely,
    // so nothing from the LLM/tools pipeline ever fired.
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(socket.emitted.some((e) => e.event === 'voice:llm:done')).toBe(false);
    const states = socket.emitted.filter((e) => e.event === 'voice:capture:state');
    expect(states.some((e) => e.payload.turns === 1)).toBe(true);

    await socket.fire('voice:capture:stop');

    expect(appendJournal).toHaveBeenCalledTimes(1);
    expect(appendJournal.mock.calls[0][1]).toContain('let’s ship the capture mode');
    expect(appendJournal.mock.calls[0][2]).toEqual({ source: 'voice' });
    expect(createInboxLog).toHaveBeenCalledWith(expect.objectContaining({ status: 'needs_review', source: 'voice' }));
    // No AI provider call anywhere in this flow — createInboxLog never carries
    // classifier metadata, matching the auto-classify-off inbox shape.
    expect(createInboxLog).toHaveBeenCalledWith(expect.not.objectContaining({ ai: expect.anything() }));
  });

  it('waits for outgoing capture transcription and filing before attaching a call', async () => {
    let finishTranscription;
    let finishFiling;
    transcribe.mockImplementationOnce(() => new Promise(resolve => { finishTranscription = resolve; }));
    appendJournal.mockImplementationOnce(() => new Promise(resolve => { finishFiling = resolve; }));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(transcribe).toHaveBeenCalledTimes(1);

    const stopping = socket.fire('voice:capture:stop');
    const attaching = socket.fire('voice:call:attach');
    await flushMicrotasks();
    expect(getCallState().hostAttached).toBe(false);
    finishTranscription({ text: 'Keep this final utterance.', latencyMs: 1 });
    await flushMicrotasks();
    expect(appendJournal).toHaveBeenCalledTimes(1);
    expect(getCallState().hostAttached).toBe(false);
    finishFiling({});
    await Promise.all([stopping, attaching]);

    expect(getCaptureState()).toMatchObject({ active: false, hostAttached: false });
    expect(getCallState().hostAttached).toBe(true);
    expect(createInboxLog).toHaveBeenCalledWith(expect.objectContaining({ capturedText: expect.stringContaining('Keep this final utterance.') }));
    expect(socket.emitted.filter(frame => frame.event === 'voice:call:state').some(frame => frame.payload.error)).toBe(false);
  });

  it('aborts an in-flight transcription on abrupt disconnect', async () => {
    let finishTranscription;
    let signal;
    transcribe.mockImplementationOnce((_audio, options) => {
      signal = options.signal;
      return new Promise((resolve) => { finishTranscription = resolve; });
    });
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(signal).toBeInstanceOf(AbortSignal);
    socket.fire('disconnect');
    expect(signal.aborted).toBe(true);
    finishTranscription({ text: 'discard after disconnect' });
    await flushMicrotasks();
    expect(appendJournal).not.toHaveBeenCalled();
  });

  it('does not abort queued tail transcription when disconnect races stop', async () => {
    let finishTranscription;
    let signal;
    transcribe.mockImplementationOnce((_audio, options) => {
      signal = options.signal;
      return new Promise((resolve) => { finishTranscription = resolve; });
    });
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:capture:start');
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    const stopping = socket.fire('voice:capture:stop');
    socket.fire('disconnect');
    expect(signal.aborted).toBe(false);
    finishTranscription({ text: 'preserved tail' });
    await stopping;
    expect(appendJournal).toHaveBeenCalledTimes(1);
    expect(appendJournal.mock.calls[0][1]).toContain('preserved tail');
  });

  it('ignores voice:call:audio on a tab that never attached either host', () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    expect(() => socket.fire('voice:call:audio', { pcm: loudFrame() })).not.toThrow();
    expect(transcribe).not.toHaveBeenCalled();
  });

  it('barge-in aborts the in-flight call turn\'s own signal, not just the widget state.ctrl', async () => {
    // Regression: runCallUtterance previously ran the phone-call pipeline
    // with no AbortController at all (state.ctrl belongs to the
    // browser-widget voice:turn/voice:text path), so the barge-in handler's
    // `state.ctrl?.abort()` was a no-op for calls — the caller talking over
    // a reply never actually cancelled it.
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:call:attach');
    // Idle and dialing frames never start a turn. Barge-in is a property of
    // an in-flight reply, so the call has to be listening first.
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
    await startCall();
    await pollCall();
    expect(getCallState().state).toBe('listening');

    let capturedSignal;
    let releaseFirstTurn;
    runTurn.mockImplementationOnce(({ signal }) => {
      capturedSignal = signal;
      return new Promise((resolve) => { releaseFirstTurn = resolve; });
    });

    // First utterance: loud frames start a turn, then silence endpoints it —
    // runCallUtterance fires and stays pending (call.busy === true).
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(capturedSignal).toBeInstanceOf(AbortSignal);
    expect(capturedSignal.aborted).toBe(false);

    // Caller talks over the still-in-flight reply — the endpointer reports
    // speaking again while call.busy is true.
    socket.fire('voice:call:audio', { pcm: loudFrame() });
    await flushMicrotasks();

    expect(capturedSignal.aborted).toBe(true);
    expect(socket.emitted.some((e) => e.event === 'voice:tts:cancel' && e.payload.reason === 'barge-in')).toBe(true);
    expect(socket.emitted.some((e) => e.event === 'voice:interrupt')).toBe(false);

    releaseFirstTurn({});
    await flushMicrotasks();
  });

  it('caller-speech onset after runTurn has resolved emits voice:tts:cancel on speaking edge only', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:call:attach');
    // Idle frames are dropped, so the onset edge is only observable once the
    // call is listening — the same connected phase the in-flight barge-in uses.
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
    await startCall();
    await pollCall();
    expect(getCallState().state).toBe('listening');

    runTurn.mockResolvedValueOnce({ text: 'Hello there' });

    // Complete a turn so call.busy returns to false
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(runTurn).toHaveBeenCalledTimes(1);

    socket.emitted.length = 0;

    // Caller begins speaking again while call.busy is false:
    socket.fire('voice:call:audio', { pcm: loudFrame() });
    await flushMicrotasks();

    const cancels = socket.emitted.filter((e) => e.event === 'voice:tts:cancel' && e.payload?.reason === 'barge-in');
    expect(cancels).toHaveLength(1);
    expect(socket.emitted.some((e) => e.event === 'voice:interrupt')).toBe(false);

    // Subsequent loud frame during the same utterance must not emit another cancel (onset edge only)
    socket.fire('voice:call:audio', { pcm: loudFrame() });
    await flushMicrotasks();
    const cancelsAfterSecondFrame = socket.emitted.filter((e) => e.event === 'voice:tts:cancel' && e.payload?.reason === 'barge-in');
    expect(cancelsAfterSecondFrame).toHaveLength(1);
  });
});

describe('call turn memory and transcript', () => {
  const FRAME_SAMPLES = 320;
  const loudFrame = () => {
    const frame = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = Math.round(Math.sin(i / 8) * 20000);
    return frame;
  };
  const silentFrame = () => new Int16Array(FRAME_SAMPLES);
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));
  const speakUtterance = async (socket) => {
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
  };
  const startListeningCall = async (socket, appendJournal = vi.fn(async () => ({}))) => {
    await socket.fire('voice:call:attach');
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal,
      enqueueMindMessage: vi.fn(async () => ({})),
    });
    await startCall();
    await pollCall();
    expect(getCallState().state).toBe('listening');
  };

  beforeEach(() => {
    __resetCallSession();
    runTurn.mockReset();
    runTurn.mockImplementation(async () => ({}));
  });
  afterEach(() => {
    __resetCallSession();
    runTurn.mockReset();
    runTurn.mockImplementation(async () => ({}));
  });

  it('feeds a call its own earlier turns, records the whole reply, and forgets them when the call ends', async () => {
    const appendJournal = vi.fn(async () => ({}));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await startListeningCall(socket, appendJournal);

    const histories = [];
    runTurn.mockImplementation(async ({ history, emit }) => {
      histories.push(history.map((m) => ({ ...m })));
      ['One.', 'Two.', 'Three.'].forEach((sentence) => emit('voice:tts:audio', { sentence }));
      emit('voice:transcript', { text: 'caller words' });
      return { transcript: 'caller words', reply: 'One. Two. Three.' };
    });
    await speakUtterance(socket);
    await speakUtterance(socket);

    expect(histories[0]).toEqual([]);
    expect(histories[1]).toEqual([
      { role: 'user', content: 'caller words' },
      { role: 'assistant', content: 'One. Two. Three.' },
    ]);

    await socket.fire('voice:call:hangup');
    await flushMicrotasks();
    expect(JSON.stringify(appendJournal.mock.calls)).toContain('One. Two. Three.');

    // A new call starts from empty memory.
    await startListeningCall(socket);
    await speakUtterance(socket);
    expect(histories[2]).toEqual([]);
  });

  it('does not write call turns into the widget history or record an aborted call turn', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await startListeningCall(socket);

    let release;
    let signal;
    runTurn.mockImplementationOnce(({ signal: s, emit }) => {
      signal = s;
      emit('voice:transcript', { text: 'cut off' });
      return new Promise((resolve) => { release = resolve; });
    });
    await speakUtterance(socket);
    socket.fire('voice:call:audio', { pcm: loudFrame() }); // barge-in
    await flushMicrotasks();
    expect(signal.aborted).toBe(true);
    release({ transcript: 'cut off', reply: 'never recorded' });
    await flushMicrotasks();
    expect(getCallState().turns).toBe(0);

    const histories = [];
    runTurn.mockImplementation(async ({ history }) => {
      histories.push(history.map((m) => ({ ...m })));
      return { transcript: 'next', reply: 'ok' };
    });
    await speakUtterance(socket);
    await speakUtterance(socket);
    // The aborted turn left nothing; only the completed first turn is remembered.
    expect(histories[1]).toEqual([
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'ok' },
    ]);

    // After the call ends, a widget turn sees none of the call's turns.
    await socket.fire('voice:call:hangup');
    await flushMicrotasks();
    let widgetHistory;
    runTurn.mockImplementationOnce(async ({ history }) => {
      widgetHistory = history.map((m) => ({ ...m }));
      return { transcript: 'widget hello', reply: 'hi' };
    });
    await socket.fire('voice:text', { text: 'widget hello' });
    expect(widgetHistory).toEqual([]);
  });
});

describe('call turn that outlives its call', () => {
  it('drops a turn that resolves after the call ended', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:call:attach');
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
    await startCall();
    await pollCall();
    let release;
    let signal;
    runTurn.mockImplementationOnce(({ signal: s }) => {
      signal = s;
      return new Promise((resolve) => { release = resolve; });
    });
    const loud = () => Int16Array.from({ length: 320 }, (_, i) => Math.round(Math.sin(i / 8) * 20000));
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loud() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: new Int16Array(320) });
    await new Promise((resolve) => setImmediate(resolve));
    await socket.fire('voice:call:hangup');
    expect(signal.aborted).toBe(true);
    release({ transcript: 'old', reply: 'old reply' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(getCallState().turns).toBe(0);
    runTurn.mockReset();
    runTurn.mockImplementation(async () => ({}));
  });
});

describe('voice:call:audio frame alignment', () => {
  // ~20 ms of 16 kHz mono, matching the call-host page's frame size.
  const FRAME_SAMPLES = 320;
  const FRAME_BYTES = FRAME_SAMPLES * 2;

  const sourceSamples = () => {
    const frame = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = Math.round(Math.sin(i / 8) * 20000);
    return frame;
  };

  // How `ws` actually hands a frame over: a subarray of the receiver's read
  // buffer. The offset advances by each frame's payload PLUS its 2–14 byte
  // header, so an odd byteOffset is the common case, not a corner case.
  const frameAt = (byteOffset, byteLength = FRAME_BYTES) => {
    const backing = Buffer.alloc(byteOffset + byteLength + 8);
    Buffer.from(sourceSamples().buffer).copy(backing, byteOffset);
    return backing.subarray(byteOffset, byteOffset + byteLength);
  };

  // The real endpointer, wrapped so a test can see exactly which sample views
  // the handler pushed. `speaking` is a getter on the real object, so forward
  // it rather than spreading (a spread would snapshot it once).
  const realCreateCallEndpointer = createCallEndpointer.getMockImplementation();
  const attachRecordingHost = async (pushed) => {
    createCallEndpointer.mockImplementationOnce((...args) => {
      const endpointer = realCreateCallEndpointer(...args);
      return {
        get speaking() { return endpointer.speaking; },
        push(chunk) { pushed.push(chunk); return endpointer.push(chunk); },
        flush: () => endpointer.flush(),
        reset: () => endpointer.reset(),
      };
    });
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:call:attach');
    // The handler drops frames unless the call is listening or speaking, so
    // alignment has to be observed on a live call — an idle push never happens.
    __setCallSessionDeps({
      probe: vi.fn(async () => ({ state: 'connected' })),
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
    await startCall();
    await pollCall();
    return socket;
  };

  beforeEach(() => __resetCallSession());
  afterEach(() => __resetCallSession());

  it('decodes a frame that landed at an odd byteOffset instead of silently dropping its audio', async () => {
    // Regression: the handler built its Int16Array view straight over the
    // incoming Buffer's backing store, and `new Int16Array(buffer, byteOffset,
    // …)` THROWS a RangeError on an odd offset. The handler's own catch
    // swallowed it, so the frame's audio never reached the endpointer and a
    // live call lost a large share of its samples with only console spam.
    const pushed = [];
    const socket = await attachRecordingHost(pushed);
    const misaligned = frameAt(1);
    expect(misaligned.byteOffset % 2).toBe(1);

    socket.fire('voice:call:audio', { pcm: misaligned });

    expect(pushed).toHaveLength(1);
    // The copy must not shift or drop values: identical to the same bytes
    // delivered at an aligned offset.
    expect(Array.from(pushed[0])).toEqual(Array.from(sourceSamples()));
  });

  it('keeps an even-offset frame on the zero-copy path', async () => {
    const pushed = [];
    const socket = await attachRecordingHost(pushed);
    const aligned = frameAt(2);

    socket.fire('voice:call:audio', { pcm: aligned });

    expect(pushed).toHaveLength(1);
    expect(Array.from(pushed[0])).toEqual(Array.from(sourceSamples()));
    // Same backing store — no copy was made for an already-aligned frame.
    expect(pushed[0].buffer).toBe(aligned.buffer);
    expect(pushed[0].byteOffset).toBe(aligned.byteOffset);
  });

  it('truncates a trailing odd byte at a misaligned offset rather than throwing', async () => {
    const pushed = [];
    const socket = await attachRecordingHost(pushed);

    socket.fire('voice:call:audio', { pcm: frameAt(3, FRAME_BYTES + 1) });

    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toHaveLength(FRAME_SAMPLES);
    expect(Array.from(pushed[0])).toEqual(Array.from(sourceSamples()));
  });

  it('decodes a bare ArrayBuffer payload', async () => {
    const pushed = [];
    const socket = await attachRecordingHost(pushed);

    socket.fire('voice:call:audio', { pcm: sourceSamples().buffer });

    expect(pushed).toHaveLength(1);
    expect(Array.from(pushed[0])).toEqual(Array.from(sourceSamples()));
  });
});

describe('voice:call:audio does not run a turn unless the call is up', () => {
  // Same frame contract as the capture tests: ~20 ms at 16 kHz, loud enough
  // to clear RMS 0.015, and long enough over 14 frames to clear the 250 ms
  // minimum. 36 silent frames clear the 700 ms trailing-silence endpoint.
  const FRAME_SAMPLES = 320;
  const loudFrame = () => {
    const frame = new Int16Array(FRAME_SAMPLES);
    for (let i = 0; i < FRAME_SAMPLES; i += 1) frame[i] = Math.round(Math.sin(i / 8) * 20000);
    return frame;
  };
  const silentFrame = () => new Int16Array(FRAME_SAMPLES);
  const flushMicrotasks = () => new Promise((resolve) => setImmediate(resolve));

  const burst = (socket) => {
    for (let i = 0; i < 14; i += 1) socket.fire('voice:call:audio', { pcm: loudFrame() });
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
  };

  let probe;

  beforeEach(() => {
    __resetCallSession();
    runTurn.mockClear();
    probe = vi.fn(async () => ({ state: 'dialing' }));
    __setCallSessionDeps({
      probe,
      call: vi.fn(async () => ({ state: 'dialing' })),
      hangup: vi.fn(async () => ({ state: 'ended' })),
      appendJournal: vi.fn(async () => ({})),
      enqueueMindMessage: vi.fn(async () => ({})),
    });
  });

  afterEach(() => __resetCallSession());

  const attach = async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:call:attach');
    return socket;
  };

  it('never calls runTurn for speech while a host is attached and no call is up', async () => {
    const socket = await attach();
    expect(getCallState().state).toBe('idle');

    burst(socket);
    await flushMicrotasks();

    expect(runTurn).not.toHaveBeenCalled();
    expect(getCallState().state).toBe('idle');

    // Audio buffered while idle must not complete once the far end connects.
    await startCall();
    probe.mockResolvedValue({ state: 'connected' });
    await pollCall();
    expect(getCallState().state).toBe('listening');
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(runTurn).not.toHaveBeenCalled();
  });

  it('never calls runTurn while dialing, and stays dialing until the probe sees a connect', async () => {
    const socket = await attach();
    await startCall();
    expect(getCallState().state).toBe('dialing');

    burst(socket);
    await flushMicrotasks();
    await pollCall();

    expect(runTurn).not.toHaveBeenCalled();
    expect(getCallState().state).toBe('dialing');

    probe.mockResolvedValue({ state: 'connected' });
    await pollCall();
    expect(getCallState().state).toBe('listening');

    // Silence alone must not finish speech that arrived while the line was ringing.
    for (let i = 0; i < 36; i += 1) socket.fire('voice:call:audio', { pcm: silentFrame() });
    await flushMicrotasks();
    expect(runTurn).not.toHaveBeenCalled();

    burst(socket);
    await flushMicrotasks();
    expect(runTurn).toHaveBeenCalledTimes(1);
    expect(getCallState().state).toBe('listening');
  });
});


describe('voice host startup cancellation', () => {
  beforeEach(() => {
    __resetCallSession();
    __resetCaptureSession();
  });
  afterEach(() => {
    __resetCallSession();
    __resetCaptureSession();
  });

  it.each([
    ['voice:call:attach', 'voice:call:detach', getCallState],
    ['voice:call:attach', 'disconnect', getCallState],
    ['voice:capture:start', 'voice:capture:stop', getCaptureState],
    ['voice:capture:start', 'disconnect', getCaptureState],
  ])('does not resume %s after %s during the enabled check', async (startEvent, cancelEvent, getState) => {
    let finishConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise(resolve => { finishConfig = resolve; }));
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    const starting = host.fire(startEvent);
    await host.fire(cancelEvent);
    finishConfig({ enabled: true });
    await starting;

    expect(getState()).toMatchObject({ hostAttached: false, active: false });
  });

  it.each([
    ['voice:call:attach', 'voice:capture:start', getCallState, getCaptureState],
    ['voice:capture:start', 'voice:call:attach', getCaptureState, getCallState],
  ])('keeps %s superseded by %s during configuration loading', async (oldEvent, newEvent, oldState, newState) => {
    let finishConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise(resolve => { finishConfig = resolve; }));
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    const starting = host.fire(oldEvent);
    await host.fire(newEvent);
    finishConfig({ enabled: true });
    await starting;

    expect(oldState().hostAttached).toBe(false);
    expect(newState().hostAttached).toBe(true);
  });


  it.each([
    ['voice:call:attach', 'disabled', getCallState],
    ['voice:call:attach', 'rejected', getCallState],
    ['voice:capture:start', 'disabled', getCaptureState],
    ['voice:capture:start', 'rejected', getCaptureState],
  ])('drops a superseded %s configuration result when %s', async (event, outcome, getState) => {
    let finishConfig;
    let failConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve, reject) => { finishConfig = resolve; failConfig = reject; }));
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    const oldStartup = host.fire(event);
    await host.fire(event);
    if (outcome === 'disabled') finishConfig({ enabled: false });
    else failConfig(new Error('old config read failed'));
    await oldStartup;

    expect(host.emitted.filter(frame => frame.event === 'voice:error')).toEqual([]);
    expect(getState().hostAttached).toBe(true);
  });

  it.each(['voice:realtime:stop', 'disconnect'])('does not open a realtime session if %s arrives during config load', async (cancelEvent) => {
    let finishConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise(resolve => { finishConfig = resolve; }));
    openRealtimeCall.mockClear();
    const host = makeFakeSocket();
    registerVoiceHandlers(host);
    const starting = host.fire('voice:realtime:start');
    host.fire(cancelEvent);
    finishConfig({ enabled: true, realtime: { enabled: true } });
    await starting;

    expect(openRealtimeCall).not.toHaveBeenCalled();
  });

  it('ignores duplicate voice:realtime:start while config is loading and allows restart after sidecar close', async () => {
    let finishConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise(resolve => { finishConfig = resolve; }));
    openRealtimeCall.mockReset();
    let capturedOnClose;
    openRealtimeCall.mockImplementation(async ({ onClose }) => {
      capturedOnClose = onClose;
      return { pushAudio: vi.fn(), interrupt: vi.fn(), close: vi.fn() };
    });

    const host = Object.assign(makeFakeSocket(), { data: { portosLocalConnection: true } });
    registerVoiceHandlers(host);
    const first = host.fire('voice:realtime:start');
    const duplicate = host.fire('voice:realtime:start');
    finishConfig({ enabled: true, realtime: { enabled: true } });
    await Promise.all([first, duplicate]);
    expect(openRealtimeCall).toHaveBeenCalledTimes(1);

    capturedOnClose('sidecar-closed');
    getVoiceConfig.mockResolvedValueOnce({ enabled: true, realtime: { enabled: true } });
    await host.fire('voice:realtime:start');
    expect(openRealtimeCall).toHaveBeenCalledTimes(2);
  });

});

describe('realtime speech-to-speech voice call', () => {
  const makeSession = () => ({
    pushAudio: vi.fn(),
    interrupt: vi.fn(),
    cut: vi.fn(),
    close: vi.fn(),
  });
  const makeLocalSocket = () => Object.assign(makeFakeSocket(), { data: { portosLocalConnection: true } });

  beforeEach(() => {
    vi.clearAllMocks();
    getVoiceConfig.mockResolvedValue({ enabled: true, realtime: { enabled: true, size: '4B' } });
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
  });

  it.each([
    ['voice:text', { text: 'what time is it', source: 'voice' }],
    ['voice:turn', { audio: Buffer.alloc(64), mimeType: 'audio/wav' }],
  ])('drops %s while a realtime call is live, so the pipeline does not answer as a second conversation', async (event, payload) => {
    openRealtimeCall.mockResolvedValue(makeSession());
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');
    runTurn.mockClear();

    await socket.fire(event, payload);

    expect(runTurn).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({ event: 'voice:idle', payload: { reason: 'realtime-active' } });
  });

  it('tags a refused request\'s idle and error with the turn id the browser named it', async () => {
    openRealtimeCall.mockResolvedValue(makeSession());
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');

    await socket.fire('voice:text', { text: 'what time is it', turnId: 'c-refused' });

    expect(socket.emitted).toContainEqual({ event: 'voice:idle', payload: { turnId: 'c-refused', reason: 'realtime-active' } });
    expect(socket.emitted).toContainEqual({ event: 'voice:error', payload: expect.objectContaining({ turnId: 'c-refused', code: 'REALTIME_ACTIVE' }) });
  });

  it.each([
    ['voice disabled', { enabled: false, realtime: { enabled: true } }, 'Voice mode is turned off in Voice settings.'],
    ['realtime disabled', { enabled: true, realtime: { enabled: false } }, 'Realtime voice is turned off in Voice settings.'],
    ['realtime omitted', { enabled: true }, 'Realtime voice is turned off in Voice settings.'],
  ])('refuses voice:realtime:start when %s without opening a sidecar', async (_label, cfg, expectedError) => {
    getVoiceConfig.mockResolvedValue(cfg);
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);

    await socket.fire('voice:realtime:start');

    expect(openRealtimeCall).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({
      event: 'voice:realtime:state',
      payload: { active: false, error: expectedError },
    });
  });

  it('starts one session, relays valid PCM frames, forwards interrupts, and tears down on stop or disconnect', async () => {
    const session = makeSession();
    openRealtimeCall.mockResolvedValue(session);
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);

    await socket.fire('voice:realtime:start');
    await socket.fire('voice:realtime:start'); // duplicate start ignored while active

    expect(openRealtimeCall).toHaveBeenCalledTimes(1);
    expect(socket.emitted).toContainEqual({
      event: 'voice:realtime:state',
      payload: { active: false, loading: true },
    });

    const buf = Buffer.from([1, 2, 3, 4]);
    socket.fire('voice:realtime:audio', { pcm: buf });
    const view = new Uint8Array([9, 10, 11, 12]).subarray(1, 3);
    socket.fire('voice:realtime:audio', { pcm: view });
    // Empty and oversized frames are dropped before reaching the sidecar.
    socket.fire('voice:realtime:audio', { pcm: Buffer.alloc(0) });
    socket.fire('voice:realtime:audio', { pcm: Buffer.alloc(65 * 1024) });

    expect(session.pushAudio).toHaveBeenCalledTimes(2);
    expect(session.pushAudio.mock.calls[0]).toEqual([buf, undefined]);
    expect(session.pushAudio.mock.calls[1][0]).toEqual(Buffer.from([10, 11]));

    socket.fire('voice:realtime:interrupt');
    expect(session.interrupt).toHaveBeenCalledTimes(1);
    expect(session.interrupt).toHaveBeenLastCalledWith(undefined);
    // The browser says which reply it stopped and how much of it played; malformed reports are not relayed.
    socket.fire('voice:realtime:interrupt', { replyId: 'a1b2', playedS: 0.42 });
    expect(session.interrupt).toHaveBeenLastCalledWith({ replyId: 'a1b2', playedS: 0.42 });
    socket.fire('voice:realtime:interrupt', { replyId: '../x', playedS: 1 });
    expect(session.interrupt).toHaveBeenLastCalledWith(undefined);
    socket.fire('voice:realtime:cut', { replyId: 'a1b2', playedS: 1.5 });
    socket.fire('voice:realtime:cut', { replyId: 'a1b2', playedS: -1 });
    socket.fire('voice:realtime:cut', { replyId: 'a1b2' });
    expect(session.cut.mock.calls).toEqual([[{ replyId: 'a1b2', playedS: 1.5 }]]);

    socket.fire('voice:realtime:stop');
    expect(session.close).toHaveBeenCalledTimes(1);

    // After stop, audio/interrupt no-op and disconnect does not double-close.
    socket.fire('voice:realtime:audio', { pcm: buf });
    socket.fire('voice:realtime:interrupt');
    socket.fire('disconnect');
    expect(session.pushAudio).toHaveBeenCalledTimes(2);
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('relays a same-length playback reference with each mic frame and drops a mismatched one', async () => {
    const session = makeSession();
    openRealtimeCall.mockResolvedValue(session);
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');

    const pcm = Buffer.from([1, 2, 3, 4]);
    socket.fire('voice:realtime:audio', { pcm, far: new Uint8Array([0, 5, 6, 7, 8]).subarray(1) });
    socket.fire('voice:realtime:audio', { pcm, far: Buffer.from([5, 6]) });
    socket.fire('voice:realtime:audio', { pcm });

    expect(session.pushAudio.mock.calls).toEqual([[pcm, Buffer.from([5, 6, 7, 8])], [pcm, undefined], [pcm, undefined]]);
  });

  it('closes an active realtime session on socket disconnect', async () => {
    const session = makeSession();
    openRealtimeCall.mockResolvedValue(session);
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);

    await socket.fire('voice:realtime:start');
    socket.fire('disconnect');
    expect(session.close).toHaveBeenCalledTimes(1);
  });

  it('delegates tool turns text-only, filters speech/transcript events, and aborts in-flight turns on hang-up', async () => {
    const session = makeSession();
    let capturedDelegate;
    openRealtimeCall.mockImplementation(async ({ runDelegate }) => {
      capturedDelegate = runDelegate;
      return session;
    });
    const sourceCards = [{ id: 'goal-1', kind: 'goal', title: 'Example goal', href: '/goals/list/goal-1' }];
    runTurn.mockImplementationOnce(async ({ emit, speak, source, text, signal }) => {
      expect(speak).toBe(false);
      expect(source).toBe('delegate');
      expect(text).toBe('Open dashboard');
      expect(signal.aborted).toBe(false);
      // Dropped events must not reach the browser tab during a realtime call.
      emit('voice:tts:audio', { wav: Buffer.from('x') });
      emit('voice:transcript', { text: 'Open dashboard' });
      emit('voice:llm:delta', { text: 'Opening' });
      emit('voice:llm:done', { text: 'Opening' });
      emit('voice:llm:loading', { loading: true });
      emit('voice:idle', {});
      // Tool side effects must pass through.
      emit('voice:navigate', { path: '/dashboard' });
      emit('voice:tool', { name: 'goal_list', sourceCards });
      return { reply: 'Opened the dashboard.' };
    });

    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');

    const reply = await capturedDelegate('Open dashboard');
    expect(reply).toEqual({ text: 'Opened the dashboard.', sourceCards });
    const events = socket.emitted.map((e) => e.event);
    expect(events).toContain('voice:navigate');
    expect(events).toContain('voice:tool');
    expect(events).not.toContain('voice:tts:audio');
    expect(events).not.toContain('voice:transcript');
    expect(events).not.toContain('voice:llm:delta');
    expect(events).not.toContain('voice:llm:done');
    expect(events).not.toContain('voice:llm:loading');
    expect(events).not.toContain('voice:idle');

    // Hanging up mid-delegate aborts the turn signal and suppresses post-hangup emissions.
    let resolveTurn;
    let turnSignal;
    let turnEmit;
    runTurn.mockImplementationOnce(({ signal, emit }) => {
      turnSignal = signal;
      turnEmit = emit;
      return new Promise((resolve) => { resolveTurn = resolve; });
    });
    const inFlight = capturedDelegate('Long running tool');
    await vi.waitFor(() => expect(turnSignal).toBeDefined());
    socket.fire('voice:realtime:stop');
    expect(turnSignal.aborted).toBe(true);
    turnEmit('voice:navigate', { path: '/after-hangup' });
    resolveTurn({ reply: 'Too late' });
    await expect(inFlight).resolves.toEqual({ text: '' });
    expect(socket.emitted.filter((e) => e.event === 'voice:navigate')).toHaveLength(1);
    // Calling delegate after hang-up returns empty without invoking runTurn.
    await expect(capturedDelegate('After close')).resolves.toEqual({ text: '' });
    expect(runTurn).toHaveBeenCalledTimes(2);
  });

  it('closes a late-resolved session and ignores stale rejections when the user hangs up while loading', async () => {
    let resolveOpen;
    openRealtimeCall.mockImplementationOnce(() => new Promise((resolve) => { resolveOpen = resolve; }));
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);

    const starting = socket.fire('voice:realtime:start');
    await vi.waitFor(() => expect(openRealtimeCall).toHaveBeenCalledTimes(1));
    socket.fire('voice:realtime:stop');
    const lateSession = makeSession();
    resolveOpen(lateSession);
    await starting;
    expect(lateSession.close).toHaveBeenCalledTimes(1);

    // Hang-up during getVoiceConfig never starts the sidecar at all.
    let resolveCfg;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveCfg = resolve; }));
    const abortedStart = socket.fire('voice:realtime:start');
    socket.fire('voice:realtime:stop');
    resolveCfg({ enabled: true, realtime: { enabled: true } });
    await abortedStart;
    expect(openRealtimeCall).toHaveBeenCalledTimes(1);

    // A superseded opening rejection must not emit an error or clobber a newer start.
    let rejectFirst;
    openRealtimeCall.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject; }));
    const secondSession = makeSession();
    openRealtimeCall.mockResolvedValueOnce(secondSession);
    const first = socket.fire('voice:realtime:start');
    await vi.waitFor(() => expect(rejectFirst).toBeDefined());
    socket.fire('voice:realtime:stop');
    await socket.fire('voice:realtime:start');
    rejectFirst(new Error('stale sidecar closed'));
    await first;

    expect(socket.emitted.filter((e) => e.event === 'voice:realtime:state' && e.payload?.error)).toEqual([]);
    socket.fire('voice:realtime:interrupt');
    expect(secondSession.interrupt).toHaveBeenCalledTimes(1);
  });

  it('deduplicates concurrent voice:realtime:start while config is loading', async () => {
    let resolveCfg;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveCfg = resolve; }));
    openRealtimeCall.mockResolvedValue(makeSession());

    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    const first = socket.fire('voice:realtime:start');
    const second = socket.fire('voice:realtime:start');
    resolveCfg({ enabled: true, realtime: { enabled: true } });
    await Promise.all([first, second]);

    expect(openRealtimeCall).toHaveBeenCalledTimes(1);
  });

  it('clears the session, aborts delegated turns, and allows restart after sidecar-closed', async () => {
    let capturedOpts;
    openRealtimeCall.mockImplementation(async (opts) => {
      capturedOpts = opts;
      return makeSession();
    });

    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');
    expect(openRealtimeCall).toHaveBeenCalledTimes(1);
    expect(capturedOpts.signal.aborted).toBe(false);

    // Sidecar closes unexpectedly -> aborts signal and clears active session.
    capturedOpts.onClose('sidecar-closed');
    expect(capturedOpts.signal.aborted).toBe(true);

    // A fresh start succeeds without requiring a prior voice:realtime:stop.
    await socket.fire('voice:realtime:start');
    expect(openRealtimeCall).toHaveBeenCalledTimes(2);
  });

  it('closes an active realtime call and emits inactive state when sidecar stop-on-disable fires', async () => {
    const { stopRealtimeSidecar } = await import('../services/voice/realtimeRuntime.js');
    openRealtimeCall.mockReset();
    const session = makeSession();
    openRealtimeCall.mockResolvedValue(session);
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    await socket.fire('voice:realtime:start');
    await stopRealtimeSidecar('disabled');

    expect(session.close).toHaveBeenCalledTimes(1);
    expect(socket.emitted.at(-1)).toEqual({
      event: 'voice:realtime:state',
      payload: { active: false, reason: 'disabled', error: 'Realtime voice is turned off in Voice settings.' },
    });
  });

  it('closes a realtime call and emits inactive state when sidecar stop-on-disable fires', async () => {
    const { stopRealtimeSidecar } = await import('../services/voice/realtimeRuntime.js');
    openRealtimeCall.mockReset();
    const session = makeSession();
    let resolveOpen;
    openRealtimeCall.mockImplementation(() => new Promise((resolve) => { resolveOpen = resolve; }));
    const socket = makeLocalSocket();
    registerVoiceHandlers(socket);
    const starting = socket.fire('voice:realtime:start');
    await vi.waitFor(() => expect(resolveOpen).toBeTypeOf('function'));
    await stopRealtimeSidecar('disabled');
    resolveOpen(session);
    await starting;

    expect(session.close).toHaveBeenCalledTimes(1);
    expect(socket.emitted.at(-1)).toEqual({
      event: 'voice:realtime:state',
      payload: { active: false, reason: 'disabled', error: 'Realtime voice is turned off in Voice settings.' },
    });
  });
});

describe('voice:realtime:start host-control boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getVoiceConfig.mockResolvedValue({ enabled: true, realtime: { enabled: true } });
    vi.mocked(isAuthEnabled).mockResolvedValue(false);
    vi.mocked(verifyRequestSession).mockResolvedValue(false);
    openRealtimeCall.mockResolvedValue({ pushAudio: vi.fn(), interrupt: vi.fn(), close: vi.fn() });
  });

  it('refuses voice:realtime:start without host control before opening the sidecar', async () => {
    const socket = makeFakeSocket();
    socket.data = { portosLocalConnection: false };
    registerVoiceHandlers(socket);

    await socket.fire('voice:realtime:start');

    expect(openRealtimeCall).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({
      event: 'voice:realtime:state',
      payload: expect.objectContaining({ active: false, code: 'HOST_CONTROL_FORBIDDEN' }),
    });
  });

  it('allows voice:realtime:start for a local password-free socket and a delegated operator session', async () => {
    const localSocket = makeFakeSocket();
    localSocket.data = { portosLocalConnection: true };
    registerVoiceHandlers(localSocket);

    await localSocket.fire('voice:realtime:start');
    expect(openRealtimeCall).toHaveBeenCalledTimes(1);

    openRealtimeCall.mockClear();
    vi.mocked(isAuthEnabled).mockResolvedValue(true);
    const headers = { authorization: 'Bearer example-agent-session' };
    vi.mocked(verifyRequestSession).mockImplementation(async (req) => req.headers === headers);
    const sessionSocket = makeFakeSocket();
    sessionSocket.handshake = { headers };
    registerVoiceHandlers(sessionSocket);

    await sessionSocket.fire('voice:realtime:start');
    expect(openRealtimeCall).toHaveBeenCalledTimes(1);
  });
});

describe('voice:image:attach enabled gate', () => {
  const validPayload = {
    id: 'img-1',
    source: 'upload',
    name: 'chart.png',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getVoiceConfig.mockResolvedValue({ enabled: true });
  });

  it('refuses voice:image:attach when voice mode is disabled without invoking vision inference', async () => {
    getVoiceConfig.mockResolvedValue({ enabled: false });
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    await socket.fire('voice:image:attach', validPayload);

    expect(describeAttachedImage).not.toHaveBeenCalled();
    expect(socket.emitted).toContainEqual({
      event: 'voice:error',
      payload: { stage: 'image', message: 'voice mode disabled' },
    });
    expect(socket.emitted).toContainEqual({
      event: 'voice:image',
      payload: { id: 'img-1', status: 'error', error: 'voice mode disabled' },
    });
  });

  it('describes attached images when voice mode is enabled', async () => {
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    await socket.fire('voice:image:attach', validPayload);
    await vi.waitFor(() => expect(describeAttachedImage).toHaveBeenCalledTimes(1));
  });
});

describe('voice turn/dictation/image mid-await disconnect guards', () => {
  const validImagePayload = {
    id: 'img-disconnect',
    source: 'upload',
    name: 'chart.png',
    dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getVoiceConfig.mockResolvedValue({ enabled: true });
  });

  it('aborts voice:turn without calling runTurn when the socket disconnects mid-config read', async () => {
    let resolveConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveConfig = resolve; }));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    const pending = socket.fire('voice:turn', { audio: Buffer.from('RIFF'), mimeType: 'audio/wav' });
    await vi.waitFor(() => expect(resolveConfig).toBeTypeOf('function'));
    socket.fire('disconnect');
    resolveConfig({ enabled: true });
    await pending;

    expect(runTurn).not.toHaveBeenCalled();
    expect(socket.emitted).toEqual([]);
  });

  it('aborts voice:text without calling runTurn when the socket disconnects mid-config read', async () => {
    let resolveConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveConfig = resolve; }));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    const pending = socket.fire('voice:text', { text: 'hello after disconnect' });
    await vi.waitFor(() => expect(resolveConfig).toBeTypeOf('function'));
    socket.fire('disconnect');
    resolveConfig({ enabled: true });
    await pending;

    expect(runTurn).not.toHaveBeenCalled();
    expect(socket.emitted).toEqual([]);
  });

  it('aborts voice:dictation:set without emitting when the socket disconnects mid-config read', async () => {
    let resolveConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveConfig = resolve; }));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    const pending = socket.fire('voice:dictation:set', { enabled: true, date: '2026-12-06' });
    await vi.waitFor(() => expect(resolveConfig).toBeTypeOf('function'));
    socket.fire('disconnect');
    resolveConfig({ enabled: true });
    await pending;

    expect(socket.emitted).toEqual([]);
  });

  it('aborts voice:image:attach without calling describeAttachedImage when the socket disconnects mid-config read', async () => {
    let resolveConfig;
    getVoiceConfig.mockImplementationOnce(() => new Promise((resolve) => { resolveConfig = resolve; }));
    const socket = makeFakeSocket();
    registerVoiceHandlers(socket);

    const pending = socket.fire('voice:image:attach', validImagePayload);
    await vi.waitFor(() => expect(resolveConfig).toBeTypeOf('function'));
    socket.fire('disconnect');
    resolveConfig({ enabled: true });
    await pending;

    expect(describeAttachedImage).not.toHaveBeenCalled();
    expect(socket.emitted).toEqual([]);
  });
});
