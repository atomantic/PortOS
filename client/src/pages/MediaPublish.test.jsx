import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from '../lib/router/index.js';
import MediaPublish from './MediaPublish.jsx';
import { getSettings } from '../services/apiSystem.js';
import { formatDateTime } from '../lib/formatters.js';

vi.mock('../services/apiSystem.js', async original => ({ ...await original(), getSettings: vi.fn(async () => ({})) }));

const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({ default: {
  connected: true,
  on: (event, handler) => {
    const handlers = socketHandlers.get(event) || new Set();
    handlers.add(handler);
    socketHandlers.set(event, handlers);
  },
  off: (event, handler) => socketHandlers.get(event)?.delete(handler),
  emit: vi.fn(),
} }));

const api = vi.hoisted(() => ({
  listTrackSummaries: vi.fn(), carryEarlierMediaRelease: vi.fn(), getMediaRelease: vi.fn(), listMediaReleases: vi.fn(), setMediaReleaseTrack: vi.fn(), setMediaReleaseArchived: vi.fn(), setMediaReleaseName: vi.fn(), selectFilmRelease: vi.fn(), updateFilmReleaseRender: vi.fn(),
  previewMusicVideoPublishPost: vi.fn(async () => ({ ready: true, parts: [] })),
  getMusicVideoPublishDrafts: vi.fn(async () => ({ drafts: [] })),
  getMusicVideoPublishPlatforms: vi.fn(async () => ({
    platforms: { youtube: { enabled: true }, suno: { enabled: true }, facebook: { enabled: true }, x: { enabled: false } },
  })),
  updateMusicVideoPublishCopy: vi.fn(), updateMusicVideoPublishPlatforms: vi.fn(),
}));
vi.mock('../services/apiImageVideo.js', async original => ({ ...await original(), ...api }));
vi.mock('../services/apiMusicVideo.js', async original => ({ ...await original(), ...api }));
vi.mock('../services/apiMusicVideoPublishing.js', async original => ({
  ...await original(),
  getPostReminders: vi.fn(async () => ({ actions: [] })),
}));
vi.mock('../services/apiTracks.js', async original => ({
  ...await original(), listTrackSummaries: api.listTrackSummaries,
}));
vi.mock('../services/apiDefaultModel.js', async original => ({ ...await original(), getActiveProvider: async () => null }));
vi.mock('../components/musicVideo/FlyerPanel.jsx', () => ({ default: () => null }));
vi.mock('../components/musicVideo/publish/PublishAssetsCard.jsx', () => ({
  default: ({ publishKit }) => <span>Vertical length {publishKit.verticalSpan}</span>,
}));
vi.mock('../components/musicVideo/publish/PublishCrossLinksPanel.jsx', () => ({ default: () => null }));

const trackRows = [{ id: 'song', title: 'Example track', audioFilename: 'song.wav', createdAt: '2025-01-01T12:00:00Z', updatedAt: '2026-01-02T12:00:00Z', activeTake: { audioFilename: 'song.wav', title: 'Chosen version', createdAt: '2026-01-02T12:00:00Z', source: 'suno', sunoSongId: '00000000-0000-4000-8000-000000000001' } }, { id: 'second', title: 'Alternate track', audioFilename: 'alternate mix.mp3' }, { id: 'silent', title: 'No audio' }];

const project = {
  id: 'mp-final', name: 'Episode one', renderHistoryId: 'final', source: { timelineId: 'cut', kind: 'film', workId: 'work', filename: 'finished edit.mp4' },
  audioAnalysis: { durationSec: 90 }, publishKit: { skippedTargets: ['suno'] },
};
function open(path) {
  const router = createMemoryRouter([
    { path: '/media/publish', element: <MediaPublish /> },
    { path: '/media/publish/:releaseId', element: <MediaPublish /> },
  ], { initialEntries: [path] });
  render(<RouterProvider router={router} />);
}

describe('Media Publish', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    api.listTrackSummaries.mockReset().mockResolvedValue(trackRows);
    api.getMediaRelease.mockResolvedValue(project);
    api.listMediaReleases.mockResolvedValue({ items: [{ ...project, started: true }], limit: 25, total: 1 });
    api.updateMusicVideoPublishCopy.mockImplementation(async (id, patch) => ({ project: { ...project, id, publishKit: patch } }));
  });

  it('shows latest available render and blocks new publishing until deliberate source adoption', async () => {
    const evidence = { timelineId: 'cut', filename: 'new-film.mp4', renderedAt: '2026-01-02', timelineCutHash: 'a'.repeat(64), width: 1920, height: 1080 };
    const old = { ...project, filmVersion: { state: 'earlier', canPublish: false, canonicalId: project.id, latestReleaseId: 'mp-latest', latestFilename: 'new-film.mp4',
      currentRenders: [{ releaseId: 'mp-latest', renderHistoryId: 'latest', ...evidence }] } };
    const current = { ...project, renderHistoryId: 'latest', source: { ...project.source, filename: 'new-film.mp4' },
      filmVersion: { state: 'current', canPublish: true, canonicalId: project.id }, versionHistory: [{ ...project, publishKit: { posts: { youtube: { url: 'https://example.org/old' } } } }] };
    api.getMediaRelease.mockResolvedValue(old);
    api.updateFilmReleaseRender.mockImplementation(async () => { api.getMediaRelease.mockResolvedValue(current); return { id: project.id }; });
    open('/media/publish/mp-final');
    expect(await screen.findByText('Latest Film render is ready')).toBeVisible();
    expect(screen.getByLabelText('Current Film candidate')).toHaveAttribute('src', '/data/videos/new-film.mp4');
    expect(screen.queryByLabelText('Include YouTube')).toBeNull();
    expect(api.updateFilmReleaseRender).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use latest render' }));
    await screen.findByText('Current Film version');
    expect(api.updateFilmReleaseRender).toHaveBeenCalledExactlyOnceWith(project.id, { expectedRenderHistoryId: 'final', latestReleaseId: 'mp-latest', expected: evidence });
    expect(screen.getByLabelText('Release master')).toHaveAttribute('src', '/data/videos/new-film.mp4');
    expect(await screen.findByLabelText('Include YouTube')).toBeVisible();
    fireEvent.click(screen.getByText('Earlier releases and receipts'));
    expect(screen.getByRole('link', { name: 'Posted link' })).toHaveAttribute('href', 'https://example.org/old');
  });

  it('uses the configured local timezone for release list and detail without changing the source instant', async () => {
    const renderedAt = '2026-07-01T06:30:00Z';
    const timed = { ...project, source: { ...project.source, renderedAt } };
    const utc = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
    const local = utc.format(new Date('2026-06-30T23:30:00Z'));
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    api.getMediaRelease.mockResolvedValue(timed);
    api.listMediaReleases.mockResolvedValue({ items: [{ ...timed, started: true }], limit: 25, total: 1 });
    try {
      open('/media/publish');
      await screen.findByText(`Film · ${local}`);
      fireEvent.click(screen.getByRole('link', { name: /Episode one/ }));
      await screen.findByText((text) => text.endsWith(`Rendered ${local}`));
      expect(timed.source.renderedAt).toBe(renderedAt);
    } finally {
      getSettings.mockResolvedValue({});
    }
  });

  it('uses browser-local presentation when the settings read fails', async () => {
    const renderedAt = '2026-07-01T06:30:00Z';
    getSettings.mockRejectedValueOnce(new Error('Offline'));
    api.listMediaReleases.mockResolvedValue({ items: [{ ...project, started: true, source: { ...project.source, renderedAt } }], limit: 25, total: 1 });
    open('/media/publish');
    expect(await screen.findByText(`Film · ${formatDateTime(renderedAt)}`)).toBeVisible();
  });

  it('uses the same local timezone for the latest candidate and historical release receipts', async () => {
    const old = { ...project, source: { ...project.source, renderedAt: '2026-07-01T06:30:00Z' } };
    const historical = { ...old, name: 'Prior release', renderHistoryId: 'prior', source: { ...old.source, renderedAt: '2026-01-01T07:30:00Z' } };
    const timed = { ...old, filmVersion: { state: 'earlier', canPublish: false, canonicalId: old.id, latestReleaseId: 'mp-current', latestFilename: 'current.mp4', latestRenderedAt: '2026-03-08T10:00:00Z', currentRenders: [{ releaseId: 'mp-current', filename: 'current.mp4', renderedAt: '2026-03-08T10:00:00Z', width: 960, height: 720 }], historical: [] },
      versionHistory: [historical] };
    const utc = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
    const local = value => utc.format(new Date(value));
    getSettings.mockResolvedValue({ timezone: 'America/Los_Angeles' });
    api.getMediaRelease.mockResolvedValue(timed);
    try {
      open('/media/publish/mp-final');
      await screen.findByText(text => text.startsWith('Latest export: current.mp4') && text.endsWith(local('2026-03-08T03:00:00Z')));
      fireEvent.click(screen.getByText('Earlier releases and receipts'));
      expect(await screen.findByText(`Prior release · ${local('2025-12-31T23:30:00Z')}`)).toBeVisible();
    } finally {
      getSettings.mockResolvedValue({});
    }
  });

  it('redirects a direct latest render link to the stable canonical release', async () => {
    const evidence = { releaseId: 'mp-current', renderHistoryId: 'current', timelineId: 'cut', filename: 'latest.mp4', renderedAt: '2026-01-02', timelineCutHash: 'a'.repeat(64), width: 960, height: 720 };
    const alias = { ...project, id: 'mp-current', renderHistoryId: 'current', filmVersion: { state: 'current', canPublish: false, canonicalId: project.id, currentRenders: [evidence] } };
    const canonical = { ...project, filmVersion: { state: 'earlier', canPublish: false, canonicalId: project.id, latestReleaseId: 'mp-current', currentRenders: [evidence] } };
    api.getMediaRelease.mockImplementation(async id => id === 'mp-current' ? alias : canonical);
    open('/media/publish/mp-current');
    expect(await screen.findByText('Latest Film render is ready')).toBeVisible();
    expect(api.getMediaRelease).toHaveBeenCalledWith('mp-final', expect.anything());
    expect(screen.queryByText(/Earlier Film release/)).toBeNull();
    expect(screen.getByLabelText('Current Film candidate')).toHaveAttribute('src', '/data/videos/latest.mp4');
    expect(screen.queryByRole('link', { name: 'Open timeline' })).toBeNull();
    expect(api.updateFilmReleaseRender).not.toHaveBeenCalled();
  });

  it('lists the latest render preview on the one canonical release without changing its source', async () => {
    const listed = { ...project, started: true, thumbnail: 'old.png', filmVersion: { state: 'earlier', canonicalId: project.id, canPublish: false },
      latestPreview: { thumbnail: 'latest.png', renderedAt: '2026-01-02', renderMedia: { width: 960, height: 720 } } };
    api.listMediaReleases.mockResolvedValue({ items: [listed], limit: 25, total: 1 });
    open('/media/publish');
    expect(await screen.findByText('Latest Film render is ready. Open this release to use it.')).toBeVisible();
    expect(screen.getByRole('link', { name: /Episode one/ })).toHaveAttribute('href', '/media/publish/mp-final');
    expect(screen.getByAltText('')).toHaveAttribute('src', '/data/video-thumbnails/latest.png');
    expect(screen.getByText('960 × 720')).toBeVisible();
    expect(screen.queryByText('Render the current Film before publishing.')).toBeNull();
    expect(listed.source.filename).toBe('finished edit.mp4');
  });

  it('requires a new explicit selection when the selected Film render disappears', async () => {
    const wide = { releaseId: 'mp-wide', renderHistoryId: 'wide', timelineId: 'cut', filename: 'wide.mp4', renderedAt: '2026-01-02', timelineCutHash: 'a'.repeat(64), width: 1920, height: 1080 };
    const tall = { ...wide, releaseId: 'mp-tall', renderHistoryId: 'tall', filename: 'tall.mp4', width: 1080, height: 1920 };
    const filmVersion = { state: 'earlier', canPublish: false, canonicalId: project.id, latestReleaseId: 'mp-wide', currentRenders: [wide, tall] };
    api.getMediaRelease.mockResolvedValue({ ...project, filmVersion });
    api.updateFilmReleaseRender.mockResolvedValue({ id: project.id });
    open('/media/publish/mp-final');
    const select = await screen.findByLabelText('Current full-film render');
    fireEvent.change(select, { target: { value: tall.releaseId } });
    expect(screen.getByLabelText('Current Film candidate')).toHaveAttribute('src', '/data/videos/tall.mp4');
    api.getMediaRelease.mockResolvedValue({ ...project, filmVersion: { ...filmVersion, currentRenders: [wide] } });
    await act(async () => { for (const handler of socketHandlers.get('media:history:changed') || []) handler({}); });
    expect(await screen.findByText(/Your selected render is no longer available/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Use latest render' })).toBeDisabled();
    expect(screen.queryByLabelText('Current Film candidate')).toBeNull();
    expect(api.updateFilmReleaseRender).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Current full-film render'), { target: { value: wide.releaseId } });
    expect(screen.getByLabelText('Current Film candidate')).toHaveAttribute('src', '/data/videos/wide.mp4');
    expect(screen.getByRole('button', { name: 'Use latest render' })).toBeEnabled();
  });

  it('does not present an earlier thumbnail as the latest Film render when the exact preview is unavailable', async () => {
    const current = { releaseId: 'mp-current', filename: 'current.mp4', renderedAt: '2026-01-02', width: 960, height: 720 };
    api.listMediaReleases.mockResolvedValue({ items: [{ ...project, started: true, thumbnail: 'earlier.png',
      filmVersion: { state: 'earlier', canonicalId: project.id, latestReleaseId: current.releaseId, currentRenders: [current] } }], limit: 25, total: 1 });
    open('/media/publish');
    expect(await screen.findByText('Latest Film render is ready. Open this release to use it.')).toBeVisible();
    expect(screen.getByText('No preview')).toBeVisible();
    expect(screen.queryByAltText('')).toBeNull();
    expect(screen.getByText('960 × 720')).toBeVisible();
  });

  it('keeps a legacy release read-only when opened through explicit history navigation', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, id: 'mp-prior', filmVersion: { state: 'earlier', canPublish: false, canonicalId: project.id },
      publishKit: { posts: { youtube: { url: 'https://example.org/earlier' } } } });
    open('/media/publish/mp-prior?history=1');
    expect(await screen.findByText(/Earlier Film release/)).toBeVisible();
    expect(api.getMediaRelease).not.toHaveBeenCalledWith('mp-final', expect.anything());
    expect(screen.queryByLabelText('Include YouTube')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use latest render' })).toBeNull();
  });

  it('leaves standalone Timeline source navigation intact', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, source: { ...project.source, kind: 'timeline', workId: null } });
    open('/media/publish/mp-final');
    expect(await screen.findByRole('link', { name: 'Open timeline' })).toHaveAttribute('href', '/media/timeline/cut');
  });

  it('opens the exact master from the index, shows the originating editors and scopes choices to this release', async () => {
    open('/media/publish');
    fireEvent.click(await screen.findByRole('link', { name: /Episode one/ }));
    expect(await screen.findByLabelText('Release master')).toHaveAttribute('src', '/data/videos/finished%20edit.mp4');
    expect(screen.getByRole('link', { name: 'Open film' })).toHaveAttribute('href', '/film/work');
    expect(screen.queryByRole('link', { name: 'Open timeline' })).toBeNull();
    expect(screen.getByText('Vertical length full')).toBeVisible();
    expect(screen.queryByRole('button', { name: /Export editable cut/ })).toBeNull();
    expect(await screen.findByRole('checkbox', { name: 'Include YouTube' })).toBeChecked();
    expect(screen.queryByLabelText('Include X thread')).toBeNull();
    expect(screen.getByLabelText('Include Suno')).not.toBeChecked();
    expect(screen.getByLabelText('Facebook account')).toBeVisible();
    expect(screen.getByLabelText(/Copy Post text .* for Facebook/)).toBeDisabled();
    fireEvent.click(screen.getByLabelText('Include Facebook'));
    await waitFor(() => expect(screen.getByLabelText('Include Facebook')).not.toBeChecked());
    expect(screen.queryByLabelText('Facebook account')).toBeNull();
    expect(screen.queryByLabelText(/Copy Post text .* for Facebook/)).toBeNull();
    expect(api.updateMusicVideoPublishCopy).toHaveBeenCalledWith('mp-final', { skippedTargets: ['suno', 'facebook'] });
    expect(api.updateMusicVideoPublishPlatforms).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Include Suno'));
    expect(await screen.findByRole('option', { name: /Example track/ })).toBeInTheDocument();
    expect(api.getMusicVideoPublishDrafts).toHaveBeenCalled();
  });

  it('fills X main post from notes and shows the publish title on an unedited destination on the real release page', async () => {
    const notes = 'This is the director’s own account of making the film. '.repeat(12).trim();
    let current = { ...project, publishKit: { ...project.publishKit, notes, copy: { x: { story: 'Existing reply' } } } };
    api.getMediaRelease.mockImplementation(async () => current);
    api.getMusicVideoPublishPlatforms.mockResolvedValueOnce({ platforms: { youtube: { enabled: true }, x: { enabled: true }, stackerNews: { enabled: true } } });
    api.updateMusicVideoPublishCopy.mockImplementation(async (_id, patch) => {
      const copy = { ...current.publishKit.copy };
      for (const [target, fields] of Object.entries(patch)) copy[target] = { ...copy[target], ...fields };
      current = { ...current, publishKit: { ...current.publishKit, copy } };
      return { project: current };
    });
    open('/media/publish/mp-final');
    fireEvent.change(await screen.findByLabelText('Jump to destination'), { target: { value: 'stackerNews' } });
    expect(within(screen.getByRole('group', { name: 'Stacker News' })).getByLabelText('Title')).toHaveValue(project.name);
    fireEvent.click(screen.getByRole('button', { name: /Release copy/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Use my notes as the posts' }));
    await waitFor(() => expect(api.updateMusicVideoPublishCopy).toHaveBeenCalledWith(project.id, { youtube: { description: notes }, x: { hook: notes }, stackerNews: { body: notes } }));
    fireEvent.change(screen.getByLabelText('Jump to destination'), { target: { value: 'x' } });
    expect(screen.getByLabelText('Hook post (no links)')).toHaveValue(notes);
    expect(screen.getByText(/Longer-post support may be required/)).toBeVisible();
    expect(screen.getByLabelText('Story reply')).toHaveValue('Existing reply');
    expect(current.publishKit.copy.stackerNews.title).toBeUndefined();
  });

  it('renames the release title in place and keeps the source and edited destination copy unchanged', async () => {
    let current = { ...project, publishKit: { ...project.publishKit, copy: { youtube: { title: 'Existing YouTube title' } } } };
    api.getMediaRelease.mockImplementation(async () => current);
    api.listMediaReleases.mockImplementation(async () => ({ items: [{ ...current, started: true }], limit: 25, total: 1 }));
    api.setMediaReleaseName.mockImplementation(async (id, name) => { current = { ...current, name }; return { id, name }; });
    open('/media/publish/mp-final');
    await screen.findByRole('heading', { name: 'Episode one' });
    fireEvent.change(await screen.findByLabelText('Jump to destination'), { target: { value: 'youtube' } });
    expect(screen.getByDisplayValue('Existing YouTube title')).toBeVisible();
    fireEvent.click(screen.getByLabelText('Use a shared title and copy'));
    expect(screen.getByLabelText('Shared title')).toHaveValue('Episode one');
    fireEvent.click(screen.getByRole('button', { name: 'Rename release' }));
    fireEvent.change(screen.getByLabelText('Publish title'), { target: { value: '   ' } });
    expect(screen.getByRole('button', { name: 'Save title' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Publish title'), { target: { value: 'Canceled name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(api.setMediaReleaseName).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Rename release' })).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Rename release' }));
    fireEvent.change(screen.getByLabelText('Publish title'), { target: { value: '  Actual film title  ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save title' }));
    expect(await screen.findByRole('heading', { name: 'Actual film title' })).toBeVisible();
    expect(api.setMediaReleaseName).toHaveBeenCalledExactlyOnceWith(project.id, 'Actual film title', { source: { timelineId: 'cut', filename: project.source.filename } });
    expect(screen.getByLabelText('Release master')).toHaveAttribute('src', '/data/videos/finished%20edit.mp4');
    expect(screen.getByLabelText('Shared title')).toHaveValue('Actual film title');
    expect(screen.getByDisplayValue('Existing YouTube title')).toBeVisible();
    expect(api.updateMusicVideoPublishCopy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('link', { name: 'All releases' }));
    fireEvent.click(await screen.findByRole('link', { name: /Actual film title/ }));
    expect(await screen.findByRole('heading', { name: 'Actual film title' })).toBeVisible();
  });

  it('previews the saved selected soundtrack audio rather than the video mix, and switches or clears it', async () => {
    const initial = { ...project, trackId: 'song', publishKit: { skippedTargets: [], links: { song: 'https://suno.com/song/00000000-0000-4000-8000-000000000002' } } };
    api.getMediaRelease.mockResolvedValue(initial);
    api.setMediaReleaseTrack.mockImplementation(async (_id, trackId) => ({ ...initial, trackId }));
    open('/media/publish/mp-final');
    const preview = await screen.findByLabelText('Preview soundtrack: Example track');
    expect(preview).toHaveAttribute('src', '/data/music/song.wav');
    expect(preview).toHaveAttribute('controls');
    expect(preview).not.toHaveAttribute('autoplay');
    expect(screen.getByRole('option', { name: /Example track.*Updated.*2026/ })).toBeVisible();
    expect(screen.getByText(/Active take · Chosen version · Added/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open active Suno take' })).toHaveAttribute('href', 'https://suno.com/song/00000000-0000-4000-8000-000000000001');
    expect(screen.getByText(/saved Song URL points to a different Suno take/)).toBeVisible();
    expect(api.updateMusicVideoPublishCopy).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Soundtrack for music services'), { target: { value: 'second' } });
    const alternate = await screen.findByLabelText('Preview soundtrack: Alternate track');
    expect(alternate).toHaveAttribute('src', '/data/music/alternate%20mix.mp3');
    expect(screen.queryByLabelText('Preview soundtrack: Example track')).toBeNull();
    expect(screen.queryByText(/saved Song URL points to a different Suno take/)).toBeNull();
    fireEvent.error(alternate);
    expect(screen.getByText(/audio could not be played/)).toBeVisible();
    fireEvent.change(screen.getByLabelText('Soundtrack for music services'), { target: { value: '' } });
    await waitFor(() => expect(screen.queryByLabelText(/Preview soundtrack/)).toBeNull());
    expect(screen.getByLabelText('Release master')).toHaveAttribute('src', '/data/videos/finished%20edit.mp4');
  });

  it.each(['track:changed', 'connect'])('refreshes the selected soundtrack on %s without displaying stale audio while loading', async event => {
    api.getMediaRelease.mockResolvedValue({ ...project, trackId: 'song', publishKit: { skippedTargets: [], links: { song: 'https://suno.com/song/00000000-0000-4000-8000-000000000002' } } });
    open('/media/publish/mp-final');
    expect(await screen.findByLabelText('Preview soundtrack: Example track')).toHaveAttribute('src', '/data/music/song.wav');
    expect(screen.getByText(/saved Song URL points to a different Suno take/)).toBeVisible();
    let finish;
    api.listTrackSummaries.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await act(async () => { for (const handler of socketHandlers.get(event) || []) handler({ id: 'song' }); });
    expect(screen.queryByLabelText('Preview soundtrack: Example track')).toBeNull();
    expect(screen.getByText('Checking selected soundtrack…')).toBeVisible();
    const updated = { ...trackRows[0], audioFilename: 'newer.wav', updatedAt: '2027-01-02T12:00:00Z', activeTake: { ...trackRows[0].activeTake, audioFilename: 'newer.wav', title: 'New version', sunoSongId: '00000000-0000-4000-8000-000000000002' } };
    await act(async () => finish([updated, ...trackRows.slice(1)]));
    expect(await screen.findByLabelText('Preview soundtrack: Example track')).toHaveAttribute('src', '/data/music/newer.wav');
    expect(screen.getByRole('option', { name: /Example track.*Updated.*2027/ })).toBeVisible();
    expect(screen.getByText(/Active take · New version · Added/)).toBeVisible();
    expect(screen.queryByText(/saved Song URL points to a different Suno take/)).toBeNull();
    expect(api.updateMusicVideoPublishCopy).not.toHaveBeenCalled();
  });

  it('does not preview any unrelated audio when the selected track is no longer in the library', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, trackId: 'deleted', publishKit: { skippedTargets: [] } });
    open('/media/publish/mp-final');
    expect(await screen.findByText('The selected track has no available audio to preview.')).toBeVisible();
    expect(screen.queryByLabelText(/Preview soundtrack/)).toBeNull();
  });

  it('shows current progress and retained posted links, and archives/restores without deleting', async () => {
    const row = { ...project, started: true, progress: { status: 'in-progress', included: ['youtube', 'facebook'], done: 1,
      posted: [{ target: 'youtube', url: 'https://example.org/video' }, { target: 'reddit', url: null }] } };
    let archived = false;
    api.listMediaReleases.mockImplementation(async (_offset, options) => ({ items: archived === (options.view === 'archived') ? [row] : [], limit: 25, total: archived === (options.view === 'archived') ? 1 : 0 }));
    api.setMediaReleaseArchived.mockImplementation(async (_id, next) => { archived = next; return { id: row.id, archivedAt: next ? '2026-01-01' : null }; });
    open('/media/publish');
    expect(await screen.findByText('In progress')).toBeVisible();
    expect(screen.getByText('1 of 2 included posted')).toBeVisible();
    expect(screen.getByRole('link', { name: /YouTube · Posted/ })).toHaveAttribute('href', 'https://example.org/video');
    expect(screen.getByText(/Reddit/)).toBeVisible();
    expect(screen.getByText(/excluded/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Archive Episode one' }));
    await waitFor(() => expect(screen.queryByRole('link', { name: /Episode one/ })).toBeNull());
    expect(api.setMediaReleaseArchived).toHaveBeenCalledWith(row.id, true, { source: { timelineId: row.source.timelineId, filename: row.source.filename } });
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    expect(await screen.findByRole('button', { name: 'Restore Episode one' })).toBeVisible();
    expect(screen.getByRole('link', { name: /YouTube · Posted/ })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Restore Episode one' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Restore Episode one' })).toBeNull());
    fireEvent.click(screen.getByRole('button', { name: 'Active' }));
    expect(await screen.findByRole('button', { name: 'Archive Episode one' })).toBeVisible();
  });

  it('switches views and resets pagination, including when realtime completion shrinks the last page', async () => {
    const activeRows = Array.from({ length: 26 }, (_, i) => ({ ...project, id: `mp-${i}`, name: `Active film ${i}`, started: true }));
    const completed = { ...project, id: 'mp-completed', name: 'Completed film', started: true, progress: { status: 'complete', done: 1, included: ['youtube'], posted: [{ target: 'youtube', url: 'https://example.org/video' }] } };
    let active = activeRows;
    let archived = [];
    let done = [completed];
    api.listMediaReleases.mockImplementation(async (offset, { view }) => {
      const rows = view === 'active' ? active : view === 'completed' ? done : archived;
      return { items: rows.slice(offset, offset + 25), total: rows.length, limit: 25 };
    });
    api.setMediaReleaseArchived.mockImplementation(async (_id, next) => {
      [done, archived] = next ? [[], [completed]] : [[completed], []];
      return { id: completed.id };
    });
    open('/media/publish');
    await screen.findByRole('link', { name: 'Active film 0 Resume' });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByRole('link', { name: 'Active film 25 Resume' });
    active = activeRows.slice(0, 25);
    await act(async () => { for (const handler of socketHandlers.get('media-publish:changed') || []) handler({ id: 'platforms' }); });
    await screen.findByRole('link', { name: 'Active film 0 Resume' });
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    expect(await screen.findByRole('link', { name: 'Completed film Resume' })).toBeVisible();
    expect(screen.getByText('Complete')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Archive Completed film' }));
    await screen.findByText(/No completed releases/);
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Completed film' }));
    await screen.findByText('No archived releases.');
    fireEvent.click(screen.getByRole('button', { name: 'Completed' }));
    expect(await screen.findByRole('link', { name: 'Completed film Resume' })).toBeVisible();
    expect(api.listMediaReleases).toHaveBeenLastCalledWith(0, expect.objectContaining({ view: 'completed' }));
  });

  it('archives the unprepared card by its exact source and restores it to Unprepared', async () => {
    const row = { ...project, started: false };
    let archived = false;
    api.listMediaReleases.mockImplementation(async (_offset, { view }) => {
      const matches = view === (archived ? 'archived' : 'unprepared');
      return { items: matches ? [row] : [], total: matches ? 1 : 0, limit: 25 };
    });
    api.setMediaReleaseArchived.mockImplementation(async (_id, next) => { archived = next; return { id: row.id }; });
    open('/media/publish');
    await screen.findByText(/No active releases/);
    fireEvent.click(screen.getByRole('button', { name: 'Unprepared' }));
    expect(await screen.findByRole('link', { name: 'Episode one Prepare' })).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Archive Episode one' }));
    await screen.findByText(/No unprepared renders/);
    expect(api.setMediaReleaseArchived).toHaveBeenCalledWith(row.id, true, { source: { timelineId: 'cut', filename: 'finished edit.mp4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Archived' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore Episode one' }));
    await screen.findByText('No archived releases.');
    fireEvent.click(screen.getByRole('button', { name: 'Unprepared' }));
    expect(await screen.findByRole('link', { name: 'Episode one Prepare' })).toBeVisible();
  });

  it('renders only a local thumbnail, falls back on a missing image, and searches before pagination', async () => {
    api.listMediaReleases.mockImplementation(async (_offset, { search }) => ({
      items: search ? [] : [{ ...project, started: true, thumbnail: 'finished edit.jpg' }],
      limit: 25, total: search ? 0 : 1,
    }));
    open('/media/publish');
    await screen.findByRole('link', { name: /Episode one/ });
    const image = document.querySelector('img');
    expect(image).toHaveAttribute('src', '/data/video-thumbnails/finished%20edit.jpg');
    expect(document.querySelector('video')).toBeNull();
    fireEvent.error(image);
    expect(screen.getByText('No preview')).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search releases' }), { target: { value: 'Other edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('No releases match your search.')).toBeVisible();
    expect(api.listMediaReleases).toHaveBeenLastCalledWith(0, expect.objectContaining({ search: 'Other edit', view: 'active' }));
  });

  it.each([
    [1080, 1080, '1:1 · 1080 × 1080'], [960, 720, '4:3 · 960 × 720'],
    [1280, 720, '16:9 · 1280 × 720'], [1080, 1920, '9:16 · 1080 × 1920'],
    [1000, 800, '5:4 · 1000 × 800'],
    [1090, 1080, '109:108 · 1090 × 1080'], [1080, 1090, '108:109 · 1080 × 1090'],
    [2048, 858, '1024:429 · 2048 × 858'],
  ])('shows the exact release frame for %s × %s alongside its duration', async (width, height, label) => {
    api.getMediaRelease.mockResolvedValue({ ...project, renderMedia: { width, height, durationSec: 90 }, treatment: { brief: { aspectRatio: '16:9' } } });
    open('/media/publish/mp-final');
    const metadata = await screen.findByText((_, element) => element?.tagName === 'P' && element.textContent.includes(label));
    expect(metadata).toHaveTextContent('1:30');
    expect(metadata).toHaveTextContent('Rendered');
  });

  it('shows fresh master-probed dimensions when the legacy history omitted them', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, renderMedia: { durationSec: 200 }, audioAnalysis: { durationSec: 200 }, publishKit: { ...project.publishKit, master: { filename: project.source.filename, renderHistoryId: project.renderHistoryId, width: 960, height: 720, durationSec: 90 } } });
    open('/media/publish/mp-final');
    const frame = await screen.findByText(/4:3 · 960 × 720/);
    expect(frame).toBeVisible();
    expect(frame).toHaveTextContent('1:30');
    expect(frame).not.toHaveTextContent('3:20');
  });

  it('identifies missing render dimensions rather than guessing an aspect from the project', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, treatment: { brief: { aspectRatio: '16:9' } } });
    open('/media/publish/mp-final');
    expect(await screen.findByText(/Aspect ratio unknown/)).toBeVisible();
  });

  it('jumps to a finished destination and opens its copy beside its posting controls', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, publishKit: {
      ...project.publishKit, builtAt: '2026-01-01', posts: { youtube: { url: 'https://example.org/video' } }, copy: { youtube: { title: 'Saved title' } },
    } });
    open('/media/publish/mp-final');
    const jump = await screen.findByLabelText('Jump to destination');
    expect(screen.queryByDisplayValue('Saved title')).toBeNull();
    fireEvent.change(jump, { target: { value: 'youtube' } });
    expect(screen.getByDisplayValue('Saved title')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Post again…' })).toBeVisible();
    expect(screen.getByLabelText('Include YouTube')).toHaveFocus();
  });

  it('fills a new release from the last one in one click and shows the carried words', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, earlierRelease: { id: 'mp-old', name: 'First cut', renderedAt: '2026-01-01T12:00:00Z' } });
    api.carryEarlierMediaRelease.mockResolvedValue({ ...project, publishKit: { skippedTargets: ['suno'], copy: { youtube: { title: 'Carried title' } } } });
    open('/media/publish/mp-final');
    expect(await screen.findByText(/First cut · Rendered/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Use text and artwork from the last release' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Use text and artwork from the last release' })).toBeNull());
    expect(api.carryEarlierMediaRelease).toHaveBeenCalledWith('mp-final');
    fireEvent.change(await screen.findByLabelText('Jump to destination'), { target: { value: 'youtube' } });
    expect(screen.getByDisplayValue('Carried title')).toBeVisible();
  });

  it('offers no link to a deleted timeline', async () => {
    api.getMediaRelease.mockResolvedValue({ ...project, source: { ...project.source, timelineMissing: true } });
    open('/media/publish/mp-final');
    expect(await screen.findByRole('link', { name: 'Open film' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open timeline' })).toBeNull();
  });

  it('recovers from a failed read without offering actions for the wrong file', async () => {
    api.getMediaRelease.mockRejectedValueOnce(new Error('Unavailable'));
    open('/media/publish/mp-final');
    const retry = await screen.findByRole('button', { name: /Retry/i });
    expect(screen.queryByLabelText('Release master')).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByLabelText('Release master')).toBeInTheDocument();
  });
});
