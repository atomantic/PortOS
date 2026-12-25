import { getGpuQuietHours } from './MediaJobsQueue.testFixtures.jsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';

const listQueueMediaJobs = vi.fn();
const listMediaHolds = vi.fn();
vi.mock('../../services/apiMediaJobs.js', () => ({
  listQueueMediaJobs: (...a) => listQueueMediaJobs(...a),
  cancelMediaJob: vi.fn(),
  cancelQueuedMediaJobs: vi.fn(),
  deleteMediaJob: vi.fn(),
  deleteFailedCanceledMediaJobs: vi.fn(),
  retryMediaJob: vi.fn(),
  previewMediaJobRetry: vi.fn(),
  runMediaJobNow: vi.fn(),
  bypassMediaJobGpuQuietHours: vi.fn(),
  resumeMediaHold: vi.fn(),
  listMediaHolds: (...a) => listMediaHolds(...a),
}));

const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...a) => postMock.getInstanceFeatures(...a),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...a) => postMock.getPostStats(...a),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...a) => postMock.reportPostFunnelStep(...a),
}));

import MediaJobsQueue from './MediaJobsQueue';

const runningJob = (kind = 'image', id = 'job-running-1') => ({
  id,
  kind,
  status: 'running',
  progress: 0.4,
  queuedAt: '2026-12-23T10:00:00Z',
  startedAt: '2026-12-23T10:00:05Z',
  params: { prompt: 'Example render', modelId: 'flux-dev' },
});

const queuedJob = (kind = 'image', id = 'job-queued-1') => ({
  id,
  kind,
  status: 'queued',
  position: 1,
  queuedAt: '2026-12-23T10:01:00Z',
  params: { prompt: 'Queued render', modelId: 'flux-dev' },
});

const failedJob = (kind = 'image', id = 'job-failed-1') => ({
  id,
  kind,
  status: 'failed',
  error: 'Out of memory',
  queuedAt: '2026-12-23T09:50:00Z',
  params: { prompt: 'Failed render', modelId: 'flux-dev' },
});

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
  });
};

describe('MediaJobsQueue — RenderPracticeOffer', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    __resetInstanceFeatureCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    getGpuQuietHours.mockReset().mockResolvedValue({ reservation: { reserved: false } });
    listMediaHolds.mockReset().mockResolvedValue([]);
    listQueueMediaJobs.mockReset().mockResolvedValue([]);
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('omits RenderPracticeOffer by default even when running jobs exist', async () => {
    listQueueMediaJobs.mockResolvedValue([runningJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" /></MemoryRouter>);
    await screen.findByText(/Example render/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('shows RenderPracticeOffer when practiceOffer is enabled and a running job exists', async () => {
    listQueueMediaJobs.mockResolvedValue([runningJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" practiceOffer /></MemoryRouter>);
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/media/image' });
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
  });

  it('hides RenderPracticeOffer when practiceOffer is enabled but only queued jobs exist', async () => {
    listQueueMediaJobs.mockResolvedValue([queuedJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" practiceOffer /></MemoryRouter>);
    await screen.findByText(/Queued render/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides RenderPracticeOffer when practiceOffer is enabled but no running jobs exist', async () => {
    listQueueMediaJobs.mockResolvedValue([failedJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" practiceOffer /></MemoryRouter>);
    await screen.findByText(/1 failed/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('renders at most one RenderPracticeOffer across sibling queues when only the primary queue opts in', async () => {
    listQueueMediaJobs.mockImplementation(async ({ kind } = {}) => [runningJob(kind, `job-${kind}`)]);
    render(
      <MemoryRouter initialEntries={['/media/video']}>
        <MediaJobsQueue kind="video" hideWhenEmpty practiceOffer />
        <MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty />
        <MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
  });

  it('hides RenderPracticeOffer for the rest of the day when dismissed', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 23, 10) });
    listQueueMediaJobs.mockResolvedValue([runningJob('image')]);
    const { unmount } = render(
      <MemoryRouter initialEntries={['/media/image']}>
        <MediaJobsQueue kind="image" practiceOffer />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    fireEvent.click(screen.getByRole('button', { name: 'Hide the one-minute drill for today' }));
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(localStorage.getItem('portos.post.renderOfferHidden')).toBe(new Date(2026, 11, 23, 10).toDateString());
    unmount();

    render(
      <MemoryRouter initialEntries={['/media/image']}>
        <MediaJobsQueue kind="image" practiceOffer />
      </MemoryRouter>,
    );
    await screen.findByText(/Example render/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
