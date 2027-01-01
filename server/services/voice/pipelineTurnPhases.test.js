import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getVoiceConfig: vi.fn(),
  streamChat: vi.fn(),
  dispatchTool: vi.fn(),
  transcribe: vi.fn(),
  synthesize: vi.fn(),
  appendJournal: vi.fn(),
  getToday: vi.fn(),
}));

vi.mock('./config.js', () => ({ getVoiceConfig: mocks.getVoiceConfig }));
// The on-air channel's agent comes from settings; empty settings inherit the global voice.
vi.mock('../settings.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: async () => ({}) }));
vi.mock('./llm.js', () => ({ streamChat: mocks.streamChat }));
vi.mock('./stt.js', () => ({ transcribe: mocks.transcribe }));
vi.mock('./tts.js', () => ({ synthesize: mocks.synthesize }));
vi.mock('../brain/brainJournal.js', () => ({ appendJournal: mocks.appendJournal, getToday: mocks.getToday }));
vi.mock('./echo.js', () => ({ isEchoOfRecentTts: () => false, rememberTtsSentence: vi.fn() }));
vi.mock('./tools.js', () => ({
  isOutsideTextTool: () => false,
  dispatchTool: mocks.dispatchTool,
  getTurnToolSpecs: () => ({ specs: [], activeGroups: new Set(['ui']) }),
  resolveTurnIntent: () => ({ activeGroups: new Set(), formFill: false }),
  getAllToolNames: () => [],
  UI_KINDS: ['tab', 'button', 'link', 'input', 'textarea', 'select', 'checkbox', 'radio'],
}));

const { runTurn } = await import('./pipeline.js');

const toolCall = (name, args, extra = {}) => ({
  type: 'function', function: { name, arguments: args }, ...extra,
});
const completion = (text, toolCalls = []) => ({
  text, toolCalls, model: 'test-model', ttfbMs: 1, totalMs: 2, finishReason: 'stop',
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  mocks.getVoiceConfig.mockResolvedValue({
    llm: { model: 'test-model', systemPrompt: 'sys', usePersonality: false, tools: { enabled: true, maxIterations: 3 } },
  });
  mocks.synthesize.mockResolvedValue({ wav: Buffer.alloc(8), latencyMs: 7 });
  mocks.getToday.mockResolvedValue('2026-01-02');
  mocks.streamChat.mockResolvedValue(completion('Ready.'));
});

afterEach(() => vi.useRealTimers());

describe('runTurn tool execution', () => {
  it('returns the reply without synthesizing speech for a text-only (speak: false) turn', async () => {
    mocks.streamChat.mockImplementation(async (_messages, { onDelta }) => {
      onDelta('The system is healthy. ');
      return completion('The system is healthy.');
    });
    const events = [];
    const result = await runTurn({
      text: 'check system status', source: 'delegate', speak: false, state: {}, signal: new AbortController().signal,
      emit: (event) => events.push(event),
    });
    expect(result).toEqual({ transcript: 'check system status', reply: 'The system is healthy.' });
    expect(mocks.synthesize).not.toHaveBeenCalled();
    expect(events).not.toContain('voice:tts:audio');
  });

  it('publishes host source cards on the matching turn without adding them to the spoken reply', async () => {
    mocks.streamChat.mockResolvedValueOnce(completion('', [toolCall('brain_search', '{"query":"example"}')]));
    mocks.streamChat.mockImplementationOnce(async (messages, { onDelta }) => {
      expect(JSON.parse(messages.at(-1).content)).not.toHaveProperty('sourceCards');
      onDelta('Found one note.');
      return completion('Found one note.');
    });
    mocks.dispatchTool.mockResolvedValue({ ok: true, hits: [
      { id: 'capture-1', text: 'Example note', date: '2026-01-02' },
    ] });
    const events = [];
    const answer = await runTurn({ text: 'Find an example', speak: false, state: {},
      emit: (event, payload) => events.push({ event, payload }) });

    const { turnId } = events.find(({ event }) => event === 'voice:transcript').payload;
    expect(turnId).toBeTruthy();
    expect(events.find(({ event }) => event === 'voice:tool').payload).toMatchObject({ turnId, sourceCards: [
      { id: 'capture-1', kind: 'brain_inbox', title: 'Example note', href: '/brain/inbox?item=capture-1' },
    ] });
    expect(events.find(({ event }) => event === 'voice:llm:delta').payload).toEqual({ turnId, delta: 'Found one note.' });
    expect(answer.reply).toBe('Found one note.');
  });

  it('stamps every event of a spoken turn with the turn id, TTS audio included', async () => {
    mocks.transcribe.mockResolvedValue({ text: 'check the example status', latencyMs: 3 });
    mocks.streamChat.mockImplementationOnce(async (_messages, { onModelLoading }) => {
      onModelLoading({ model: 'test-model' });
      return completion('', [toolCall('time_now', '{}')]);
    }).mockImplementationOnce(async (_messages, { onDelta }) => {
      onDelta('It is noon. Anything else?');
      return completion('It is noon. Anything else?');
    });
    mocks.dispatchTool.mockResolvedValue({ ok: true, time: '12:00' });
    const events = [];
    await runTurn({ audio: Buffer.alloc(8), mimeType: 'audio/wav', state: { timingDebug: true }, turnId: 'turn-1',
      signal: new AbortController().signal, emit: (event, payload) => events.push({ event, payload }) });
    await vi.advanceTimersByTimeAsync(0);

    expect(new Set(events.map(({ event }) => event))).toEqual(new Set([
      'voice:timing', 'voice:transcript', 'voice:llm:loading', 'voice:tool', 'voice:llm:delta', 'voice:tts:audio',
      'voice:llm:done', 'voice:idle',
    ]));
    expect(events.filter(({ event }) => event === 'voice:tts:audio')).toHaveLength(2);
    expect(events.filter(({ payload }) => payload.turnId !== 'turn-1')).toEqual([]);
  });

  it('reports length exhaustion instead of blaming otherwise enabled tools', async () => {
    mocks.streamChat.mockResolvedValue({ ...completion(''), finishReason: 'length' });
    const events = [];
    await runTurn({
      text: 'hello', state: {}, signal: new AbortController().signal,
      emit: (event, payload) => events.push({ event, payload }),
    });
    const { payload } = events.find(entry => entry.event === 'voice:error');
    expect(payload.message).toContain('reached its output limit before replying');
    expect(payload.message).not.toContain('disable voice tools');
    expect(mocks.dispatchTool).not.toHaveBeenCalled();
  });

  it('refreshes UI before continuing, pairs missing call IDs, and applies dictation effects in order', async () => {
    const seenMessages = [];
    mocks.streamChat.mockImplementation(async (messages, { onDelta }) => {
      seenMessages.push(structuredClone(messages));
      if (seenMessages.length === 1) {
        onDelta('Opening. ');
        return completion('Opening.', [
          toolCall('ui_navigate', '{"path":"/example"}', { index: 4 }),
          toolCall('daily_log_stop_dictation', '{}'),
        ]);
      }
      return completion('Ready.');
    });
    mocks.dispatchTool.mockImplementation(async (name, _args, ctx) => {
      if (name === 'ui_navigate') ctx.sideEffects.push({ type: 'navigate', path: '/example' });
      else ctx.sideEffects.push({ type: 'dictation', enabled: false });
      return { ok: true };
    });
    const state = { dictation: { enabled: true, date: '2026-01-01' } };
    const signal = new AbortController().signal;
    const hasHostControl = () => true;
    const events = [];
    const turn = runTurn({ text: 'open the example', state, signal, hasHostControl, turnId: 'turn-1',
      emit: (event, payload) => events.push({ event, payload }) });

    await vi.waitFor(() => expect(state.uiWaiters).toHaveLength(1));
    expect(mocks.dispatchTool).toHaveBeenCalledTimes(1);
    expect(events).toContainEqual({ event: 'voice:navigate', payload: { path: '/example', turnId: 'turn-1' } });
    const refreshed = { title: 'Example page', elements: [{ kind: 'button', label: 'Save example' }] };
    state.ui = refreshed;
    for (const waiter of [...state.uiWaiters]) waiter(refreshed);

    await expect(turn).resolves.toEqual({ transcript: 'open the example', reply: 'Opening. Ready.' });
    const assistant = seenMessages[1].find(message => message.role === 'assistant');
    expect(assistant.tool_calls.map(call => call.id)).toEqual(['call_0_4', 'call_0_1']);
    const results = seenMessages[1].filter(message => message.role === 'tool');
    expect(results.map(message => message.tool_call_id)).toEqual(['call_0_4', 'call_0_1']);
    expect(JSON.parse(results[0].content)).toEqual({ outsideTextNotice: expect.any(String), ok: true, ui: 'Page: Example page. Buttons: Save example.' });
    expect(JSON.parse(results[1].content)).toEqual({ ok: true });
    expect(state.dictation).toEqual({ enabled: false, date: null });
    expect(state.uiWaiters).toEqual([]);
    expect(mocks.dispatchTool.mock.calls.every(([, , ctx]) => ctx.hasHostControl === hasHostControl && ctx.signal === signal && ctx.state === state)).toBe(true);
    expect(events.filter(({ event }) => ['voice:navigate', 'voice:dictation', 'voice:tool'].includes(event)).map(({ event }) => event))
      .toEqual(['voice:navigate', 'voice:tool', 'voice:dictation', 'voice:tool']);
  });

  it('returns argument and host-authority failures to the model and continues with the next tool', async () => {
    const seenMessages = [];
    mocks.streamChat.mockImplementation(async messages => {
      seenMessages.push(structuredClone(messages));
      return seenMessages.length === 1 ? completion('', [
        toolCall('invalid_arguments', '{', { id: 'invalid' }),
        toolCall('pm2_restart', '{"name":"example-app"}', { id: 'denied' }),
        toolCall('time_now', '', { id: 'allowed' }),
      ]) : completion('Reported.');
    });
    mocks.dispatchTool.mockImplementation(async name => {
      if (name === 'pm2_restart') throw Object.assign(new Error('Operator authority required'), { code: 'HOST_CONTROL_FORBIDDEN' });
      return { ok: true, time: '12:00' };
    });
    const events = [];
    await runTurn({ text: 'restart the example', state: {}, hasHostControl: () => false, turnId: 'turn-1',
      emit: (event, payload) => events.push({ event, payload }) });

    expect(mocks.dispatchTool.mock.calls.map(([name]) => name)).toEqual(['pm2_restart', 'time_now']);
    const results = seenMessages[1].filter(message => message.role === 'tool').map(message => JSON.parse(message.content));
    expect(results).toEqual([
      { ok: false, error: expect.any(String) },
      { ok: false, error: 'Operator authority required' },
      { ok: true, time: '12:00' },
    ]);
    expect(events).toContainEqual({ event: 'voice:error', payload: {
      stage: 'tool', code: 'HOST_CONTROL_FORBIDDEN', message: 'Operator authority required', turnId: 'turn-1',
    } });
    expect(events.filter(({ event }) => event === 'voice:tool')).toHaveLength(3);
  });

  it('cancels in-flight and queued TTS when the second model iteration fails', async () => {
    const audio = Promise.withResolvers();
    mocks.synthesize.mockReturnValueOnce(audio.promise);
    mocks.streamChat.mockImplementationOnce(async (_messages, { onDelta }) => {
      onDelta('First sentence. Second sentence.');
      return completion('First sentence. Second sentence.', [toolCall('calendar_today', '{}')]);
    }).mockRejectedValueOnce(new Error('Model connection failed'));
    mocks.dispatchTool.mockResolvedValueOnce({ ok: true });
    const signal = new AbortController().signal;
    const emit = vi.fn();

    await expect(runTurn({ text: 'What is on my calendar today?', state: {}, signal, emit, turnId: 'turn-1' }))
      .rejects.toThrow('Model connection failed');
    expect(mocks.streamChat).toHaveBeenCalledTimes(2);
    expect(mocks.synthesize).toHaveBeenCalledExactlyOnceWith('First sentence.', { signal: expect.any(AbortSignal), onAudio: expect.any(Function) });
    expect(mocks.synthesize.mock.calls[0][1].signal.aborted).toBe(true);
    expect(signal.aborted).toBe(false);
    expect(emit.mock.calls.filter(([event]) => event === 'voice:tts:cancel'))
      .toEqual([['voice:tts:cancel', { reason: 'error', turnId: 'turn-1' }]]);

    // The synthesizer may finish after abort if it hasn't observed the signal yet.
    audio.resolve({ wav: Buffer.alloc(8), latencyMs: 7 });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.synthesize).toHaveBeenCalledTimes(1);
    expect(emit).not.toHaveBeenCalledWith('voice:tts:audio', expect.anything());
  });

  it('completes the turn when synthesis fails for a trailing reply', async () => {
    const reply = 'Let me check';
    mocks.streamChat.mockImplementationOnce(async (_messages, { onDelta }) => {
      onDelta(reply);
      return completion(reply);
    });
    mocks.synthesize.mockRejectedValue(new Error('Synthesis unavailable'));
    const emit = vi.fn();

    const turnId = 'turn-1';
    await expect(runTurn({ text: 'Check the example', state: {}, emit, turnId }))
      .resolves.toEqual({ transcript: 'Check the example', reply });
    expect(emit).toHaveBeenCalledWith('voice:error', { stage: 'tts', message: 'Synthesis unavailable', turnId });
    expect(emit).not.toHaveBeenCalledWith('voice:tts:audio', expect.anything());
    expect(emit).toHaveBeenCalledWith('voice:llm:delta', { turnId, delta: reply });
    expect(emit).toHaveBeenCalledWith('voice:llm:done', expect.objectContaining({ text: reply }));
    expect(emit).toHaveBeenLastCalledWith('voice:idle', { turnId, reason: 'turn-complete' });
  });

  it('completes a synthetic reply when its synthesis fails', async () => {
    mocks.synthesize.mockRejectedValue(new Error('Synthesis unavailable'));
    const emit = vi.fn();

    const turnId = 'turn-1';
    const { reply } = await runTurn({ text: 'What day is it?', state: {}, emit, turnId });
    expect(reply).toMatch(/^It's \w+day\.$/);
    expect(mocks.streamChat).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('voice:error', { stage: 'tts', message: 'Synthesis unavailable', turnId });
    expect(emit).not.toHaveBeenCalledWith('voice:tts:audio', expect.anything());
    expect(emit).toHaveBeenCalledWith('voice:llm:delta', { turnId, delta: reply });
    expect(emit).toHaveBeenCalledWith('voice:llm:done', expect.objectContaining({ text: reply }));
    expect(emit).toHaveBeenLastCalledWith('voice:idle', { turnId, reason: 'turn-complete' });
  });

  it('skips UI refresh, sibling tools and further model calls when dispatch aborts the turn', async () => {
    const controller = new AbortController();
    mocks.streamChat.mockResolvedValue(completion('', [
      toolCall('ui_navigate', '{}', { id: 'first' }), toolCall('time_now', '{}', { id: 'second' }),
    ]));
    mocks.dispatchTool.mockImplementation(async (_name, _args, ctx) => {
      ctx.sideEffects.push({ type: 'navigate', path: '/example' });
      controller.abort();
      return { ok: true };
    });
    const state = {};
    await runTurn({ text: 'open the example', state, signal: controller.signal, emit: vi.fn() });
    expect(mocks.dispatchTool).toHaveBeenCalledTimes(1);
    expect(mocks.streamChat).toHaveBeenCalledTimes(1);
    expect(state.uiWaiters).toBeUndefined();
  });
});

describe('runTurn dictation routing', () => {
  it('defaults the journal date and emits only the appended segment without calling the model', async () => {
    const segment = { text: 'Example journal entry', source: 'voice' };
    mocks.appendJournal.mockResolvedValue({ content: 'Earlier entry\nExample journal entry',
      segments: [{ text: 'Earlier entry' }, segment], updatedAt: '2026-01-02T12:00:00Z' });
    const state = { dictation: { enabled: true, date: null } };
    const events = [];
    const result = await runTurn({ text: '  Example journal entry  ', source: 'voice', state, hasHostControl: async () => true, turnId: 'turn-1',
      emit: (event, payload) => events.push({ event, payload }) });

    expect(result).toEqual({ transcript: '  Example journal entry  ', reply: '' });
    expect(mocks.appendJournal).toHaveBeenCalledWith('2026-01-02', 'Example journal entry', { source: 'voice' });
    expect(state.dictation.date).toBe('2026-01-02');
    expect(events).toContainEqual({ event: 'voice:dictation', payload: { enabled: true, date: '2026-01-02', turnId: 'turn-1' } });
    expect(events).toContainEqual({ event: 'voice:dailyLog:appended', payload: {
      date: '2026-01-02', text: 'Example journal entry', segment, segmentCount: 2, updatedAt: '2026-01-02T12:00:00Z', turnId: 'turn-1',
    } });
    expect(events.at(-1)).toEqual({ event: 'voice:idle', payload: { reason: 'dictation-appended', turnId: 'turn-1' } });
    expect(mocks.streamChat).not.toHaveBeenCalled();
    expect(mocks.synthesize).not.toHaveBeenCalled();
  });

  it.each([['missing authority', undefined], ['revoked authority', async () => false]])(
    'refuses to append dictation with %s', async (_kind, hasHostControl) => {
      const emit = vi.fn();
      const state = { dictation: { enabled: true, date: '2026-01-02' } };
      await expect(runTurn({ text: 'Example journal entry', source: 'voice', state, emit, hasHostControl }))
        .rejects.toMatchObject({ status: 403, code: 'HOST_CONTROL_FORBIDDEN' });
      expect(mocks.appendJournal).not.toHaveBeenCalled();
      expect(emit).not.toHaveBeenCalledWith('voice:dailyLog:appended', expect.anything());
    },
  );

  it('skips a journal append when dictation changes during the authority check', async () => {
    const state = { dictation: { enabled: true, date: '2026-01-02' } };
    const hasHostControl = async () => {
      state.dictation = { enabled: false, date: null };
      return true;
    };
    const emit = vi.fn();
    await runTurn({ text: 'Example journal entry', source: 'voice', state, emit, hasHostControl });
    expect(mocks.appendJournal).not.toHaveBeenCalled();
    expect(emit).toHaveBeenLastCalledWith('voice:idle', { reason: 'dictation-changed', turnId: expect.any(String) });
  });

  it('stops spoken dictation and speaks its canonical reply without appending or calling the model', async () => {
    mocks.transcribe.mockResolvedValue({ text: 'stop dictation', latencyMs: 3 });
    const state = { dictation: { enabled: true, date: '2026-01-01' } };
    const events = [];
    await expect(runTurn({ audio: Buffer.alloc(8), mimeType: 'audio/wav', state, turnId: 'turn-1',
      emit: (event, payload) => events.push({ event, payload }) }))
      .resolves.toEqual({ transcript: 'stop dictation', reply: 'Dictation off.' });
    expect(state.dictation).toEqual({ enabled: false, date: null });
    expect(events.map(({ event }) => event)).toEqual([
      'voice:transcript', 'voice:dictation', 'voice:tts:audio', 'voice:llm:delta', 'voice:llm:done', 'voice:idle',
    ]);
    expect(events[2].payload).toEqual({ sentence: 'Dictation off.', wav: Buffer.alloc(8), latencyMs: 7, turnId: 'turn-1' });
    expect(events.every(({ payload }) => payload.turnId === 'turn-1')).toBe(true);
    expect(mocks.appendJournal).not.toHaveBeenCalled();
    expect(mocks.streamChat).not.toHaveBeenCalled();
  });

  it('completes the stop reply even when synthesis fails', async () => {
    const state = { dictation: { enabled: true, date: '2026-01-01' } };
    const emit = vi.fn();
    mocks.synthesize.mockRejectedValueOnce(new Error('Synthesis unavailable'));

    const turnId = 'turn-1';
    await expect(runTurn({ text: 'stop dictation', source: 'voice', state, emit, turnId }))
      .resolves.toEqual({ transcript: 'stop dictation', reply: 'Dictation off.' });
    expect(state.dictation).toEqual({ enabled: false, date: null });
    expect(emit.mock.calls.slice(1)).toEqual([
      ['voice:dictation', { enabled: false, turnId }],
      ['voice:error', { stage: 'tts', message: 'Synthesis unavailable', turnId }],
      ['voice:llm:delta', { delta: 'Dictation off.', turnId }],
      ['voice:llm:done', { text: 'Dictation off.', turnId }],
      ['voice:idle', { reason: 'turn-complete', turnId }],
    ]);
  });

  it('keeps typed requests on the conversational path while dictation is enabled', async () => {
    const state = { dictation: { enabled: true, date: '2026-01-01' } };
    await expect(runTurn({ text: 'stop dictation', source: 'text', state, emit: vi.fn() }))
      .resolves.toEqual({ transcript: 'stop dictation', reply: 'Ready.' });
    expect(state.dictation).toEqual({ enabled: true, date: '2026-01-01' });
    expect(mocks.appendJournal).not.toHaveBeenCalled();
    expect(mocks.streamChat).toHaveBeenCalledTimes(1);
  });

  it('leaves blank spoken dictation idle without writing a journal segment', async () => {
    const events = [];
    await runTurn({ text: '   ', source: 'voice', state: { dictation: { enabled: true } },
      emit: (event, payload) => events.push({ event, payload }) });
    expect(events.at(-1)).toEqual({ event: 'voice:idle', payload: { reason: 'empty-transcript', turnId: expect.any(String) } });
    expect(mocks.appendJournal).not.toHaveBeenCalled();
    expect(mocks.getToday).not.toHaveBeenCalled();
    expect(mocks.streamChat).not.toHaveBeenCalled();
  });

  it('mirrors stage timings to the client only while timing debug is on', async () => {
    mocks.streamChat.mockImplementation(async (_messages, { onDelta, onModelLoading }) => {
      onModelLoading({ model: 'test-model' });
      onDelta('Hi. ');
      return { ...completion('Hi.'), resolveMs: 3 };
    });
    const run = async (state) => {
      const timings = [];
      await runTurn({
        text: 'hello', state, signal: new AbortController().signal,
        emit: (event, payload) => { if (event === 'voice:timing') timings.push(payload); },
      });
      return timings;
    };

    expect(await run({})).toEqual([]);
    const timings = await run({ timingDebug: true });
    const labels = timings.map((t) => t.label.split(' ')[0]);
    for (const stage of ['turn.start', 'llm.start', 'llm.loading', 'llm.ttft', 'llm.done', 'tts.start', 'tts.done', 'turn.summary']) {
      expect(labels).toContain(stage);
    }
    expect(timings.find((t) => t.label.startsWith('llm.done')).label).toContain('resolve=3ms');
    expect(new Set(timings.map((t) => t.turnId)).size).toBe(1);
    expect(timings.every((t) => Number.isInteger(t.ms) && t.ms >= 0)).toBe(true);
  });

  it('forwards theme and transceiver tool side effects as voice:theme and voice:transceiver without waiting for DOM refresh', async () => {
    let calls = 0;
    mocks.streamChat.mockImplementation(async () => {
      calls += 1;
      if (calls === 1) {
        return completion('', [
          toolCall('ui_set_theme', '{"theme":"blueprint day"}', { id: 'theme-1' }),
          toolCall('ui_transceiver', '{"action":"minimize"}', { id: 'tx-1' }),
        ]);
      }
      return completion('Done.');
    });
    mocks.dispatchTool.mockImplementation(async (name, _args, ctx) => {
      if (name === 'ui_set_theme') {
        ctx.sideEffects.push({ type: 'theme', themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day' });
      } else if (name === 'ui_transceiver') {
        ctx.sideEffects.push({ type: 'transceiver', action: 'minimize' });
      }
      return { ok: true };
    });

    const events = [];
    const state = {};
    await runTurn({
      text: 'change theme to blueprint day and minimize the transceiver',
      state,
      turnId: 'turn-1',
      signal: new AbortController().signal,
      emit: (event, payload) => events.push({ event, payload }),
    });

    expect(events).toContainEqual({
      event: 'voice:theme',
      payload: { themeId: 'blueprint-ops-day', family: 'blueprint', mode: 'day', turnId: 'turn-1' },
    });
    expect(events).toContainEqual({
      event: 'voice:transceiver',
      payload: { action: 'minimize', turnId: 'turn-1' },
    });
    expect(state.uiWaiters).toBeUndefined();
  });
});

it('streams each Mini packet once and remembers a sentence once, even when the worker returns the last packet', async () => {
  const { createTurnTtsSpeaker } = await import('./turnTtsSpeaker.js');
  const emit = vi.fn();
  const speaker = createTurnTtsSpeaker({ signal: new AbortController().signal, state: {}, emit, tlog: vi.fn() });
  mocks.synthesize.mockImplementationOnce(async (_text, { onAudio }) => {
    onAudio(Buffer.from('one'), 20);
    onAudio(Buffer.from('two'), 40);
    return { wav: Buffer.from('two'), latencyMs: 40 };
  });
  speaker.appendDelta('Hello.');
  await speaker.drain();
  expect(emit.mock.calls).toEqual([
    ['voice:tts:audio', { sentence: 'Hello.', wav: Buffer.from('one'), latencyMs: 20 }],
    ['voice:tts:audio', { sentence: '', wav: Buffer.from('two'), latencyMs: 40 }],
  ]);
});
