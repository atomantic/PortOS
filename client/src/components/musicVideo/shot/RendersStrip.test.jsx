import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const cancelQueuedMusicVideoSceneJobs = vi.fn();
const retryFailedMusicVideoSceneJobs = vi.fn();
const deleteFailedCanceledMediaJobs = vi.fn();
const resumeMediaHold = vi.fn();
vi.mock('../../../services/apiMusicVideo.js', () => ({
  cancelQueuedMusicVideoSceneJobs: (...a) => cancelQueuedMusicVideoSceneJobs(...a),
  retryFailedMusicVideoSceneJobs: (...a) => retryFailedMusicVideoSceneJobs(...a),
}));
vi.mock('../../../services/apiMediaJobs', () => ({
  deleteFailedCanceledMediaJobs: (...a) => deleteFailedCanceledMediaJobs(...a),
  resumeMediaHold: (...a) => resumeMediaHold(...a),
}));
vi.mock('../../ui/Toast');

const { default: toast } = await import('../../ui/Toast');
const { default: RendersStrip } = await import('./RendersStrip.jsx');
const { formatTimeOfDay } = await import('../../../lib/formatters.js');

const project = { id: 'p1', scenes: [{ sceneId: 's1', order: 0, label: 'Intro' }, { sceneId: 's2', order: 1, sectionLabel: 'Chorus' }] };
const failedJob = (jobId, sceneId, over = {}) => ({ jobId, lane: 'image', sceneId, slot: 'start', status: 'failed', error: 'provider said no', at: '2026-12-01T10:00:00.000Z', retryCostUsd: 0, ...over });
const renders = { queued: 3, running: 1, failed: [failedJob('f1', 's1'), failedJob('f2', 's2', { slot: 'clip', lane: 'video' }), failedJob('c1', 's2', { status: 'canceled', error: 'Canceled before start' })] };

const setup = (props = {}) => {
  const onRenders = vi.fn();
  render(<RendersStrip project={project} renders={renders} onRenders={onRenders} {...props} />);
  return { onRenders };
};

beforeEach(() => {
  cancelQueuedMusicVideoSceneJobs.mockReset().mockResolvedValue({ canceled: 3 });
  retryFailedMusicVideoSceneJobs.mockReset().mockResolvedValue({ retried: 2, skipped: 0, failed: 0 });
  deleteFailedCanceledMediaJobs.mockReset().mockResolvedValue({ deletedIds: [], skipped: 0 });
  resumeMediaHold.mockReset().mockResolvedValue({ resumed: true });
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

  it('Retry failed says what the click costs, without the canceled renders (#26763)', () => {
    const label = (...costs) => {
      const failed = [...costs.map((retryCostUsd, i) => failedJob(`f${i}`, 's1', { retryCostUsd })), failedJob('c1', 's2', { status: 'canceled', retryCostUsd: 9 })];
      const { unmount } = render(<RendersStrip project={project} renders={{ failed }} />);
      const text = screen.getByRole('button', { name: /^Retry failed/ }).textContent;
      unmount();
      return text;
    };
    expect(label(0, 0)).toBe('Retry failed');
    expect(label(0.45, 0.75, 0)).toBe('Retry failed · about $1.20');
    expect(label(1.2, null)).toBe('Retry failed · about $1.20 + unknown');
    expect(label(0, null)).toBe('Retry failed · price unknown');
    // A row whose price was not read yet is not free.
    expect(label(undefined)).toBe('Retry failed · price unknown');
  });

  it('Clear failed asks first, then sends one project-scoped request per kind and drops the cleared rows', async () => {
    deleteFailedCanceledMediaJobs.mockImplementation(async (kind) => (kind === 'image' ? { deletedIds: ['f1'], skipped: 0 } : { deletedIds: [], skipped: 2 }));
    const { onRenders } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    expect(deleteFailedCanceledMediaJobs).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    await waitFor(() => expect(deleteFailedCanceledMediaJobs).toHaveBeenCalledTimes(2));
    expect(deleteFailedCanceledMediaJobs).toHaveBeenCalledWith('image', { projectId: 'p1', silent: true });
    expect(deleteFailedCanceledMediaJobs).toHaveBeenCalledWith('video', { projectId: 'p1', silent: true });
    const update = onRenders.mock.calls[0][0];
    expect(update(renders).failed.map((job) => job.jobId)).toEqual(['f2', 'c1']);
    expect(update(null)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith('2 renders could not be cleared');
  });

  it('keeps the failed rows and says so when a clear request is refused', async () => {
    deleteFailedCanceledMediaJobs.mockRejectedValue(Object.assign(new Error('nope'), { status: 500 }));
    const { onRenders } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    await waitFor(() => expect(onRenders).toHaveBeenCalled());
    expect(onRenders.mock.calls[0][0](renders).failed).toHaveLength(3);
    expect(toast.error).toHaveBeenCalledWith('3 renders could not be cleared (nope)');
  });

  it('says why a paid clip that can still be fetched stays after Clear failed', async () => {
    deleteFailedCanceledMediaJobs.mockResolvedValue({ deletedIds: [], skipped: 1 });
    setup({ renders: { failed: [failedJob('f1', 's1', { lane: 'video', slot: 'clip', collectable: true })] } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear failed' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('1 render could not be cleared (a paid clip can still be fetched)'));
  });

  it('says nothing about holds or waits when the queue reports none', () => {
    setup();
    expect(screen.queryByText(/Held:/)).toBeNull();
    expect(screen.queryByText(/Provider busy/)).toBeNull();
  });

  it('shows one line per hold with a Resume that calls the hold resume and drops the line (#24705)', async () => {
    const held = { ...renders, holds: [{ holdId: 'h1', cause: 'image_edit tool is not available' }, { holdId: 'h2', cause: 'Sign-in required' }] };
    const { onRenders } = setup({ renders: held });
    expect(screen.getByText('Held: image_edit tool is not available')).toBeTruthy();
    expect(screen.getByText('Held: Sign-in required')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: 'Resume' })[0]);
    await waitFor(() => expect(resumeMediaHold).toHaveBeenCalledWith('h1'));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Held renders resumed'));
    expect(onRenders.mock.calls[0][0](held).holds).toEqual([{ holdId: 'h2', cause: 'Sign-in required' }]);
    expect(onRenders.mock.calls[0][0](null)).toBeNull();
  });

  it('keeps a hold on screen and leaves the list alone when the resume is refused', async () => {
    resumeMediaHold.mockRejectedValue(new Error('Hold no longer exists'));
    const { onRenders } = setup({ renders: { ...renders, holds: [{ holdId: 'h1', cause: 'Sign-in required' }] } });
    fireEvent.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(resumeMediaHold).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy());
    expect(onRenders).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('names when a busy provider is tried again', () => {
    const nextTryAt = '2026-12-01T14:05:00.000Z';
    setup({ renders: { ...renders, nextTryAt } });
    expect(screen.getByText(`Provider busy: next try at ${formatTimeOfDay(nextTryAt)}`)).toBeTruthy();
  });
});
