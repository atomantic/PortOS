import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getVoiceConfig: vi.fn(),
  streamChat: vi.fn(),
  dispatchTool: vi.fn(),
  transcribe: vi.fn(),
  synthesize: vi.fn(),
}));

vi.mock('./config.js', () => ({ getVoiceConfig: mocks.getVoiceConfig }));
vi.mock('../settings.js', async (importOriginal) => ({ ...(await importOriginal()), getSettings: async () => ({}) }));
vi.mock('./llm.js', () => ({ streamChat: mocks.streamChat }));
vi.mock('./stt.js', () => ({ transcribe: mocks.transcribe }));
vi.mock('./tts.js', () => ({ synthesize: mocks.synthesize }));
vi.mock('./echo.js', () => ({ isEchoOfRecentTts: () => false, rememberTtsSentence: vi.fn() }));
vi.mock('./tools.js', () => ({
  isOutsideTextTool: () => false,
  dispatchTool: mocks.dispatchTool,
  getTurnToolSpecs: () => ({ specs: [], activeGroups: new Set(['ui']) }),
  resolveTurnIntent: () => ({ activeGroups: new Set(), formFill: false }),
  getAllToolNames: () => [],
  UI_KINDS: ['tab', 'button', 'link', 'input', 'textarea', 'select', 'checkbox', 'radio'],
}));

const { runSocketTurn } = await import('../../sockets/voice/runSocketTurn.js');
const { UNANSWERED_SPEECH_TTL_MS } = await import('./pipeline.js');

const completion = (text, toolCalls = []) => ({
  text, toolCalls, model: 'test-model', ttfbMs: 1, totalMs: 2, finishReason: 'stop',
});
const toolCall = (name, args) => ({ type: 'function', function: { name, arguments: args } });

// What the model was asked: the last user message of each streamChat call.
const askedTexts = () => mocks.streamChat.mock.calls.map(([messages]) => messages.findLast((m) => m.role === 'user').content);

// The socket handlers' shape: one state per socket, each turn superseding the last.
const createConversation = () => {
  const state = { history: [], ctrl: null, dictation: { enabled: false, date: null }, unansweredSpeech: null };
  const turn = (args) => runSocketTurn({
    owner: state,
    history: state.history,
    pushHistory: (role, content) => { if (content) state.history.push({ role, content }); },
    mapEmit: () => {},
    runTurnArgs: { mimeType: 'audio/wav', state, ...args },
  });
  return { state, turn };
};

// The model holds this turn open until the next one supersedes it.
const stallUntilAborted = (onDelta) => async (_messages, { signal }) => {
  onDelta?.();
  await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
  return completion('');
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.getVoiceConfig.mockResolvedValue({
    llm: { model: 'test-model', systemPrompt: 'sys', usePersonality: false, tools: { enabled: true, maxIterations: 3 } },
  });
  mocks.synthesize.mockResolvedValue({ wav: Buffer.alloc(8), latencyMs: 7 });
  mocks.streamChat.mockResolvedValue(completion('Done.'));
});

afterEach(() => vi.useRealTimers());

describe('spoken words a superseded turn never answered', () => {
  it('reach the model in front of the next spoken turn when a pause split one thought', async () => {
    const { state, turn } = createConversation();
    mocks.transcribe
      .mockResolvedValueOnce({ text: 'Open the tasks page', latencyMs: 1 })
      .mockResolvedValueOnce({ text: 'and sort it by priority', latencyMs: 1 });
    mocks.streamChat.mockImplementationOnce(stallUntilAborted());

    const first = turn({ audio: Buffer.alloc(8) });
    await vi.waitFor(() => expect(mocks.streamChat).toHaveBeenCalledTimes(1));
    await turn({ audio: Buffer.alloc(8) });

    expect(await first).toBeNull();
    expect(askedTexts()[1]).toBe('Open the tasks page and sort it by priority');
    expect(state.history.at(-2)).toEqual({ role: 'user', content: 'Open the tasks page and sort it by priority' });
    expect(state.unansweredSpeech).toBeNull();
  });

  it('are answered by a turn that heard nothing instead of being dropped by a noise blip', async () => {
    const { turn } = createConversation();
    mocks.transcribe
      .mockResolvedValueOnce({ text: 'What is on my list today?', latencyMs: 1 })
      .mockResolvedValueOnce({ text: '[BLANK_AUDIO]', latencyMs: 1 });
    mocks.streamChat.mockImplementationOnce(stallUntilAborted());

    turn({ audio: Buffer.alloc(8) });
    await vi.waitFor(() => expect(mocks.streamChat).toHaveBeenCalledTimes(1));
    await turn({ audio: Buffer.alloc(8) });

    expect(askedTexts()).toEqual(['What is on my list today?', 'What is on my list today?']);
  });

  it('are not carried once the superseded turn acted on them', async () => {
    const { turn } = createConversation();
    mocks.transcribe
      .mockResolvedValueOnce({ text: 'Open the tasks page', latencyMs: 1 })
      .mockResolvedValueOnce({ text: 'and sort it by priority', latencyMs: 1 });
    mocks.dispatchTool.mockResolvedValue({ ok: true });
    mocks.streamChat
      .mockResolvedValueOnce(completion('', [toolCall('ui_navigate', '{"path":"/tasks"}')]))
      .mockImplementationOnce(stallUntilAborted());

    turn({ audio: Buffer.alloc(8) });
    await vi.waitFor(() => expect(mocks.streamChat).toHaveBeenCalledTimes(2));
    await turn({ audio: Buffer.alloc(8) });

    expect(askedTexts().at(-1)).toBe('and sort it by priority');
  });

  it('are not carried past a finished turn, typed text, or the time limit', async () => {
    const { state, turn } = createConversation();
    mocks.transcribe.mockResolvedValue({ text: 'Thanks', latencyMs: 1 });

    await turn({ audio: Buffer.alloc(8) });
    expect(state.unansweredSpeech).toBeNull();

    state.unansweredSpeech = { text: 'Open the tasks page', at: Date.now() };
    await turn({ text: 'typed question' });
    expect(askedTexts().at(-1)).toBe('typed question');

    state.unansweredSpeech = { text: 'Open the tasks page', at: Date.now() - UNANSWERED_SPEECH_TTL_MS - 1 };
    await turn({ audio: Buffer.alloc(8) });
    expect(askedTexts().at(-1)).toBe('Thanks');
  });
});
