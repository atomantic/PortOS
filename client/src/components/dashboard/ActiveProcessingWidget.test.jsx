import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../lib/router/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ActiveProcessingWidget from './ActiveProcessingWidget';
import { __resetSystemActivityForTests } from '../../hooks/useSystemActivity';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';

const handlers = new Map();
vi.mock('../../services/socket', () => ({
  default: {
    on: (event, fn) => { handlers.set(event, fn); },
    off: (event, fn) => { if (handlers.get(event) === fn) handlers.delete(event); },
  },
  onSocketReconnect: () => () => {},
}));

const { mockGetSystemActivity, mockGetGpuTelemetry, mockCancelMediaJob, mockGetInstanceFeatures, mockGetPostStats, mockReportPostFunnelStep } = vi.hoisted(() => ({
  mockGetSystemActivity: vi.fn(),
  mockGetGpuTelemetry: vi.fn(),
  mockCancelMediaJob: vi.fn().mockResolvedValue({}),
  mockGetInstanceFeatures: vi.fn(),
  mockGetPostStats: vi.fn(),
  mockReportPostFunnelStep: vi.fn(),
}));

// The widget imports apiSystem.js and apiMediaJobs.js directly, not the api barrel (#16813).
vi.mock('../../services/apiSystem.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getGpuTelemetry: (...args) => mockGetGpuTelemetry(...args),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSystemActivity: (...args) => mockGetSystemActivity(...args),
  getInstanceFeatures: (...args) => mockGetInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => mockGetPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => mockReportPostFunnelStep(...args),
}));
vi.mock('../../services/apiMediaJobs.js', () => ({
  cancelMediaJob: (...args) => mockCancelMediaJob(...args),
}));

let intersecting = true;
class FakeObserver {
  constructor(callback) { this.callback = callback; }
  observe() { this.callback([{ isIntersecting: intersecting }]); }
  disconnect() {}
}

const renderWidget = () => render(<MemoryRouter><ActiveProcessingWidget /></MemoryRouter>);
const idle = { activity: { idle: true, activeCount: 0, queuedCount: 0, blockers: [] }, jobs: [], extras: {}, agents: {} };

beforeEach(() => {
  handlers.clear();
  localStorage.clear();
  __resetInstanceFeatureCache();
  intersecting = true;
  globalThis.IntersectionObserver = FakeObserver;
  mockGetSystemActivity.mockReset();
  mockGetGpuTelemetry.mockReset();
  mockCancelMediaJob.mockClear();
  mockGetInstanceFeatures.mockReset().mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
  mockGetPostStats.mockReset().mockResolvedValue({ completedToday: false });
  mockReportPostFunnelStep.mockReset();
  mockGetSystemActivity.mockResolvedValue(idle);
  mockGetGpuTelemetry.mockResolvedValue({ gpu: { status: 'available', gpus: [] } });
});

afterEach(() => {
  cleanup();
  __resetSystemActivityForTests();
  vi.useRealTimers();
});

describe('ActiveProcessingWidget', () => {
  it('shows an idle GPU link when nothing is active', async () => {
    renderWidget();
    expect(await screen.findByText('Live activity')).toBeInTheDocument();
    expect(screen.getByText('Nothing is running')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /GPU ready/ })).toHaveAttribute('href', '/system-resources/overview');
  });

  it('shows unified memory on an idle Apple Silicon GPU', async () => {
    mockGetGpuTelemetry.mockResolvedValue({
      gpu: { status: 'available', memoryModel: 'unified', laneBusy: false, gpus: [{ utilizationPercent: null }] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: /GPU · unified memory/i })).toHaveAttribute('href', '/system-resources/overview');
    expect(screen.queryByText(/GPU absent/i)).toBeNull();
  });

  it('does not turn active work into a GPU utilization reading on Apple Silicon', async () => {
    mockGetSystemActivity.mockResolvedValue({
      ...idle, activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    mockGetGpuTelemetry.mockResolvedValue({
      gpu: { status: 'available', memoryModel: 'unified', laneBusy: true, gpus: [{ utilizationPercent: null }] },
    });
    renderWidget();
    expect(await screen.findByText('unified')).toBeInTheDocument();
    expect(screen.getByText('GPU utilization unknown')).toBeInTheDocument();
    expect(screen.queryByText('busy')).toBeNull();
  });

  it('updates utilization when only a secondary GPU changes', async () => {
    vi.useFakeTimers();
    mockGetSystemActivity.mockResolvedValue({ ...idle, activity: { idle: false, activeCount: 1, queuedCount: 0 } });
    const sample = (secondaryPercent) => ({
      gpu: {
        status: 'available',
        laneBusy: true,
        gpus: [{ utilizationPercent: 42 }, { utilizationPercent: secondaryPercent }],
      },
    });
    mockGetGpuTelemetry.mockResolvedValueOnce(sample(10)).mockResolvedValueOnce(sample(85));
    await act(async () => { renderWidget(); });
    expect(screen.getByText('GPU 1 42% utilized · GPU 2 10% utilized')).toBeInTheDocument();

    await act(() => vi.advanceTimersByTimeAsync(3000));

    expect(screen.getByText('GPU 1 42% utilized · GPU 2 85% utilized')).toBeInTheDocument();
  });

  it('does not interpret CUDA absence as absence of all GPUs', async () => {
    mockGetGpuTelemetry.mockResolvedValue({ gpu: { status: 'absent', gpus: [] } });
    renderWidget();
    expect(await screen.findByRole('link', { name: /No NVIDIA GPU detected/i })).toBeInTheDocument();
  });

  it('does not subscribe to the one-second clock while idle or offscreen', async () => {
    vi.useFakeTimers();
    intersecting = false;
    await act(async () => { renderWidget(); });
    expect(screen.getByText('Nothing is running')).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('summarizes active work and links each lane to its destination', async () => {
    mockGetSystemActivity.mockResolvedValue({
      jobs: [
        { id: 'image-1', kind: 'image', status: 'running', progress: 0.5, startedAt: new Date().toISOString(), params: { prompt: 'Example image' } },
        { id: 'audio-1', kind: 'audio', status: 'queued', position: 2, params: { musicStudio: { title: 'Example track' } } },
      ],
      extras: { imageTo3d: [{ id: 'model-1', name: 'Example mesh' }] },
      agents: { active: 2, queued: 1 },
      mind: { trusted: true, thinking: false, queued: 0 },
      activity: { idle: false, activeCount: 4, queuedCount: 2, blockers: [] },
    });
    mockGetGpuTelemetry.mockResolvedValue({ gpu: { status: 'available', laneBusy: true, gpus: [{ utilizationPercent: 42 }] } });
    renderWidget();
    expect(await screen.findByText('4 active · 2 queued')).toBeInTheDocument();
    expect(screen.getByText('Example image')).toBeInTheDocument();
    expect(screen.getByText('Example track')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open image activity' })).toHaveAttribute('href', '/media/image');
    expect(screen.getByRole('link', { name: 'Open audio activity' })).toHaveAttribute('href', '/media/history?type=audio');
    expect(screen.getByRole('link', { name: /Chief of Staff agents/ })).toHaveAttribute('href', '/cos/agents');
    expect(screen.getByText('50%')).toBeInTheDocument();
  });

  it('surfaces a thinking Persistent Mind as its own lane', async () => {
    mockGetSystemActivity.mockResolvedValue({
      jobs: [],
      extras: {},
      agents: {},
      mind: { trusted: true, thinking: true, queued: 2, thinkingSince: new Date().toISOString() },
      activity: { idle: false, activeCount: 1, queuedCount: 2, blockers: [{ kind: 'mind-thinking', label: 'Persistent Mind is thinking', count: 1 }] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: /Persistent Mind is thinking/ })).toHaveAttribute('href', '/cos/mind');
    expect(screen.getByText('1 active · 2 queued')).toBeInTheDocument();
  });

  it('opens the app for a running operation and falls back to the app list without an id', async () => {
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      appOperations: [
        { appId: 'Example App#1', appName: 'Example App', type: 'update' },
        { appName: 'Other App', type: 'standardize' },
      ],
      activity: { idle: false, activeCount: 2, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: 'Example App · update' })).toHaveAttribute('href', '/apps/Example%20App%231');
    expect(screen.getByRole('link', { name: 'Other App · standardize' })).toHaveAttribute('href', '/apps');
  });

  it('shows a render running outside the media queue, linked to its project', async () => {
    mockGetSystemActivity.mockResolvedValue({
      jobs: [],
      extras: {},
      agents: {},
      renders: [{ kind: 'music-video-final', noun: 'music video render', to: '/music-video/mv-example', startedAt: new Date().toISOString() }],
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: /Music video render/ })).toHaveAttribute('href', '/music-video/mv-example');
  });

  it('puts the waiting shots of a film on one row and does not count them as rendering', async () => {
    const shot = { kind: 'film', noun: 'film job', to: '/music-video/mv-example', startedAt: new Date().toISOString() };
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      renders: [{ ...shot, id: 'a' }, { ...shot, id: 'b', queued: true }, { ...shot, id: 'c', queued: true }],
      activity: { idle: false, activeCount: 1, queuedCount: 2, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: 'Film job 2 queued' })).toHaveAttribute('href', '/music-video/mv-example');
    expect(screen.getAllByRole('link', { name: /Film job/ })).toHaveLength(2);
    expect(screen.getByText('rendering').parentElement).toHaveTextContent('1');
  });

  it('preserves focus on the remaining render when two slots share a destination', async () => {
    const startedAt = new Date().toISOString();
    const first = { id: 'first', kind: 'html-pages', noun: 'HTML pages run', to: '/html-pages', startedAt };
    const second = { ...first, id: 'second' };
    const snapshot = {
      ...idle,
      renders: [first, second],
      activity: { idle: false, activeCount: 2, queuedCount: 0 },
    };
    mockGetSystemActivity.mockResolvedValueOnce(snapshot);
    renderWidget();
    const [, secondLink] = await screen.findAllByRole('link', { name: /HTML pages run/ });
    secondLink.focus();

    mockGetSystemActivity.mockResolvedValueOnce({
      ...snapshot, renders: [second], activity: { ...snapshot.activity, activeCount: 1 },
    });
    act(() => handlers.get('system:activity')());

    await waitFor(() => expect(screen.getAllByRole('link', { name: /HTML pages run/ })).toEqual([secondLink]));
    expect(secondLink).toHaveFocus();
  });

  it('links a harness-driven row to its Shell session and flags one waiting for input', async () => {
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      renders: [{ kind: 'html-pages', noun: 'HTML pages run', to: '/html-pages', startedAt: new Date().toISOString(), shell: { sessionId: 'run-tui', awaitingInput: true } }],
      llm: { trusted: true, active: 1, runs: [{ runId: 'run-busy', providerId: 'claude-code', model: 'example', source: 'html-pages', startedAt: new Date().toISOString(), shell: { sessionId: 'run-busy', awaitingInput: false } }] },
      activity: { idle: false, activeCount: 2, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: 'HTML pages run needs input: open its Shell session' })).toHaveAttribute('href', '/shell?session=run-tui');
    expect(screen.getByText('Needs input')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /^HTML pages run\s*\d/ })).toHaveAttribute('href', '/html-pages');
    expect(screen.getByRole('link', { name: 'Open the Shell session for claude-code · example · html-pages' })).toHaveAttribute('href', '/shell?session=run-busy');
  });

  it('gives each TUI agent a row linked to its Shell session', async () => {
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      agents: { active: 1, queued: 0, sessions: [{ agentId: 'agent-example-1', shell: { sessionId: 'tui-1', awaitingInput: false } }] },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: 'Open the Shell session for Agent example-' })).toHaveAttribute('href', '/shell?session=tui-1');
    expect(screen.getByRole('link', { name: /^Agent example-/ })).toHaveAttribute('href', '/cos/agents/agent-example-1');
  });

  it('shows LLM model/source, elapsed time, a run deep link and Ollama residency', async () => {
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      llm: { trusted: true, active: 1, runs: [{ runId: 'run-1', providerId: 'ollama', model: 'example:7b', source: 'music-video-document', startedAt: new Date(Date.now() - 125000).toISOString() }] },
      ollama: { trusted: true, models: [{ id: 'example:7b', name: 'example:7b', size: 1073741824, sizeVram: 1073741824 }] },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    expect(await screen.findByRole('link', { name: /ollama · example:7b · music-video-document/ })).toHaveAttribute('href', '/cos/runs?run=run-1');
    expect(screen.getByText('2:05')).toBeInTheDocument();
    expect(screen.getByText('LLM')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Ollama loaded · example:7b/ })).toHaveTextContent('1 GB · GPU');
  });

  it('shows external Ollama loads from telemetry even when PortOS is idle', async () => {
    mockGetGpuTelemetry.mockResolvedValue({ ollama: { trusted: true, models: [{ id: 'external', name: 'external', size: 1073741824, sizeVram: 0 }] } });
    renderWidget();
    expect(await screen.findByRole('link', { name: /Ollama loaded · external/ })).toHaveTextContent('1 GB · CPU');
  });

  it('cancels a live job from its row', async () => {
    mockGetSystemActivity.mockResolvedValue({
      jobs: [{ id: 'image-1', kind: 'image', status: 'running', progress: 0.5, startedAt: new Date().toISOString(), params: { prompt: 'Example image' } }],
      extras: {},
      agents: {},
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    const user = userEvent.setup();
    renderWidget();
    await user.click(await screen.findByRole('button', { name: 'Cancel Example image' }));
    expect(mockCancelMediaJob).toHaveBeenCalledWith('image-1');
  });

  it('locks duplicate cancel clicks synchronously and allows independent jobs to cancel', async () => {
    const firstCancel = Promise.withResolvers();
    const secondCancel = Promise.withResolvers();
    mockCancelMediaJob.mockReturnValueOnce(firstCancel.promise).mockReturnValueOnce(secondCancel.promise);
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      jobs: [
        { id: 'image-1', kind: 'image', status: 'queued', params: { prompt: 'First image' } },
        { id: 'image-2', kind: 'image', status: 'queued', params: { prompt: 'Second image' } },
      ],
      activity: { idle: false, activeCount: 0, queuedCount: 2 },
    });
    renderWidget();
    const first = await screen.findByRole('button', { name: 'Cancel First image' });
    const second = screen.getByRole('button', { name: 'Cancel Second image' });

    act(() => {
      first.click();
      // React has not committed the disabled attribute when the second event arrives.
      expect(first).toBeEnabled();
      first.click();
    });
    expect(mockCancelMediaJob.mock.calls).toEqual([['image-1']]);
    expect(first).toBeDisabled();
    expect(second).toBeEnabled();

    act(() => second.click());
    expect(mockCancelMediaJob.mock.calls).toEqual([['image-1'], ['image-2']]);
    expect(second).toBeDisabled();
    await act(async () => firstCancel.resolve({}));
    expect(first).toBeEnabled();
    expect(second).toBeDisabled();
    await act(async () => secondCancel.resolve({}));
    expect(second).toBeEnabled();
  });

  it('keeps Cancel usable for a retry when the cancel request fails', async () => {
    mockGetSystemActivity.mockResolvedValue({
      jobs: [{ id: 'image-1', kind: 'image', status: 'running', progress: 0.5, startedAt: new Date().toISOString(), params: { prompt: 'Example image' } }],
      extras: {},
      agents: {},
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    mockCancelMediaJob.mockRejectedValueOnce(new Error('GPU busy'));
    const user = userEvent.setup();
    renderWidget();
    await user.click(await screen.findByRole('button', { name: 'Cancel Example image' }));
    await user.click(screen.getByRole('button', { name: 'Cancel Example image' }));
    expect(mockCancelMediaJob).toHaveBeenCalledTimes(2);
  });

  it('does not sample the GPU while the inspector is off screen', async () => {
    intersecting = false;
    renderWidget();
    await screen.findByText('Live activity');
    await act(async () => { await Promise.resolve(); });
    expect(mockGetGpuTelemetry).not.toHaveBeenCalled();
    expect(mockGetSystemActivity).toHaveBeenCalled();
  });

  it('replaces rows when app operations and the mind lifecycle change between reads', async () => {
    const initial = {
      ...idle,
      appOperations: [{ appId: 'example', appName: 'Old App', type: 'update' }],
      mind: { thinking: true, thinkingSince: new Date(Date.now() - 600_000).toISOString() },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    };
    mockGetSystemActivity.mockResolvedValueOnce(initial);
    renderWidget();

    expect(await screen.findByRole('link', { name: /Old App · update/ })).toBeInTheDocument();
    const originalMindText = screen.getByRole('link', { name: /Persistent Mind is thinking/ }).textContent;

    mockGetSystemActivity.mockResolvedValueOnce({
      ...initial,
      appOperations: [{ appId: 'example', appName: 'New App', type: 'update' }],
      mind: { ...initial.mind, thinkingSince: new Date(Date.now() - 50_000).toISOString() },
    });
    act(() => handlers.get('system:activity')());

    expect(await screen.findByRole('link', { name: /New App · update/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Old App · update/ })).not.toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByRole('link', { name: /Persistent Mind is thinking/ }).textContent).not.toBe(originalMindText);
    });
  });
});

describe('ActiveProcessingWidget — RenderPracticeOffer', () => {
  beforeEach(() => {
    mockGetInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    mockGetPostStats.mockResolvedValue({ completedToday: false });
  });

  it.each([
    ['running media jobs', {
      jobs: [{ id: 'image-1', kind: 'image', status: 'running', progress: 0.5, startedAt: new Date().toISOString(), params: { prompt: 'Example image' } }],
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['active renders', {
      renders: [{ kind: 'music-video-final', noun: 'music video render', to: '/music-video/mv-example', startedAt: new Date().toISOString() }],
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['active imageTo3d jobs', {
      extras: { imageTo3d: [{ id: 'model-1', name: 'Example mesh' }] },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
  ])('shows one RenderPracticeOffer when %s are present', async (_label, patch) => {
    mockGetSystemActivity.mockResolvedValue({ ...idle, ...patch });
    renderWidget();
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render' });
    // PostPromptShown reports from a passive useEffect, which can flush after the link commits to the DOM.
    await waitFor(() => expect(mockReportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));
  });

  it.each([
    ['idle', idle],
    ['only active CoS agents are present', {
      ...idle,
      agents: { active: 1, queued: 0 },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['only active LLM jobs are present', {
      ...idle,
      llm: { trusted: true, active: 1, runs: [{ runId: 'run-1', providerId: 'ollama', model: 'example:7b', source: 'cos', startedAt: new Date().toISOString() }] },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['only a thinking Persistent Mind is present', {
      ...idle,
      mind: { trusted: true, thinking: true, queued: 0, thinkingSince: new Date().toISOString() },
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['only app operations are active', {
      ...idle,
      appOperations: [{ appId: 'example', appName: 'Example App', type: 'update' }],
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    }],
    ['only queued jobs are present', {
      ...idle,
      jobs: [{ id: 'image-q', kind: 'image', status: 'queued', position: 1, params: { prompt: 'Queued image' } }],
      renders: [{ id: 'r-q', kind: 'film', noun: 'film job', to: '/music-video/mv-example', queued: true }],
      agents: { active: 0, queued: 2 },
      mind: { trusted: true, thinking: false, queued: 1 },
      activity: { idle: false, activeCount: 0, queuedCount: 5, blockers: [] },
    }],
  ])('hides RenderPracticeOffer when %s', async (_label, snapshot) => {
    mockGetSystemActivity.mockResolvedValue(snapshot);
    renderWidget();
    await screen.findByText('Live activity');
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(mockReportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides RenderPracticeOffer for the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 10) });
    mockGetSystemActivity.mockResolvedValue({
      ...idle,
      jobs: [{ id: 'image-1', kind: 'image', status: 'running', progress: 0.5, startedAt: new Date().toISOString(), params: { prompt: 'Example image' } }],
      activity: { idle: false, activeCount: 1, queuedCount: 0, blockers: [] },
    });
    renderWidget();
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 23, 10).toDateString());
  });
});
