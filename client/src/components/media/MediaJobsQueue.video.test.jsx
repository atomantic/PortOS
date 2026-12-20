import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import userEvent from '@testing-library/user-event';
import { retypeSettled } from '../../test/settledInput';
import { expandReel, failedCodexDefaultEffortJob, failedCodexJob, failedLocalJob } from '../../test/mediaJobsQueueFixtures.js';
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
const resumeMediaHold = vi.fn();
const listMediaHolds = vi.fn();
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
  resumeMediaHold: (...a) => resumeMediaHold(...a),
  listMediaHolds: (...a) => listMediaHolds(...a),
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

describe('MediaJobsQueue — federated render badge', () => {
  it('badges a peer-rendered job remote instead of claiming a local render', async () => {
    // The server projects `renderer` and rebuilds `modelId` off the wire
    // request — the raw job nulls both so a rolled-back build fails closed.
    listQueueMediaJobs.mockResolvedValue([{
      id: 'remotejob0000beef',
      kind: 'image',
      status: 'running',
      queuedAt: '2026-06-19T10:00:00Z',
      renderer: 'remote',
      params: { prompt: 'a lighthouse at dusk', modelId: 'dev' },
    }]);

    render(<MediaJobsQueue kind="image" />);

    expect(await screen.findByText(/remote \/ dev/)).toBeInTheDocument();
    expect(screen.queryByText(/local \/ dev/)).not.toBeInTheDocument();
  });

  it('keeps the local badge on a job with no renderer projection', async () => {
    listQueueMediaJobs.mockResolvedValue([{ ...failedLocalJob, status: 'running', error: undefined }]);

    render(<MediaJobsQueue kind="image" />);

    expect(await screen.findByText(/local \/ z-image-turbo/)).toBeInTheDocument();
  });

  it.each(['image', 'video'])('offers plain Retry but not the editor on a failed federated %s job', async (kind) => {
    // A prompt/model edit would never reach the peer — the remote executor
    // renders from the wire request inside the marker — so showing the form
    // would silently discard what the user typed.
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{ ...failedLocalJob, id: 'remotefail0000beef', kind, renderer: 'remote' }]);

    render(<MediaJobsQueue kind={kind} />);
    await expandReel(user);

    expect(await screen.findByRole('button', { name: /^Retry$/ })).toBeInTheDocument();
    expect(screen.queryByLabelText('Edit and retry')).not.toBeInTheDocument();
  });
});

describe('MediaJobsQueue — Codex reasoning-effort retry control', () => {
  it('surfaces the job effort in the row label', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedCodexJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await waitFor(() => expect(screen.getByText(/codex \/ gpt-5.6-luna · high/)).toBeInTheDocument());
  });

  it('shows the effective default effort in the row label when the job stored none', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedCodexDefaultEffortJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    // Default-effort jobs store no `effort`, but codex still rendered at `low`.
    await waitFor(() => expect(screen.getByText(/codex \/ gpt-5.6-luna · low/)).toBeInTheDocument());
  });

  it('does not crash on a non-string effort from hand-edited data', async () => {
    const user = userEvent.setup();
    // A hand-edited media-jobs.json could carry a numeric effort; the row label
    // must coerce safely (mirror of codex.js) instead of throwing on .trim().
    listQueueMediaJobs.mockResolvedValue([{
      ...failedCodexDefaultEffortJob, id: 'codexbadeff00dead', params: { ...failedCodexDefaultEffortJob.params, effort: 5 },
    }]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    // Non-string → treated as absent → resolves to the shipped default.
    await waitFor(() => expect(screen.getByText(/codex \/ gpt-5.6-luna · low/)).toBeInTheDocument());
  });

  it('pre-fills the retry editor to Default for a job that stored no effort', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedCodexDefaultEffortJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
    const select = await screen.findByLabelText('Reasoning effort');
    expect(select.value).toBe('default');
    // Leaving it on Default and retrying sends no effort override (nothing changed).
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('codexdef00000dead', null, { silent: true });
  });

  it('renders the effort select (Codex only) and pins a new level on retry', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedCodexJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    const select = await screen.findByLabelText('Reasoning effort');
    // Pre-filled with the job's stored effort.
    expect(select.value).toBe('high');
    await user.selectOptions(select, 'medium');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));

    expect(retryMediaJob).toHaveBeenCalledWith('codexfail0000dead', { effort: 'medium' }, { silent: true });
  });

  it('sends the clear sentinel when the effort is reset to Default', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedCodexJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    const select = await screen.findByLabelText('Reasoning effort');
    await user.selectOptions(select, 'default');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));

    expect(retryMediaJob).toHaveBeenCalledWith('codexfail0000dead', { effort: 'default' }, { silent: true });
  });

  it('does not render the effort control for non-Codex jobs', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedLocalJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    // Edit form is open (Prompt field visible) but no effort control.
    await waitFor(() => expect(screen.getByText('Prompt')).toBeInTheDocument());
    expect(screen.queryByLabelText('Reasoning effort')).not.toBeInTheDocument();
  });
});

// An Agy job's model lives on `params.model` (the CLI's `--model` session
// model), NOT `params.modelId` (a local image-model registry id). The retry
// editor must follow the same field, or it edits something Agy never reads and
// leaves the actual model unchangeable.
describe('MediaJobsQueue — Agy retry model field', () => {
  const failedAgyJob = {
    id: 'agyfail000000dead',
    kind: 'image',
    status: 'failed',
    error: 'boom',
    queuedAt: '2026-06-19T10:00:00Z',
    params: { prompt: 'a fox', mode: 'agy', model: 'gemini-3.5-flash-high' },
  };

  it('pre-fills the Agy model from params.model and retries with the edited value', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([failedAgyJob]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    const input = await screen.findByLabelText('Agy model');
    expect(input.value).toBe('gemini-3.5-flash-high');
    await retypeSettled(user, input, 'gemini-3.1-pro-high');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));

    expect(retryMediaJob).toHaveBeenCalledWith(
      'agyfail000000dead', { model: 'gemini-3.1-pro-high' }, { silent: true },
    );
  });

  it('shows the configured-default sentinel as an empty field and sends no override', async () => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([{
      ...failedAgyJob,
      id: 'agysentinel00dead',
      params: { ...failedAgyJob.params, model: 'antigravity-configured-default' },
    }]);
    render(<MediaJobsQueue kind="image" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    // The sentinel is "let agy choose", not a literal id the user should see or
    // resubmit — an untouched field must leave the original params intact.
    const input = await screen.findByLabelText('Agy model');
    expect(input.value).toBe('');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('agysentinel00dead', null, { silent: true });
  });
});

describe('MediaJobsQueue — training rows', () => {
  it('renders a training summary + engine/character label instead of a prompt', async () => {
    listQueueMediaJobs.mockResolvedValue([trainingJob]);

    render(<MediaJobsQueue kind="training" />);

    await waitFor(() => expect(screen.getByText(/Training "Kessa"/)).toBeInTheDocument());
    expect(screen.getByText(/mflux \/ Kessa/)).toBeInTheDocument();
    // Header reads "Training Queue", not "… Render Queue".
    expect(screen.getByText(/Training Queue/i)).toBeInTheDocument();
  });

});

// Queue updates arrive from events without timer-driven reads.
describe('MediaJobsQueue — socket updates', () => {
  beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('updates from events and reconciles reconnect and tab show once', async () => {
    listQueueMediaJobs.mockResolvedValue([trainingJob]);
      const { unmount } = render(<MediaJobsQueue kind="training" />);
    await screen.findByText(/Training "Kessa"/);
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(1);

    await act(async () => { emitSocket('connect'); });
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(2);

    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => {
      emitSocket('media-jobs:changed', {});
      await vi.advanceTimersByTimeAsync(60_000);
    });
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(2);
    visibility.mockReturnValue('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(3);

    listQueueMediaJobs.mockResolvedValue([]);
    await act(async () => { emitSocket('media-jobs:changed', {}); });
    expect(screen.getByText('No training runs queued.')).toBeInTheDocument();
    expect(listQueueMediaJobs).toHaveBeenCalledTimes(4);
    unmount();
    expect([...socketHandlers.values()].every(handlers => handlers.size === 0)).toBe(true);
  });
});

// The conditioning promise (#4874) rides a video retry — and has to snap back
// when the user retargets the retry at a model that pins frame one, because the
// picker offers only Anchor there and the server rejects the mismatch.
describe('MediaJobsQueue — video retry reference mode (#4874)', () => {
  const LTX25 = { id: 'ltx25-model', name: 'LTX-2.5', runtime: 'ltx25', supportedModes: ['text', 'image'] };
  const LTX2 = { id: 'ltx2-model', name: 'LTX-2.3', runtime: 'ltx2', supportedModes: ['text', 'image'] };
  const failedInspireJob = {
    id: 'refmodefail00dead',
    kind: 'video',
    status: 'failed',
    error: 'boom',
    queuedAt: '2026-06-19T10:00:00Z',
    params: {
      prompt: 'a fox', mode: 'image', modelId: 'ltx25-model',
      i2vReferenceMode: 'inspire', width: 704, height: 448,
    },
  };

  const openRetryEditor = async (user) => {
    listQueueMediaJobs.mockResolvedValue([failedInspireJob]);
    render(<MediaJobsQueue kind="video" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
  };

  it('pre-fills the promise the failed job carried', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockResolvedValue({ models: [LTX25, LTX2] });
    await openRetryEditor(user);
    const select = await screen.findByLabelText('Reference mode');
    await waitFor(() => expect(select.value).toBe('inspire'));
  });

  it('keeps it while the model catalog is still loading, then snaps back once the model resolves as unsupported', async () => {
    const user = userEvent.setup();
    // Never resolves: `currentModel` stays null, which means "not known yet" —
    // clearing there would drop a promise the original job really did make.
    getVideoGenModelContext.mockReturnValue(new Promise(() => {}));
    await openRetryEditor(user);
    // No catalog ⇒ no picker to read; assert the retry still carries the mode.
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('refmodefail00dead', null, { silent: true });
  });

  it('clears the promise when the retry is retargeted at a model that pins frame one', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockResolvedValue({ models: [LTX25, LTX2] });
    await openRetryEditor(user);
    await waitFor(() => expect(screen.getByLabelText('Reference mode').value).toBe('inspire'));

    // Wait for the model catalog itself, not just the (job-derived) reference
    // mode, before selecting an option the catalog fetch hasn't rendered yet.
    await screen.findByRole('option', { name: 'LTX-2.3' });
    await user.selectOptions(screen.getByLabelText('Model'), 'ltx2-model');
    await waitFor(() => expect(screen.getByLabelText('Reference mode').value).toBe('anchor'));
    // And the retry submits the clear rather than a value the server would 400.
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    const [, overrides] = retryMediaJob.mock.calls.at(-1);
    expect(overrides.i2vReferenceMode).toBeNull();
  });
});

describe('MediaJobsQueue — video retry memory mode (#10742)', () => {
  const model = { id: 'memory-model', name: 'Example LTX', runtime: 'ltx25', supportedModes: ['text', 'extend'] };
  const openEditor = async (user, streamingMode) => {
    listQueueMediaJobs.mockResolvedValue([{
      id: 'memory-job', kind: 'video', status: 'failed', error: 'example failure',
      queuedAt: '2026-06-19T10:00:00Z',
      params: { prompt: 'an invented memory retry', mode: 'extend', modelId: model.id, streamingMode },
    }]);
    render(<MemoryRouter><MediaJobsQueue kind="video" /></MemoryRouter>);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));
  };

  it('offers independent catalog retries and preserves prompt edits', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockRejectedValueOnce(new Error('Model catalog unavailable'))
      .mockResolvedValue({ models: [model] });
    listLorasFull.mockRejectedValueOnce(new Error('LoRA catalog unavailable'))
      .mockResolvedValue([{ filename: 'example.safetensors', name: 'Example adapter', runnerFamily: 'ltx-video' }]);
    await openEditor(user, 'resident');

    const modelError = await screen.findByText(/Could not load video models/);
    const loraError = await screen.findByText(/Could not load video LoRAs/);
    const prompt = screen.getByLabelText('Prompt', { exact: true });
    await user.type(prompt, ' with a revision');
    await user.click(within(modelError.closest('[role="alert"]')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('option', { name: model.name })).toBeInTheDocument();
    expect(loraError).toBeInTheDocument();
    expect(listLorasFull).toHaveBeenCalledTimes(1);

    await user.click(within(loraError.closest('[role="alert"]')).getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('checkbox', { name: /Example adapter/ })).toBeInTheDocument();
    expect(getVideoGenModelContext).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Could not load video/)).not.toBeInTheDocument();
    expect(prompt).toHaveValue('an invented memory retry with a revision');
  });

  it('shows Resident and sends no memory override on an untouched retry', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockResolvedValue({ models: [model] });
    await openEditor(user, 'resident');
    expect(await screen.findByLabelText('Memory')).toHaveValue('resident');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('memory-job', null, { silent: true });
  });

  it('submits an explicit Stream request even for Extend so the bridge can refuse it', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockResolvedValue({ models: [model] });
    await openEditor(user, 'resident');
    await user.selectOptions(await screen.findByLabelText('Memory'), 'stream');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('memory-job', { streamingMode: 'stream' }, { silent: true });
  });

  it('preserves a recorded Stream while the model catalog is loading', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockReturnValue(new Promise(() => {}));
    await openEditor(user, 'stream');
    expect(screen.getByLabelText('Memory')).toHaveValue('stream');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('memory-job', null, { silent: true });
  });

  it.each([false, true])('clears an explicit mode to Auto with catalog resolved=%s at submission', async (resolved) => {
    const user = userEvent.setup();
    let resolveCatalog;
    getVideoGenModelContext.mockReturnValue(new Promise((resolve) => { resolveCatalog = resolve; }));
    await openEditor(user, 'stream');
    await user.selectOptions(screen.getByLabelText('Memory'), 'auto');
    expect(screen.getByLabelText('Memory')).toHaveValue('auto');
    if (resolved) await act(async () => { resolveCatalog({ models: [model] }); });
    expect(screen.getByLabelText('Memory')).toHaveValue('auto');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('memory-job', { streamingMode: null }, { silent: true });
  });

  it('treats older jobs without a memory mode as Auto without submitting an override', async () => {
    const user = userEvent.setup();
    getVideoGenModelContext.mockResolvedValue({ models: [model] });
    await openEditor(user, undefined);
    expect(await screen.findByLabelText('Memory')).toHaveValue('auto');
    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith('memory-job', null, { silent: true });
  });
});

describe('MediaJobsQueue — local video holds', () => {
  it('makes the scope of damaged-hold recovery explicit before resuming', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([{ id: 'recovery-hold', scope: 'local-video', modelId: '*', runtime: '*',
      cause: 'Saved video holds are damaged.', heldJobCount: 0 }]);
    const user = userEvent.setup();
    render(<MediaJobsQueue kind="video" />);
    expect(await screen.findByText('All local video')).toBeInTheDocument();
    expect(screen.queryByText(/Three matching failures/)).not.toBeInTheDocument();
    resumeMediaHold.mockResolvedValue({ resumed: true });
    listMediaHolds.mockResolvedValue([]);
    await user.click(screen.getByRole('button', { name: 'Resume all local video' }));
    await waitFor(() => expect(screen.queryByText('All local video')).not.toBeInTheDocument());
    expect(resumeMediaHold).toHaveBeenCalledWith('recovery-hold', { silent: true });
  });

  it('retains held state on a failed resume and clears it only after a successful response', async () => {
    const hold = { id: 'example-hold', modelId: 'example-mlx', runtime: 'mlx_video', cause: 'Shader compilation failed', heldJobCount: 2 };
    const jobs = ['held-1', 'held-2'].map((id) => ({ id, kind: 'video', status: 'queued', hold, params: {} }));
    listQueueMediaJobs.mockResolvedValue(jobs);
    listMediaHolds.mockResolvedValue([hold]);
    resumeMediaHold.mockRejectedValueOnce(new Error('Resume unavailable'));
    const user = userEvent.setup();
    render(<MediaJobsQueue kind="video" />);
    expect(await screen.findByText('2 video jobs held')).toBeInTheDocument();
    expect(screen.getByText('Shader compilation failed')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await findEnabledByRole('button', { name: 'Resume' });
    expect(screen.getByText('2 video jobs held')).toBeInTheDocument();
    let finishResume;
    resumeMediaHold.mockImplementationOnce(() => new Promise((resolve) => { finishResume = resolve; }));
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    expect(screen.getByRole('button', { name: 'Resuming…' })).toBeDisabled();
    expect(screen.getByText('2 video jobs held')).toBeInTheDocument();
    listQueueMediaJobs.mockResolvedValue(jobs.map((job) => ({ ...job, hold: undefined })));
    listMediaHolds.mockResolvedValue([]);
    await act(async () => { finishResume({ resumed: true }); });
    await waitFor(() => expect(screen.queryByText('2 video jobs held')).not.toBeInTheDocument());
    expect(resumeMediaHold).toHaveBeenLastCalledWith('example-hold', { silent: true });
    expect(retryMediaJob).not.toHaveBeenCalled();
  });

  it('offers resume for an active hold after all retained jobs were canceled', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([{ id: 'empty-hold', modelId: 'example-mlx', runtime: 'mlx_video',
      cause: 'Shader compilation failed', heldJobCount: 0 }]);
    const user = userEvent.setup();
    render(<MediaJobsQueue kind="video" />);
    expect(await screen.findByText('0 video jobs held')).toBeInTheDocument();
    resumeMediaHold.mockResolvedValue({ resumed: true });
    listMediaHolds.mockResolvedValue([]);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.queryByText('0 video jobs held')).not.toBeInTheDocument());
    expect(resumeMediaHold).toHaveBeenCalledWith('empty-hold', { silent: true });
    expect(retryMediaJob).not.toHaveBeenCalled();
  });
});

// Hosted video backends (grok / fal / reactor) own their params (#10741): the
// retry editor offers no local model, sampler or chaining controls and an
// untouched submit re-sends nothing, so provider fields survive verbatim.
describe('MediaJobsQueue — hosted video retry editor (#10741)', () => {
  const hostedJob = (mode, extra) => ({
    id: `${mode}fail000000dead`,
    kind: 'video',
    status: 'failed',
    error: 'boom',
    queuedAt: '2026-06-19T10:00:00Z',
    params: { prompt: 'a fox', mode, videoMode: 'text', ...extra },
  });
  const HOSTED_JOBS = {
    grok: hostedJob('grok', { width: 1280, height: 720, duration: 6 }),
    fal: hostedJob('fal', { modelId: 'fal-ai/provider-model', width: 1280, height: 720, duration: 5 }),
    reactor: hostedJob('reactor', { seconds: 4, seed: 7, aspect: '16:9' }),
  };

  it.each(Object.keys(HOSTED_JOBS))('hides local controls on a %s job and submits no override when untouched', async (mode) => {
    const user = userEvent.setup();
    listQueueMediaJobs.mockResolvedValue([HOSTED_JOBS[mode]]);
    render(<MediaJobsQueue kind="video" />);
    await expandReel(user);
    await user.click(await screen.findByLabelText('Edit and retry'));

    expect(await screen.findByRole('button', { name: /Retry with changes/i })).toBeInTheDocument();
    expect(getVideoGenModelContext).not.toHaveBeenCalled();
    expect(listLorasFull).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Model')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Reference mode')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Steps/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Chunks/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Retry with changes/i }));
    expect(retryMediaJob).toHaveBeenCalledWith(HOSTED_JOBS[mode].id, null, { silent: true });
  });
});

it.each([
  ['image', 'codex', 'Style preset: Print'],
  ['video', 'grok', 'Grok video tool instructions'],
])('shows authored text, additions, full prompt and Copy in the %s retry editor', async (kind, mode, label) => {
  const job = {
    id: `${kind}-preview`, kind, status: 'failed',
    params: { mode, prompt: 'styled original', retryPrompt: 'original', negativePrompt: '' },
  };
  listQueueMediaJobs.mockResolvedValue([job]);
  previewMediaJobRetry.mockImplementation(async (_id, overrides) => ({
    sentPrompt: `Style. ${overrides?.prompt ?? 'original'}`,
    promptAdditions: [{ id: 'instructions', label, text: 'Style.' }],
    referenceImages: [{ filename: 'anchor.png', source: 'Reference image', status: 'included' }],
  }));
  const user = userEvent.setup();
  render(<MediaJobsQueue />);
  await expandReel(user);
  await user.click(await screen.findByRole('button', { name: /edit and retry/i }));
  const prompt = screen.getByRole('textbox', { name: /^prompt$/i });
  expect(prompt).toHaveValue('original');
  await user.clear(prompt);
  await user.type(prompt, '  revised  ');
  await user.click(await screen.findByRole('button', { name: `+ ${label}` }));
  expect(screen.getByText('Style.')).toBeInTheDocument();
  expect(screen.getByText('anchor.png')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Show full prompt' }));
  expect(screen.getByText('Style. revised').textContent).toBe('Style.   revised  ');
  await user.click(screen.getByRole('button', { name: 'Copy full prompt' }));
  expect(await navigator.clipboard.readText()).toBe('Style.   revised  ');
  await user.click(screen.getByRole('button', { name: /retry with changes/i }));
  expect(previewMediaJobRetry).toHaveBeenLastCalledWith(job.id, { prompt: '  revised  ' }, { silent: true });
  expect(retryMediaJob).toHaveBeenCalledWith(job.id, { prompt: '  revised  ' }, { silent: true });
});

it('keeps edited prompt text when the retry is refused', async () => {
  listQueueMediaJobs.mockResolvedValue([failedCodexJob]);
  retryMediaJob.mockRejectedValueOnce(new Error('Prompt is 8001/8000 characters. Shorten it to retry.'));
  const user = userEvent.setup();
  render(<MediaJobsQueue kind="image" />);
  await expandReel(user);
  await user.click(await screen.findByLabelText('Edit and retry'));
  const prompt = screen.getByRole('textbox', { name: /^prompt$/i });
  await user.clear(prompt);
  await user.type(prompt, '  edited  ');
  await user.click(screen.getByRole('button', { name: /retry with changes/i }));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Prompt is 8001/8000 characters. Shorten it to retry.'));
  expect(prompt).toHaveValue('  edited  ');
});

it.each([
  [{ guidanceScale: 3.25 }, /CFG Scale/],
  [{ steps: 151 }, /Steps/],
])('submits only the prompt change with saved sampler values %o', async (samplerParams, field) => {
  const job = {
    id: 'failed-video-sampler', kind: 'video', status: 'failed',
    params: { mode: 'text', prompt: 'original prompt', ...samplerParams },
  };
  listQueueMediaJobs.mockResolvedValue([job]);
  const user = userEvent.setup();
  render(<MediaJobsQueue kind="video" />);
  await expandReel(user);
  await user.click(await screen.findByLabelText('Edit and retry'));

  const samplerInput = screen.getByLabelText(field);
  expect(samplerInput.checkValidity()).toBe(false);

  const prompt = screen.getByRole('textbox', { name: /^prompt$/i });
  await user.clear(prompt);
  await user.type(prompt, 'revised prompt');
  await user.click(await findEnabledByRole('button', { name: /Retry with changes/i }));

  expect(retryMediaJob).toHaveBeenCalledWith(job.id, { prompt: 'revised prompt' }, { silent: true });
});

it('submits a style-only video retry with an empty authored prompt', async () => {
  const job = { id: 'video-style-only', kind: 'video', status: 'failed', params: { mode: 'grok', prompt: 'Woodcut', retryPrompt: '' } };
  listQueueMediaJobs.mockResolvedValue([job]);
  const user = userEvent.setup();
  render(<MediaJobsQueue kind="video" />);
  await expandReel(user);
  await user.click(await screen.findByLabelText('Edit and retry'));
  expect(screen.getByRole('textbox', { name: /^prompt$/i })).toHaveValue('');
  await user.click(screen.getByRole('button', { name: /retry with changes/i }));
  expect(retryMediaJob).toHaveBeenCalledWith(job.id, null, { silent: true });
});

describe('MediaJobsQueue — video-erase jobs', () => {
  it('lists erase jobs under an Object Erase queue, including completed rows', async () => {
    const at = '2026-06-19T10:00:00Z';
    listQueueMediaJobs.mockResolvedValue([
      { id: 'erase-queued-1', kind: 'video-erase', status: 'queued', position: 1, queuedAt: at, params: {} },
      { id: 'erase-running-1', kind: 'video-erase', status: 'running', progress: 0.4, statusMsg: 'Erasing object', queuedAt: at, startedAt: at, params: {} },
      { id: 'erase-done-1', kind: 'video-erase', status: 'completed', queuedAt: at, startedAt: at, completedAt: at, params: {} },
      { id: 'erase-failed-1', kind: 'video-erase', status: 'failed', error: 'fal rejected the clip', queuedAt: at, params: {} },
    ]);
    render(<MediaJobsQueue kind="video-erase" allowClearFailed />);
    expect(await screen.findByText('Object Erase Render Queue')).toBeInTheDocument();
    expect(listQueueMediaJobs).toHaveBeenCalledWith({ kind: 'video-erase', limit: 10 });
    expect(screen.getByText('2 active • 1 failed • 1 completed')).toBeInTheDocument();
    expect(screen.getByText(/Show completed \/ failed \/ canceled/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Clear failed / canceled' })).toBeInTheDocument();
  });
});

describe('MediaJobsQueue — hosted provider lane holds', () => {
  const laneHold = { id: 'grok-image-hold', scope: 'lane', lane: 'cloud:image:grok', kind: 'image', mode: 'grok',
    classification: 'tool-unavailable', cause: 'image_edit tool is not available', heldJobCount: 2 };

  it('shows the lane, its failure class and a Resume that clears it in the Render Queue', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([laneHold]);
    const user = userEvent.setup();
    render(<MediaJobsQueue />);
    expect(await screen.findByText('2 grok image jobs held')).toBeInTheDocument();
    expect(screen.getByText('Provider tool unavailable')).toBeInTheDocument();
    expect(screen.getByText('image_edit tool is not available')).toBeInTheDocument();
    expect(screen.getByText(/Repair the provider, then resume/)).toBeInTheDocument();
    resumeMediaHold.mockResolvedValue({ resumed: true });
    listMediaHolds.mockResolvedValue([]);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.queryByText('2 grok image jobs held')).not.toBeInTheDocument());
    expect(resumeMediaHold).toHaveBeenCalledWith('grok-image-hold', { silent: true });
  });

  it('keeps another kind\'s lane hold out of the video queue but shows its own', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([laneHold, { ...laneHold, id: 'grok-video-hold', lane: 'cloud:video:grok', kind: 'video', heldJobCount: 1 }]);
    render(<MediaJobsQueue kind="video" />);
    expect(await screen.findByText('1 grok video job held')).toBeInTheDocument();
    expect(screen.queryByText('2 grok image jobs held')).not.toBeInTheDocument();
  });

  it('shows an image-lane hold and its Resume on the image queue, and not a video-lane hold (#24705)', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([laneHold, { ...laneHold, id: 'grok-video-hold', lane: 'cloud:video:grok', kind: 'video', heldJobCount: 1 }]);
    const user = userEvent.setup();
    render(<MediaJobsQueue kind="image" />);
    expect(await screen.findByText('2 grok image jobs held')).toBeInTheDocument();
    expect(screen.queryByText('1 grok video job held')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Resume' })).toHaveLength(1);
    resumeMediaHold.mockResolvedValue({ resumed: true });
    listMediaHolds.mockResolvedValue([]);
    await user.click(screen.getByRole('button', { name: 'Resume' }));
    await waitFor(() => expect(screen.queryByText('2 grok image jobs held')).not.toBeInTheDocument());
    expect(resumeMediaHold).toHaveBeenCalledWith('grok-image-hold', { silent: true });
  });

  it('keeps a local-video cohort hold off the image queue', async () => {
    listQueueMediaJobs.mockResolvedValue([]);
    listMediaHolds.mockResolvedValue([{ id: 'recovery-hold', scope: 'local-video', modelId: '*', runtime: '*',
      classification: 'invalid-hold-metadata', cause: 'Saved video holds are damaged.', heldJobCount: 0 }]);
    render(<MediaJobsQueue kind="image" />);
    expect(await screen.findByText(/No image renders queued/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Resume/ })).not.toBeInTheDocument();
  });
});
