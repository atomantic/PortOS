import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const cancelQueuedMusicVideoSceneJobs = vi.fn();
const retryFailedMusicVideoSceneJobs = vi.fn();
const deleteMediaJob = vi.fn();
vi.mock('../../../services/apiMusicVideo.js', () => ({
  cancelQueuedMusicVideoSceneJobs: (...a) => cancelQueuedMusicVideoSceneJobs(...a),
  retryFailedMusicVideoSceneJobs: (...a) => retryFailedMusicVideoSceneJobs(...a),
}));
vi.mock('../../../services/apiMediaJobs', () => ({ deleteMediaJob: (...a) => deleteMediaJob(...a) }));
vi.mock('../../ui/Toast');

const { default: toast } = await import('../../ui/Toast');
const { default: RendersStrip } = await import('./RendersStrip.jsx');

const project = { id: 'p1', scenes: [{ sceneId: 's1', order: 0, label: 'Intro' }, { sceneId: 's2', order: 1, sectionLabel: 'Chorus' }] };
const failedJob = (jobId, sceneId, over = {}) => ({ jobId, lane: 'image', sceneId, slot: 'start', status: 'failed', error: 'provider said no', at: '2026-12-01T10:00:00.000Z', ...over });
const renders = { queued: 3, running: 1, failed: [failedJob('f1', 's1'), failedJob('f2', 's2', { slot: 'clip', lane: 'video' }), failedJob('c1', 's2', { status: 'canceled', error: 'Canceled before start' })] };

const setup = (props = {}) => {
  const onRenders = vi.fn();
  render(<RendersStrip project={project} renders={renders} onRenders={onRenders} {...props} />);
  return { onRenders };
};

beforeEach(() => {
  cancelQueuedMusicVideoSceneJobs.mockReset().mockResolvedValue({ canceled: 3 });
  retryFailedMusicVideoSceneJobs.mockReset().mockResolvedValue({ retried: 2, skipped: 0, failed: 0 });
  deleteMediaJob.mockReset().mockResolvedValue({ ok: true });
  vi.mocked(toast.success).mockClear();
  vi.mocked(toast.error).mockClear();
});

describe('RendersStrip (#24583)', () => {
  it('renders nothing before the list is read and nothing when the project has no renders', () => {
    const { container } = render(<RendersStrip project={project} renders={null} />);
    expect(container.firstChild).toBeNull();
    const idle = render(<RendersStrip project={project} renders={{ queued: 0, running: 0, failed: [] }} />);
    expect(idle.container.firstChild).toBeNull();
  });

  it('shows the queued, running, failed and canceled counts and the optimistic kickoff count', () => {
    setup({ submitting: 2 });
    expect(screen.getByRole('status', { name: 'Renders' }).textContent).toContain('Renders: Submitting 2… · 3 queued · 1 running · 2 failed · 1 canceled');
  });

  it('lists the failed shots by name, linked to their shot, with the error', () => {
    setup();
    expect(screen.queryByRole('link', { name: 'Intro' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Failed shots/ }));
    expect(screen.getByRole('link', { name: 'Intro' }).getAttribute('href')).toBe('#scene-s1');
    const chorus = screen.getAllByRole('link', { name: 'Chorus' });
    expect(chorus[0].getAttribute('href')).toBe('#scene-s2');
    expect(chorus[0].closest('li').textContent).toContain('clip · failed: provider said no');
    expect(chorus[1].closest('li').textContent).toContain('canceled: Canceled before start');
  });

  it('Cancel queued asks first and cancels only after the confirm', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    expect(cancelQueuedMusicVideoSceneJobs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Keep' }));
    expect(screen.queryByRole('group')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued' }));
    await waitFor(() => expect(cancelQueuedMusicVideoSceneJobs).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Canceled 3 queued renders'));
  });

  it('Retry failed submits at once and reports what it skipped', async () => {
    retryFailedMusicVideoSceneJobs.mockResolvedValue({ retried: 1, skipped: 1, failed: 0 });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(retryFailedMusicVideoSceneJobs).toHaveBeenCalledWith('p1'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Retrying 1 render · 1 skipped (already rendering, newer take or shot removed)'));
  });

  it('Retry failed reports renders the queue refused as an error', async () => {
    retryFailedMusicVideoSceneJobs.mockResolvedValue({ retried: 0, skipped: 0, failed: 2 });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Retrying 0 renders · 2 could not be queued'));
  });

  it('Retry failed names the first refusal', async () => {
    retryFailedMusicVideoSceneJobs.mockResolvedValue({ retried: 0, skipped: 0, failed: 2, reason: 'This shot changed since the render failed. Render it again from its card.' });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Retry failed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Retrying 0 renders · 2 could not be queued (This shot changed since the render failed. Render it again from its card.)'));
  });

  it('Clear failed asks first, deletes each row and drops the cleared ones from the list', async () => {
    deleteMediaJob.mockImplementation(async (id) => {
      if (id === 'f2') throw Object.assign(new Error('Job is still running'), { status: 409 });
      return { ok: true };
    });
    const { onRenders } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    expect(deleteMediaJob).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    await waitFor(() => expect(deleteMediaJob).toHaveBeenCalledTimes(3));
    expect(deleteMediaJob).toHaveBeenCalledWith('f1', { silent: true });
    const update = onRenders.mock.calls[0][0];
    expect(update(renders).failed.map((job) => job.jobId)).toEqual(['f2']);
    expect(update(null)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith('1 render could not be cleared');
  });

  it('treats a row another tab already removed as cleared', async () => {
    deleteMediaJob.mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
    const { onRenders } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    await waitFor(() => expect(onRenders).toHaveBeenCalled());
    expect(onRenders.mock.calls[0][0](renders).failed).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
