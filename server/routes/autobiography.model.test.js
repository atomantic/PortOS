import { describe, expect, it, vi, beforeEach } from 'vitest';
import express from '../lib/http/index.js';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const service = vi.hoisted(() => ({
  generateFollowUps: vi.fn(),
  weaveChainNarrative: vi.fn(),
  evaluateStory: vi.fn()
}));
vi.mock('../services/autobiography.js', () => service);

const { default: autobiographyRoutes } = await import('./autobiography.js');

const app = express();
app.use(express.json());
app.use('/api/digital-twin/autobiography', autobiographyRoutes);
app.use(errorMiddleware);
const post = (path, body) => request(app).post(`/api/digital-twin/autobiography/stories/s1/${path}`).send(body);

describe('autobiography model-backed routes pass the chosen provider, model and effort', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['follow-ups', 'generateFollowUps', { followUps: ['Q?'] }],
    ['weave', 'weaveChainNarrative', { narrative: 'N', storyCount: 1 }],
    ['evaluate', 'evaluateStory', { evaluation: {} }]
  ])('%s forwards the pick', async (path, fn, result) => {
    service[fn].mockResolvedValue(result);

    const res = await post(path, { providerId: 'p1', model: 'm1', effort: 'high' });

    expect(res.status).toBe(200);
    expect(service[fn]).toHaveBeenCalledWith('s1', { providerId: 'p1', model: 'm1', effort: 'high' });
  });

  it('falls back to the active provider when no pick is sent and rejects an empty model', async () => {
    service.generateFollowUps.mockResolvedValue({ followUps: ['Q?'] });

    expect((await post('follow-ups', {})).status).toBe(200);
    expect(service.generateFollowUps).toHaveBeenCalledWith('s1', {});
    expect((await post('follow-ups', { model: '' })).status).toBe(400);
  });
});
