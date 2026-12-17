import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MIND_OUTPUT_EXHAUSTED, MIND_RESPONSE_INVALID } from '../../lib/persistent/persistentMindPublic.js';

const mock = vi.hoisted(() => ({
  replies: [],
  runPrompt: vi.fn(),
  executeTool: vi.fn(),
  isTaskTool: vi.fn(() => false),
  createMemory: vi.fn(),
  executeTasks: vi.fn(),
  prompts: [],
}));

vi.mock('../promptRunner.js', () => ({
  runPromptThroughProvider: (...args) => mock.runPrompt(...args),
  assertVisionRunUsedImages: vi.fn(),
}));
vi.mock('../runner.js', () => ({ stopRun: vi.fn(async () => {}) }));
vi.mock('../cos/cosState.js', () => ({ loadState: vi.fn(async () => ({ config: {} })) }));
vi.mock('../cos/cosToolRegistry.js', () => ({
  executeCosToolCall: (...args) => mock.executeTool(...args),
  readPersistentMindRecipeCatalog: vi.fn(async () => ({ recipes: [] })),
  isCosTaskToolName: (...args) => mock.isTaskTool(...args),
}));
vi.mock('./persistentMindPromptBuilder.js', async (importOriginal) => ({
  ...(await importOriginal()),
  fitRoundPromptToBudget: vi.fn(async (args) => {
    mock.prompts.push({ continuation: args.continuation, terminalTaskSummary: args.terminalTaskSummary });
    return `prompt-${mock.prompts.length}`;
  }),
}));
vi.mock('./persistentMindContext.js', () => ({
  applyPersistentMindContinuationNote: vi.fn(),
  createPersistentMindMemoryFromCandidate: (...args) => mock.createMemory(...args),
}));
vi.mock('./persistentMindTaskCapability.js', () => ({
  executePersistentMindTaskRequests: (...args) => mock.executeTasks(...args),
}));
vi.mock('./persistentMindCallCapability.js', () => ({ executePersistentMindCallRequest: vi.fn() }));

const { executeTurnToolLoop, invokeBoundaryPrompt } = await import('./persistentMindToolLoop.js');

const reply = (body) => ({ text: typeof body === 'string' ? body : JSON.stringify(body) });
const toolCall = (name, args = {}) => ({ name, arguments: args });
const taskRequest = (n) => ({
  description: `task ${n}`, prompt: `do ${n}`, appId: 'example-app', providerId: 'example-cloud', model: '', planOnly: true,
});

const run = (overrides = {}) => executeTurnToolLoop({
  turnId: 'turn-1',
  wake: { kind: 'message', message: { id: 'm1' } },
  taskAccess: {},
  turnPromptSections: {},
  toolCapabilityPrompt: '',
  recipeCatalog: {},
  screenshots: [],
  promptBudget: {},
  providerOptions: { provider: { id: 'example-cloud', type: 'api' }, model: 'example-model', signal: new AbortController().signal },
  recordCapabilityEvent: vi.fn(async () => {}),
  recordWorkingNote: vi.fn(async () => {}),
  ...overrides,
});

beforeEach(() => {
  mock.replies = [];
  mock.prompts = [];
  mock.runPrompt.mockReset().mockImplementation(async () => {
    if (mock.replies.length === 0) throw new Error('unexpected extra provider call');
    return mock.replies.shift();
  });
  mock.executeTool.mockReset().mockResolvedValue({ state: 'completed', result: { ok: true } });
  mock.isTaskTool.mockReset().mockReturnValue(false);
  mock.createMemory.mockReset().mockImplementation(async ({ candidateId }) => ({ memory: { id: `mem-${candidateId}` }, duplicate: false }));
  mock.executeTasks.mockReset().mockImplementation(async ({ taskRequests }) => taskRequests.map((_, i) => ({ success: true, task: { id: `task-${i}` } })));
});

describe('executeTurnToolLoop', () => {
  it('finishes a tool-free turn in a single provider call', async () => {
    mock.replies.push(reply({ message: 'hello' }));
    const out = await run();
    expect(mock.runPrompt).toHaveBeenCalledTimes(1);
    expect(out.parsed.message).toBe('hello');
    expect(out.completedToolResults).toEqual([]);
    expect(out.toolBudget.used).toBe(0);
    expect(out.continuationNote).toBeUndefined();
  });

  it('runs a tool round, feeds the receipt to the next round and returns the terminal answer', async () => {
    mock.replies.push(
      reply({ thinkingSummary: 'checking', toolCalls: [toolCall('mind.review-memory', { id: 'a' })] }),
      reply({ message: 'done' }),
    );
    const recordWorkingNote = vi.fn(async () => {});
    const out = await run({ recordWorkingNote });
    expect(mock.runPrompt).toHaveBeenCalledTimes(2);
    expect(mock.executeTool).toHaveBeenCalledTimes(1);
    expect(mock.executeTool.mock.calls[0][0]).toMatchObject({ authority: { scope: 'mind' }, context: { turnId: 'turn-1', providerId: 'example-cloud' } });
    expect(recordWorkingNote).toHaveBeenCalledWith(0, 'checking');
    expect(out.parsed.message).toBe('done');
    expect(out.toolBudget.used).toBe(1);
    expect(out.completedToolResults).toEqual([expect.objectContaining({ name: 'mind.review-memory', state: 'completed' })]);
    expect(mock.prompts[1].continuation).toBeTruthy();
  });

  it('stops after two consecutive rounds without progress and clears the unfinished action plan', async () => {
    mock.executeTool.mockResolvedValue({ state: 'completed', result: { status: 'skipped' } });
    mock.replies.push(
      reply({ message: 'draft', toolCalls: [toolCall('a.b', { n: 1 })], selfWake: { reason: 'later', delayMinutes: 5 } }),
      reply({ message: 'draft', toolCalls: [toolCall('a.b', { n: 2 })], selfWake: { reason: 'later', delayMinutes: 5 } }),
      reply({ message: 'must never be requested' }),
    );
    const out = await run();
    expect(mock.runPrompt).toHaveBeenCalledTimes(2);
    expect(out.parsed).toMatchObject({ message: '', toolCalls: [], taskRequests: [], selfWake: null, callRequest: null });
    expect([...out.actionNotices].join(' ')).toContain('stopped repeating tool actions after two rounds without progress');
  });

  it('counts a repeated identical action as no progress and answers it from the first receipt without re-executing', async () => {
    mock.replies.push(
      reply({ toolCalls: [toolCall('a.b', { n: 1 })] }),
      reply({ toolCalls: [toolCall('a.b', { n: 1 })] }),
      reply({ toolCalls: [toolCall('a.b', { n: 1 })] }),
    );
    const out = await run();
    expect(mock.executeTool).toHaveBeenCalledTimes(1);
    expect(mock.runPrompt).toHaveBeenCalledTimes(3);
    expect(out.completedToolResults.filter((r) => r.alreadyAttempted)).toHaveLength(2);
    expect(out.parsed.toolCalls).toEqual([]);
  });

  it('resets the stall counter when a round makes progress', async () => {
    mock.executeTool
      .mockResolvedValueOnce({ state: 'completed', result: { status: 'skipped' } })
      .mockResolvedValueOnce({ state: 'completed', result: { ok: true } })
      .mockResolvedValueOnce({ state: 'completed', result: { status: 'skipped' } });
    mock.replies.push(
      reply({ toolCalls: [toolCall('a.b', { n: 1 })] }),
      reply({ toolCalls: [toolCall('a.b', { n: 2 })] }),
      reply({ toolCalls: [toolCall('a.b', { n: 3 })] }),
      reply({ message: 'finished' }),
    );
    const out = await run();
    expect(mock.runPrompt).toHaveBeenCalledTimes(4);
    expect(out.parsed.message).toBe('finished');
  });

  it('records a thrown tool as a failed receipt and keeps the turn going', async () => {
    mock.executeTool.mockRejectedValue(new Error('tool exploded'));
    const recordCapabilityEvent = vi.fn(async () => {});
    mock.replies.push(reply({ toolCalls: [toolCall('a.b')] }), reply({ message: 'recovered' }));
    const out = await run({ recordCapabilityEvent });
    expect(out.parsed.message).toBe('recovered');
    expect(out.completedToolResults[0]).toMatchObject({ state: 'failed', error: 'tool exploded' });
    const resultEvent = recordCapabilityEvent.mock.calls.map(([e]) => e).find((e) => e.kind === 'result');
    expect(resultEvent.data).toMatchObject({ success: false, tool: 'a.b' });
  });

  it('passes a denied tool back to the mind as a non-completed receipt and continues', async () => {
    mock.executeTool.mockResolvedValue({ state: 'denied', error: 'not granted' });
    mock.replies.push(reply({ toolCalls: [toolCall('a.b')] }), reply({ message: 'adjusted' }));
    const out = await run();
    expect(out.completedToolResults[0]).toMatchObject({ state: 'denied', error: 'not granted' });
    expect(out.parsed.message).toBe('adjusted');
  });

  it('fails a task-creating tool call once the per-turn task budget is spent, without executing it', async () => {
    mock.isTaskTool.mockReturnValue(true);
    const calls = Array.from({ length: 6 }, (_, i) => toolCall('cos.create-task', { n: i }));
    mock.replies.push(reply({ toolCalls: calls }), reply({ message: 'ok' }));
    const out = await run();
    expect(mock.executeTool).toHaveBeenCalledTimes(5);
    expect(out.completedToolResults[5]).toMatchObject({ state: 'failed' });
    expect(out.completedToolResults[5].error).toContain('task request limit');
  });

  it('defers task requests made in an intermediate round with an explicit notice', async () => {
    mock.replies.push(
      reply({ toolCalls: [toolCall('a.b')], taskRequests: [taskRequest(1)] }),
      reply({ message: 'ok' }),
    );
    const out = await run();
    expect(mock.executeTasks.mock.calls.flatMap(([arg]) => arg.taskRequests)).toEqual([]);
    expect([...out.actionNotices].join(' ')).toContain('deferred');
  });

  it('queues terminal task requests, then lets a follow-up round revise prose only', async () => {
    mock.replies.push(
      reply({ message: 'queued it', taskRequests: [taskRequest(1)] }),
      reply({ message: 'revised', thinkingSummary: 'recap', taskRequests: [taskRequest(2)] }),
    );
    const out = await run();
    expect(mock.runPrompt).toHaveBeenCalledTimes(2);
    expect(mock.executeTasks).toHaveBeenCalledTimes(1);
    expect(out.parsed).toMatchObject({ message: 'revised', thinkingSummary: 'recap' });
    expect(out.parsed.taskRequests).toEqual([expect.objectContaining({ description: 'task 1' })]);
    expect(mock.prompts[1].terminalTaskSummary).toContain('Queued CoS task task-0');
    expect([...out.actionNotices].join(' ')).toContain('Queued CoS task task-0');
  });

  it('keeps the latest spoken continuation note and ignores an absent one', async () => {
    mock.replies.push(
      reply({ continuationNote: 'first', toolCalls: [toolCall('a.b')] }),
      reply({ message: 'x' }),
    );
    expect((await run()).continuationNote).toBe('first');
    mock.replies.push(
      reply({ continuationNote: 'first', toolCalls: [toolCall('a.b', { n: 2 })] }),
      reply({ continuationNote: '' }),
    );
    expect((await run()).continuationNote).toBe('');
  });

  it('refuses a cleanup tool call when a memory candidate could not be saved', async () => {
    mock.createMemory.mockRejectedValue(new Error('disk full'));
    mock.replies.push(reply({ memoryCandidates: [{ content: 'remember' }], toolCalls: [toolCall('mind.cleanup')] }));
    await expect(run()).rejects.toThrow('Mind cleanup was not run because a memory candidate could not be saved.');
    expect(mock.executeTool).not.toHaveBeenCalled();
  });

  it('propagates an unparseable provider response as a turn failure', async () => {
    mock.replies.push(reply('this is not json'));
    await expect(run()).rejects.toThrow();
  });

  it('refuses to start a round after the turn was aborted', async () => {
    const controller = new AbortController();
    controller.abort('paused by operator');
    await expect(run({ providerOptions: { provider: { id: 'p', type: 'api' }, model: 'm', signal: controller.signal } }))
      .rejects.toThrow('paused by operator');
    expect(mock.runPrompt).not.toHaveBeenCalled();
  });

  it('stops executing a tool batch when the turn is aborted mid-round', async () => {
    const controller = new AbortController();
    mock.executeTool.mockImplementation(async () => { controller.abort('stopped'); return { state: 'completed', result: { ok: true } }; });
    mock.replies.push(reply({ toolCalls: [toolCall('a.b', { n: 1 }), toolCall('a.b', { n: 2 })] }));
    await expect(run({ providerOptions: { provider: { id: 'p', type: 'api' }, model: 'm', signal: controller.signal } }))
      .rejects.toThrow('stopped');
    expect(mock.executeTool).toHaveBeenCalledTimes(1);
  });
});

describe('invokeBoundaryPrompt', () => {
  const options = { provider: { id: 'example-cloud', type: 'api' }, model: 'example-model' };

  it('runs through the supplied call boundary with the prompt size in the descriptor', async () => {
    mock.runPrompt.mockResolvedValue(reply({ message: 'ok' }));
    const callBoundary = vi.fn((descriptor, runCall) => runCall({ reportRunId: () => {} }));
    await invokeBoundaryPrompt({ purpose: 'turn', round: 0 }, 'héllo', { ...options, callBoundary });
    expect(callBoundary.mock.calls[0][0]).toMatchObject({ purpose: 'turn', round: 0, promptChars: 5, promptBytes: 6 });
  });

  it('refuses a provider that cannot run tool-free before any provider call', async () => {
    await expect(invokeBoundaryPrompt({ purpose: 'turn' }, 'p', { provider: { id: 'wild-cli', type: 'cli', command: 'wild' }, model: 'm' }))
      .rejects.toThrow(/cannot use provider "wild-cli"/);
    expect(mock.runPrompt).not.toHaveBeenCalled();
  });

  it('rejects an empty response, a CLI transcript and a reasoning-only fallback', async () => {
    for (const result of [{ text: '   ' }, { text: 'OpenAI Codex v1.0\nstuff' }, { text: 'x', usedReasoningAsFallback: true }]) {
      mock.runPrompt.mockResolvedValueOnce(result);
      await expect(invokeBoundaryPrompt({ purpose: 'turn' }, 'p', options)).rejects.toThrow(/Persistent Mind received/);
    }
  });

  it('maps a schema failure to a public invalid-format error, or to output-exhausted when truncated', async () => {
    mock.runPrompt.mockRejectedValueOnce(Object.assign(new Error('raw detail'), { schemaFailure: true }));
    await expect(invokeBoundaryPrompt({ purpose: 'turn' }, 'p', options)).rejects.toThrow(MIND_RESPONSE_INVALID);
    mock.runPrompt.mockRejectedValueOnce(Object.assign(new Error('raw detail'), { schemaFailure: true, finishReason: 'length' }));
    await expect(invokeBoundaryPrompt({ purpose: 'turn' }, 'p', options)).rejects.toThrow(MIND_OUTPUT_EXHAUSTED);
  });

  it('passes other provider errors through unchanged', async () => {
    const boom = new Error('network down');
    mock.runPrompt.mockRejectedValueOnce(boom);
    await expect(invokeBoundaryPrompt({ purpose: 'turn' }, 'p', options)).rejects.toBe(boom);
  });

  it('runs the provider tool-free, with fallback disabled and no timeout', async () => {
    mock.runPrompt.mockResolvedValue(reply({ message: 'ok' }));
    await invokeBoundaryPrompt({ purpose: 'turn' }, 'p', options);
    expect(mock.runPrompt.mock.calls[0][0]).toMatchObject({
      source: 'cos-persistent-mind', toolFree: true, allowFallback: false, timeout: 0, absoluteTimeoutMs: 0,
    });
  });
});
