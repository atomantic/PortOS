import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MockEventSource, lastEventSource } from '../../test/mockEventSource';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';
import { __resetRenderPracticeOfferCache } from '../meatspace/post/RenderPracticeOffer.jsx';

const { api, postMock } = vi.hoisted(() => ({
  api: {
    getMusicVideoFestivalVariants: vi.fn(), createMusicVideoFestivalVariant: vi.fn(), updateMusicVideoFestivalVariant: vi.fn(),
    deleteMusicVideoFestivalVariant: vi.fn(), renderMusicVideoFestivalVariant: vi.fn(), publishMusicVideoFestivalVariant: vi.fn(),
    musicVideoRenderEventsUrl: (jobId) => `/api/music-video/render/${jobId}/events`,
  },
  postMock: {
    getInstanceFeatures: vi.fn(),
    getPostStats: vi.fn(),
    reportPostFunnelStep: vi.fn(),
  },
}));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('../../services/apiAppShell.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getInstanceFeatures: (...args) => postMock.getInstanceFeatures(...args),
}));
vi.mock('../../services/apiMeatspace.js', () => ({
  getPostStats: (...args) => postMock.getPostStats(...args),
}));
vi.mock('../../services/apiPostFunnel.js', () => ({
  reportPostFunnelStep: (...args) => postMock.reportPostFunnelStep(...args),
}));
import FestivalVariantsPanel from './FestivalVariantsPanel.jsx';

const DESTINATIONS = [{ id: 'youtube-unlisted', label: 'YouTube (Unlisted)' }];
const variant = (overrides = {}) => ({
  id: 'fv-example-1', festival: 'Example Festival', renderState: 'current', download: '/data/videos/v.mp4',
  render: { renderedAt: '2026-11-29T00:00:00.000Z' },
  lines: { titleCardLine: 'Example Festival', creditsRole: 'Official submission', creditsLine: 'Example Festival' },
  publications: { 'youtube-unlisted': { state: 'none' } }, ...overrides,
});
const listing = (variants, blocker = null) => ({ variants, blocker, destinations: DESTINATIONS });
const project = { id: 'mv-example', renderHistoryId: 'master-1', status: 'complete', publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'yes' } } } };

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  __resetRenderPracticeOfferCache();
  postMock.getInstanceFeatures.mockResolvedValue({ features: [] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
  MockEventSource.reset();
  vi.stubGlobal('EventSource', MockEventSource);
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('Festival variants panel', () => {
  it('adds a festival, renders it and publishes it Unlisted, asking before a second upload', async () => {
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([]));
    api.createMusicVideoFestivalVariant.mockResolvedValue(listing([variant({ renderState: 'none', download: null, render: null })]));
    api.renderMusicVideoFestivalVariant.mockResolvedValue({ jobId: 'job-1' });
    render(<FestivalVariantsPanel project={project} />);
    fireEvent.change(await screen.findByLabelText('Festival name'), { target: { value: 'Example Festival' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add festival' }));
    await screen.findByLabelText('Title card line');
    expect(api.createMusicVideoFestivalVariant).toHaveBeenCalledWith('mv-example', { festival: 'Example Festival' }, { silent: true });
    expect(screen.getByRole('button', { name: 'Publish to YouTube (Unlisted)' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'Render variant' }));
    await waitFor(() => expect(lastEventSource()).toBeTruthy());
    act(() => lastEventSource().emit({ type: 'progress', progress: 0.25 }));
    await screen.findByText('25%');
    expect(api.renderMusicVideoFestivalVariant).toHaveBeenCalledWith('mv-example', 'fv-example-1', { silent: true });
  });

  it('publishes a current render and needs a confirmation to publish it again', async () => {
    const done = variant({ publications: { 'youtube-unlisted': { state: 'current', url: 'https://youtu.be/example01' } } });
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([variant()]));
    api.publishMusicVideoFestivalVariant.mockResolvedValue(listing([done]));
    render(<FestivalVariantsPanel project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Publish to YouTube (Unlisted)' }));
    await screen.findByRole('link', { name: /youtu\.be\/example01/ });
    expect(api.publishMusicVideoFestivalVariant).toHaveBeenLastCalledWith('mv-example', 'fv-example-1', 'youtube-unlisted', {}, { silent: true });
    fireEvent.click(screen.getByRole('button', { name: 'Publish again' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm publish again to YouTube (Unlisted)' }));
    await waitFor(() => expect(api.publishMusicVideoFestivalVariant).toHaveBeenLastCalledWith('mv-example', 'fv-example-1', 'youtube-unlisted', { again: true }, { silent: true }));
  });

  it('refreshes a failed upload reservation and requires deliberate confirmation before another upload', async () => {
    const pending = variant({ publications: { 'youtube-unlisted': { state: 'none', pending: { historyId: 'variant-render', startedAt: '2026-11-29T00:00:00.000Z' } } } });
    api.getMusicVideoFestivalVariants.mockResolvedValueOnce(listing([variant()])).mockResolvedValueOnce(listing([pending]));
    api.publishMusicVideoFestivalVariant.mockRejectedValueOnce(new Error('YouTube disclosure needs your review'));
    render(<FestivalVariantsPanel project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Publish to YouTube (Unlisted)' }));
    const another = await screen.findByRole('button', { name: 'Upload another draft' });
    expect(screen.getByText(/A Studio draft may already exist/)).toBeInTheDocument();
    fireEvent.click(another);
    expect(api.publishMusicVideoFestivalVariant).toHaveBeenCalledTimes(1);
    api.publishMusicVideoFestivalVariant.mockResolvedValueOnce(listing([variant()]));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm another upload' }));
    await waitFor(() => expect(api.publishMusicVideoFestivalVariant).toHaveBeenLastCalledWith('mv-example', 'fv-example-1', 'youtube-unlisted', { uploadAgain: true }, { silent: true }));
  });

  it('does not automatically publish Unlisted while Studio disclosure is undecided', async () => {
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([variant()]));
    render(<FestivalVariantsPanel project={{ ...project, publishKit: { postOptions: { youtube: { youtubeAiDisclosure: 'studio' } } } }} />);
    const publish = await screen.findByRole('button', { name: 'Publish to YouTube (Unlisted)' });
    expect(publish).toBeDisabled();
    expect(screen.getByText(/Choose the release’s truthful YouTube AI disclosure/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Download file' })).toBeInTheDocument();
    expect(api.publishMusicVideoFestivalVariant).not.toHaveBeenCalled();
  });

  it('names what blocks rendering and keeps unsaved lines from rendering or publishing', async () => {
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([variant()], 'Turn on the credits ending: the festival name is added as a credits line'));
    render(<FestivalVariantsPanel project={project} />);
    await screen.findByText(/Turn on the credits ending/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Render again' })).toBeDisabled());
    fireEvent.change(screen.getByLabelText('Credits role'), { target: { value: 'Official Selection' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Publish to YouTube (Unlisted)' })).toBeDisabled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save lines' })).toBeEnabled());
  });

  it('keeps unsaved lines when a refresh changes the saved ones, then shows what the server saved', async () => {
    const saved = (creditsRole) => listing([variant({ lines: { ...variant().lines, creditsRole } })]);
    api.getMusicVideoFestivalVariants.mockResolvedValue(saved('Official submission'));
    const { rerender } = render(<FestivalVariantsPanel project={project} />);
    const refresh = async (creditsRole, renderHistoryId) => {
      api.getMusicVideoFestivalVariants.mockResolvedValue(saved(creditsRole));
      await act(async () => { rerender(<FestivalVariantsPanel project={{ ...project, renderHistoryId }} />); });
    };
    const role = await screen.findByLabelText('Credits role');
    await refresh('Finalist', 'master-2');
    expect(role).toHaveValue('Finalist');
    fireEvent.change(role, { target: { value: '' } });
    await refresh('Winner', 'master-3');
    expect(role).toHaveValue('');
    // The server fills a blank line, here with the value it already had.
    api.updateMusicVideoFestivalVariant.mockResolvedValue(saved('Winner'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save lines' })); });
    expect(api.updateMusicVideoFestivalVariant).toHaveBeenCalledWith('mv-example', 'fv-example-1', expect.objectContaining({ creditsRole: '' }), { silent: true });
    expect(role).toHaveValue('Winner');
    expect(screen.getByRole('button', { name: 'Save lines' })).toBeDisabled();
  });

  const startRender = async () => {
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([variant()]));
    render(<FestivalVariantsPanel project={project} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Render again' }));
    await waitFor(() => expect(lastEventSource()).toBeTruthy());
  };

  it('does not replay the previous render\'s terminal status when rendering again', async () => {
    api.renderMusicVideoFestivalVariant.mockResolvedValueOnce({ jobId: 'job-1' }).mockResolvedValueOnce({ jobId: 'job-2' });
    await startRender();
    act(() => lastEventSource().emit({ type: 'complete' }));
    await screen.findByText('Render finished');
    fireEvent.click(screen.getByRole('button', { name: 'Render again' }));
    await waitFor(() => expect(lastEventSource().url).toContain('job-2'));
    expect(screen.queryByText('Render finished')).toBeNull();
    expect(screen.getByRole('button', { name: 'Render again' })).toBeDisabled();
  });

  it('settles a canceled or dropped render and re-enables Render again', async () => {
    api.renderMusicVideoFestivalVariant.mockResolvedValue({ jobId: 'job-1' });
    await startRender();
    act(() => lastEventSource().emit({ type: 'canceled' }));
    await screen.findByText('Render canceled');
    expect(screen.getByRole('button', { name: 'Render again' })).toBeEnabled();
  });

  it('reports a render stream that closes without a terminal frame', async () => {
    api.renderMusicVideoFestivalVariant.mockResolvedValue({ jobId: 'job-1' });
    await startRender();
    expect(screen.getByRole('button', { name: 'Render again' })).toBeDisabled();
    act(() => lastEventSource().fail());
    await screen.findByText('Render progress stream closed unexpectedly');
    expect(screen.getByRole('button', { name: 'Render again' })).toBeEnabled();
  });

  it('shows RenderPracticeOffer while a festival variant is rendering and hides it once complete', async () => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback) { this.callback = callback; }
      observe() { this.callback([{ isIntersecting: true }]); }
      disconnect() {}
    });
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    api.renderMusicVideoFestivalVariant.mockResolvedValue({ jobId: 'job-offer' });
    await startRender();
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    expect(link).toHaveAttribute('href', '/post/launcher?start=one&from=render');
    await waitFor(() => expect(postMock.reportPostFunnelStep).toHaveBeenCalledWith('shown', 'render'));

    act(() => lastEventSource().emit({ type: 'complete' }));
    await screen.findByText('Render finished');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
  });
});
