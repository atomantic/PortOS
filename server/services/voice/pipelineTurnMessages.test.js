import { describe, it, expect, vi } from 'vitest';

// runTurn-level pin for the system-context assembly: the memory block is
// injected only for retrieval-shaped turns that actually find memories, and
// an empty lookup leaves the message list untouched. Per-turn blocks go after
// the history so the prompt prefix stays cacheable across turns.

const voiceTools = { enabled: false };
let voiceModel = 'test-model';
vi.mock('./config.js', () => ({
  getVoiceConfig: vi.fn(async () => ({
    enabled: true,
    llm: { model: voiceModel, usePersonality: false, systemPrompt: 'sys', tools: voiceTools },
  })),
}));
vi.mock('../userTimezone.js', async (original) => ({ ...await original(), getUserTimezone: vi.fn(async () => 'America/Los_Angeles') }));
vi.mock('./stt.js', () => ({ transcribe: vi.fn() }));
vi.mock('./tts.js', () => ({
  synthesize: vi.fn(async () => ({ wav: Buffer.alloc(8), latencyMs: 1 })),
}));
const streamChatMock = vi.fn();
const resolveLlmEndpointMock = vi.fn(async () => ({ apiBase: 'http://127.0.0.1:11434/v1' }));
const markWarmingMock = vi.fn();
vi.mock('./llm.js', () => ({
  streamChat: (...args) => streamChatMock(...args),
  resolveLlmEndpoint: (...args) => resolveLlmEndpointMock(...args),
  markVoiceLlmWarming: (...args) => markWarmingMock(...args),
}));
vi.mock('./echo.js', () => ({ isEchoOfRecentTts: () => false, rememberTtsSentence: () => {} }));
vi.mock('../brain/brainJournal.js', () => ({ appendJournal: vi.fn(), getToday: vi.fn(async () => '2026-05-12') }));
const getRelevantMemories = vi.fn(async () => []);
vi.mock('../memory/memoryRetriever.js', () => ({ getRelevantMemories: (...a) => getRelevantMemories(...a) }));

const { runTurn, warmPromptPrefix } = await import('./pipeline.js');

const sentRequest = async (text, {
  systemContext, history = [{ role: 'assistant', content: 'earlier' }], state = {}, hasHostControl,
} = {}) => {
  streamChatMock.mockReset();
  streamChatMock.mockResolvedValueOnce({ text: 'ok', toolCalls: [], model: 'test-model', ttfbMs: 1, totalMs: 2 });
  await runTurn({ text, history, emit: () => {}, state, systemContext, hasHostControl });
  const [messages, opts] = streamChatMock.mock.calls[0];
  return { messages, tools: opts.tools };
};
const sentMessages = async (text, options) => (await sentRequest(text, options)).messages;

describe('runTurn — turn message assembly', () => {
  it.each([
    ['What day is it?', "It's Monday."],
    ['Can you tell me what the date is today?', 'Today is Monday, November 30, 2026.'],
    ["What’s the time right now?", "It's 11:59 PM."],
  ])('answers %s from the configured timezone without calling an LLM', async (text, expected) => {
    voiceTools.enabled = false;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T07:59:00Z'));
    streamChatMock.mockClear();
    const emit = vi.fn();
    try {
      await expect(runTurn({ text, emit, turnId: 'turn-1' })).resolves.toEqual({ transcript: text, reply: expected });
      expect(emit).toHaveBeenCalledWith('voice:llm:done', { text: expected, turnId: 'turn-1' });
      expect(streamChatMock).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['absent authority', undefined],
    ['refused authority', async () => false],
  ])('skips retrieval for a recall turn with %s', async (_kind, hasHostControl) => {
    getRelevantMemories.mockClear();
    const messages = await sentMessages('What did I say about coffee last week?', { hasHostControl });
    expect(messages.map((m) => m.role)).toEqual(['system', 'assistant', 'user']);
    expect(getRelevantMemories).not.toHaveBeenCalled();
  });

  it('adds no memory block when an authorized lookup finds nothing', async () => {
    getRelevantMemories.mockResolvedValueOnce([]);
    const messages = await sentMessages('What did I say about the budget last week?', { hasHostControl: async () => true });
    expect(messages.map((m) => m.role)).toEqual(['system', 'assistant', 'user']);
  });

  it('injects found memories after the history, keeping the persona and caller context first', async () => {
    getRelevantMemories.mockResolvedValueOnce([{ content: 'Prefers dark roast', type: 'fact' }]);
    const messages = await sentMessages('What did I say about coffee last week?', {
      systemContext: ' extra context ',
      hasHostControl: async () => true,
    });
    expect(messages.map((m) => m.role)).toEqual(['system', 'system', 'assistant', 'system', 'user']);
    expect(messages[1].content).toBe('extra context');
    expect(messages[3].content).toContain('Prefers dark roast');
  });

  it('skips the memory lookup entirely for non-retrieval turns', async () => {
    getRelevantMemories.mockClear();
    await sentMessages('turn on the lights', { hasHostControl: async () => true });
    expect(getRelevantMemories).not.toHaveBeenCalled();
  });

  describe('with tools enabled', () => {
    const ui = { title: 'Tasks', path: '/tasks', elements: [{ kind: 'button', label: 'New task' }] };
    const prefix = ({ messages, tools }, historyLength) => JSON.stringify({ tools, messages: messages.slice(0, 1 + historyLength) });

    it('keeps tools and the history prefix identical across turns with different intents', async () => {
      voiceTools.enabled = true;
      voiceTools.trimByIntent = false;
      const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
      const a = await sentRequest('how does a sundial work', { history, state: { ui } });
      const b = await sentRequest('click the new task button', { history, state: { ui } });
      expect(a.tools.length).toBeGreaterThan(20);
      expect(prefix(b, history.length)).toBe(prefix(a, history.length));
      // The UI snapshot rides after the history, right before the new message.
      expect(b.messages.map((m) => m.role)).toEqual(['system', 'user', 'assistant', 'system', 'user']);
      expect(b.messages[3].content).toContain('Current UI state');
    });

    it('keeps capture tools on form-fill turns and steers with a hint after the history', async () => {
      voiceTools.enabled = true;
      voiceTools.trimByIntent = false;
      const { messages, tools } = await sentRequest('fill the description with remember to buy milk');
      expect(tools.map((t) => t.function.name)).toContain('brain_capture');
      expect(messages.at(-2).content).toContain('call ui_fill');
      expect(messages.at(-1)).toEqual({ role: 'user', content: 'fill the description with remember to buy milk' });
    });

    it('trims tools per utterance when trimByIntent is on', async () => {
      voiceTools.enabled = true;
      voiceTools.trimByIntent = true;
      const { messages, tools } = await sentRequest('fill the description with remember to buy milk');
      const names = tools.map((t) => t.function.name);
      expect(names).toContain('ui_fill');
      expect(names).not.toContain('brain_capture');
      expect(messages.some((m) => m.content?.includes?.('call ui_fill with the field label'))).toBe(false);
      voiceTools.enabled = false;
      voiceTools.trimByIntent = false;
    });
  });

  describe('warmPromptPrefix', () => {
    it('prefills exactly the persona and the full tool list a turn will start with, then dedupes', async () => {
      voiceTools.enabled = true;
      voiceTools.trimByIntent = false;
      streamChatMock.mockReset();
      streamChatMock.mockResolvedValue({ text: '', toolCalls: [] });
      const first = await warmPromptPrefix({ reason: 'test' });
      expect(first.warmed).toBe(true);
      const [warmMessages, warmOpts] = streamChatMock.mock.calls[0];
      expect(warmOpts.maxTokens).toBe(1);

      const turn = await sentRequest('how does a sundial work', { history: [] });
      expect(turn.messages[0]).toEqual(warmMessages[0]);
      expect(warmMessages).toHaveLength(1);
      expect(JSON.stringify(warmOpts.tools)).toBe(JSON.stringify(turn.tools));

      streamChatMock.mockReset();
      streamChatMock.mockResolvedValue({ text: '', toolCalls: [] });
      expect(await warmPromptPrefix({ reason: 'test' })).toMatchObject({ warmed: false, reason: 'recent' });
      expect(streamChatMock).not.toHaveBeenCalled();
      voiceTools.enabled = false;
    });

    it('shows a cold model as loading for the length of the warm-up, even when it fails', async () => {
      const release = vi.fn();
      markWarmingMock.mockReset();
      markWarmingMock.mockReturnValue(release);
      streamChatMock.mockReset();
      streamChatMock.mockImplementation(async (_messages, opts) => {
        opts.onModelLoading({ model: 'model-a' });
        expect(release).not.toHaveBeenCalled();
        throw new Error('model server offline');
      });
      await expect(warmPromptPrefix({ reason: 'cold-test' })).rejects.toThrow('model server offline');
      expect(markWarmingMock).toHaveBeenCalledTimes(1);
      expect(markWarmingMock.mock.calls[0][1]).toBe('model-a');
      expect(release).toHaveBeenCalledTimes(1);

      streamChatMock.mockResolvedValueOnce({ text: '', toolCalls: [] });
      expect(await warmPromptPrefix({ reason: 'retry' })).toMatchObject({ warmed: true });
      expect(streamChatMock).toHaveBeenCalledTimes(2);
    });

    it.each(['success', 'failure'])('keeps the newer model in flight after stale %s', async (outcome) => {
      const olderStarted = Promise.withResolvers();
      const newerStarted = Promise.withResolvers();
      const older = Promise.withResolvers();
      const newer = Promise.withResolvers();
      streamChatMock.mockReset();
      streamChatMock
        .mockImplementationOnce((_messages, { model }) => {
          olderStarted.resolve(model);
          return older.promise;
        })
        .mockImplementationOnce((_messages, { model }) => {
          newerStarted.resolve(model);
          return newer.promise;
        });

      try {
        voiceModel = `older-${outcome}`;
        const olderWarm = warmPromptPrefix();
        expect(await olderStarted.promise).toBe(voiceModel);
        voiceModel = `newer-${outcome}`;
        const newerWarm = warmPromptPrefix();
        expect(await newerStarted.promise).toBe(voiceModel);

        if (outcome === 'failure') {
          older.reject(new Error('older model offline'));
          await expect(olderWarm).rejects.toThrow('older model offline');
        } else {
          older.resolve();
          await expect(olderWarm).resolves.toMatchObject({ warmed: true });
        }

        expect(await warmPromptPrefix()).toMatchObject({ warmed: false, reason: 'recent' });
        expect(streamChatMock).toHaveBeenCalledTimes(2);
        newer.resolve();
        await expect(newerWarm).resolves.toMatchObject({ warmed: true });
        expect(await warmPromptPrefix()).toMatchObject({ warmed: false, reason: 'recent' });
      } finally {
        newer.resolve();
        voiceModel = 'test-model';
      }
    });

    it('still loads the model when tool lists are chosen per turn', async () => {
      voiceTools.enabled = true;
      voiceTools.trimByIntent = true;
      streamChatMock.mockReset();
      streamChatMock.mockResolvedValue({ text: '', toolCalls: [] });
      // Step past the dedupe window of the earlier warm-up of the same prompt.
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
      expect(await warmPromptPrefix({ reason: 'per-turn-test' })).toMatchObject({ warmed: true });
      now.mockRestore();
      expect(streamChatMock.mock.calls[0][1].tools).toBeUndefined();
      voiceTools.enabled = false;
      voiceTools.trimByIntent = false;
    });

    it('skips hosted providers so a warm-up is never billed', async () => {
      resolveLlmEndpointMock.mockResolvedValueOnce({ apiBase: 'https://api.example.com/v1' });
      streamChatMock.mockReset();
      expect(await warmPromptPrefix({ reason: 'test' })).toMatchObject({ warmed: false, reason: 'not-local' });
      expect(streamChatMock).not.toHaveBeenCalled();
    });
  });
});
