import { toast, getVideoGenModelContext, getTopazJobStatus, cancelTopazRemoteJob, recoverTopazJob, listLorasFull, listImageModels, getGpuQuietHours, socketEmit, emitSocket } from './MediaJobsQueue.testFixtures.jsx';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

// Mock the media-jobs API so the queue renders a controlled job list without
// the network. The socket resource fetches once on mount.
const listQueueMediaJobs = vi.fn();
const cancelMediaJob = vi.fn();
const getMediaJob = vi.fn();
const cancelQueuedMediaJobs = vi.fn();
const runMediaJobNow = vi.fn();
const deleteFailedCanceledMediaJobs = vi.fn();
const retryMediaJob = vi.fn();
const previewMediaJobRetry = vi.fn();
const resumeMediaHold = vi.fn();
const listMediaHolds = vi.fn();
const bypassMediaJobGpuQuietHours = vi.fn();
vi.mock('../../services/apiMediaJobs.js', () => ({
  listQueueMediaJobs: (...a) => listQueueMediaJobs(...a),
  cancelMediaJob: (...a) => cancelMediaJob(...a),
  getMediaJob: (...a) => getMediaJob(...a),
  cancelQueuedMediaJobs: (...a) => cancelQueuedMediaJobs(...a),
  deleteMediaJob: vi.fn(),
  deleteFailedCanceledMediaJobs: (...a) => deleteFailedCanceledMediaJobs(...a),
  retryMediaJob: (...a) => retryMediaJob(...a),
  previewMediaJobRetry: (...a) => previewMediaJobRetry(...a),
  runMediaJobNow: (...a) => runMediaJobNow(...a),
  bypassMediaJobGpuQuietHours: (...args) => bypassMediaJobGpuQuietHours(...args),
  resumeMediaHold: (...a) => resumeMediaHold(...a),
  listMediaHolds: (...a) => listMediaHolds(...a),
}));

import MediaJobsQueue from './MediaJobsQueue';
import { MemoryRouter } from '../../lib/router/index.js';
import { expandReel } from '../../test/mediaJobsQueueFixtures.js';

beforeEach(() => {
  listQueueMediaJobs.mockReset();
  getGpuQuietHours.mockReset().mockResolvedValue({ reservation: { reserved: false } });
  bypassMediaJobGpuQuietHours.mockReset().mockResolvedValue({ bypassed: true });
  previewMediaJobRetry.mockReset().mockResolvedValue({ sentPrompt: 'Example' });
  socketEmit.mockClear();
  cancelMediaJob.mockReset().mockResolvedValue({ ok: true, status: 'canceling' });
  cancelQueuedMediaJobs.mockReset();
  getMediaJob.mockReset().mockRejectedValue(Object.assign(new Error('Not found'), { status: 404 }));
  runMediaJobNow.mockReset();
  getTopazJobStatus.mockReset();
  cancelTopazRemoteJob.mockReset();
  recoverTopazJob.mockReset();
  deleteFailedCanceledMediaJobs.mockReset();
  toast.mockClear();
  toast.success.mockClear();
  toast.error.mockClear();
  listMediaHolds.mockReset().mockResolvedValue([]);
  resumeMediaHold.mockReset();
  retryMediaJob.mockReset();
  retryMediaJob.mockResolvedValue({ jobId: 'new-job-1234' });
  getVideoGenModelContext.mockReset();
  getVideoGenModelContext.mockResolvedValue({ models: [] });
  listLorasFull.mockReset();
  listLorasFull.mockResolvedValue([]);
  listImageModels.mockReset();
  listImageModels.mockResolvedValue([
    { id: 'z-image-turbo', name: 'Z-Image Turbo', steps: 8, cfgDisabled: true },
    { id: 'flux-dev', name: 'Flux Dev', steps: 25, guidance: 3.5 },
  ]);
});

describe('MediaJobsQueue — unavailable state', () => {
  it('discloses unavailable continuation and distinguishes unmeasured queued history from still-only delivery', async () => {
    const reason = 'The pinned adapter has no verified hardware comparison.';
    const continuation = { requestedStrategy: 'window', effectiveStrategy: 'frame', contextFrames: 0,
      actualHistoryFrames: 0, runtime: 'minimax_h3_cuda', backendPin: 'diffusers==0.42.0', capability: false,
      unavailableReason: reason };
    listQueueMediaJobs.mockResolvedValue([{ id: 'example-continuation', kind: 'video', status: 'queued',
      params: { modelId: 'example-h3', prompt: 'Example motion', continuation } }]);
    render(<MediaJobsQueue kind="video" />);
    await userEvent.click(await screen.findByText('Continuation details'));
    const receipt = screen.getByRole('region', { name: 'Continuation receipt' });
    expect(receipt).toHaveTextContent('Requested strategyTemporal window');
    expect(receipt).toHaveTextContent('Effective strategyLast frame only');
    expect(receipt).toHaveTextContent('Actual history0 frames');
    expect(receipt).toHaveTextContent('minimax_h3_cuda');
    expect(receipt).toHaveTextContent('diffusers==0.42.0');
    expect(receipt).toHaveTextContent(reason);

    listQueueMediaJobs.mockResolvedValue([{ id: 'example-continuation', kind: 'video', status: 'running',
      params: { modelId: 'example-h3', continuation: { ...continuation, effectiveStrategy: 'window',
        contextFrames: 17, actualHistoryFrames: null, capability: true, unavailableReason: null } } }]);
    act(() => emitSocket('media-jobs:changed', {}));
    await waitFor(() => expect(receipt).toHaveTextContent('Actual historyNot measured'));
    expect(receipt).toHaveTextContent('Admitted context17 frames');
  });

  it('does not report a failed queue probe as an empty queue', async () => {
    listQueueMediaJobs.mockRejectedValue(new Error('offline'));

    render(<MediaJobsQueue kind="image" />);

    expect(await screen.findByText('Queue status unavailable.')).toBeInTheDocument();
    expect(screen.queryByText('No image renders queued.')).not.toBeInTheDocument();
  });
});

describe('MediaJobsQueue — full job prompts', () => {
  it.each(['image', 'video'])('expands the entire %s prompt independently of other rows and retains it through refresh', async (kind) => {
    const user = userEvent.setup();
    const prompt = `A long fictional ${kind} prompt. ${'Detailed directions. '.repeat(25)}\nFinal line with  two spaces.`;
    const negativePrompt = 'Avoid blurry text.';
    const jobs = [
      { id: 'job-full-prompt', kind, status: 'queued', params: { prompt, negativePrompt, retryPrompt: 'Unstyled original',
        ...(kind === 'video' ? { chunkPrompts: ['', 'Segment two complete directions.'] } : {}) } },
      { id: 'job-other-prompt', kind, status: 'queued', params: { prompt: 'Other job text.' } },
    ];
    listQueueMediaJobs.mockResolvedValue(jobs);
    const { container } = render(<MediaJobsQueue kind={kind} />);
    const toggles = await screen.findAllByRole('button', { name: 'Show full job prompt' });
    const row = container.querySelector('#job-job-full-prompt');
    const otherRow = container.querySelector('#job-job-other-prompt');
    expect(within(row).queryByText('Final line with two spaces.', { exact: false })).not.toBeInTheDocument();
    await user.click(toggles[0]);
    const text = within(row).getByText('Final line with two spaces.', { exact: false });
    expect(text.textContent).toBe(prompt);
    expect(text).toBeVisible();
    expect(within(row).getByText(negativePrompt)).toBeVisible();
    expect(within(row).queryByText('Unstyled original')).not.toBeInTheDocument();
    expect(within(otherRow).getByRole('button', { name: 'Show full job prompt' })).toHaveAttribute('aria-expanded', 'false');
    expect(within(otherRow).queryByText('Other job text.', { exact: true })).not.toBeInTheDocument();
    if (kind === 'video') expect(within(row).getByText('Segment two complete directions.')).toBeVisible();
    listQueueMediaJobs.mockResolvedValue(jobs.map(job => ({ ...job, params: { ...job.params } })));
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(listQueueMediaJobs).toHaveBeenCalledTimes(2));
    expect(within(row).getByText('Final line with two spaces.', { exact: false })).toBeVisible();
    await user.click(within(row).getByRole('button', { name: 'Hide full job prompt' }));
    expect(text).not.toBeInTheDocument();
    expect(cancelMediaJob).not.toHaveBeenCalled();
  });

  it('does not show an expander when a job has no recorded prompt', async () => {
    listQueueMediaJobs.mockResolvedValue([{ id: 'job-no-prompt', kind: 'image', status: 'queued', params: {} }]);
    render(<MediaJobsQueue kind="image" />);
    expect(await screen.findByText('no prompt')).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Show full job prompt' })).not.toBeInTheDocument();
  });
});

describe('MediaJobsQueue — cancellation state', () => {
  it('keeps a running cancellation through refresh and clears it on terminal status', async () => {
    const user = userEvent.setup();
    const runningJob = {
      id: 'canceljob12345678',
      kind: 'image',
      status: 'running',
      queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'an invented cancellation prompt', modelId: 'example-model' },
    };
    let queueSnapshot = [runningJob];
    listQueueMediaJobs.mockImplementation(() => Promise.resolve(queueSnapshot));

    render(<MediaJobsQueue kind="image" />);

    await screen.findByText(/an invented cancellation prompt/);
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(cancelMediaJob).toHaveBeenCalledWith('canceljob12345678', { silent: true });
    expect(await screen.findByText('cancelling…')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();

    queueSnapshot = [{ ...runningJob, cancelRequested: true }];
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.getByText('cancelling…')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
    });

    queueSnapshot = [{ ...runningJob, status: 'canceled', cancelRequested: false, error: 'Canceled' }];
    await user.click(screen.getByRole('button', { name: 'Refresh' }));
    const recent = await screen.findByRole('button', { name: /Show failed \/ canceled/ });
    expect(recent).toHaveAttribute('aria-expanded', 'false');
    expect(recent).toHaveClass('pointer-coarse:min-h-11');
    await user.click(recent);
    expect(recent).toHaveAttribute('aria-expanded', 'true');

    expect(await screen.findByText('canceled')).toBeInTheDocument();
    expect(screen.queryByText('cancelling…')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });
});

it('confirms bulk cancellation and reconciles jobs that started while it was pending', async () => {
  const jobs = [
    { id: 'queued-1', kind: 'image', status: 'queued', params: {} },
    { id: 'queued-2', kind: 'image', status: 'queued', params: {} },
  ];
  listQueueMediaJobs.mockResolvedValue(jobs);
  const cancellation = Promise.withResolvers();
  cancelQueuedMediaJobs.mockReturnValue(cancellation.promise);
  const user = userEvent.setup();
  render(<MediaJobsQueue kind="image" />);

  await user.click(await screen.findByRole('button', { name: 'Clear queued (2)' }));
  const confirmation = () => within(screen.getByRole('group', { name: 'Cancel all queued jobs?' }));
  await user.click(confirmation().getByRole('button', { name: 'Keep jobs' }));
  expect(cancelQueuedMediaJobs).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: 'Clear queued (2)' }));
  const confirm = confirmation().getByRole('button', { name: 'Cancel jobs' });
  act(() => {
    confirm.click();
    confirm.click();
  });
  expect(cancelQueuedMediaJobs).toHaveBeenCalledExactlyOnceWith({ kind: 'image' }, { silent: true });
  expect(confirmation().getByRole('button', { name: 'Canceling jobs…' })).toBeDisabled();
  expect(confirmation().getByRole('button', { name: 'Keep jobs' })).toBeDisabled();

  listQueueMediaJobs.mockResolvedValue([{ ...jobs[0], status: 'canceled' }, { ...jobs[1], status: 'running' }]);
  await act(async () => cancellation.resolve({ canceled: 1 }));
  expect(screen.getByText('1 active • 1 canceled')).toBeInTheDocument();
  expect(screen.queryByRole('group', { name: 'Cancel all queued jobs?' })).not.toBeInTheDocument();
});

it.each([
  ['Run now', 'queued', runMediaJobNow, { status: 'running' }],
  ['Cancel', 'queued', cancelMediaJob, { status: 'canceled' }],
  ['Retry', 'failed', retryMediaJob, { jobId: 'retry-job' }],
])('dispatches %s once when activated twice before the disabled state renders', async (label, status, request, result) => {
  const job = { id: 'image-job', kind: 'image', status, executionLane: 'cloud', params: { mode: 'codex' } };
  listQueueMediaJobs.mockResolvedValue([job]);
  const pending = Promise.withResolvers();
  request.mockReturnValue(pending.promise);
  render(<MediaJobsQueue kind="image" />);
  if (status === 'failed') await expandReel(userEvent.setup());
  const button = await screen.findByRole('button', { name: label });
  act(() => {
    button.click();
    expect(button).toBeEnabled();
    button.click();
  });
  expect(request).toHaveBeenCalledOnce();
  expect(button).toBeDisabled();
  await act(async () => pending.resolve(result));
});

it.each([
  ['Check Topaz status', getTopazJobStatus, 'Topaz request request-1: processing'],
  ['Request Topaz cancellation', cancelTopazRemoteJob, 'Topaz request request-1: processing'],
  ['Retrieve Topaz result', recoverTopazJob, 'Result retrieval queued.'],
])('dispatches %s once and blocks other provider actions while pending', async (label, request, message) => {
  const job = { id: 'topaz-job', kind: 'video-upscale', status: 'failed', params: { mode: 'topaz' },
    result: { topazUncertain: true, topazRecoveryAvailable: true } };
  listQueueMediaJobs.mockResolvedValue([job]);
  const pending = Promise.withResolvers();
  request.mockReturnValue(pending.promise);
  render(<MediaJobsQueue kind="video-upscale" />);
  await expandReel(userEvent.setup());
  const button = screen.getByRole('button', { name: label });
  const cancel = screen.getByRole('button', { name: 'Request Topaz cancellation' });
  act(() => {
    button.click();
    expect(button).toBeEnabled();
    button.click();
    cancel.click();
  });
  expect(request).toHaveBeenCalledExactlyOnceWith(job.id, { silent: true });
  expect(cancelTopazRemoteJob).toHaveBeenCalledTimes(request === cancelTopazRemoteJob ? 1 : 0);
  expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Retrieve Topaz result' })).toBeDisabled();
  expect(cancel).toBeDisabled();
  await act(async () => pending.resolve({ requestId: 'request-1', status: 'processing' }));
  expect(screen.getByText(message)).toBeInTheDocument();
  expect(button).toBeEnabled();
});

it.each([
  ['video-upscale', 'Upscale Render Queue', 'No upscale renders queued.'],
  ['video-erase', 'Object Erase Render Queue', 'No object erase renders queued.'],
])('shows a readable empty message for %s and still discovers new jobs when hidden', async (kind, title, emptyMessage) => {
  listQueueMediaJobs.mockResolvedValue([]);
  const { rerender } = render(<MediaJobsQueue kind={kind} />);
  await screen.findByText(emptyMessage);

  rerender(<MediaJobsQueue kind={kind} hideWhenEmpty />);
  expect(screen.queryByRole('heading', { name: title })).not.toBeInTheDocument();

  listQueueMediaJobs.mockResolvedValue([{ id: 'video-edit', kind, status: 'queued', params: {} }]);
  act(() => emitSocket('media-jobs:changed', {}));
  expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument();
  expect(screen.getByText('1 active')).toBeInTheDocument();
});

describe('MediaJobsQueue — clearing failed and canceled jobs', () => {
  it('keeps keyboard focus in the confirmation and restores it when canceled', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'failed-job', kind: 'image', status: 'failed', params: {} }]);
    render(<MediaJobsQueue kind="image" />);
    const trigger = await screen.findByRole('button', { name: 'Clear failed / canceled' });
    trigger.focus();
    await user.keyboard('{Enter}');
    const confirmation = screen.getByRole('group', { name: 'Confirm clearing failed and canceled jobs' });
    expect(confirmation.parentElement).toHaveFocus();
    await user.tab();
    expect(within(confirmation).getByRole('button', { name: 'Remove all' })).toHaveFocus();
    await user.tab();
    expect(within(confirmation).getByRole('button', { name: 'Cancel' })).toHaveFocus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Clear failed / canceled' })).toHaveFocus();
    expect(deleteFailedCanceledMediaJobs).not.toHaveBeenCalled();
  });

  it.each(['image', 'video', 'video-upscale'])('confirms and clears %s history, keeping active and protected jobs', async (kind) => {
    const user = userEvent.setup();
    const job = (id, status) => ({ id, kind, status, params: { prompt: `Example ${id}` } });
    const running = job('running-job', 'running');
    const failed = job('failed-job', 'failed');
    const canceled = job('canceled-job', 'canceled');
    const protectedJob = { ...job('protected-job', 'failed'), result: kind === 'video-upscale' ? { topazUncertain: true } : undefined };
    const completed = kind === 'video-upscale' ? [job('completed-job', 'completed')] : [];
    let snapshot = [running, failed, canceled, protectedJob, ...completed];
    listQueueMediaJobs.mockImplementation(() => Promise.resolve(snapshot));
    let resolveDelete;
    deleteFailedCanceledMediaJobs.mockImplementation(() => new Promise((resolve) => { resolveDelete = resolve; }));

    render(<MediaJobsQueue kind={kind} allowClearFailed />);
    await expandReel(user);
    await user.click(screen.getByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(within(screen.getByRole('group', { name: 'Confirm clearing failed and canceled jobs' })).getByRole('button', { name: 'Cancel' }));
    expect(deleteFailedCanceledMediaJobs).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(deleteFailedCanceledMediaJobs).toHaveBeenCalledWith(kind, { silent: true });
    expect(screen.getByRole('button', { name: 'Removing…' })).toBeDisabled();

    snapshot = [running, protectedJob, ...completed];
    const readsBeforeEvent = listQueueMediaJobs.mock.calls.length;
    act(() => emitSocket('media-jobs:changed', {}));
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(readsBeforeEvent);
    await act(async () => resolveDelete({ deletedIds: ['failed-job', 'canceled-job', 'older-job'], skipped: 1 }));
    expect(toast.error).toHaveBeenCalledWith('Removed 3 jobs; 1 could not be removed. Retry or review them individually.');
    await waitFor(() => expect(screen.queryByText(/Example failed-job/)).not.toBeInTheDocument());
    expect(screen.queryByText(/Example canceled-job/)).not.toBeInTheDocument();
    expect(screen.getByText(/Example running-job/)).toBeInTheDocument();
    expect(screen.getByText(/Example protected-job/)).toBeInTheDocument();
    if (completed.length) expect(screen.getByText(/Example completed-job/)).toBeInTheDocument();
    await waitFor(() => expect(listQueueMediaJobs).toHaveBeenCalledTimes(readsBeforeEvent + 1));
  });

  it('hides the action on an empty queue and keeps failed jobs visible after a request error', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValueOnce([]);
    const { unmount } = render(<MediaJobsQueue kind="image" />);
    await screen.findByText('No image renders queued.');
    expect(screen.queryByRole('button', { name: 'Clear failed / canceled' })).not.toBeInTheDocument();
    unmount();

    listQueueMediaJobs.mockResolvedValue([{ id: 'failed-job', kind: 'image', status: 'failed', params: { prompt: 'Example failure' } }]);
    deleteFailedCanceledMediaJobs.mockRejectedValue(new Error('Queue storage unavailable'));
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(screen.getByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Queue storage unavailable'));
    expect(screen.getByText(/Example failure/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear failed / canceled' })).toBeInTheDocument();
  });

  it('reconciles a stale collapsed queue when nothing remains', async () => {
    const user = userEvent.setup();
    const failed = { id: 'failed-job', kind: 'image', status: 'failed', params: { prompt: 'Example failure' } };
    let snapshot = [failed];
    listQueueMediaJobs.mockImplementation(() => Promise.resolve(snapshot));
    deleteFailedCanceledMediaJobs.mockImplementation(async () => {
      snapshot = [];
      return { deletedIds: [], skipped: 0 };
    });
    render(<MediaJobsQueue kind="image" />);
    await user.click(await screen.findByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(toast).toHaveBeenCalledWith('No failed or canceled jobs to remove');
    expect(await screen.findByText('No image renders queued.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear failed / canceled' })).not.toBeInTheDocument();
  });

  it('updates the empty state after clearing a collapsed queue', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'failed-job', kind: 'image', status: 'failed', params: {} }]);
    deleteFailedCanceledMediaJobs.mockResolvedValue({ deletedIds: ['failed-job'], skipped: 0 });
    render(<MediaJobsQueue kind="image" />);
    await user.click(await screen.findByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(await screen.findByText('No image renders queued.')).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith('Removed 1 failed or canceled job');
  });

  it('keeps a recoverable Topaz result available after a bulk clear skips it', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'topaz-recovery', kind: 'video-upscale', status: 'failed',
      params: { mode: 'topaz' }, result: { topazRecoveryAvailable: true } }]);
    deleteFailedCanceledMediaJobs.mockResolvedValue({ deletedIds: [], skipped: 1 });
    render(<MediaJobsQueue kind="video-upscale" allowClearFailed />);
    await expandReel(user);
    expect(screen.getByRole('button', { name: 'Retrieve Topaz result' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Removed 0 jobs; 1 could not be removed. Retry or review them individually.'));
    expect(screen.getByRole('button', { name: 'Retrieve Topaz result' })).toBeInTheDocument();
  });

  it('reports a separate queue warning after a successful clear', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'failed-job', kind: 'image', status: 'failed', params: {} }]);
    deleteFailedCanceledMediaJobs.mockResolvedValue({ deletedIds: ['failed-job'], skipped: 0,
      warning: 'Another queue update could not finish. Check the queue.' });
    render(<MediaJobsQueue kind="image" />);
    await user.click(await screen.findByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(await screen.findByText('No image renders queued.')).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith('Removed 1 job. Another queue update could not finish. Check the queue.');
  });

  it('can clear older upscale failures when the visible reel contains only completed jobs', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'completed-job', kind: 'video-upscale', status: 'completed', params: {} }]);
    deleteFailedCanceledMediaJobs.mockResolvedValue({ deletedIds: ['older-failed-job'], skipped: 0 });
    render(<MediaJobsQueue kind="video-upscale" allowClearFailed />);
    expect(await screen.findByText(/Show completed \/ failed \/ canceled/)).toBeInTheDocument();
    expect(screen.getByText('0 active • 1 completed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear failed / canceled' }));
    await user.click(screen.getByRole('button', { name: 'Remove all' }));
    expect(deleteFailedCanceledMediaJobs).toHaveBeenCalledWith('video-upscale', { silent: true });
    expect(toast.success).toHaveBeenCalledWith('Removed 1 failed or canceled job');
    expect(screen.getByText('0 active • 1 completed')).toBeInTheDocument();
  });
});

describe('MediaJobsQueue — Creative Director renders', () => {
  it('surfaces a Creative Director-owned video job in the live queue', async () => {
    listQueueMediaJobs.mockResolvedValue([{
      id: 'cdvideo0000live',
      kind: 'video',
      owner: 'cd:example-project',
      status: 'queued',
      position: 2,
      queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'an invented establishing shot', modelId: 'example-video-model' },
    }]);

    render(<MediaJobsQueue kind="video" />);

    await waitFor(() => expect(screen.getByText(/Creative Director/)).toBeInTheDocument());
    expect(listQueueMediaJobs).toHaveBeenCalledWith({ kind: 'video', limit: 10 });
    expect(screen.getByText(/#2 in queue/)).toBeInTheDocument();
    expect(screen.getByText(/an invented establishing shot/)).toBeInTheDocument();
  });
});

describe('MediaJobsQueue — job origin (#24582)', () => {
  it('links a tagged job to its shot and leaves an untagged job as before', async () => {
    listQueueMediaJobs.mockResolvedValue([
      { id: 'tagged00000000aa', kind: 'video', status: 'queued', position: 1, queuedAt: '2026-06-19T10:00:00Z',
        origin: { app: 'music-video', projectId: 'p 1', sceneId: 's1', slot: 'end' }, params: { prompt: 'tagged shot' } },
      { id: 'plain000000000bb', kind: 'video', owner: 'voice', status: 'queued', position: 2, queuedAt: '2026-06-19T10:00:01Z',
        params: { prompt: 'plain shot' } },
    ]);
    render(<MemoryRouter><MediaJobsQueue kind="video" /></MemoryRouter>);
    const link = await screen.findByTestId('job-origin-link');
    expect(link).toHaveTextContent('Shot · end frame');
    expect(link).toHaveAttribute('href', '/music-video/p%201/produce#scene-s1');
    expect(screen.getAllByTestId('job-origin-link')).toHaveLength(1);
    expect(screen.getByText(/voice/)).toBeInTheDocument();
  });
});

describe('MediaJobsQueue — origin links for Film and Cast & Sets (#24706)', () => {
  const queued = (id, origin) => ({ id, kind: 'image', status: 'queued', position: 1, queuedAt: '2026-06-19T10:00:00Z', origin, params: { prompt: 'p' } });

  it('labels a Film render with its shot and links to the Film shot page', async () => {
    listQueueMediaJobs.mockResolvedValue([queued('film0000000000aa', { app: 'film', workId: 'w 1', shotId: 'sh2' })]);
    render(<MemoryRouter><MediaJobsQueue kind="image" /></MemoryRouter>);
    const link = await screen.findByTestId('job-origin-link');
    expect(link).toHaveTextContent('Film · Shot sh2');
    expect(link).toHaveAttribute('href', '/film/w%201/shot/sh2');
  });

  it.each([
    ['Storyboard panel', { app: 'storyboard', storyboardId: 'sb-1', panelId: 'panel-1' }, '/storyboards/sb-1/panel/panel-1'],
    ['Mood board note', { app: 'mood-board', boardId: 'mb-1', itemId: 'note-1' }, '/mood-boards/mb-1'],
  ])('links a %s render to where it belongs', async (label, origin, href) => {
    listQueueMediaJobs.mockResolvedValue([queued('board000000000aa', origin)]);
    render(<MemoryRouter><MediaJobsQueue kind="image" /></MemoryRouter>);
    const link = await screen.findByTestId('job-origin-link');
    expect(link).toHaveTextContent(label);
    expect(link).toHaveAttribute('href', href);
  });

  it('links a Cast & Sets render to the cast stage and names its key', async () => {
    listQueueMediaJobs.mockResolvedValue([queued('cast0000000000aa', { app: 'music-video', projectId: 'p1', castKey: 'lead' })]);
    render(<MemoryRouter><MediaJobsQueue kind="image" /></MemoryRouter>);
    const link = await screen.findByTestId('job-origin-link');
    expect(link).toHaveTextContent('Cast & Sets · lead');
    expect(link).toHaveAttribute('href', '/music-video/p1/cast-sets');
  });
});

describe('MediaJobsQueue — ?job= target (#24706)', () => {
  const failedJob = (id) => ({ id, kind: 'image', status: 'failed', error: 'boom', queuedAt: '2026-06-19T10:00:00Z', completedAt: '2026-06-19T10:01:00Z', params: { prompt: 'failed shot' } });
  const renderAt = (job) => render(
    <MemoryRouter initialEntries={[`/media/image?job=${job}`]}><MediaJobsQueue kind="image" /></MemoryRouter>,
  );

  it('expands the failed list, scrolls to the linked row and focuses it', async () => {
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    listQueueMediaJobs.mockResolvedValue([failedJob('other0000000000aa'), failedJob('target00000000bb')]);
    renderAt('target00000000bb');
    const row = await waitFor(() => {
      const el = document.getElementById('job-target00000000bb');
      expect(el).not.toBeNull();
      return el;
    });
    await waitFor(() => expect(document.activeElement).toBe(row));
    expect(scrollIntoView).toHaveBeenCalled();
    expect(getMediaJob).not.toHaveBeenCalled();
  });

  it('loads a job outside the recent window by id and pins it at the top', async () => {
    Element.prototype.scrollIntoView = vi.fn();
    listQueueMediaJobs.mockResolvedValue([]);
    getMediaJob.mockResolvedValue(failedJob('old00000000000cc'));
    renderAt('old00000000000cc');
    const section = await screen.findByRole('region', { name: 'Linked job' });
    expect(getMediaJob).toHaveBeenCalledWith('old00000000000cc');
    expect(within(section).getByText(/failed shot/)).toBeInTheDocument();
    await waitFor(() => expect(document.activeElement).toBe(document.getElementById('job-old00000000000cc')));
  });

  it('shows nothing extra when the linked job no longer exists', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    renderAt('gone00000000000dd');
    await waitFor(() => expect(getMediaJob).toHaveBeenCalled());
    expect(screen.queryByRole('region', { name: 'Linked job' })).toBeNull();
  });
});

describe('MediaJobsQueue — queued status', () => {
  it('shows why a queued render is waiting', async () => {
    listQueueMediaJobs.mockResolvedValue([{
      id: 'quotawait0000beef',
      kind: 'image',
      status: 'queued',
      position: 1,
      statusMsg: 'Waiting for codex quota — resumes at 3:00 PM',
      queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'a fox', mode: 'codex' },
    }]);

    render(<MediaJobsQueue kind="image" />);

    expect(await screen.findByText('Waiting for codex quota — resumes at 3:00 PM')).toBeInTheDocument();
  });
});

describe('MediaJobsQueue — video render lanes', () => {
  it('files each job under the lane the server scheduled it into', async () => {
    // The lane comes from the server's own classifier (`executionLane`), so a
    // cloud backend the client has never heard of still lands in Cloud renders.
    listQueueMediaJobs.mockResolvedValue([
      {
        id: 'localvideo0001',
        kind: 'video',
        status: 'running',
        executionLane: 'gpu',
        queuedAt: '2026-06-19T10:00:00Z',
        params: { prompt: 'an invented local shot', mode: 'text', modelId: 'local-video' },
      },
      {
        id: 'grokvideo0001',
        kind: 'video',
        status: 'running',
        executionLane: 'cloud',
        queuedAt: '2026-06-19T10:01:00Z',
        params: { prompt: 'an invented grok shot', mode: 'grok' },
      },
      {
        id: 'falvideo00001',
        kind: 'video',
        status: 'running',
        executionLane: 'cloud',
        queuedAt: '2026-06-19T10:01:30Z',
        params: { prompt: 'an invented fal shot', mode: 'fal', modelId: 'provider/video-model' },
      },
      {
        id: 'reactorvideo01',
        kind: 'video',
        status: 'queued',
        executionLane: 'cloud',
        queuedAt: '2026-06-19T10:01:45Z',
        params: { prompt: 'an invented reactor shot', mode: 'reactor' },
      },
      {
        id: 'remotevideo001',
        kind: 'video',
        status: 'queued',
        executionLane: 'remote',
        renderer: 'remote',
        queuedAt: '2026-06-19T10:02:00Z',
        params: { prompt: 'an invented peer shot', mode: 'text', modelId: 'peer-video' },
      },
    ]);

    render(<MediaJobsQueue kind="video" />);

    const local = await screen.findByRole('region', { name: 'Local machine video queue' });
    expect(local).toHaveTextContent('an invented local shot');
    expect(local).not.toHaveTextContent('an invented fal shot');

    const cloud = screen.getByRole('region', { name: 'Cloud renders video queue' });
    expect(cloud).toHaveTextContent('an invented grok shot');
    expect(cloud).toHaveTextContent('an invented fal shot');
    expect(cloud).toHaveTextContent('an invented reactor shot');

    expect(screen.getByRole('region', { name: 'Remote machines video queue' })).toHaveTextContent('an invented peer shot');
  });

  it('badges a cloud provider render with its provider, not the local engine', async () => {
    listQueueMediaJobs.mockResolvedValue([{
      id: 'falvideo00001',
      kind: 'video',
      status: 'running',
      executionLane: 'cloud',
      queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'an invented fal shot', mode: 'fal', modelId: 'provider/video-model' },
    }]);

    render(<MediaJobsQueue kind="video" />);

    expect(await screen.findByTitle('provider/video-model')).toHaveTextContent('fal.ai / provider/video-model');
    expect(screen.queryByText(/local \//)).not.toBeInTheDocument();
  });

  it('badges an External render as external', async () => {
    listQueueMediaJobs.mockResolvedValue([{
      id: 'external00001', kind: 'image', status: 'running', executionLane: 'cloud', queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'an invented still', mode: 'external' },
    }]);
    render(<MediaJobsQueue kind="image" />);
    const row = (await screen.findByText('external')).parentElement;
    expect(row).toHaveTextContent('· image · External');
  });

  it('derives the lane from mode + renderer when the response predates executionLane', async () => {
    // A rebuilt bundle can be served briefly by a server process that has not
    // restarted onto the new projection yet; the queue must not fall back to
    // filing every cloud render under Local machine while that window is open.
    listQueueMediaJobs.mockResolvedValue([
      {
        id: 'legacylocal01',
        kind: 'video',
        status: 'running',
        queuedAt: '2026-06-19T10:00:00Z',
        params: { prompt: 'an invented legacy local shot', mode: 'text', modelId: 'local-video' },
      },
      {
        id: 'legacyfal0001',
        kind: 'video',
        status: 'running',
        queuedAt: '2026-06-19T10:01:00Z',
        params: { prompt: 'an invented legacy fal shot', mode: 'fal' },
      },
      {
        id: 'legacyremote1',
        kind: 'video',
        status: 'queued',
        renderer: 'remote',
        queuedAt: '2026-06-19T10:02:00Z',
        params: { prompt: 'an invented legacy peer shot', mode: 'text', modelId: 'peer-video' },
      },
    ]);

    render(<MediaJobsQueue kind="video" />);

    expect(await screen.findByRole('region', { name: 'Local machine video queue' })).toHaveTextContent('an invented legacy local shot');
    expect(screen.getByRole('region', { name: 'Cloud renders video queue' })).toHaveTextContent('an invented legacy fal shot');
    expect(screen.getByRole('region', { name: 'Remote machines video queue' })).toHaveTextContent('an invented legacy peer shot');
  });
});
