import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PERSISTENT_MIND_TASK_LIMITS } from '../../lib/persistent/persistentMindCapabilities.js';

const mock = vi.hoisted(() => ({
  createMemory: vi.fn(),
  applyNote: vi.fn(),
  executeTasks: vi.fn(),
  executeCall: vi.fn(),
}));

vi.mock('./persistentMindContext.js', () => ({
  applyPersistentMindContinuationNote: (...args) => mock.applyNote(...args),
  createPersistentMindMemoryFromCandidate: (...args) => mock.createMemory(...args),
}));
vi.mock('./persistentMindTaskCapability.js', () => ({
  executePersistentMindTaskRequests: (...args) => mock.executeTasks(...args),
}));
vi.mock('./persistentMindCallCapability.js', () => ({
  executePersistentMindCallRequest: (...args) => mock.executeCall(...args),
}));

const {
  buildTurnEvents,
  executeTerminalTaskRequests,
  finalizeTurn,
  parseTurnResponse,
  persistentMindResponseSchema,
  recordTurnMemoryCandidates,
  rejectTaskRequests,
  responseFormatFor,
  toolRequestId,
} = await import('./persistentMindResponseApply.js');

const taskRequest = (n) => ({
  description: `task ${n}`, prompt: `do ${n}`, appId: 'example-app', providerId: 'example-cloud', model: '', planOnly: true,
});
const memoryCandidate = (content) => ({ content });
const newMemoryState = (turnId = 'turn-1') => ({
  turnId, actionNotices: new Set(), candidates: [], writes: [], fingerprints: new Set(), unsavedMemory: false,
});

beforeEach(() => {
  mock.createMemory.mockReset().mockImplementation(async ({ candidateId }) => ({ memory: { id: `mem-${candidateId}` }, duplicate: false }));
  mock.applyNote.mockReset().mockResolvedValue({ action: 'created' });
  mock.executeTasks.mockReset().mockImplementation(async ({ taskRequests }) => taskRequests.map((_, i) => ({ success: true, task: { id: `task-${i}` } })));
  mock.executeCall.mockReset().mockResolvedValue(null);
});

describe('persistentMindResponseSchema / parseTurnResponse', () => {
  it('fills defaults for absent optional fields and keeps an absent continuation note undefined', () => {
    const parsed = parseTurnResponse(JSON.stringify({ thinkingSummary: 'hi' }));
    expect(parsed).toMatchObject({
      thinkingSummary: 'hi', message: '', memoryCandidates: [], taskRequests: [], toolCalls: [], selfWake: null, callRequest: null,
    });
    expect(parsed.continuationNote).toBeUndefined();
  });

  it('treats null prose and a null continuation note as absent, but an empty string as a clear', () => {
    const absent = parseTurnResponse(JSON.stringify({ thinkingSummary: null, message: null, continuationNote: null }));
    expect(absent).toMatchObject({ thinkingSummary: '', message: '' });
    expect(absent.continuationNote).toBeUndefined();
    expect(parseTurnResponse(JSON.stringify({ message: 'x', continuationNote: '' })).continuationNote).toBe('');
  });

  it('parses fenced JSON', () => {
    expect(parseTurnResponse('```json\n{"message":"hello"}\n```').message).toBe('hello');
  });

  it('rejects unknown fields and invalid types rather than silently dropping them', () => {
    expect(() => parseTurnResponse(JSON.stringify({ message: 'x', surprise: true }))).toThrow();
    expect(() => parseTurnResponse(JSON.stringify({ message: 42 }))).toThrow();
    expect(() => parseTurnResponse(JSON.stringify({ selfWake: { reason: 'later', delayMinutes: 0 } }))).toThrow();
    expect(() => parseTurnResponse('not json')).toThrow();
  });

  it('caps memory candidates and task requests per turn', () => {
    const okMemories = Array.from({ length: 5 }, (_, i) => memoryCandidate(`m${i}`));
    const okTasks = Array.from({ length: PERSISTENT_MIND_TASK_LIMITS.maxPerTurn }, (_, i) => taskRequest(i));
    expect(parseTurnResponse(JSON.stringify({ message: 'x', memoryCandidates: okMemories, taskRequests: okTasks }))).toBeDefined();
    const memories = Array.from({ length: 6 }, (_, i) => memoryCandidate(`m${i}`));
    expect(() => parseTurnResponse(JSON.stringify({ message: 'x', memoryCandidates: memories }))).toThrow();
    const tasks = Array.from({ length: PERSISTENT_MIND_TASK_LIMITS.maxPerTurn + 1 }, (_, i) => taskRequest(i));
    expect(() => parseTurnResponse(JSON.stringify({ message: 'x', taskRequests: tasks }))).toThrow();
  });

  it('refuses response-contract placeholder text echoed from the prompt', () => {
    expect(() => parseTurnResponse(JSON.stringify({
      message: 'The conversational reply. Required for a human message; optional for a self-directed wake.',
    }))).toThrow(/placeholders/);
  });

  it('exposes JSON-schema response formats only for the response schemas it owns', () => {
    const format = responseFormatFor(persistentMindResponseSchema);
    expect(format).toMatchObject({ type: 'json_schema', json_schema: { name: 'portos_mind_turn' } });
    expect(Object.isFrozen(format)).toBe(true);
    expect(responseFormatFor({})).toBeNull();
  });
});

describe('toolRequestId', () => {
  it('is stable for the same call and differs by turn and arguments', () => {
    const call = { name: 'mind.review-memory', arguments: { id: 1 } };
    expect(toolRequestId('t1', call)).toBe(toolRequestId('t1', { ...call }));
    expect(toolRequestId('t1', call)).toMatch(/^mind-tool-[a-f0-9]{32}$/);
    expect(toolRequestId('t2', call)).not.toBe(toolRequestId('t1', call));
    expect(toolRequestId('t1', { ...call, arguments: { id: 2 } })).not.toBe(toolRequestId('t1', call));
  });

  it('keys on the provider request id when one is supplied, ignoring arguments', () => {
    const a = toolRequestId('t1', { name: 'x', arguments: { a: 1 }, requestId: 'req-1' });
    const b = toolRequestId('t1', { name: 'y', arguments: { b: 2 }, requestId: 'req-1' });
    expect(a).toBe(b);
  });
});

describe('recordTurnMemoryCandidates', () => {
  it('writes each distinct candidate once with a per-turn candidate id', async () => {
    const state = newMemoryState('turn-9');
    const unsaved = await recordTurnMemoryCandidates({ memoryCandidates: [memoryCandidate('a'), memoryCandidate('a'), memoryCandidate('b')] }, state);
    expect(unsaved).toBe(false);
    expect(mock.createMemory).toHaveBeenCalledTimes(2);
    expect(mock.createMemory.mock.calls.map(([arg]) => arg.candidateId)).toEqual(['turn-9:0', 'turn-9:1']);
    expect(state.candidates).toHaveLength(2);
  });

  it('dedupes across provider rounds sharing the same state', async () => {
    const state = newMemoryState();
    await recordTurnMemoryCandidates({ memoryCandidates: [memoryCandidate('a')] }, state);
    await recordTurnMemoryCandidates({ memoryCandidates: [memoryCandidate('a'), memoryCandidate('c')] }, state);
    expect(mock.createMemory).toHaveBeenCalledTimes(2);
  });

  it('stops at the per-turn cap, flags unsaved memory and tells the mind', async () => {
    const state = newMemoryState();
    for (let round = 0; round < 2; round += 1) {
      await recordTurnMemoryCandidates({ memoryCandidates: Array.from({ length: 4 }, (_, i) => memoryCandidate(`r${round}-${i}`)) }, state);
    }
    expect(state.candidates).toHaveLength(5);
    expect(state.unsavedMemory).toBe(true);
    expect([...state.actionNotices].join(' ')).toContain('memory limit of five');
  });

  it('reports unsaved when a write rejects without aborting the remaining writes', async () => {
    mock.createMemory.mockRejectedValueOnce(new Error('disk full'));
    const state = newMemoryState();
    const unsaved = await recordTurnMemoryCandidates({ memoryCandidates: [memoryCandidate('a'), memoryCandidate('b')] }, state);
    expect(unsaved).toBe(true);
    expect(state.writes.map((w) => w.status)).toEqual(['rejected', 'fulfilled']);
  });
});

describe('rejectTaskRequests', () => {
  it('records a request and failed result event per rejected task and returns failed receipts', async () => {
    const recordCapabilityEvent = vi.fn(async () => {});
    const results = await rejectTaskRequests({
      taskRequests: [taskRequest(1), taskRequest(2)], turnId: 't', message: 'nope', recordCapabilityEvent,
    });
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ name: 'cos.create-task', state: 'failed', error: 'nope' });
    expect(recordCapabilityEvent.mock.calls.map(([e]) => e.kind)).toEqual(['request', 'result', 'request', 'result']);
    expect(recordCapabilityEvent.mock.calls[1][0].data).toMatchObject({ success: false });
  });

  it('works without a capability event recorder', async () => {
    const results = await rejectTaskRequests({ taskRequests: [taskRequest(1)], turnId: 't', message: 'nope' });
    expect(results[0].state).toBe('failed');
  });
});

describe('executeTerminalTaskRequests', () => {
  const run = (parsed, taskBudget = { used: 0 }, completedToolResults = []) => executeTerminalTaskRequests({
    parsed, taskBudget, completedToolResults, turnId: 't', wake: { kind: 'self' }, signal: undefined, recordCapabilityEvent: vi.fn(async () => {}),
  }).then((summary) => ({ summary, taskBudget, completedToolResults }));

  it('returns undefined and runs the executor with nothing when there are no task requests', async () => {
    const { summary } = await run({ taskRequests: [] });
    expect(summary).toBeUndefined();
  });

  it('summarizes queued and reused tasks and charges the budget', async () => {
    mock.executeTasks.mockResolvedValue([
      { success: true, task: { id: 'task-a' } },
      { success: true, duplicate: true, task: { id: 'task-b' } },
    ]);
    const { summary, taskBudget } = await run({ taskRequests: [taskRequest(1), taskRequest(2)] });
    expect(summary).toBe('Queued CoS task task-a (task 1).\nReused CoS task task-b (task 2).');
    expect(taskBudget.used).toBe(2);
  });

  it('reports a failed or missing outcome as not queued', async () => {
    mock.executeTasks.mockResolvedValue([{ success: false, error: 'unknown app' }]);
    const { summary } = await run({ taskRequests: [taskRequest(1), taskRequest(2)] });
    expect(summary).toContain('CoS task request 1 (task 1) was not queued: unknown app.');
    expect(summary).toContain('CoS task request 2 (task 2) was not queued: No successful outcome was reported.');
  });

  it('only executes what remains of the per-turn task budget and rejects the overflow visibly', async () => {
    const remaining = 2;
    const { summary, taskBudget, completedToolResults } = await run(
      { taskRequests: [taskRequest(1), taskRequest(2), taskRequest(3)] },
      { used: PERSISTENT_MIND_TASK_LIMITS.maxPerTurn - remaining },
    );
    expect(mock.executeTasks.mock.calls[0][0].taskRequests).toHaveLength(remaining);
    expect(taskBudget.used).toBe(PERSISTENT_MIND_TASK_LIMITS.maxPerTurn);
    expect(summary).toContain('CoS task request 3 (task 3) was not queued because the task request limit');
    expect(completedToolResults).toHaveLength(1);
    expect(completedToolResults[0]).toMatchObject({ name: 'cos.create-task', state: 'failed' });
  });

  it('queues nothing once the budget is exhausted', async () => {
    const { summary } = await run({ taskRequests: [taskRequest(1)] }, { used: PERSISTENT_MIND_TASK_LIMITS.maxPerTurn });
    expect(mock.executeTasks.mock.calls[0][0].taskRequests).toEqual([]);
    expect(summary).toContain('was not queued because the task request limit');
  });
});

describe('finalizeTurn', () => {
  const baseTurn = (parsedOverrides = {}, turnOverrides = {}) => {
    const parsed = {
      thinkingSummary: '', message: '', memoryCandidates: [], taskRequests: [], toolCalls: [], selfWake: null, callRequest: null,
      ...parsedOverrides,
    };
    return {
      result: { text: JSON.stringify(parsed) },
      parsed,
      continuationNote: undefined,
      actionNotices: new Set(),
      memoryState: newMemoryState(),
      toolBudget: { used: 0 },
      ...turnOverrides,
    };
  };
  const finalize = (turn, extra = {}) => finalizeTurn({
    turn, turnId: 'turn-1', wake: { kind: 'message', message: { id: 'm1' } }, context: {}, provider: { id: 'example-cloud' }, model: 'm', ...extra,
  });

  it('passes a plain reply through untouched', async () => {
    const turn = baseTurn({ message: 'hello' });
    const out = await finalize(turn);
    expect(out.message).toBe('hello');
    expect(out.continuationRefusal).toBeNull();
    expect(out.result).toBe(turn.result);
  });

  it('falls back to the thinking summary as the reply for a human message wake', async () => {
    const out = await finalize(baseTurn({ thinkingSummary: 'considering' }));
    expect(out.message).toBe('considering');
  });

  it('rejects a visible-less turn for a message wake but allows a silent self wake', async () => {
    await expect(finalize(baseTurn())).rejects.toThrow(/no visible thought/);
    const out = await finalize(baseTurn(), { wake: { kind: 'self' } });
    expect(out.message).toBe('');
  });

  it('counts a tool call, a memory candidate, a placed call or a continuation note as visible work', async () => {
    await expect(finalize(baseTurn({}, { toolBudget: { used: 1 } }))).resolves.toBeDefined();
    const withMemory = baseTurn();
    withMemory.memoryState.candidates.push(memoryCandidate('a'));
    await expect(finalize(withMemory)).resolves.toBeDefined();
    await expect(finalize(baseTurn({}, { continuationNote: 'carry on' }))).resolves.toBeDefined();
    mock.executeCall.mockResolvedValue({ placed: true });
    await expect(finalize(baseTurn({ callRequest: { reason: 'x' } }))).resolves.toBeDefined();
  });

  it('appends action notices to the reply of a message wake and rewrites the result text', async () => {
    const turn = baseTurn({ message: 'hello' });
    turn.actionNotices.add('A notice.');
    const out = await finalize(turn);
    expect(out.message).toBe('hello\n\nA notice.');
    expect(JSON.parse(out.result.text).message).toBe('hello\n\nA notice.');
  });

  it('appends action notices to the thinking summary of a self wake', async () => {
    const turn = baseTurn({ thinkingSummary: 'thinking' });
    turn.actionNotices.add('A notice.');
    const out = await finalize(turn, { wake: { kind: 'self' } });
    expect(out.parsed.thinkingSummary).toBe('thinking A notice.');
    expect(out.parsed.message).toBe('');
  });

  it('tells the mind when a requested phone call was not placed', async () => {
    mock.executeCall.mockResolvedValue({ placed: false, reason: 'quiet hours' });
    const out = await finalize(baseTurn({ message: 'calling', callRequest: { reason: 'x' } }));
    expect(out.message).toContain('The requested phone call was not placed (quiet hours).');
  });

  it('does not touch the continuation note when the response did not speak about it', async () => {
    await finalize(baseTurn({ message: 'hi' }));
    expect(mock.applyNote).not.toHaveBeenCalled();
  });

  it('applies the continuation note against the version the wake read, including an explicit clear', async () => {
    await finalize(baseTurn({ message: 'hi' }, { continuationNote: '' }), { context: { continuationNote: { memoryId: 'mem-1', version: 3 } } });
    expect(mock.applyNote).toHaveBeenCalledWith(expect.objectContaining({
      turnId: 'turn-1', note: '', providerId: 'example-cloud', model: 'm', expected: { memoryId: 'mem-1', version: 3 },
    }));
  });

  it('reports a stale note refusal to the mind and returns a refusal event', async () => {
    mock.applyNote.mockResolvedValue({ action: 'stale' });
    const out = await finalize(baseTurn({ message: 'hi' }, { continuationNote: 'new' }));
    expect(out.continuationRefusal).toMatchObject({ kind: 'mind.continuation.refused', id: 'continuation-note-refused:turn-1', data: { reason: 'stale' } });
    expect(out.message).toContain('replacement was refused');
  });

  it('treats a continuation write failure as a refusal, not a failed turn', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    mock.applyNote.mockRejectedValue(new Error('db down'));
    const out = await finalize(baseTurn({ message: 'hi' }, { continuationNote: 'new' }));
    expect(out.continuationRefusal.data.reason).toBe('failed');
    expect(out.message).toContain('could not be saved');
    errors.mockRestore();
  });

  it('does not write the note when the turn was aborted', async () => {
    const controller = new AbortController();
    controller.abort('stopped');
    await expect(finalize(baseTurn({ message: 'hi' }, { continuationNote: 'new' }), { signal: controller.signal })).rejects.toThrow('stopped');
    expect(mock.applyNote).not.toHaveBeenCalled();
  });
});

describe('buildTurnEvents', () => {
  const memoryState = (writes = [], candidates = []) => ({ writes, candidates });

  it('emits thought and reply events with the replied-to message id', () => {
    const events = buildTurnEvents({
      turnId: 't', wake: { message: { id: 'm1' } }, parsed: { thinkingSummary: 'hmm' }, message: 'hello', maintenanceWake: false,
      memoryState: memoryState(),
    });
    expect(events.map((e) => [e.kind, e.id])).toEqual([['mind.thought', 'thought:t'], ['mind.reply', 'reply:t']]);
    expect(events[1].data.replyToMessageId).toBe('m1');
  });

  it('files a quiet maintenance thought as a working note, but keeps it a thought when a reply exists', () => {
    const quiet = buildTurnEvents({ turnId: 't', parsed: { thinkingSummary: 'tidy' }, message: '', maintenanceWake: true, memoryState: memoryState() });
    expect(quiet[0].kind).toBe('mind.working-note');
    const spoken = buildTurnEvents({ turnId: 't', parsed: { thinkingSummary: 'tidy' }, message: 'done', maintenanceWake: true, memoryState: memoryState() });
    expect(spoken[0].kind).toBe('mind.thought');
  });

  it('leads with a continuation refusal and emits nothing for an empty turn', () => {
    const refusal = { kind: 'mind.continuation.refused', id: 'r' };
    expect(buildTurnEvents({ turnId: 't', parsed: { thinkingSummary: '' }, message: '', memoryState: memoryState(), continuationRefusal: refusal })).toEqual([refusal]);
    expect(buildTurnEvents({ turnId: 't', parsed: { thinkingSummary: '' }, message: '', memoryState: memoryState() })).toEqual([]);
  });

  it('emits created events for saved memories and failed events for rejected writes', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const events = buildTurnEvents({
      turnId: 't', parsed: { thinkingSummary: '' }, message: '', maintenanceWake: false,
      memoryState: memoryState(
        [{ status: 'fulfilled', value: { memory: { id: 'mem-1' }, duplicate: true } }, { status: 'rejected', reason: new Error('boom') }],
        [memoryCandidate('first'), memoryCandidate('second')],
      ),
    });
    expect(events[0]).toMatchObject({ kind: 'mind.memory.created', id: 'memory-created:t:0', data: { memoryId: 'mem-1', duplicate: true, displayText: 'first' } });
    expect(events[1]).toMatchObject({ kind: 'mind.memory.failed', id: 'memory-failed:t:1' });
    errors.mockRestore();
  });
});
