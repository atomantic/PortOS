import { getGpuQuietHours, getInstanceFeatures } from './MediaJobsQueue.testFixtures.jsx';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';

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
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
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
    __resetRenderPracticeOfferCache();
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    getGpuQuietHours.mockReset().mockResolvedValue({ reservation: { reserved: false } });
    listMediaHolds.mockReset().mockResolvedValue([]);
    listQueueMediaJobs.mockReset().mockResolvedValue([]);
    getInstanceFeatures.mockReset().mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('shows RenderPracticeOffer by default when a running job exists and opens in a new tab', async () => {
    listQueueMediaJobs.mockResolvedValue([runningJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" /></MemoryRouter>);
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render', returnTo: '/media/image' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
  });

  it('shows RenderPracticeOffer by default when only queued jobs exist', async () => {
    listQueueMediaJobs.mockResolvedValue([queuedJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" /></MemoryRouter>);
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');
  });

  it('omits RenderPracticeOffer when practiceOffer is explicitly disabled', async () => {
    listQueueMediaJobs.mockResolvedValue([runningJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" practiceOffer={false} /></MemoryRouter>);
    await screen.findByText(/Example render/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('hides RenderPracticeOffer when no running or queued jobs exist', async () => {
    listQueueMediaJobs.mockResolvedValue([failedJob('image')]);
    render(<MemoryRouter initialEntries={['/media/image']}><MediaJobsQueue kind="image" /></MemoryRouter>);
    await screen.findByText(/1 failed/);
    await flush();
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });

  it('renders at most one RenderPracticeOffer across sibling queues when secondary queues opt out', async () => {
    listQueueMediaJobs.mockImplementation(async ({ kind } = {}) => [runningJob(kind, `job-${kind}`)]);
    render(
      <MemoryRouter initialEntries={['/media/video']}>
        <MediaJobsQueue kind="video" hideWhenEmpty />
        <MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer={false} />
        <MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer={false} />
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
  });

  it('renders exactly one RenderPracticeOffer across concurrent sibling queues with practiceOffer enabled and promotes the next queue on unmount', async () => {
    listQueueMediaJobs.mockImplementation(async ({ kind } = {}) => [runningJob(kind, `job-${kind}`)]);
    const view = render(
      <MemoryRouter initialEntries={['/media/video']}>
        <div data-testid="q-video"><MediaJobsQueue kind="video" hideWhenEmpty practiceOffer /></div>
        <div data-testid="q-upscale"><MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer /></div>
        <div data-testid="q-erase"><MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer /></div>
      </MemoryRouter>,
    );
    await screen.findByRole('link', { name: 'One-minute drill' });
    await flush();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('q-video').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('q-upscale').querySelector('a')).toBeNull();
    expect(screen.getByTestId('q-erase').querySelector('a')).toBeNull();
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledTimes(1);
    expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render');

    view.rerender(
      <MemoryRouter initialEntries={['/media/video']}>
        <div data-testid="q-video" />
        <div data-testid="q-upscale"><MediaJobsQueue kind="video-upscale" allowClearFailed hideWhenEmpty practiceOffer /></div>
        <div data-testid="q-erase"><MediaJobsQueue kind="video-erase" allowClearFailed hideWhenEmpty practiceOffer /></div>
      </MemoryRouter>,
    );
    await flush();
    expect(screen.getAllByRole('link', { name: 'One-minute drill' })).toHaveLength(1);
    expect(screen.getByTestId('q-upscale').querySelector('a')).not.toBeNull();
    expect(screen.getByTestId('q-erase').querySelector('a')).toBeNull();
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
