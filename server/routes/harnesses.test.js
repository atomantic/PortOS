import { describe, it, expect, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';

const service = vi.hoisted(() => ({
  listHarnesses: vi.fn(),
  refreshHarnessModels: vi.fn(),
}));
vi.mock('../services/harnesses.js', () => service);

const stream = vi.hoisted(() => ({ streamHarnessAction: vi.fn(async (req, res) => res.json({ streamed: true })) }));
vi.mock('../services/harnessActionStream.js', () => stream);
const review = vi.hoisted(() => ({ getRuntimeUpdateReviewSnapshot: vi.fn() }));
const reference = vi.hoisted(() => ({ getHarnessUpdateReference: vi.fn(), takeHarnessUpdateTicket: vi.fn() }));
vi.mock('../services/runtimeUpdateReview.js', () => review);
vi.mock('../services/harnessUpdateReference.js', () => reference);

import { errorMiddleware } from '../lib/errorHandler.js';
import harnessRoutes from './harnesses.js';

function makeApp() {
  const app = express();
  app.use(express.json());
  // This router fixture starts after session verification. The host-control
  // suites mount both gates and exercise session verification itself.
  app.use((req, _res, next) => {
    req.portosAuthContext = { enabled: true, authenticated: true, method: 'session' };
    next();
  });
  app.use('/api/harnesses', harnessRoutes);
  app.use(errorMiddleware);
  return app;
}

describe('harness routes', () => {
  let app;

  beforeEach(() => {
    vi.clearAllMocks();
    stream.streamHarnessAction.mockImplementation(async (req, res) => res.json({ streamed: true }));
    service.listHarnesses.mockResolvedValue([{ id: 'opencode', label: 'OpenCode CLI' }]);
    review.getRuntimeUpdateReviewSnapshot.mockReturnValue({ items: [{ id: 'harness:opencode', harnessUpdate: { installedVersion: '1.2.3', candidateVersion: '1.2.4', updatable: true } }] });
    reference.getHarnessUpdateReference.mockResolvedValue({ state: 'unknown' });
    reference.takeHarnessUpdateTicket.mockReturnValue({ candidate: '1.2.4', identity: { path: '/fixture/cli' } });
    app = makeApp();
  });

  it('lists harnesses, passing ?fresh through to bypass both caches', async () => {
    expect((await request(app).get('/api/harnesses')).status).toBe(200);
    expect(service.listHarnesses).toHaveBeenCalledWith({ fresh: false });

    const res = await request(app).get('/api/harnesses?fresh=1');
    expect(res.status).toBe(200);
    expect(service.listHarnesses).toHaveBeenLastCalledWith({ fresh: true });
    expect(res.body.harnesses).toHaveLength(1);
  });

  it('defaults the action to install and forwards the named runtime', async () => {
    expect((await request(app).post('/api/harnesses/action?runtime=opencode')).status).toBe(200);
    expect(stream.streamHarnessAction).toHaveBeenCalledWith(
      expect.anything(), expect.anything(), { runtime: 'opencode', action: 'install' },
    );
  });

  it('rejects an action outside the enum without reaching the stream', async () => {
    // The enum is the boundary guard: an unvalidated verb would reach a table
    // lookup instead of failing as a plain 400.
    expect((await request(app).post('/api/harnesses/action?runtime=opencode&action=purge')).status).toBe(400);
    expect(stream.streamHarnessAction).not.toHaveBeenCalled();
  });

  it('rejects a missing runtime', async () => {
    expect((await request(app).post('/api/harnesses/action')).status).toBe(400);
    expect(stream.streamHarnessAction).not.toHaveBeenCalled();
  });

  it('returns reference data and only starts an inline update for the reviewed installed version', async () => {
    const info = await request(app).get('/api/harnesses/update-reference?runtime=opencode');
    expect(info.status).toBe(200);
    expect(info.headers['cache-control']).toBe('no-store');
    expect(reference.getHarnessUpdateReference).toHaveBeenCalledWith('opencode');
    const query = 'runtime=opencode&expectedVersion=1.2.3&candidateVersion=1.2.4&ticket=00000000-0000-4000-8000-000000000001';
    expect((await request(app).post(`/api/harnesses/review-update?${query}`)).status).toBe(200);
    expect(reference.takeHarnessUpdateTicket).toHaveBeenCalledWith('opencode', '00000000-0000-4000-8000-000000000001', '1.2.3', '1.2.4');
    expect(stream.streamHarnessAction).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      runtime: 'opencode', action: 'update', requireSupervisor: true, expectedVersion: '1.2.3',
      reviewed: { candidate: '1.2.4', identity: { path: '/fixture/cli' } },
    });
    stream.streamHarnessAction.mockClear();
    expect((await request(app).post(`/api/harnesses/review-update?${query.replace('expectedVersion=1.2.3', 'expectedVersion=1.2.2')}`)).status).toBe(409);
    expect((await request(app).post(`/api/harnesses/review-update?${query.replace('candidateVersion=1.2.4', 'candidateVersion=1.2.5')}`)).status).toBe(409);
    reference.takeHarnessUpdateTicket.mockReturnValue(null);
    expect((await request(app).post(`/api/harnesses/review-update?${query}`)).status).toBe(409);
    expect((await request(app).post(`/api/harnesses/review-update?${query.replace('ticket=00000000-0000-4000-8000-000000000001', 'ticket=invalid')}`)).status).toBe(400);
    expect(stream.streamHarnessAction).not.toHaveBeenCalled();
  });

  it('surfaces a refusal as a 409 carrying the service reason verbatim', async () => {
    // "signed out" / "cannot list models" are host states, not server faults —
    // and the page renders the sentence, so it must survive the round trip.
    service.refreshHarnessModels.mockResolvedValue({ ok: false, reason: 'Sign in first.', models: [], updated: [] });

    const res = await request(app).post('/api/harnesses/models/refresh?runtime=opencode');

    expect(res.status).toBe(409);
    expect(JSON.stringify(res.body)).toContain('Sign in first.');
    expect(service.refreshHarnessModels.mock.calls[0][0]).toBe('opencode');
  });
});

describe('harness query validation', () => {
  it('GET / 400s on a repeated fresh key and never lists harnesses', async () => {
    service.listHarnesses.mockClear();
    const res = await request(makeApp()).get('/api/harnesses?fresh=1&fresh=0');
    expect(res.status).toBe(400);
    expect(service.listHarnesses).not.toHaveBeenCalled();
  });

  it('POST /action 400s when runtime is missing and never streams', async () => {
    stream.streamHarnessAction.mockClear();
    const res = await request(makeApp()).post('/api/harnesses/action?action=update');
    expect(res.status).toBe(400);
    expect(stream.streamHarnessAction).not.toHaveBeenCalled();
  });

  it('POST /models/refresh 400s when runtime is repeated and never refreshes', async () => {
    service.refreshHarnessModels.mockClear();
    const res = await request(makeApp()).post('/api/harnesses/models/refresh?runtime=a&runtime=b');
    expect(res.status).toBe(400);
    expect(service.refreshHarnessModels).not.toHaveBeenCalled();
  });
});
