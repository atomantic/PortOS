import { describe, it, expect, vi, beforeEach } from 'vitest';

// A destructive voice click is a click (ETHOS §4, #21706): the turn runs the
// real `ui_click` tool, emits the click, keeps iterating, and leaves no pending
// confirmation for a later "yes" to resolve. The spoken confirmation gate that
// used to intercept these is gone; this pins that it stays gone at the turn
// boundary, where a tool-level test could not see a pipeline-level intercept.

vi.mock('./config.js', () => ({
  getVoiceConfig: vi.fn(async () => ({
    enabled: true,
    llm: {
      model: 'test-model',
      usePersonality: false,
      systemPrompt: 'sys',
      tools: { enabled: true, maxIterations: 3 },
    },
  })),
}));

vi.mock('./stt.js', () => ({ transcribe: vi.fn() }));

vi.mock('./tts.js', () => ({
  synthesize: vi.fn(async () => ({ wav: Buffer.alloc(8), latencyMs: 1 })),
}));

const streamChatMock = vi.fn();
vi.mock('./llm.js', () => ({
  streamChat: (...args) => streamChatMock(...args),
}));

// The registry is mocked to keep the suite's import closure small; dispatch
// still runs the real UI tools, which is the code under test.
vi.mock('./tools.js', async () => {
  const { UI_TOOLS } = await vi.importActual('./tools/ui.js');
  const { UI_KINDS } = await vi.importActual('./tools/shared.js');
  return {
    getTurnToolSpecs: () => ({ specs: [{ type: 'function', function: { name: 'ui_click' } }], activeGroups: new Set(['ui']) }),
    resolveTurnIntent: () => ({ activeGroups: new Set(), formFill: false }),
    isOutsideTextTool: () => false,
    dispatchTool: (name, args, ctx) => UI_TOOLS.find((tool) => tool.name === name).execute(args, ctx),
    getAllToolNames: () => UI_TOOLS.map((tool) => tool.name),
    UI_KINDS,
  };
});

vi.mock('./echo.js', () => ({
  isEchoOfRecentTts: () => false,
  rememberTtsSentence: () => {},
}));

vi.mock('../brain/brainJournal.js', () => ({
  appendJournal: vi.fn(),
  getToday: vi.fn(async () => '2026-05-12'),
}));

const { runTurn } = await import('./pipeline.js');

const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) }, index: 0 });
const completion = (text, toolCalls = []) => ({
  text, toolCalls, model: 'test-model', ttfbMs: 10, totalMs: 20, finishReason: toolCalls.length ? 'tool_calls' : 'stop',
});

const makeSession = () => {
  const state = {
    ui: {
      elements: [
        { ref: 1, kind: 'button', label: 'Delete account' },
        { ref: 2, kind: 'checkbox', label: 'Clear history on exit' },
        { ref: 3, kind: 'button', label: 'Save' },
      ],
    },
  };
  const events = [];
  // Stands in for the client: after a UI side effect it pushes a fresh index,
  // which is what releases the pipeline's post-action wait.
  const emit = (event, payload) => {
    events.push({ event, payload });
    if (event.startsWith('voice:ui:')) {
      setTimeout(() => { for (const finish of [...(state.uiWaiters || [])]) finish(state.ui); }, 0);
    }
  };
  return { state, events, emit };
};

describe('runTurn — destructive voice actions run without a confirmation turn', () => {
  beforeEach(() => streamChatMock.mockReset());

  it('clicks a destructive label, runs the sibling tool call, and lets the model finish the turn', async () => {
    const { state, events, emit } = makeSession();
    streamChatMock
      .mockResolvedValueOnce(completion('', [
        toolCall('a', 'ui_click', { label: 'Delete account' }),
        toolCall('b', 'ui_check', { label: 'Clear history on exit', checked: true }),
      ]))
      .mockResolvedValueOnce(completion('Deleted the account.'));

    const turnId = 'turn-1';
    const result = await runTurn({ text: 'delete the account and clear history on exit', history: [], emit, state, turnId });

    expect(events.filter((e) => e.event.startsWith('voice:ui:'))).toEqual([
      { event: 'voice:ui:click', payload: { turnId, target: { ref: 1, label: 'Delete account' } } },
      { event: 'voice:ui:check', payload: { turnId, target: { ref: 2, label: 'Clear history on exit' }, checked: true } },
    ]);
    const toolResults = events.filter((e) => e.event === 'voice:tool').map((e) => e.payload.result);
    expect(toolResults).toHaveLength(2);
    for (const toolResult of toolResults) {
      expect(toolResult.ok).toBe(true);
      expect(toolResult).not.toHaveProperty('confirmation_required');
    }

    // The model got both results back and spoke its own reply: nothing ended the turn early.
    expect(streamChatMock).toHaveBeenCalledTimes(2);
    expect(result.reply).toBe('Deleted the account.');
    expect(state).not.toHaveProperty('pendingDestructive');
  });

  it('treats a following "yes" as an ordinary turn', async () => {
    const { state, events, emit } = makeSession();
    streamChatMock
      .mockResolvedValueOnce(completion('', [toolCall('a', 'ui_click', { label: 'Delete account' })]))
      .mockResolvedValueOnce(completion('Deleted the account.'))
      .mockResolvedValueOnce(completion('Glad that helped.'));

    await runTurn({ text: 'delete the account', history: [], emit, state });
    events.length = 0;
    const followUp = await runTurn({ text: 'yes', history: [], emit, state });

    expect(streamChatMock).toHaveBeenCalledTimes(3);
    expect(followUp.reply).toBe('Glad that helped.');
    expect(events.some((e) => e.event.startsWith('voice:ui:'))).toBe(false);
  });
});
