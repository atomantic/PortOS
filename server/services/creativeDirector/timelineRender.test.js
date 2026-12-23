import { describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/fileUtils.js', async importOriginal => ({
  ...await importOriginal(),
  sleep: () => new Promise(resolve => setTimeout(resolve, 10)),
}));

import {
  ensureTimelineProject,
  publishVideoToCollection,
  waitForTimelineRenderJob,
} from './timelineRender.js';

describe('ensureTimelineProject', () => {
  it('reuses an existing persisted timeline project without creating a new one', async () => {
    const timeline = {
      getProject: vi.fn(async id => ({ id, name: 'Existing' })),
      createProject: vi.fn(),
    };
    const result = await ensureTimelineProject(
      { id: 'proj-1', name: 'Sample Cut', timelineProjectId: 'tl-existing' },
      timeline,
    );
    expect(result).toEqual({ timelineProject: { id: 'tl-existing', name: 'Existing' }, created: false });
    expect(timeline.getProject).toHaveBeenCalledWith('tl-existing');
    expect(timeline.createProject).not.toHaveBeenCalled();
  });

  it('creates a fresh timeline project when timelineProjectId is absent or missing', async () => {
    const timeline = {
      getProject: vi.fn(async () => null),
      createProject: vi.fn(async name => ({ id: 'tl-new', name })),
    };
    const result = await ensureTimelineProject(
      { id: 'proj-1', name: 'Sample Cut', timelineProjectId: 'tl-gone' },
      timeline,
    );
    expect(result).toEqual({ timelineProject: { id: 'tl-new', name: 'Sample Cut — Final Cut' }, created: true });
    expect(timeline.createProject).toHaveBeenCalledWith('Sample Cut — Final Cut');
  });

  it('rejects a failed read without creating a replacement project', async () => {
    const timeline = {
      getProject: vi.fn(async () => { throw new Error('read failed'); }),
      createProject: vi.fn(),
    };
    await expect(ensureTimelineProject({ id: 'proj-1', timelineProjectId: 'tl-1' }, timeline)).rejects.toThrow('read failed');
    expect(timeline.createProject).not.toHaveBeenCalled();
  });
});

describe('waitForTimelineRenderJob', () => {
  it('returns immediately when initialEntry is already resolved', async () => {
    const loadHistory = vi.fn();
    const outcome = await waitForTimelineRenderJob('job-1', {
      timeline: { getRenderJobStatus: vi.fn() },
      loadHistory,
      initialEntry: { id: 'job-1', filename: 'cut.mp4' },
    });
    expect(outcome).toEqual({ status: 'completed', entry: { id: 'job-1', filename: 'cut.mp4' } });
    expect(loadHistory).not.toHaveBeenCalled();
  });

  it('polls until the matching jobId lands in history while ignoring unrelated entries and transient read errors', async () => {
    let polls = 0;
    const loadHistory = vi.fn(async () => {
      polls += 1;
      if (polls === 1) throw new Error('transient read error');
      if (polls === 2) return [{ id: 'stale-job', filename: 'old.mp4' }];
      return [{ id: 'stale-job', filename: 'old.mp4' }, { id: 'job-2', filename: 'fresh.mp4' }];
    });
    const outcome = await waitForTimelineRenderJob('job-2', {
      timeline: { getRenderJobStatus: () => ({ status: 'running' }) },
      loadHistory,
      pollMs: 10,
      ignoreHistoryErrors: true,
    });
    expect(outcome).toEqual({ status: 'completed', entry: { id: 'job-2', filename: 'fresh.mp4' } });
    expect(loadHistory).toHaveBeenCalledTimes(3);
  });

  it('fast-fails when the render job reports error or canceled', async () => {
    const outcome = await waitForTimelineRenderJob('job-err', {
      timeline: { getRenderJobStatus: () => ({ status: 'error', error: 'ffmpeg exited 1' }) },
      loadHistory: vi.fn(async () => []),
      pollMs: 10,
    });
    expect(outcome).toEqual({ status: 'failed', jobStatus: { status: 'error', error: 'ffmpeg exited 1' } });
  });

  it('cancels and drains the render when superseded with cancelOnAbort', async () => {
    let status = 'running';
    let checks = 0;
    const cancelRender = vi.fn(() => {
      status = 'canceled';
      return true;
    });
    const outcome = await waitForTimelineRenderJob('job-sup', {
      timeline: { getRenderJobStatus: () => ({ status }), cancelRender },
      loadHistory: vi.fn(async () => []),
      isCurrent: async () => {
        checks += 1;
        return checks < 2;
      },
      pollMs: 10,
      cancelOnAbort: true,
    });
    expect(outcome).toEqual({ status: 'superseded' });
    expect(cancelRender).toHaveBeenCalledTimes(1);
    expect(cancelRender).toHaveBeenCalledWith('job-sup');
  });

  it('cancels and reports timeout when deadline expires before the entry lands', async () => {
    let status = 'running';
    const cancelRender = vi.fn(() => {
      status = 'canceled';
      return true;
    });
    const outcome = await waitForTimelineRenderJob('job-to', {
      timeline: { getRenderJobStatus: () => ({ status }), cancelRender },
      loadHistory: vi.fn(async () => []),
      pollMs: 10,
      timeoutMs: 25,
      cancelOnAbort: true,
    });
    expect(outcome).toEqual({ status: 'timeout' });
    expect(cancelRender).toHaveBeenCalledWith('job-to');
  });
});

describe('publishVideoToCollection', () => {
  it('suppresses ERR_DUPLICATE only when ignoreDuplicate is enabled', async () => {
    const dupError = Object.assign(new Error('duplicate'), { code: 'ERR_DUPLICATE' });
    const addItem = vi.fn().mockRejectedValue(dupError);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await publishVideoToCollection('coll-1', 'vid-1', { addItem, ignoreDuplicate: true, logPrefix: 'test-ignore' });
      expect(log).not.toHaveBeenCalled();

      await publishVideoToCollection('coll-1', 'vid-1', { addItem, ignoreDuplicate: false, logPrefix: 'test-warn' });
      expect(log).toHaveBeenCalledWith('⚠️ test-warn: duplicate');
    } finally {
      log.mockRestore();
    }
  });
});
