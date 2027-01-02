import { beforeEach, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import routes from './upstreamScreen.js';
import { allowUpstreamFindings, getAppById } from '../../services/apps.js';
import { checkUpstreamRepo, latestUpstreamRepoScreen } from '../../services/upstreamScreening.js';

vi.mock('../../services/apps.js', () => ({ getAppById: vi.fn(), allowUpstreamFindings: vi.fn() }));
vi.mock('../../services/upstreamScreening.js', () => ({ checkUpstreamRepo: vi.fn(), latestUpstreamRepoScreen: vi.fn() }));

const url = '/api/apps/widget/upstream-screen';
const key = 'a'.repeat(32);
const result = { sha: 'b'.repeat(40), held: true, findings: [] };
let app;
beforeEach(() => {
  vi.resetAllMocks();
  app = express();
  app.use(express.json());
  app.use('/api/apps', routes);
  app.use(errorMiddleware);
  getAppById.mockResolvedValue({ id: 'widget', contributionMode: 'upstream', repoPath: '/repo/widget' });
});

it('reads the last result without running a check, and runs one on request', async () => {
  latestUpstreamRepoScreen.mockResolvedValue(null);
  checkUpstreamRepo.mockResolvedValue(result);
  expect((await request(app).get(url)).body).toEqual({ result: null });
  expect(checkUpstreamRepo).not.toHaveBeenCalled();
  expect((await request(app).post(`${url}/check`)).body).toEqual({ result });
});

it('saves a decision only for well-formed finding keys', async () => {
  latestUpstreamRepoScreen.mockResolvedValue({ ...result, held: false });
  expect((await request(app).post(`${url}/allow`).send({ keys: [] })).status).toBe(400);
  expect((await request(app).post(`${url}/allow`).send({ keys: ['not-a-key'] })).status).toBe(400);
  expect(allowUpstreamFindings).not.toHaveBeenCalled();
  expect((await request(app).post(`${url}/allow`).send({ keys: [key] })).body.result.held).toBe(false);
  expect(allowUpstreamFindings).toHaveBeenCalledWith('widget', [key]);
});

it('refuses a repository check of an app that works in its own repository', async () => {
  getAppById.mockResolvedValue({ id: 'widget', repoPath: '/repo/widget' });
  expect((await request(app).post(`${url}/check`)).status).toBe(409);
  expect(checkUpstreamRepo).not.toHaveBeenCalled();
  // Its issues can still be held, so a decision on one is accepted.
  expect((await request(app).post(`${url}/allow`).send({ keys: [key] })).status).toBe(200);
});
