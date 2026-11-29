import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  getMusicVideoFestivalVariants: vi.fn(), createMusicVideoFestivalVariant: vi.fn(), updateMusicVideoFestivalVariant: vi.fn(),
  deleteMusicVideoFestivalVariant: vi.fn(), renderMusicVideoFestivalVariant: vi.fn(), publishMusicVideoFestivalVariant: vi.fn(),
  musicVideoRenderEventsUrl: (jobId) => `/api/music-video/render/${jobId}/events`,
}));
vi.mock('../../services/apiMusicVideo.js', () => api);
vi.mock('../../hooks/useSseProgress.js', () => ({ useSseProgress: () => ({ latest: { type: 'progress', progress: 0.25 } }) }));
vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));
import FestivalVariantsPanel from './FestivalVariantsPanel.jsx';

const DESTINATIONS = [{ id: 'youtube-unlisted', label: 'YouTube (Unlisted)' }];
const variant = (overrides = {}) => ({
  id: 'fv-example-1', festival: 'Example Festival', renderState: 'current', download: '/data/videos/v.mp4',
  render: { renderedAt: '2026-11-29T00:00:00.000Z' },
  lines: { titleCardLine: 'Example Festival', creditsRole: 'Official submission', creditsLine: 'Example Festival' },
  publications: { 'youtube-unlisted': { state: 'none' } }, ...overrides,
});
const listing = (variants, blocker = null) => ({ variants, blocker, destinations: DESTINATIONS });
const project = { id: 'mv-example', renderHistoryId: 'master-1', status: 'complete' };

beforeEach(() => { vi.clearAllMocks(); localStorage.clear(); });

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
    await screen.findByText('Rendering 25%');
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

  it('names what blocks rendering and keeps unsaved lines from rendering or publishing', async () => {
    api.getMusicVideoFestivalVariants.mockResolvedValue(listing([variant()], 'Turn on the credits ending: the festival name is added as a credits line'));
    render(<FestivalVariantsPanel project={project} />);
    await screen.findByText(/Turn on the credits ending/);
    expect(screen.getByRole('button', { name: 'Render again' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Credits role'), { target: { value: 'Official Selection' } });
    expect(screen.getByRole('button', { name: 'Publish to YouTube (Unlisted)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save lines' })).toBeEnabled();
  });
});
