import express from '../lib/http/index.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { request } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';

const planEraseHistoryItem = vi.fn();
const enqueueFalVideoErase = vi.fn();

vi.mock('../services/videoGen/falEraseJob.js', () => ({
  planEraseHistoryItem,
  enqueueFalVideoErase,
}));

const { default: eraseRouter } = await import('./videoGenErase.js');

const app = express();
app.use(express.json({ limit: '20mb' }));
app.use('/api/video-gen', eraseRouter);
app.use(errorMiddleware);

const VALID_ID = '00000000-0000-4000-8000-000000000001';
const SAMPLE_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8b0AAAAASUVORK5CYII=';

describe('videoGenErase routes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the read-only erase plan from GET /erase/:id/plan', async () => {
    planEraseHistoryItem.mockResolvedValue({
      method: 'fal-void', ready: true, estimatedCostUsd: 0.1, blocker: null,
    });
    const res = await request(app)
      .get(`/api/video-gen/erase/${VALID_ID}/plan?method=fal-void&startSec=1.5&endSec=5.5&hasMask=true`);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(planEraseHistoryItem).toHaveBeenCalledWith(VALID_ID, expect.objectContaining({
      method: 'fal-void', startSec: 1.5, endSec: 5.5, hasMask: true,
    }));
  });

  it('rejects POST /erase/:id when no mask, keypoints, or prompt target is supplied', async () => {
    const res = await request(app)
      .post(`/api/video-gen/erase/${VALID_ID}`)
      .send({ method: 'fal-void' });
    expect(res.status).toBe(400);
    expect(enqueueFalVideoErase).not.toHaveBeenCalled();
  });

  it('rejects POST /erase/:id when sceneId is sent without musicVideoProjectId', async () => {
    const res = await request(app)
      .post(`/api/video-gen/erase/${VALID_ID}`)
      .send({ method: 'fal-void', maskDataUrl: SAMPLE_PNG, sceneId: 'scene-1' });
    expect(res.status).toBe(400);
    expect(enqueueFalVideoErase).not.toHaveBeenCalled();
  });

  it('enqueues a validated erase job on POST /erase/:id', async () => {
    enqueueFalVideoErase.mockResolvedValue({ id: 'job-erase-1', status: 'queued' });
    const res = await request(app)
      .post(`/api/video-gen/erase/${VALID_ID}`)
      .send({
        method: 'fal-void',
        maskDataUrl: SAMPLE_PNG,
        prompt: 'Clean pavement and plywood wall',
        startSec: 1.5,
        endSec: 6.0,
        compositeMaskOnly: true,
        featherPx: 6,
        musicVideoProjectId: 'mv-example',
        sceneId: 's1',
      });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, job: { id: 'job-erase-1', status: 'queued' } });
    expect(enqueueFalVideoErase).toHaveBeenCalledWith(VALID_ID, expect.objectContaining({
      method: 'fal-void',
      maskDataUrl: SAMPLE_PNG,
      compositeMaskOnly: true,
      featherPx: 6,
      musicVideoProjectId: 'mv-example',
      sceneId: 's1',
    }));
  });
});
