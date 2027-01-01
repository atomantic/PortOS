import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request as httpRequest } from 'node:http';
import { request, startLoopbackServer, closeLoopbackServer, waitForAbort } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';
import { reviewEvents } from '../services/reviewEvents.js';

vi.mock('../services/askConversations.js', () => ({
  listConversations: vi.fn(),
  getConversation: vi.fn(),
  createConversation: vi.fn(),
  appendTurn: vi.fn(),
  removeTurn: vi.fn(),
  deleteConversation: vi.fn(),
  setPromoted: vi.fn(),
  recordTurnPromotion: vi.fn(),
  // The route's idSchema is built from this regex — keep it in lockstep with
  // the real export (9-char base36 ms + 8-char hex suffix) so route-level
  // validation in tests matches production.
  ID_RE: /^ask_[a-z0-9]{9}_[a-f0-9]{8}$/,
}));

vi.mock('../services/askService.js', () => ({
  // The route imports the literal Set and spreads it for zod — keep the real
  // type so zod validation matches what production sees.
  VALID_MODES: new Set(['ask', 'advise', 'draft']),
  runAsk: vi.fn(),
  resolveAskProvider: vi.fn(async () => null),
}));

vi.mock('../services/research/askReport.js', () => ({ readReportForAsk: vi.fn() }));

vi.mock('../services/brain/brain.js', () => ({
  captureThought: vi.fn(),
}));

vi.mock('../services/cos/cosTaskStore.js', () => ({
  addTask: vi.fn(),
}));

vi.mock('../services/identity.js', () => ({
  addProgressEntry: vi.fn(),
}));

const convs = await import('../services/askConversations.js');
const svc = await import('../services/askService.js');
const { readReportForAsk } = await import('../services/research/askReport.js');
const brainService = await import('../services/brain/brain.js');
const { addTask } = await import('../services/cos/cosTaskStore.js');
const identityService = await import('../services/identity.js');
const { default: routes } = await import('./ask.js');

const makeApp = () => {
  const app = express();
  app.use(express.json());
  app.use('/api/ask', routes);
  app.use(errorMiddleware);
  return app;
};

// Listeners added by a test are removed in afterEach so they never leak.
const queueListeners = [];
const listenQueueChanged = () => {
  const fn = vi.fn();
  queueListeners.push(fn);
  reviewEvents.on('queue:changed', fn);
  return fn;
};

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  for (const fn of queueListeners.splice(0)) reviewEvents.off('queue:changed', fn);
});

describe('GET /api/ask', () => {
  it('returns a list of conversation summaries', async () => {
    convs.listConversations.mockResolvedValue([
      { id: 'ask_lwg2x4abc_abcdef12', title: 'Old', mode: 'ask', turnCount: 2, createdAt: 'x', updatedAt: 'x', promoted: false },
    ]);
    const res = await request(makeApp()).get('/api/ask');
    expect(res.status).toBe(200);
    expect(res.body.conversations).toHaveLength(1);
  });
});

describe('GET /api/ask/:id', () => {
  it('404s for missing conversation', async () => {
    convs.getConversation.mockResolvedValue(null);
    const res = await request(makeApp()).get('/api/ask/ask_lwg2x4abc_deadbeef');
    expect(res.status).toBe(404);
  });

  it('returns the conversation', async () => {
    convs.getConversation.mockResolvedValue({ id: 'ask_lwg2x4abc_a1b2c3d4', turns: [], mode: 'ask' });
    const res = await request(makeApp()).get('/api/ask/ask_lwg2x4abc_a1b2c3d4');
    expect(res.status).toBe(200);
    expect(res.body.conversation.id).toBe('ask_lwg2x4abc_a1b2c3d4');
  });
});

describe('DELETE /api/ask/:id', () => {
  it('deletes when the service confirms and emits one queue:changed', async () => {
    convs.deleteConversation.mockResolvedValue(true);
    const queueChanged = listenQueueChanged();
    const res = await request(makeApp()).delete('/api/ask/ask_lwg2x4abc_a1b2c3d4');
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(queueChanged).toHaveBeenCalledTimes(1);
  });

  it('404s when nothing was removed and emits nothing', async () => {
    convs.deleteConversation.mockResolvedValue(false);
    const queueChanged = listenQueueChanged();
    const res = await request(makeApp()).delete('/api/ask/ask_lwg2x4abc_a1b2c3d4');
    expect(res.status).toBe(404);
    expect(queueChanged).not.toHaveBeenCalled();
  });
});

describe('POST /api/ask/:id/promote', () => {
  it('promotes the conversation', async () => {
    convs.setPromoted.mockResolvedValue({ id: 'ask_lwg2x4abc_a1b2c3d4', promoted: true });
    const queueChanged = listenQueueChanged();
    const res = await request(makeApp())
      .post('/api/ask/ask_lwg2x4abc_a1b2c3d4/promote')
      .send({ promoted: true });
    expect(res.status).toBe(200);
    expect(convs.setPromoted).toHaveBeenCalledWith('ask_lwg2x4abc_a1b2c3d4', true);
    expect(queueChanged).toHaveBeenCalledTimes(1);
  });

  it('unpinning also emits one queue:changed', async () => {
    convs.setPromoted.mockResolvedValue({ id: 'ask_lwg2x4abc_a1b2c3d4', promoted: false });
    const queueChanged = listenQueueChanged();
    const res = await request(makeApp())
      .post('/api/ask/ask_lwg2x4abc_a1b2c3d4/promote')
      .send({ promoted: false });
    expect(res.status).toBe(200);
    expect(queueChanged).toHaveBeenCalledTimes(1);
  });

  it('404s when the conversation does not exist and emits nothing', async () => {
    convs.setPromoted.mockResolvedValue(null);
    const queueChanged = listenQueueChanged();
    const res = await request(makeApp())
      .post('/api/ask/ask_lwg2x4abc_a1b2c3d4/promote')
      .send({ promoted: true });
    expect(res.status).toBe(404);
    expect(queueChanged).not.toHaveBeenCalled();
  });
});

describe('POST /api/ask/:id/turns/:turnId/promote', () => {
  const convId = 'ask_lwg2x4abc_a1b2c3d4';
  const fullConv = {
    id: convId,
    mode: 'ask',
    promoted: false,
    turns: [
      { id: 'u1', role: 'user', content: 'what should I do?' },
      { id: 'a1', role: 'assistant', content: 'Block 30 minutes for deep work after lunch.' },
    ],
  };

  it('promotes an assistant turn to a Brain note and pins the conversation', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    convs.recordTurnPromotion.mockResolvedValue({ ...fullConv, promoted: true });
    brainService.captureThought.mockResolvedValue({ inboxLog: { id: 'inbox-1' } });
    const queueChanged = listenQueueChanged();

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'brain' });

    expect(res.status).toBe(200);
    expect(queueChanged).toHaveBeenCalledTimes(1);
    expect(res.body.ok).toBe(true);
    expect(res.body.target).toBe('brain');
    expect(res.body.ref).toEqual({ type: 'brain', id: 'inbox-1' });
    expect(res.body.conversation.promoted).toBe(true);
    expect(brainService.captureThought).toHaveBeenCalledWith('Block 30 minutes for deep work after lunch.');
    expect(convs.recordTurnPromotion).toHaveBeenCalledWith(convId, 'a1', { target: 'brain', targetId: 'inbox-1' });
  });

  it('promotes an assistant turn to a CoS task with priority and source context', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    convs.recordTurnPromotion.mockResolvedValue({ ...fullConv, promoted: true });
    addTask.mockResolvedValue({ id: 'task-1', status: 'pending' });

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'task', priority: 'HIGH' });

    expect(res.status).toBe(200);
    expect(res.body.target).toBe('task');
    expect(res.body.ref).toEqual({ type: 'task', id: 'task-1' });
    expect(addTask).toHaveBeenCalledWith(
      expect.objectContaining({
        description: 'Block 30 minutes for deep work after lunch.',
        priority: 'HIGH',
        context: expect.stringContaining(convId),
      }),
      'user',
    );
  });

  it('truncates long assistant text when promoting to a CoS task', async () => {
    const longContent = 'x'.repeat(600);
    convs.getConversation.mockResolvedValue({
      ...fullConv,
      turns: [{ id: 'a1', role: 'assistant', content: longContent }],
    });
    convs.recordTurnPromotion.mockResolvedValue({ ...fullConv, promoted: true });
    addTask.mockResolvedValue({ id: 'task-2' });

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'task' });

    expect(res.status).toBe(200);
    const description = addTask.mock.calls[0][0].description;
    expect(description.length).toBeLessThanOrEqual(280);
    expect(description.endsWith('…')).toBe(true);
  });

  it('returns 409 when the promoted task is a duplicate', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    addTask.mockResolvedValue({ id: 'task-existing', duplicate: true, status: 'pending' });

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'task' });

    expect(res.status).toBe(409);
    expect(convs.recordTurnPromotion).not.toHaveBeenCalled();
  });

  it('promotes an assistant turn to a goal progress entry', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    convs.recordTurnPromotion.mockResolvedValue({ ...fullConv, promoted: true });
    identityService.addProgressEntry.mockResolvedValue({ id: 'prog-1', date: '2026-04-28', note: 'x' });

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'goal', goalId: 'goal-123' });

    expect(res.status).toBe(200);
    expect(res.body.ref).toEqual({ type: 'goal', id: 'goal-123', entryId: 'prog-1' });
    expect(identityService.addProgressEntry).toHaveBeenCalledWith(
      'goal-123',
      expect.objectContaining({ note: 'Block 30 minutes for deep work after lunch.', durationMinutes: null }),
    );
  });

  it('404s when the goal does not exist', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    identityService.addProgressEntry.mockResolvedValue(null);

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'goal', goalId: 'missing-goal' });

    expect(res.status).toBe(404);
    expect(convs.recordTurnPromotion).not.toHaveBeenCalled();
  });

  it('rejects promoting a user turn', async () => {
    convs.getConversation.mockResolvedValue(fullConv);

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/u1/promote`)
      .send({ target: 'brain' });

    expect(res.status).toBe(400);
    expect(brainService.captureThought).not.toHaveBeenCalled();
  });

  it('404s when the turn id is not in the conversation and emits nothing', async () => {
    convs.getConversation.mockResolvedValue(fullConv);
    const queueChanged = listenQueueChanged();

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/missing/promote`)
      .send({ target: 'brain' });

    expect(res.status).toBe(404);
    expect(queueChanged).not.toHaveBeenCalled();
  });

  it('rejects promoting an empty turn and emits nothing', async () => {
    convs.getConversation.mockResolvedValue({
      ...fullConv,
      turns: [{ id: 'a1', role: 'assistant', content: '   ' }],
    });
    const queueChanged = listenQueueChanged();

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'brain' });

    expect(res.status).toBe(400);
    expect(queueChanged).not.toHaveBeenCalled();
  });

  it('404s when the conversation does not exist', async () => {
    convs.getConversation.mockResolvedValue(null);

    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'brain' });

    expect(res.status).toBe(404);
  });

  it('rejects unknown promotion targets', async () => {
    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'mars' });

    expect(res.status).toBe(400);
  });

  it('rejects goal target without goalId', async () => {
    const res = await request(makeApp())
      .post(`/api/ask/${convId}/turns/a1/promote`)
      .send({ target: 'goal' });

    expect(res.status).toBe(400);
  });
});

describe('POST /api/ask (validation)', () => {
  it('rejects empty questions', async () => {
    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: '   ' });
    expect(res.status).toBe(400);
  });

  it('rejects unknown modes', async () => {
    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'hi', mode: 'shout' });
    expect(res.status).toBe(400);
  });

  it('rejects malformed conversationIds', async () => {
    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'hi', conversationId: 'not-an-id' });
    expect(res.status).toBe(400);
  });

  it('404s when conversationId is well-formed but unknown', async () => {
    convs.getConversation.mockResolvedValue(null);
    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'hi', conversationId: 'ask_lwg2x4abc_aaaaaaaa' });
    expect(res.status).toBe(404);
  });
});

// #9008: the provider is resolved and gated before any write or SSE frame, from
// the server-derived authority — a refused caller leaves no conversation behind.
describe('POST /api/ask (host control)', () => {
  it('returns 403 before creating a conversation or running anything when the provider is refused', async () => {
    const { ServerError } = await import('../lib/errorHandler.js');
    svc.resolveAskProvider.mockRejectedValueOnce(new ServerError('needs host control', { status: 403, code: 'HOST_CONTROL_FORBIDDEN' }));
    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'hi', providerId: 'antigravity-cli', hasHostControl: true });
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'HOST_CONTROL_FORBIDDEN' });
    // hostControlRouteGate (#16018) admits only operators to this write, so the handler always asks as one.
    expect(svc.resolveAskProvider).toHaveBeenCalledWith('antigravity-cli', { hasHostControl: true });
    expect(convs.createConversation).not.toHaveBeenCalled();
    expect(convs.appendTurn).not.toHaveBeenCalled();
    expect(svc.runAsk).not.toHaveBeenCalled();
  });

  it('runs the turn on the provider it resolved', async () => {
    const provider = { id: 'claude-code', type: 'cli' };
    svc.resolveAskProvider.mockResolvedValueOnce(provider);
    convs.createConversation.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', mode: 'ask', turns: [] });
    convs.appendTurn.mockImplementation((id, turn) => Promise.resolve({
      conversation: { id, mode: 'ask', turns: [{ ...turn, id: 'tid' }] },
      turn: { ...turn, id: 'tid' },
    }));
    svc.runAsk.mockImplementation(async function* () {
      yield { type: 'done', answer: 'ok', sources: [], providerId: 'claude-code', model: 'm' };
    });
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { req.portosAuthContext = { enabled: false }; next(); });
    app.use('/api/ask', routes);
    app.use(errorMiddleware);

    await request(app).post('/api/ask').send({ question: 'hi', providerId: 'claude-code' });
    // Password-free install, loopback connection: the operator.
    expect(svc.resolveAskProvider).toHaveBeenCalledWith('claude-code', { hasHostControl: true });
    expect(svc.runAsk.mock.calls[0][0].provider).toBe(provider);
  });
});

describe('POST /api/ask (attached research report)', () => {
  const reportId = '00000000-0000-4000-8000-000000000001';
  const report = { id: reportId, title: 'Do otters hold hands?', text: 'They do [1].' };
  const conversationId = 'ask_lwgnewabc_abcdef00';
  beforeEach(() => {
    readReportForAsk.mockReset().mockResolvedValue(report);
    convs.createConversation.mockResolvedValue({ id: conversationId, mode: 'ask', turns: [], reportId });
    convs.appendTurn.mockImplementation(async (id, turn) => ({ conversation: { id, mode: 'ask', turns: [{ ...turn, id: 'tid' }] }, turn: { ...turn, id: 'tid' } }));
    svc.runAsk.mockImplementation(async function* () { yield { type: 'done', answer: 'Yes [1].', sources: [], providerId: 'fake', model: 'm' }; });
  });
  const send = (body) => request(makeApp()).post('/api/ask').send({ question: 'Why?', ...body });

  it('keeps the report with a new conversation and sends it with each later question', async () => {
    await send({ reportId });
    expect(convs.createConversation).toHaveBeenCalledWith(expect.objectContaining({ reportId }));
    expect(svc.runAsk).toHaveBeenLastCalledWith(expect.objectContaining({ report }));
    convs.getConversation.mockResolvedValue({ id: conversationId, mode: 'ask', turns: [], reportId });
    await send({ conversationId });
    expect(readReportForAsk).toHaveBeenCalledTimes(2);
    expect(svc.runAsk).toHaveBeenLastCalledWith(expect.objectContaining({ report }));
  });

  it('reads no report for an ordinary question', async () => {
    await send({});
    expect(readReportForAsk).not.toHaveBeenCalled();
    expect(svc.runAsk).toHaveBeenCalledWith(expect.objectContaining({ report: null }));
  });

  it('refuses a report that is gone before it saves the question, and a report for a saved conversation', async () => {
    readReportForAsk.mockRejectedValue(new ServerError('The attached report was deleted.', { status: 409, code: 'ASK_REPORT_UNAVAILABLE' }));
    const gone = await send({ reportId });
    expect(gone.status).toBe(409);
    expect(gone.body.code).toBe('ASK_REPORT_UNAVAILABLE');
    expect((await send({ reportId, conversationId })).status).toBe(400);
    expect((await send({ reportId: '../secrets' })).status).toBe(400);
    expect(convs.createConversation).not.toHaveBeenCalled();
    expect(convs.appendTurn).not.toHaveBeenCalled();
  });
});

describe('POST /api/ask (streaming happy path)', () => {
  it('streams open → sources → delta → done as SSE', async () => {
    convs.createConversation.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', mode: 'ask', turns: [] });
    convs.appendTurn.mockImplementation((id, turn) => Promise.resolve({
      conversation: { id, mode: 'ask', turns: [{ ...turn, id: 'tid' }] },
      turn: { ...turn, id: 'tid' },
    }));
    // runAsk is async-iterable — emit a deterministic event sequence.
    let providerSignal;
    svc.runAsk.mockImplementation(async function* ({ signal }) {
      providerSignal = signal;
      yield { type: 'sources', sources: [{ kind: 'memory', id: 'memory:1', title: 'a', snippet: 'b' }] };
      yield { type: 'delta', text: 'Hi ' };
      yield { type: 'delta', text: 'there.' };
      yield { type: 'done', answer: 'Hi there.', sources: [], providerId: 'fake', model: 'm' };
    });

    const queueChanged = listenQueueChanged();
    const res = await request(makeApp())
      .post('/api/ask')
      .send({
        question: 'hello', providerId: 'provider-example', model: 'model-example', maxSources: 24,
        timeWindow: { startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-02T00:00:00.000Z' },
      });

    expect(res.status).toBe(200);
    expect(svc.runAsk).toHaveBeenCalledWith(expect.objectContaining({
      providerId: 'provider-example', model: 'model-example', maxSources: 24,
      timeWindow: { startDate: '2026-01-01T00:00:00.000Z', endDate: '2026-01-02T00:00:00.000Z' },
    }));
    expect(res.headers['content-type'] || '').toMatch(/text\/event-stream/);
    // testHelper buffers the whole body — assert event ordering and payloads
    // by string matching rather than parsing each frame.
    const body = res.text || '';
    expect(body).toContain('event: open');
    expect(body).toContain('"conversationId":"ask_lwgnewabc_abcdef00"');
    expect(body).toContain('event: sources');
    expect(body).toContain('event: delta');
    expect(body).toContain('"text":"Hi "');
    expect(body).toContain('event: done');

    // The user turn must be persisted before streaming begins, and the
    // assistant turn after the stream closes — assert both happened.
    const roles = convs.appendTurn.mock.calls.map((c) => c[1].role);
    expect(roles).toContain('user');
    expect(roles).toContain('assistant');
    // Two deltas stream, but the answer is saved once: one refresh, not per chunk.
    expect(queueChanged).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setImmediate(resolve));
    expect(providerSignal.aborted).toBe(false);
  });

  it('hands runAsk every prior turn whole and stores the reported context on the assistant turn', async () => {
    const longAnswer = 'Draft paragraph. '.repeat(400);
    const prior = Array.from({ length: 14 }, (_, i) => ({
      id: `t${i}`, role: i % 2 ? 'assistant' : 'user', content: i === 1 ? longAnswer : `turn ${i}`,
    }));
    convs.getConversation.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', mode: 'draft', turns: prior });
    convs.appendTurn.mockImplementation((id, turn) => Promise.resolve({
      conversation: { id, mode: 'draft', turns: [...prior, { ...turn, id: 'tid' }] },
      turn: { ...turn, id: 'tid' },
    }));
    svc.runAsk.mockImplementation(async function* () {
      yield { type: 'context', turnsSent: 12, turnsOmitted: 2, externalSourcesExcludedForTools: true };
      yield { type: 'delta', text: 'Tightened.' };
      yield { type: 'done', answer: 'Tightened.', sources: [], providerId: 'fake', model: 'm' };
    });

    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'tighten paragraph 3', conversationId: 'ask_lwgnewabc_abcdef00', mode: 'draft' });

    expect(res.status).toBe(200);
    const { history } = svc.runAsk.mock.calls[0][0];
    expect(history).toHaveLength(14);
    expect(history[1].content).toBe(longAnswer);
    expect(res.text).toContain('event: context');
    expect(res.text).toContain('"turnsOmitted":2');
    expect(res.text).toContain('"externalSourcesExcludedForTools":true');
    const assistantCall = convs.appendTurn.mock.calls.find((c) => c[1].role === 'assistant');
    expect(assistantCall[1].context).toEqual({ turnsSent: 12, turnsOmitted: 2, externalSourcesExcludedForTools: true });
  });

  it('drops the saved question and forwards the code when the prompt is over the model window', async () => {
    const prior = [{ id: 'p0', role: 'user', content: 'earlier' }, { id: 'p1', role: 'assistant', content: 'reply' }];
    convs.getConversation.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', mode: 'ask', turns: prior });
    convs.appendTurn.mockImplementation((id, turn) => Promise.resolve({
      conversation: { id, mode: 'ask', turns: [...prior, { ...turn, id: 'q' }] },
      turn: { ...turn, id: 'q' },
    }));
    convs.removeTurn.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', turns: prior });
    svc.runAsk.mockImplementation(async function* () {
      yield { type: 'error', error: 'Ask prompt is 99999 characters, over the 20000-character budget', code: 'PIPELINE_CONTENT_OVER_WINDOW' };
    });

    const res = await request(makeApp())
      .post('/api/ask')
      .send({ question: 'very long', conversationId: 'ask_lwgnewabc_abcdef00' });

    expect(convs.removeTurn).toHaveBeenCalledWith('ask_lwgnewabc_abcdef00', 'q');
    expect(convs.deleteConversation).not.toHaveBeenCalled();
    expect(res.text).toContain('event: error');
    expect(res.text).toContain('"code":"PIPELINE_CONTENT_OVER_WINDOW"');
    expect(convs.appendTurn.mock.calls.some((c) => c[1].role === 'assistant')).toBe(false);
  });

  it('cancels before the provider returns without creating a conversation or waiting for it', async () => {
    const requestId = 'ask_lwgnewabc_00000002';
    const provider = Promise.withResolvers();
    const readingProvider = Promise.withResolvers();
    svc.resolveAskProvider.mockImplementationOnce(() => {
      readingProvider.resolve();
      return provider.promise;
    });
    convs.getConversation.mockResolvedValue(null);
    const app = makeApp();
    const sending = request(app).post('/api/ask').send({ question: 'hello', requestId }).then(() => {}, () => {});
    try {
      await readingProvider.promise;
      const stop = await request(app).post(`/api/ask/${requestId}/turns/${requestId}/stop`);
      expect(stop.status).toBe(200);
      expect(stop.body.conversation).toBeNull();
      expect(convs.createConversation).not.toHaveBeenCalled();
    } finally {
      provider.resolve(null);
      await sending.catch(() => {});
    }
    expect(convs.appendTurn).not.toHaveBeenCalled();
    expect(svc.runAsk).not.toHaveBeenCalled();
  });

  it('recovers the question when stopping during its pre-open write', async () => {
    const requestId = 'ask_lwgnewabc_00000004';
    let conversation = null;
    const saving = Promise.withResolvers();
    const write = Promise.withResolvers();
    convs.getConversation.mockImplementation(async () => conversation);
    convs.createConversation.mockResolvedValue({ id: requestId, turns: [] });
    convs.appendTurn.mockImplementationOnce(async (id, turn) => {
      saving.resolve();
      await write.promise;
      conversation = { id, turns: [turn] };
      return { conversation, turn };
    });
    const app = makeApp();
    const sending = request(app).post('/api/ask').send({ question: 'hello', requestId }).then(() => {}, () => {});
    try {
      await saving.promise;
      const stopped = request(app).post(`/api/ask/${requestId}/turns/${requestId}/stop`).then((response) => response);
      // The stop route must destroy the SSE connection before the pending
      // storage write is released. Its own response still waits for storage.
      await sending;
      write.resolve();
      expect((await stopped).body.conversation).toMatchObject({
        id: requestId, turns: [{ id: requestId, role: 'user', content: 'hello' }],
      });
    } finally {
      write.resolve();
      await sending;
    }
    expect(svc.runAsk).not.toHaveBeenCalled();
  });

  it('cancels an Ask request when Stop reaches the server before the stream POST', async () => {
    const requestId = 'ask_lwgnewabc_00000003';
    convs.getConversation.mockResolvedValue(null);
    const app = makeApp();
    const stop = await request(app).post(`/api/ask/${requestId}/turns/${requestId}/stop`);
    expect(stop.status).toBe(200);
    expect(stop.body.conversation).toBeNull();

    const stream = await request(app).post('/api/ask').send({ question: 'hello', requestId });
    expect(stream.status).toBe(204);
    expect(convs.createConversation).not.toHaveBeenCalled();
  });

  it('stops the matching live stream and waits for its partial answer to be saved', async () => {
    const id = 'ask_lwgnewabc_abcdef00';
    const userTurnId = 'ask_lwgnewabc_00000001';
    const conversation = { id, mode: 'ask', turns: [] };
    convs.getConversation.mockImplementation(async () => structuredClone(conversation));
    const write = Promise.withResolvers();
    const saving = Promise.withResolvers();
    const queueChanged = listenQueueChanged();
    convs.appendTurn.mockImplementation(async (_id, turn) => {
      if (turn.role === 'assistant') {
        saving.resolve();
        await write.promise;
      }
      const stored = { ...turn, id: turn.role === 'user' ? userTurnId : 'answer' };
      conversation.turns.push(stored);
      return { conversation: structuredClone(conversation), turn: stored };
    });
    let providerSignal;
    svc.runAsk.mockImplementation(async function* ({ signal }) {
      providerSignal = signal;
      yield { type: 'delta', text: 'Partial markdown' };
      await waitForAbort(signal);
    });

    const server = await startLoopbackServer(makeApp());
    const url = `http://127.0.0.1:${server.address().port}/api/ask`;
    try {
      const stream = await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ question: 'hello', conversationId: id, requestId: userTurnId }),
      });
      const reader = stream.body.getReader();
      const partial = await reader.read();
      expect(new TextDecoder().decode(partial.value)).toContain(userTurnId);
      await vi.waitFor(() => expect(providerSignal).toBeDefined());
      const readStop = vi.fn();
      const stopped = fetch(`${url}/${id}/turns/${userTurnId}/stop`, { method: 'POST' }).then(readStop);
      await saving.promise;
      expect(providerSignal.aborted).toBe(true);
      expect(readStop).not.toHaveBeenCalled();
      write.resolve();

      await stopped;
      expect(queueChanged).toHaveBeenCalledTimes(1);
      const response = readStop.mock.calls[0][0];
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data.conversation.turns).toMatchObject([
        { role: 'user', content: 'hello' },
        { role: 'assistant', id: 'answer', content: 'Partial markdown' },
      ]);
    } finally {
      write.resolve();
      await closeLoopbackServer(server);
    }
  });

  // A consumed JSON POST body makes IncomingMessage emit `close` before this
  // handler attaches its disconnect hook. A req/res double cannot model that
  // lifecycle, so exercise the real loopback socket and sever it mid-stream.
  it('aborts provider work when a real SSE client disconnects mid-stream', async () => {
    convs.createConversation.mockResolvedValue({ id: 'ask_lwgnewabc_abcdef00', mode: 'ask', turns: [] });
    convs.appendTurn.mockImplementation((id, turn) => Promise.resolve({
      conversation: { id, mode: 'ask', turns: [{ ...turn, id: 'tid' }] },
      turn: { ...turn, id: 'tid' },
    }));

    let markStreamStarted;
    const streamStarted = new Promise((resolve) => { markStreamStarted = resolve; });
    svc.runAsk.mockImplementation(async function* ({ signal }) {
      markStreamStarted(signal);
      await waitForAbort(signal);
      yield* [];
    });

    const server = await startLoopbackServer(makeApp());
    let client;
    try {
      const body = JSON.stringify({ question: 'hello' });
      client = httpRequest({
        hostname: '127.0.0.1',
        port: server.address().port,
        method: 'POST',
        path: '/api/ask',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      });
      client.on('response', (response) => {
        response.on('error', () => {});
        response.resume();
      });
      client.on('error', () => {});
      client.end(body);

      const signal = await streamStarted;
      client.destroy();
      await waitForAbort(signal);

      expect(signal.aborted).toBe(true);
    } finally {
      client?.destroy();
      await closeLoopbackServer(server);
    }
  });
});
