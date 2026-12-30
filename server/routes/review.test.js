import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware, ServerError } from '../lib/errorHandler.js';

const buildQueue = vi.fn();
const resolveQueueItem = vi.fn();
const triageQueueItem = vi.fn();
const promoteAskQueueItem = vi.fn();
const ciProof = vi.fn();
const ciApply = vi.fn();
const ciPreview = vi.fn();
const claimQueueDelivery = vi.fn();
const createItem = vi.fn();
const updateItem = vi.fn();
const checkPassword = vi.fn();
const recordLoginFailure = vi.fn();
const clearLoginFailures = vi.fn();
const isLoginRateLimited = vi.fn();
vi.mock('../services/requiredCiMigrationReview.js', () => ({
  proposeRequiredCiMigration: ciProof,
  approveRequiredCiMigration: ciApply,
  getRequiredCiMigrationPreview: ciPreview,
}));
vi.mock('../services/reviewQueueDelivery.js', () => ({ claimQueueDelivery }));
vi.mock('../services/auth.js', () => ({
  isLoginRateLimited, verifyPassword: checkPassword, recordLoginFailure, clearLoginFailures,
}));
const MAX_REVIEW_QUEUE_SNOOZE_MS = 30 * 24 * 60 * 60 * 1000;

vi.mock('../services/review.js', () => ({ createItem, updateItem, reviewEvents: { emit: vi.fn() } }));
vi.mock('../services/reviewQueue.js', () => ({
  buildQueue,
  MAX_REVIEW_QUEUE_SNOOZE_MS,
  resolveQueueItem,
  triageQueueItem,
  promoteAskQueueItem,
}));

const { default: routes } = await import('./review.js');
const { reviewEvents } = await import('../services/review.js');

const makeApp = (auth) => {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.portosAuthContext = auth; next(); });
  app.use('/api/review', routes);
  app.use(errorMiddleware);
  return app;
};

beforeEach(() => {
  vi.clearAllMocks();
  checkPassword.mockReset();
  isLoginRateLimited.mockReturnValue(false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('removed stored-item routes', () => {
  it.each([
    ['get', '/api/review/items'],
    ['get', '/api/review/counts'],
    ['post', '/api/review/items/example-item/complete'],
    ['post', '/api/review/items/example-item/dismiss'],
    ['post', '/api/review/items/bulk-status'],
  ])('%s %s is gone', async (method, path) => {
    expect((await request(makeApp())[method](path)).status).toBe(404);
  });
});

describe('GET /api/review/queue', () => {
  it('passes the requested page through without reapplying the old source cap', async () => {
    const items = Array.from({ length: 40 }, (_, index) => ({ id: `brain:b${index}` }));
    buildQueue.mockResolvedValue({
      items,
      total: 40,
      totalsBySource: { brain: 40 },
      sources: { brain: { total: 40, shown: 40, availability: 'available', error: null, truncation: false } },
      nextCursor: null,
      partial: false,
    });

    const response = await request(makeApp()).get('/api/review/queue?limit=40');

    expect(response.status).toBe(200);
    expect(response.body.items).toHaveLength(40);
    expect(buildQueue).toHaveBeenCalledWith({ limit: 40, cursor: undefined, query: {} });
  });

  it('rejects invalid pagination before the queue service is called', async () => {
    const response = await request(makeApp()).get('/api/review/queue?limit=0');

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(buildQueue).not.toHaveBeenCalled();
  });

});

describe('POST /api/review/queue/resolve', () => {
  it('rejects unsupported mutation operations before the service is called', async () => {
    const response = await request(makeApp())
      .post('/api/review/queue/resolve')
      .send({ id: 'memory:m1', operation: 'review' });

    expect(response.status).toBe(400);
    expect(resolveQueueItem).not.toHaveBeenCalled();
  });

});

describe('POST /api/review/queue/triage', () => {
  it('validates the snooze timestamp and forwards it to the queue service', async () => {
    const snoozedUntil = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    triageQueueItem.mockResolvedValue({ id: 'brain:b1', operation: 'snooze', triaged: true });

    const response = await request(makeApp())
      .post('/api/review/queue/triage')
      .send({ id: 'brain:b1', operation: 'snooze', snoozedUntil });

    expect(response.status).toBe(200);
    expect(triageQueueItem).toHaveBeenCalledWith('brain:b1', 'snooze', { snoozedUntil });
  });

  it('requires a timestamp for snooze and rejects timestamps on other operations', async () => {
    vi.useFakeTimers({ now: new Date('2026-09-20T10:00:00.000Z') });
    const missing = await request(makeApp())
      .post('/api/review/queue/triage')
      .send({ id: 'brain:b1', operation: 'snooze' });
    expect(missing.status).toBe(400);
    expect(triageQueueItem).not.toHaveBeenCalled();

    const extra = await request(makeApp())
      .post('/api/review/queue/triage')
      .send({ id: 'ask:a1', operation: 'dismiss', snoozedUntil: '2099-01-01T00:00:00.000Z' });
    expect(extra.status).toBe(400);
    expect(triageQueueItem).not.toHaveBeenCalled();

    const tooFar = await request(makeApp())
      .post('/api/review/queue/triage')
      .send({
        id: 'brain:b1',
        operation: 'snooze',
        snoozedUntil: new Date(Date.now() + MAX_REVIEW_QUEUE_SNOOZE_MS + 1).toISOString(),
      });
    expect(tooFar.status).toBe(400);
    expect(triageQueueItem).not.toHaveBeenCalled();
  });
});

describe('POST /api/review/queue/promote-ask', () => {
  const promote = (body) => request(makeApp()).post('/api/review/queue/promote-ask').send(body);

  it('announces the queue change after a promotion', async () => {
    promoteAskQueueItem.mockResolvedValue({ promoted: true });

    const response = await promote({ id: 'ask:a1', target: 'goal', goalId: 'example-goal' });

    expect(response.body).toEqual({ promoted: true });
    expect(promoteAskQueueItem).toHaveBeenCalledWith('ask:a1', 'goal', 'example-goal');
    expect(reviewEvents.emit).toHaveBeenCalledExactlyOnceWith('queue:changed');
  });

  it('announces nothing for an invalid request', async () => {
    const response = await promote({ id: 'ask:a1', target: 'goal' });

    expect(response.status).toBe(400);
    expect(promoteAskQueueItem).not.toHaveBeenCalled();
    expect(reviewEvents.emit).not.toHaveBeenCalled();
  });
});

describe('GET /api/review/required-ci-migrations/:id', () => {
  const get = () => request(makeApp()).get('/api/review/required-ci-migrations/example-id');

  it('returns the preview for the requested proposal', async () => {
    ciPreview.mockResolvedValueOnce({ revision: 'example-revision' });

    const response = await get();

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ revision: 'example-revision' });
    expect(ciPreview).toHaveBeenCalledExactlyOnceWith('example-id');
  });

  it('passes a stale proposal through with its status and code', async () => {
    ciPreview.mockRejectedValueOnce(new ServerError('Stale', { status: 409, code: 'CI_CHECK_MIGRATION_STALE' }));

    const response = await get();

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('CI_CHECK_MIGRATION_STALE');
  });
});

describe('POST /api/review/queue/delivery', () => {
  const deliver = (body) => request(makeApp()).post('/api/review/queue/delivery').send(body);

  it('claims a toast delivery and returns the verdict', async () => {
    claimQueueDelivery.mockResolvedValueOnce({ claimed: true });

    const response = await deliver({ id: 'product:daily-post', channel: 'push' });

    expect(response.body).toEqual({ claimed: true });
    expect(claimQueueDelivery).toHaveBeenCalledExactlyOnceWith('product:daily-post', 'toast');
  });

  it.each([{}, { id: '' }, { id: 'x'.repeat(501) }])('refuses an invalid body without claiming', async (body) => {
    expect((await deliver(body)).status).toBe(400);
    expect(claimQueueDelivery).not.toHaveBeenCalled();
  });
});

describe('POST /api/review/todo', () => {
  const create = (body) => request(makeApp()).post('/api/review/todo').send(body);

  it('creates a todo from the title and description only', async () => {
    createItem.mockResolvedValueOnce({ id: 'example-item' });

    const response = await create({ title: 'Example', type: 'alert', metadata: { referenceId: 'x' } });

    expect(response.status).toBe(201);
    expect(response.body).toEqual({ id: 'example-item' });
    expect(createItem).toHaveBeenCalledExactlyOnceWith({ type: 'todo', title: 'Example', description: '' });
  });

  it.each([{}, { title: '' }, { title: 'Example', description: 5 }])('refuses %j', async (body) => {
    expect((await create(body)).status).toBe(400);
    expect(createItem).not.toHaveBeenCalled();
  });
});

describe('PATCH /api/review/items/:id', () => {
  const update = (body) => request(makeApp()).patch('/api/review/items/example-item').send(body);

  it('forwards only the editable fields and returns the item', async () => {
    updateItem.mockResolvedValueOnce({ id: 'example-item', title: 'Renamed' });

    const response = await update({ title: 'Renamed', description: '', status: 'completed', type: 'alert' });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ id: 'example-item', title: 'Renamed' });
    expect(updateItem).toHaveBeenCalledExactlyOnceWith('example-item', { title: 'Renamed', description: '' });
  });

  it.each([{ title: '' }, { title: null }, { description: 'x'.repeat(5001) }])('refuses an invalid edit', async (body) => {
    expect((await update(body)).status).toBe(400);
    expect(updateItem).not.toHaveBeenCalled();
  });
});

describe('required check migration authority', () => {
  const owner = { enabled: true, authenticated: true, method: 'session', sessionId: 'owner-session' };
  const proposal = {
    appId: 'example-app', head: 'a'.repeat(40), pullNumber: 3, rulesetId: 5, add: ['Unit tests'], remove: 'Legacy',
  };
  const path = '/api/review/required-ci-migrations';
  const approval = { notificationId: '6d92fe21-9d0e-4750-9502-03c12a7efac0', revision: 'd'.repeat(64), password: 'example-password' };

  it('lets a delegated agent propose but never apply a repository rule edit', async () => {
    const app = makeApp({ ...owner, sessionLabel: 'agent' });
    ciProof.mockResolvedValue({ queued: true });
    const proposed = await request(app).post(path).send(proposal);
    expect(proposed.status).toBe(201);
    expect(ciProof).toHaveBeenCalledWith(proposal);
    const denied = await request(app).post(`${path}/apply`).set('Cookie', 'session=mock').send(approval);
    expect(denied.status).toBe(403);
    expect(checkPassword).not.toHaveBeenCalled();
    expect(ciApply).not.toHaveBeenCalled();
  });

  // Each case changes exactly one thing about a request that is otherwise accepted.
  it.each([
    ['no auth context', { auth: null }],
    ['auth turned off', { auth: { ...owner, enabled: false } }],
    ['an unauthenticated request', { auth: { ...owner, authenticated: false } }],
    ['a peer', { auth: { ...owner, method: 'peer' } }],
    ['a missing session id', { auth: { ...owner, sessionId: undefined } }],
    ['a labelled session', { auth: { ...owner, sessionLabel: 'agent-key' } }],
    ['a Bearer header', { bearer: true }],
    ['a missing Cookie header', { cookie: false }],
  ])('refuses approval from %s', async (_source, { auth = owner, bearer = false, cookie = true }) => {
    checkPassword.mockResolvedValue(true);
    const req = request(makeApp(auth ?? undefined)).post(`${path}/apply`);
    if (cookie) req.set('Cookie', 'session=mock');
    if (bearer) req.set('Authorization', 'Bearer mock');
    const response = await req.send(approval);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe('CI_CHECK_OWNER_REQUIRED');
    expect(checkPassword).not.toHaveBeenCalled();
    expect(ciApply).not.toHaveBeenCalled();
  });

  it('rate limits before checking the password or approving', async () => {
    isLoginRateLimited.mockReturnValue(true);
    checkPassword.mockResolvedValue(true);
    const response = await request(makeApp(owner)).post(`${path}/apply`).set('Cookie', 'session=mock').send(approval);
    expect(response.status).toBe(429);
    expect(response.body.code).toBe('AUTH_RATE_LIMITED');
    expect(checkPassword).not.toHaveBeenCalled();
    expect(clearLoginFailures).not.toHaveBeenCalled();
    expect(ciApply).not.toHaveBeenCalled();
  });

  it('requires fresh password confirmation and forwards only the bound approval identity', async () => {
    const app = makeApp(owner);
    const apply = () => request(app).post(`${path}/apply`).set('Cookie', 'session=mock').send(approval);
    checkPassword.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await apply()).status).toBe(403);
    expect(recordLoginFailure).toHaveBeenCalledTimes(1);
    expect(clearLoginFailures).not.toHaveBeenCalled();
    expect(ciApply).not.toHaveBeenCalled();
    ciApply.mockResolvedValueOnce({ applied: true });
    expect((await apply()).body).toEqual({ applied: true });
    expect(ciApply).toHaveBeenCalledWith(approval.notificationId, approval.revision);
    expect(clearLoginFailures).toHaveBeenCalledTimes(1);
    expect(recordLoginFailure).toHaveBeenCalledTimes(1);
  });

  it('does not accept caller-supplied rules or duplicate replacement names', async () => {
    const app = makeApp(owner);
    const raw = await request(app).post(path).send({ ...proposal, rules: [] });
    const duplicates = await request(app).post(path).send({ ...proposal, add: ['Unit tests', 'Unit tests'] });
    expect([raw.status, duplicates.status]).toEqual([400, 400]);
    expect(ciProof).not.toHaveBeenCalled();
  });
});
