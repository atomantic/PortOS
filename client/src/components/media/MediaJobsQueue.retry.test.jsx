import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import userEvent from '@testing-library/user-event';
import { retypeSettled } from '../../test/settledInput';
import { expandReel, failedCodexJob, failedLocalJob } from '../../test/mediaJobsQueueFixtures.js';
import { findEnabledByRole } from '../../test/enabledBarrier.js';

// Mock the media-jobs API so the queue renders a controlled job list without
// the network. The socket resource fetches once on mount.
const listQueueMediaJobs = vi.fn();
const cancelMediaJob = vi.fn();
const cancelQueuedMediaJobs = vi.fn();
const runMediaJobNow = vi.fn();
const deleteFailedCanceledMediaJobs = vi.fn();
const retryMediaJob = vi.fn();
const previewMediaJobRetry = vi.fn();
const resumeMediaVideoHold = vi.fn();
const listMediaVideoHolds = vi.fn();
const bypassMediaJobGpuQuietHours = vi.fn();
const getGpuQuietHours = vi.fn();
vi.mock('../../services/apiMediaJobs.js', () => ({
  listQueueMediaJobs: (...a) => listQueueMediaJobs(...a),
  cancelMediaJob: (...a) => cancelMediaJob(...a),
  cancelQueuedMediaJobs: (...a) => cancelQueuedMediaJobs(...a),
  deleteMediaJob: vi.fn(),
  deleteFailedCanceledMediaJobs: (...a) => deleteFailedCanceledMediaJobs(...a),
  retryMediaJob: (...a) => retryMediaJob(...a),
  previewMediaJobRetry: (...a) => previewMediaJobRetry(...a),
  runMediaJobNow: (...a) => runMediaJobNow(...a),
  bypassMediaJobGpuQuietHours: (...args) => bypassMediaJobGpuQuietHours(...args),
  resumeMediaVideoHold: (...a) => resumeMediaVideoHold(...a),
  listMediaVideoHolds: (...a) => listMediaVideoHolds(...a),
}));

const toast = vi.hoisted(() => Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }));
vi.mock('../ui/Toast', () => ({ default: toast }));

const getVideoGenModelContext = vi.fn();
const getTopazJobStatus = vi.fn();
const cancelTopazRemoteJob = vi.fn();
const recoverTopazJob = vi.fn();
vi.mock('../../services/apiImageVideo.js', () => ({
  getVideoGenModelContext: (...a) => getVideoGenModelContext(...a),
  getVideoHistoryItem: vi.fn(async () => ({ filename: 'source.mp4' })),
  getTopazJobStatus: (...a) => getTopazJobStatus(...a),
  cancelTopazRemoteJob: (...a) => cancelTopazRemoteJob(...a),
  recoverTopazJob: (...a) => recoverTopazJob(...a),
  listLorasFull: (...a) => listLorasFull(...a),
  listImageModels: (...a) => listImageModels(...a),
}));
const listLorasFull = vi.fn();
const listImageModels = vi.fn();
vi.mock('../../services/apiSystem.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({})),
  getGpuQuietHours: (...args) => getGpuQuietHours(...args),
}));

const socketHandlers = vi.hoisted(() => new Map());
const socketEmit = vi.hoisted(() => vi.fn());
vi.mock('../../services/socket', () => ({
  default: {
    emit: socketEmit,
    on: (event, handler) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(handler);
    },
    off: (event, handler) => socketHandlers.get(event)?.delete(handler),
  },
}));
const emitSocket = (event, payload) => {
  for (const handler of socketHandlers.get(event) ?? []) handler(payload);
};

import MediaJobsQueue from './MediaJobsQueue';

const trainingJob = {
  id: 'train1234deadbeef',
  kind: 'training',
  status: 'running',
  progress: 0.5,
  statusMsg: 'Training step 250/500',
  queuedAt: '2026-06-19T10:00:00Z',
  startedAt: '2026-06-19T10:01:00Z',
  params: {
    runId: 'run-abc',
    runtime: 'mflux',
    characterName: 'Kessa',
    rank: 64,
    steps: 500,
  },
};

beforeEach(() => {
  listQueueMediaJobs.mockReset();
  getGpuQuietHours.mockReset().mockResolvedValue({ reservation: { reserved: false } });
  bypassMediaJobGpuQuietHours.mockReset().mockResolvedValue({ bypassed: true });
  previewMediaJobRetry.mockReset().mockResolvedValue({ sentPrompt: 'Example' });
  socketEmit.mockClear();
  cancelMediaJob.mockReset().mockResolvedValue({ ok: true, status: 'canceling' });
  cancelQueuedMediaJobs.mockReset();
  runMediaJobNow.mockReset();
  getTopazJobStatus.mockReset();
  cancelTopazRemoteJob.mockReset();
  recoverTopazJob.mockReset();
  deleteFailedCanceledMediaJobs.mockReset();
  toast.mockClear();
  toast.success.mockClear();
  toast.error.mockClear();
  listMediaVideoHolds.mockReset().mockResolvedValue([]);
  resumeMediaVideoHold.mockReset();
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

it('applies only matching progress frames to a running row without rereading the queue', async () => {
  listQueueMediaJobs.mockResolvedValue([trainingJob]);
  const { unmount } = render(<MediaJobsQueue kind="training" />);
  expect(await screen.findByText('50%')).toBeInTheDocument();
  const meter = screen.getByRole('progressbar', { name: 'Training progress' });
  expect(meter).toHaveAttribute('aria-valuenow', '50');
  expect(socketEmit).toHaveBeenCalledWith('media-jobs:subscribe');
  await waitFor(() => expect(socketHandlers.get('media-jobs:progress')?.size).toBe(1));

  const progress = { id: trainingJob.id, startedAt: trainingJob.startedAt, progress: 0.7, statusMsg: 'Training step 350/500' };
  act(() => {
    emitSocket('media-jobs:progress', { ...progress, id: 'another-job', progress: 0.9 });
    emitSocket('media-jobs:progress', { ...progress, startedAt: trainingJob.queuedAt, progress: 0.8 });
  });
  expect(screen.getByText('50%')).toBeInTheDocument();

  await act(async () => { emitSocket('media-jobs:progress', progress); });
  expect(screen.getByText('70%')).toBeInTheDocument();
  expect(meter).toHaveAttribute('aria-valuenow', '70');
  expect(meter).toHaveAttribute('aria-valuetext', '70%');
  expect(screen.getByText('Training step 350/500')).toBeInTheDocument();
  expect(listQueueMediaJobs).toHaveBeenCalledTimes(1);

  let finishRead;
  listQueueMediaJobs.mockImplementationOnce(() => new Promise(resolve => { finishRead = resolve; }));
  act(() => emitSocket('media-jobs:changed', {}));
  await waitFor(() => expect(listQueueMediaJobs).toHaveBeenCalledTimes(2));
  await act(async () => {
    emitSocket('media-jobs:progress', { ...progress, progress: 0.75 });
    finishRead([trainingJob]);
  });
  expect(screen.getByText('75%')).toBeInTheDocument();

  listQueueMediaJobs.mockResolvedValue([{ ...trainingJob, progress: 0.8, statusMsg: 'Saving outcome' }]);
  act(() => emitSocket('media-jobs:changed', {}));
  expect(await screen.findByText('Saving outcome')).toBeInTheDocument();
  expect(screen.getByText('80%')).toBeInTheDocument();
  unmount();
  expect(socketEmit).toHaveBeenCalledWith('media-jobs:unsubscribe');
});

it('updates the GPU hold from the socket and bypasses just the selected local job', async () => {
  const user = userEvent.setup();
  listQueueMediaJobs.mockResolvedValue([
    { id: 'gpu-one', kind: 'image', status: 'queued', executionLane: 'gpu', params: {} },
    { id: 'gpu-two', kind: 'image', status: 'queued', executionLane: 'gpu', params: {} },
    { id: 'cloud-job', kind: 'image', status: 'queued', executionLane: 'cloud', params: { mode: 'codex' } },
  ]);
  render(<MemoryRouter><MediaJobsQueue kind="image" /></MemoryRouter>);
  expect(await screen.findByText('gpu-one')).toBeInTheDocument();
  getGpuQuietHours.mockResolvedValue({ reservation: {
    reserved: true, reason: 'Manual GPU reservation', nextEligibleAt: '2026-11-01T13:00:00Z',
  } });
  act(() => emitSocket('media:gpu-reservation:changed', {}));
  await screen.findByText(/Manual GPU reservation/);
  const buttons = screen.getAllByRole('button', { name: 'Allow this job' });
  expect(buttons).toHaveLength(2);
  await user.click(buttons[0]);
  expect(bypassMediaJobGpuQuietHours).toHaveBeenCalledOnce();
  expect(bypassMediaJobGpuQuietHours).toHaveBeenCalledWith('gpu-one', { silent: true });
  expect(await screen.findByText('Allowed during GPU quiet hours')).toBeInTheDocument();
  getGpuQuietHours.mockResolvedValue({ reservation: { reserved: false } });
  act(() => emitSocket('media:gpu-reservation:changed', {}));
  await waitFor(() => expect(screen.queryByText(/Manual GPU reservation/)).toBeNull());
});

it('treats a cloud-mode finish replay projected on the GPU lane as a GPU job', async () => {
  const user = userEvent.setup();
  listQueueMediaJobs.mockResolvedValue([
    { id: 'finish-replay', kind: 'image', status: 'queued', executionLane: 'gpu', params: { mode: 'codex' } },
    { id: 'plain-codex', kind: 'image', status: 'queued', executionLane: 'cloud', params: { mode: 'codex' } },
  ]);
  getGpuQuietHours.mockResolvedValue({ reservation: { reserved: true, reason: 'Manual GPU reservation' } });
  render(<MemoryRouter><MediaJobsQueue kind="image" /></MemoryRouter>);
  await screen.findByText(/Manual GPU reservation/);
  const allow = await screen.findAllByRole('button', { name: 'Allow this job' });
  expect(allow).toHaveLength(1);
  await user.click(allow[0]);
  expect(bypassMediaJobGpuQuietHours).toHaveBeenCalledWith('finish-replay', { silent: true });
  expect(screen.getAllByRole('button', { name: /Run now/i })).toHaveLength(1);
});

it('requests an attachment from the completed Topaz download link', async () => {
  const user = userEvent.setup();
  listQueueMediaJobs.mockResolvedValue([{
    id: 'topaz-completed',
    kind: 'video-upscale',
    status: 'completed',
    params: { mode: 'topaz' },
    result: { filename: 'upscaled video.mp4' },
  }]);
  render(<MediaJobsQueue kind="video-upscale" />);
  await user.click(await screen.findByRole('button', { name: /Show completed \/ failed \/ canceled/ }));
  expect(screen.getByRole('link', { name: 'Download upscaled video' }))
    .toHaveAttribute('href', '/data/videos/upscaled%20video.mp4?download=1');
});

it('offers provider reconciliation for an uncertain Topaz job without a retry', async () => {
  const user = userEvent.setup();
  listQueueMediaJobs.mockResolvedValue([{ id: 'topazjob-1', kind: 'video-upscale', status: 'failed', error: 'Uncertain', params: { mode: 'topaz' }, result: { topazUncertain: true } }]);
  getTopazJobStatus.mockResolvedValue({ requestId: 'request-1', status: 'processing' });
  render(<MediaJobsQueue kind="video-upscale" />);
  await user.click(await screen.findByRole('button', { name: /Show completed \/ failed \/ canceled/ }));
  expect(screen.queryByRole('button', { name: /^Retry$/ })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Check Topaz status' }));
  expect(await screen.findByText('Topaz request request-1: processing')).toBeInTheDocument();
});

it.each(['minimax-h3-lightx2v', 'minimax-h3-mlx-lightx2v'])('clears inherited sampler overrides when retrying a stock H3 job with %s', async (type) => {
  const user = userEvent.setup();
  const profile = { id: 'example-speed', type, name: 'Example speed',
    steps: 5, guidance: 0, modes: ['text', 'image'], canvases: [[1344, 768]],
    adapter: { file: 'example.safetensors', alpha: 8, rank: 128 }, videoShift: 6, audioShift: 3 };
  const model = { id: 'example-h3', runtime: type === 'minimax-h3-mlx-lightx2v' ? 'minimax_h3' : 'minimax_h3_cuda', name: 'Example H3',
    samplerLocked: true, steps: 8, guidance: 0, frameOptions: [124], fpsOptions: [24],
    supportedModes: ['text', 'image'], speedProfiles: [profile] };
  getVideoGenModelContext.mockResolvedValue({ models: [model] });
  listQueueMediaJobs.mockResolvedValue([{ id: 'h3-retry', kind: 'video', status: 'failed', error: 'Example failure',
    params: { prompt: 'A paper boat.', modelId: model.id, mode: 'text', width: 1344, height: 768,
      numFrames: 124, fps: 24, steps: 8, guidanceScale: 3, chunks: 1, contextFrames: 0 } }]);
  render(<MediaJobsQueue kind="video" />);
  await expandReel(user);
  await user.click(await screen.findByLabelText('Edit and retry'));
  await user.selectOptions(await screen.findByLabelText('Speed'), profile.id);
  await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
  expect(retryMediaJob).toHaveBeenCalledWith('h3-retry', {
    speedProfileId: profile.id, steps: null, guidanceScale: null,
  }, { silent: true });
});

it.each(['reactor', 'grok'])('shows negative prompt controls only for the supported retry lane (%s)', async (mode) => {
  const user = userEvent.setup();
  listQueueMediaJobs.mockResolvedValue([{ id: 'hosted-retry', kind: 'video', status: 'failed', error: 'Example failure',
    params: { prompt: 'a fox', mode, negativePrompt: 'fog' } }]);
  render(<MediaJobsQueue kind="video" />);
  await expandReel(user);
  await user.click(await screen.findByLabelText('Edit and retry'));
  if (mode === 'reactor') {
    expect(screen.queryByLabelText('Negative Prompt')).not.toBeInTheDocument();
    expect(screen.getByText(/Put exclusions in the main prompt/)).toBeInTheDocument();
  } else {
    expect(screen.getByLabelText('Negative Prompt')).toHaveValue('fog');
    await user.clear(screen.getByLabelText('Negative Prompt'));
    await user.type(screen.getByLabelText('Negative Prompt'), 'rain');
  }
  await user.click(await findEnabledByRole('button', { name: /Retry with changes/i }));
  expect(retryMediaJob).toHaveBeenCalledWith('hosted-retry', mode === 'reactor' ? null : { negativePrompt: 'rain' }, { silent: true });
});

describe('MediaJobsQueue — image retry on shipped sizes', () => {
  // 750x1050 is a shipped preset whose edges are not on the 64+8n grid, so a
  // hand-rolled step=8 input would block the native submit even for a prompt-only edit.
  it('retries a 750x1050 job with only the edited prompt', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{
      ...failedCodexJob, id: 'size750fail0000dead', params: { ...failedCodexJob.params, width: 750, height: 1050 },
    }]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
    await retypeSettled(user, await screen.findByLabelText('Prompt'), 'a red fox');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('size750fail0000dead', { prompt: 'a red fox' }, { silent: true });
  });
});

describe('MediaJobsQueue — image retry editor knobs', () => {
  const open = async (user, job) => {
    listQueueMediaJobs.mockResolvedValue([job]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
  };
  const retry = (user) => user.click(screen.getByRole('button', { name: /Retry with changes/i }));

  it('offers installed local models plus seed, steps and guidance, and sends only the edits', async () => {
    const user = userEvent.setup();
    await open(user, { ...failedLocalJob, params: { ...failedLocalJob.params, modelId: 'flux-dev', width: 1024, height: 1024, steps: 25 } });
    const model = await screen.findByRole('combobox', { name: 'Model id' });
    expect(within(model).getByRole('option', { name: 'Z-Image Turbo' })).toBeInTheDocument();
    expect(screen.getByLabelText(/^Seed/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Steps/)).toBeInTheDocument();
    expect(screen.getByLabelText(/^Guidance/)).toBeInTheDocument();
    await user.selectOptions(model, 'z-image-turbo');
    await retry(user);
    expect(retryMediaJob).toHaveBeenCalledWith('localfail0000beef', { modelId: 'z-image-turbo' }, { silent: true });
  });

  it('retries a prompt-only edit of a job stored outside the compose ranges', async () => {
    const user = userEvent.setup();
    await open(user, { ...failedLocalJob, params: { ...failedLocalJob.params, modelId: 'flux-dev', width: 4096, height: 1024, steps: 180, guidance: 4.2 } });
    await retypeSettled(user, await screen.findByLabelText('Prompt'), 'a red fox');
    await retry(user);
    expect(retryMediaJob).toHaveBeenCalledWith('localfail0000beef', { prompt: 'a red fox' }, { silent: true });
  });

  it('clears inherited steps when switching to a locked-sampler model', async () => {
    const user = userEvent.setup();
    listImageModels.mockResolvedValue([
      { id: 'flux-dev', name: 'Flux Dev', steps: 25, guidance: 3.5 },
      { id: 'h3-image', name: 'H3 Image', samplerLocked: true },
    ]);
    await open(user, { ...failedLocalJob, params: { ...failedLocalJob.params, modelId: 'flux-dev', width: 1024, height: 1024, steps: 25 } });
    await user.selectOptions(await screen.findByRole('combobox', { name: 'Model id' }), 'h3-image');
    expect(screen.queryByLabelText(/^Steps/)).not.toBeInTheDocument();
    await retry(user);
    expect(retryMediaJob).toHaveBeenCalledWith('localfail0000beef', { modelId: 'h3-image', steps: null }, { silent: true });
  });

  it('shows resolution and the backend model control only for a cloud retry', async () => {
    const user = userEvent.setup();
    await open(user, failedCodexJob);
    expect(await screen.findByLabelText('Codex model')).toBeInTheDocument();
    expect(screen.getByLabelText('Resolution')).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Seed/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/^Steps/)).not.toBeInTheDocument();
  });

  it('shows no model control for a Grok retry', async () => {
    const user = userEvent.setup();
    await open(user, { ...failedCodexJob, id: 'grokfail00000dead', params: { prompt: 'a fox', mode: 'grok' } });
    await screen.findByLabelText('Resolution');
    expect(screen.queryByLabelText(/model/i)).not.toBeInTheDocument();
    await retry(user);
    expect(retryMediaJob).toHaveBeenCalledWith('grokfail00000dead', null, { silent: true });
  });

  it.each(['audio', 'video-stitch', 'supercollider'])('offers plain Retry and no editor for a failed %s job', async (kind) => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ id: 'nonimage0000dead', kind, status: 'failed', error: 'boom', params: { prompt: 'a fox' } }]);
    render(<MediaJobsQueue kind={kind} />);
    await expandReel(user);
    expect(await screen.findByRole('button', { name: 'Retry' })).toBeInTheDocument();
    expect(screen.queryByLabelText('Edit and retry')).not.toBeInTheDocument();
  });
});

describe('MediaJobsQueue — continuation retry', () => {
  const verified = { id: 'verified-h3', name: 'Example verified H3', runtime: 'minimax_h3', supportedModes: ['text', 'image'],
    continuationCapability: { temporalContext: true, historyFrames: 17 } };
  const unavailable = { ...verified, id: 'unverified-h3', name: 'Example unverified H3',
    continuationCapability: { temporalContext: false, historyFrames: 17, unavailableReason: 'Hardware verification pending.' } };
  const openRetry = async (user, params) => {
    getVideoGenModelContext.mockResolvedValue({ models: [verified, unavailable] });
    listQueueMediaJobs.mockResolvedValue([{ id: 'continuation-retry', kind: 'video', status: 'failed', error: 'Example failure',
      params: { modelId: verified.id, prompt: 'Example moving subject', mode: 'text', chunks: 3, ...params } }]);
    render(<MediaJobsQueue kind="video" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
    await screen.findByRole('option', { name: verified.name });
  };

  it('clears a recorded temporal request when switching to an unverified model', async () => {
    const user = userEvent.setup();
    await openRetry(user, { contextFrames: 17, continuityStrategy: 'window' });
    expect(screen.getByLabelText('Continuity')).toHaveValue('17');
    await user.selectOptions(screen.getByLabelText('Model'), unavailable.id);
    expect(screen.getByLabelText('Continuity')).toHaveValue('0');
    expect(screen.getByText(/Temporal context unavailable: Hardware verification pending/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Retry with changes/ }));
    expect(retryMediaJob).toHaveBeenCalledWith('continuation-retry', {
      modelId: unavailable.id, contextFrames: 0, continuityStrategy: 'frame',
      speedProfileId: null, textEncoderId: 'stock',
    }, { silent: true });
  });

  it('restores an explicit still-only receipt and submits the visible temporal choice when changed', async () => {
    const user = userEvent.setup();
    await openRetry(user, { contextFrames: 22, continuityStrategy: 'frame' });
    expect(screen.getByLabelText('Continuity')).toHaveValue('0');
    await user.selectOptions(screen.getByLabelText('Continuity'), '17');
    await user.click(screen.getByRole('button', { name: /Retry with changes/ }));
    expect(retryMediaJob).toHaveBeenCalledWith('continuation-retry', {
      contextFrames: 17, continuityStrategy: 'window',
    }, { silent: true });
  });
});
