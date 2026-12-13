import { describe, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';

const f = vi.hoisted(() => ({ queue: vi.fn(), listProviders: vi.fn(), decide: vi.fn(), list: vi.fn(), read: vi.fn(), signal: vi.fn(), session: vi.fn(), fits: vi.fn() }));
vi.mock('../services/brain/ideaWorkbench.js', () => ({
  queueBrainIdeaDraft: f.queue, listIdeaDraftProviders: f.listProviders, signalIdeaDraftReview: f.signal,
  assertRevisionFits: f.fits, withRevisability: draft => ({ ...draft, revisable: true }),
}));
vi.mock('../services/brain/ideaWorkbenchStore.js', () => ({ decideDraft: f.decide, listDrafts: f.list, readDraft: f.read }));

vi.mock('../services/auth.js', () => ({ verifyRequestSessionIdentity: f.session }));

import router from './brainIdeaWorkbench.js';
import { hostControlRouteGate } from '../services/authGate.js';

const app = express();
app.use((req, _res, next) => {
  // Simulate the principal derived by authGate, not a caller body field.
  Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10' });
  req.portosAuthContext = { enabled: true, method: 'session', authenticated: true };
  next();
});
app.use(hostControlRouteGate, express.json());
app.use('/api/brain', router);
app.use(errorMiddleware);

describe('Brain idea Workbench API', () => {
  it('accepts exactly one explicit idea with a model and rejects tool opt-ins', async () => {
    const input = { providerId: 'test', model: 'fixture', kind: 'story' };
    f.session.mockResolvedValue({ kind: 'session', label: null });
    f.queue.mockResolvedValue({ id: 'draft-1', status: 'queued' });
    const result = await request(app).post('/api/brain/workbench/ideas/idea-1').send(input);
    expect(result.status).toBe(201);
    expect(f.queue).toHaveBeenCalledExactlyOnceWith('idea-1', { ...input, direction: '' });
    expect((await request(app).post('/api/brain/workbench/ideas/idea-1').send({ ...input, tools: ['media.render'] })).status).toBe(400);
    expect(f.queue).toHaveBeenCalledTimes(1);
  });

  it('refuses a revision that would fail again, before touching the draft', async () => {
    f.session.mockResolvedValue({ kind: 'session', label: null });
    f.fits.mockRejectedValueOnce(Object.assign(new Error('Draft input is about 20000 tokens (80000 characters), over the 16000-token Workbench limit.'), { status: 422, code: 'IDEA_DRAFT_OVER_LIMIT' }));
    const res = await request(app).post('/api/brain/workbench/drafts/00000000-0000-4000-8000-000000000001/decision').send({ action: 'revise', feedback: 'Quieter.' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('IDEA_DRAFT_OVER_LIMIT');
    expect(f.decide).not.toHaveBeenCalled();
  });

  it('rejects the delegated agent principal for both reads and future sends', async () => {
    f.queue.mockClear();
    f.session.mockResolvedValue({ kind: 'session', label: 'agent' });
    const read = await request(app).get('/api/brain/workbench/drafts/00000000-0000-4000-8000-000000000001');
    const write = await request(app).post('/api/brain/workbench/ideas/idea-1').send({ providerId: 'test', model: 'fixture', kind: 'story' });
    expect(read.body.code).toBe('IDEA_DRAFT_OPERATOR_REQUIRED');
    expect(write.body.code).toBe('IDEA_DRAFT_OPERATOR_REQUIRED');
    expect(f.read).not.toHaveBeenCalled();
    expect(f.queue).not.toHaveBeenCalled();
  });
});
