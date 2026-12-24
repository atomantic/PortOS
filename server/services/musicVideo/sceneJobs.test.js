import { describe, it, expect, vi } from 'vitest';

const jobs = vi.hoisted(() => ({ list: [] }));
vi.mock('../mediaJobQueue/index.js', () => ({
  listJobs: () => jobs.list,
  holdForJob: (j) => (j.status === 'queued' ? j.hold : undefined),
  transientRetryHoldUntil: (j) => (j.status === 'queued' && Number.isFinite(j.transientRetryAt) ? j.transientRetryAt : 0),
}));

const { listInFlightSceneJobs } = await import('./sceneJobs.js');

const job = (over) => ({ id: 'j', kind: 'image', status: 'running', params: { musicVideo: { projectId: 'p1', sceneId: 's1' } }, ...over });

describe('listInFlightSceneJobs (#10154)', () => {
  it('returns only this project\'s live scene frame/clip jobs', () => {
    jobs.list = [
      job({ id: 'a', status: 'running' }),
      job({ id: 'b', kind: 'video', status: 'queued', params: { musicVideo: { projectId: 'p1', sceneId: 's2', tier: 'final' } } }),
      job({ id: 'upscale', kind: 'video-upscale' }),
      job({ id: 'done', status: 'completed' }),
      job({ id: 'failed', status: 'failed' }),
      job({ id: 'other-project', params: { musicVideo: { projectId: 'p2', sceneId: 's1' } } }),
      job({ id: 'cast-sets', params: { musicVideo: { projectId: 'p1', key: 'cast-1' } } }),
      job({ id: 'untagged', params: {} }),
      job({ id: 'audio', kind: 'audio' }),
    ];
    expect(listInFlightSceneJobs('p1')).toEqual([
      { jobId: 'a', lane: 'image', sceneId: 's1', status: 'running' },
      { jobId: 'b', lane: 'video', sceneId: 's2', status: 'queued', label: 'local', tier: 'final' },
      { jobId: 'upscale', lane: 'upscale', sceneId: 's1', status: 'running' },
    ]);
  });

  it('names where each clip renders, so a shot rendering on two providers shows both', () => {
    const tag = { musicVideo: { projectId: 'p1', sceneId: 's1' } };
    jobs.list = [
      job({ id: 'local', kind: 'video', params: { ...tag, mode: 'image' } }),
      job({ id: 'grok', kind: 'video', status: 'queued', params: { ...tag, mode: 'grok' } }),
      job({ id: 'peer', kind: 'video', params: { ...tag, mode: 'fal', remoteMedia: { wireVersion: 1 } } }),
    ];
    expect(listInFlightSceneJobs('p1').map((j) => [j.jobId, j.sceneId, j.label])).toEqual([
      ['local', 's1', 'local'], ['grok', 's1', 'grok'], ['peer', 's1', 'peer'],
    ]);
  });

  it('marks a held render with its hold and a parked busy-provider retry with its wake time (#24705)', () => {
    const tag = { musicVideo: { projectId: 'p1', sceneId: 's1' } };
    jobs.list = [
      job({ id: 'held', status: 'queued', params: tag, hold: { id: 'hold-1', cause: 'Tool unavailable', scope: 'lane' } }),
      job({ id: 'busy', status: 'queued', params: tag, transientRetryAt: Date.parse('2026-12-01T14:05:00.000Z') }),
      job({ id: 'running', status: 'running', params: tag, hold: { id: 'hold-1', cause: 'Tool unavailable' } }),
    ];
    expect(listInFlightSceneJobs('p1')).toEqual([
      { jobId: 'held', lane: 'image', sceneId: 's1', status: 'queued', held: { holdId: 'hold-1', cause: 'Tool unavailable' } },
      { jobId: 'busy', lane: 'image', sceneId: 's1', status: 'queued', waitingUntil: '2026-12-01T14:05:00.000Z' },
      { jobId: 'running', lane: 'image', sceneId: 's1', status: 'running' },
    ]);
  });
});
