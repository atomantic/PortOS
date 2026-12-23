import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock the cross-domain services askPromote orchestrates so the test exercises
// only the latest-turn selection + target dispatch + pin-on-promote logic.
const convs = { getConversation: vi.fn(), recordTurnPromotion: vi.fn() };
const brainService = { captureThought: vi.fn() };
const cosService = { addTask: vi.fn() };
const identityService = { addProgressEntry: vi.fn() };

vi.mock('./askConversations.js', () => convs);
vi.mock('./brain/brain.js', () => brainService);
vi.mock('./cos/cosTaskStore.js', () => cosService);
vi.mock('./identity.js', () => identityService);
vi.mock('./settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({ timezone: 'America/Los_Angeles' })),
}));

const { splitTaskPromptFields, taskContextBlock } = await import('../lib/cos/cosTaskPrompt.js');
const { latestAssistantTurn, promoteLatestAssistantTurn, promoteTurnById } = await import('./askPromote.js');

describe('askPromote.latestAssistantTurn', () => {
  it('returns the last assistant turn with non-empty content', () => {
    const conv = { turns: [
      { id: 't1', role: 'assistant', content: 'first answer' },
      { id: 't2', role: 'user', content: 'follow-up' },
      { id: 't3', role: 'assistant', content: 'second answer' },
    ] };
    expect(latestAssistantTurn(conv).id).toBe('t3');
  });

  it('skips a trailing empty/whitespace assistant turn', () => {
    const conv = { turns: [
      { id: 't1', role: 'assistant', content: 'real answer' },
      { id: 't2', role: 'assistant', content: '   ' },
    ] };
    expect(latestAssistantTurn(conv).id).toBe('t1');
  });

  it('returns null when there is no assistant turn', () => {
    expect(latestAssistantTurn({ turns: [{ id: 't1', role: 'user', content: 'q' }] })).toBeNull();
    expect(latestAssistantTurn({ turns: [] })).toBeNull();
    expect(latestAssistantTurn(null)).toBeNull();
  });
});

describe('askPromote.promoteLatestAssistantTurn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convs.recordTurnPromotion.mockResolvedValue({ id: 'conv-1', promoted: true });
  });

  it('captures the latest answer to brain and pins the conversation', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [
      { id: 't1', role: 'user', content: 'q' },
      { id: 't2', role: 'assistant', content: 'the answer' },
    ] });
    brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'note-1' } });

    const result = await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'brain' });
    expect(brainService.captureThought).toHaveBeenCalledWith('the answer');
    expect(convs.recordTurnPromotion).toHaveBeenCalledWith('conv-1', 't2', { target: 'brain', targetId: 'note-1' });
    expect(result).toMatchObject({ target: 'brain', ref: { type: 'brain', id: 'note-1' } });
  });

  it('reuses the stored promotion when simultaneous clicks target the same turn', async () => {
    const conversation = { id: 'conv-1', turns: [{ id: 't2', role: 'assistant', content: 'answer' }] };
    convs.getConversation.mockResolvedValue(conversation);
    brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'note-1' } });
    convs.recordTurnPromotion.mockImplementationOnce(async (_id, _turnId, entry) => {
      conversation.turns[0].promotions = [entry];
      conversation.promoted = true;
      return conversation;
    });
    const args = { conversationId: 'conv-1', turnId: 't2', target: 'brain' };
    const [first, second] = await Promise.all([promoteTurnById(args), promoteTurnById(args)]);
    expect(first).toEqual(second);
    expect(brainService.captureThought).toHaveBeenCalledTimes(1);
    expect(second.conversation.turns[0].promotions).toEqual([{ target: 'brain', targetId: 'note-1' }]);
  });

  it('adds a task for the latest answer', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [
      { id: 't2', role: 'assistant', content: 'do the thing' },
    ] });
    cosService.addTask.mockResolvedValue({ id: 'task-1' });

    const result = await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'task' });
    expect(cosService.addTask).toHaveBeenCalledWith(
      expect.objectContaining({ description: 'do the thing', priority: 'MEDIUM' }),
      'user'
    );
    expect(result).toMatchObject({ target: 'task', ref: { type: 'task', id: 'task-1' } });
  });

  it('logs the latest answer as a goal progress entry with the supplied goalId', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [
      { id: 't2', role: 'assistant', content: 'progress note' },
    ] });
    identityService.addProgressEntry.mockResolvedValue({ id: 'entry-1' });

    const result = await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'goal', goalId: 'g1' });
    expect(identityService.addProgressEntry).toHaveBeenCalledWith('g1', expect.objectContaining({ note: 'progress note' }));
    expect(convs.recordTurnPromotion).toHaveBeenCalledWith('conv-1', 't2', { target: 'goal', targetId: 'g1', entryId: 'entry-1' });
    expect(result).toMatchObject({ target: 'goal', ref: { type: 'goal', id: 'g1', entryId: 'entry-1' } });
  });

  it('404s when the goal target references a missing goal', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't2', role: 'assistant', content: 'note' }] });
    identityService.addProgressEntry.mockResolvedValue(null);
    await expect(promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'goal', goalId: 'gone' }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('404s when the conversation has no assistant turn', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't1', role: 'user', content: 'q' }] });
    await expect(promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'brain' }))
      .rejects.toMatchObject({ status: 404, code: 'NO_ASSISTANT_TURN' });
    expect(convs.recordTurnPromotion).not.toHaveBeenCalled();
  });

  it('404s when the conversation does not exist', async () => {
    convs.getConversation.mockResolvedValue(null);
    await expect(promoteLatestAssistantTurn({ conversationId: 'missing', target: 'brain' }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('keeps a short title and puts a long answer whole into the agent context', async () => {
    const answer = `Plan:\n${'word '.repeat(400)}END`;
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't1', role: 'assistant', content: answer }] });
    cosService.addTask.mockResolvedValue({ id: 'task-1' });
    await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'task' });
    const [{ description, context }] = cosService.addTask.mock.calls[0];
    expect(description.length).toBeLessThanOrEqual(280);
    // The same steps addTask and the agent prompt builder apply.
    const task = { description, metadata: splitTaskPromptFields({ context }) };
    expect(taskContextBlock(task)).toContain(answer);
  });

  it('does not repeat a short answer in the context', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't1', role: 'assistant', content: 'short answer' }] });
    cosService.addTask.mockResolvedValue({ id: 'task-1' });
    await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'task' });
    expect(cosService.addTask.mock.calls[0][0]).toMatchObject({
      description: 'short answer', context: 'Promoted from Ask Yourself conversation conv-1',
    });
  });

  it('maps a duplicate task to a 409', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't2', role: 'assistant', content: 'dupe' }] });
    cosService.addTask.mockResolvedValue({ duplicate: true });
    await expect(promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'task' }))
      .rejects.toMatchObject({ status: 409, code: 'DUPLICATE_TASK' });
  });
});

describe('askPromote.promoteTurnById', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    convs.recordTurnPromotion.mockResolvedValue({ id: 'conv-1', promoted: true });
  });

  it('promotes a specific assistant turn by id', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [
      { id: 't1', role: 'assistant', content: 'older' },
      { id: 't2', role: 'assistant', content: 'target answer' },
    ] });
    brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'note-2' } });

    const result = await promoteTurnById({ conversationId: 'conv-1', turnId: 't1', target: 'brain' });
    expect(brainService.captureThought).toHaveBeenCalledWith('older');
    expect(result.ref).toEqual({ type: 'brain', id: 'note-2' });
  });

  it('rejects a non-assistant turn with a 400', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't1', role: 'user', content: 'q' }] });
    await expect(promoteTurnById({ conversationId: 'conv-1', turnId: 't1', target: 'brain' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('404s on an unknown turn id', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [{ id: 't1', role: 'assistant', content: 'a' }] });
    await expect(promoteTurnById({ conversationId: 'conv-1', turnId: 'nope', target: 'brain' }))
      .rejects.toMatchObject({ status: 404 });
  });
});

// 01:30 UTC is still the previous evening in the user's zone (UTC-8), so the
// promoted entry must carry that local day, not the UTC day.
describe('askPromote goal promotion uses the user-local day', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-07T01:30:00Z'));
  });
  afterEach(() => vi.useRealTimers());

  it('dates the progress entry by the configured timezone', async () => {
    convs.getConversation.mockResolvedValue({ id: 'conv-1', turns: [
      { id: 't1', role: 'assistant', content: 'the answer' },
    ] });
    identityService.addProgressEntry.mockResolvedValue({ id: 'entry-1' });

    await promoteLatestAssistantTurn({ conversationId: 'conv-1', target: 'goal', goalId: 'g1' });
    expect(identityService.addProgressEntry).toHaveBeenCalledWith('g1',
      expect.objectContaining({ date: '2026-11-06' }));
  });
});
