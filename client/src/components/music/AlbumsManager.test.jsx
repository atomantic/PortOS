import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mockVisibleIntersection } from '../../test/mockVisibleIntersection.js';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';
import { __resetInstanceFeatureCache } from '../../hooks/useInstanceFeatures.js';

const generateImage = vi.fn();
const postMock = vi.hoisted(() => ({
  getInstanceFeatures: vi.fn(),
  getPostStats: vi.fn(),
  reportPostFunnelStep: vi.fn(),
}));

vi.mock('./ArtistPicker', () => ({ default: () => <div data-testid="artist-picker" /> }));
vi.mock('./AlbumTrackPicker', () => ({ default: () => <div data-testid="track-picker" /> }));
vi.mock('../imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('../ui/Toast');
vi.mock('../../hooks/useMediaJobProgress', () => ({ default: () => ({ status: 'idle' }) }));
vi.mock('../../services/apiImageVideo.js', () => ({
  generateImage: (...a) => generateImage(...a),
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

const listAlbums = vi.fn();
const createAlbum = vi.fn();
const updateAlbum = vi.fn();
const socketHandlers = vi.hoisted(() => ({}));
vi.mock('../../hooks/useSocketEvent', () => ({ useSocketEvent: (event, handler) => { socketHandlers[event] = handler; } }));
const listTrackSummaries = vi.fn();
vi.mock('../../services/apiAlbums.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listAlbums: (...a) => listAlbums(...a),
  createAlbum: (...a) => createAlbum(...a),
  updateAlbum: (...a) => updateAlbum(...a),
}));
vi.mock('../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listTrackSummaries: (...a) => listTrackSummaries(...a),
}));

import AlbumsManager from './AlbumsManager';

const ALBUM = { id: 'album-1', title: 'Example Album', trackIds: [] };

const renderAt = async (path) => {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/music/albums/:id" element={<AlbumsManager />} />
        <Route path="/music/albums" element={<AlbumsManager />} />
        <Route path="/music/daw/track/:trackId" element={<p>DAW project</p>} />
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetInstanceFeatureCache();
  postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] });
  postMock.getPostStats.mockResolvedValue({ completedToday: false });
  listTrackSummaries.mockResolvedValue([]);
});
afterEach(cleanup);

describe('<AlbumsManager> failed load', () => {
  it('shows a load error with Retry instead of "No albums yet" or a "not found" album, then hydrates the open album', async () => {
    listAlbums.mockRejectedValueOnce(new Error('Server unavailable'));
    await renderAt('/music/albums/album-1');
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load albums — Server unavailable');
    expect(screen.queryByText(/No albums yet/)).toBeNull();
    expect(screen.queryByText(/could not be found/)).toBeNull();

    listAlbums.mockResolvedValue([ALBUM]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Retry' })); });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByDisplayValue('Example Album')).toBeTruthy();
  });

  it('treats a failed track-pool read as a failed load too', async () => {
    listAlbums.mockResolvedValue([ALBUM]);
    listTrackSummaries.mockRejectedValueOnce(new Error('Tracks unavailable'));
    await renderAt('/music/albums');
    expect(screen.getByRole('alert')).toHaveTextContent('Tracks unavailable');
  });
});

describe('<AlbumsManager> songs', () => {
  afterEach(() => vi.restoreAllMocks());

  it('links a song to its DAW project, leaves a missing one as text, and plays one song at a time', async () => {
    // jsdom has no media playback.
    let paused = true;
    vi.spyOn(HTMLMediaElement.prototype, 'paused', 'get').mockImplementation(() => paused);
    const play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(async () => { paused = false; });
    const pause = vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => { paused = true; });
    listAlbums.mockResolvedValue([{ ...ALBUM, trackIds: ['t1', 't2', 'gone'] }]);
    listTrackSummaries.mockResolvedValue([
      { id: 't1', title: 'First song', audioFilename: 'one.wav' },
      { id: 't2', title: 'Second song', audioFilename: 'two.wav' },
    ]);
    await renderAt('/music/albums/album-1');

    expect(screen.getByRole('link', { name: 'First song' })).toHaveAttribute('href', '/music/daw/track/t1');
    expect(screen.getByText('(missing track)').closest('a')).toBeNull();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play First song' })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Play Second song' })); });
    expect(play).toHaveBeenCalledTimes(2);
    expect(document.querySelector('audio')).toHaveAttribute('src', '/data/music/two.wav');
    expect(screen.getByRole('button', { name: 'Play First song' })).toBeInTheDocument();

    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Pause Second song' })); });
    expect(pause).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Play Second song' })).toBeInTheDocument();
  });
});

describe('<AlbumsManager> unsaved changes', () => {
  beforeEach(() => {
    listAlbums.mockResolvedValue([{ ...ALBUM, trackIds: ['t1', 't2'] }]);
    listTrackSummaries.mockResolvedValue([{ id: 't1', title: 'First song' }, { id: 't2', title: 'Second song' }]);
  });

  const openSong = () => act(async () => { fireEvent.click(screen.getByRole('link', { name: 'First song' })); });

  it('opens a song at once when nothing changed', async () => {
    await renderAt('/music/albums/album-1');
    await openSong();
    expect(screen.getByText('DAW project')).toBeInTheDocument();
  });

  it('asks before a song link drops a new order', async () => {
    await renderAt('/music/albums/album-1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0]);
    await openSong();
    expect(screen.queryByText('DAW project')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Discard' })); });
    expect(screen.getByText('DAW project')).toBeInTheDocument();
  });

  it('does not ask after a save', async () => {
    updateAlbum.mockImplementation(async (id, patch) => ({ ...ALBUM, ...patch, id }));
    await renderAt('/music/albums/album-1');
    fireEvent.click(screen.getAllByRole('button', { name: 'Move down' })[0]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    await act(async () => { fireEvent.click(screen.getByRole('link', { name: 'Second song' })); });
    expect(screen.getByText('DAW project')).toBeInTheDocument();
  });
});

describe('<AlbumsManager> save', () => {
  it('sends only the edited field, so a track added in another tab stays on the album', async () => {
    listAlbums.mockResolvedValue([{ ...ALBUM, trackIds: ['t1'] }]);
    await renderAt('/music/albums/album-1');
    const elsewhere = { ...ALBUM, trackIds: ['t1', 't2'], genre: 'ambient' };
    listAlbums.mockResolvedValue([elsewhere]);
    await act(async () => { socketHandlers['album:changed'](); });

    updateAlbum.mockImplementation(async (id, patch) => ({ ...elsewhere, ...patch, id }));
    fireEvent.change(screen.getByLabelText('Release year'), { target: { value: '2025' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    expect(updateAlbum).toHaveBeenCalledWith('album-1', { releaseYear: 2025 }, { silent: true });
    expect(screen.getByDisplayValue('ambient')).toBeInTheDocument();
  });

  it('keeps what was typed while the album was being created', async () => {
    listAlbums.mockResolvedValue([]);
    await renderAt('/music/albums/new');
    let finish;
    createAlbum.mockImplementation((body) => new Promise((resolve) => { finish = () => resolve({ ...body, id: 'album-9' }); }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'First' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'Typed during create' } });
    await act(async () => { finish(); });
    expect(screen.getByLabelText('Description')).toHaveValue('Typed during create');
    // The move to the new album's address is not a discard.
    expect(screen.queryByRole('button', { name: 'Discard' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Save' })).toBeInTheDocument();
  });
});

describe('<AlbumsManager> RenderPracticeOffer', () => {
  beforeEach(() => {
    mockVisibleIntersection();
    postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: true }] });
    postMock.getPostStats.mockResolvedValue({ completedToday: false });
    generateImage.mockResolvedValue({ jobId: 'cover-job-1' });
  });

  afterEach(() => vi.unstubAllGlobals());

  it('shows RenderPracticeOffer while cover generation is active and hides it when idle', async () => {
    listAlbums.mockResolvedValue([ALBUM]);
    await renderAt('/music/albums/album-1');
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /generate cover/i }));
    });
    const link = await screen.findByRole('link', { name: 'One-minute drill' });
    const url = new URL(link.getAttribute('href'), 'http://localhost');
    expect(url.pathname).toBe('/post/launcher');
    expect(Object.fromEntries(url.searchParams)).toEqual({ start: 'one', from: 'render' });
    // PostPromptShown reports once the marker receives the viewport notification.
    await waitFor(() => expect(postMock.reportPostFunnelStep.mock.calls).toEqual([['shown', 'render']]));
  });

  it.each([
    ['POST is disabled', () => postMock.getInstanceFeatures.mockResolvedValue({ features: [{ id: 'post', enabled: false }] })],
    ['POST is already completed today', () => postMock.getPostStats.mockResolvedValue({ completedToday: true })],
    ['offer was dismissed today', () => localStorage.setItem('portos.post.renderOfferHidden', new Date().toDateString())],
  ])('omits RenderPracticeOffer during cover generation when %s', async (_label, arrange) => {
    arrange();
    listAlbums.mockResolvedValue([ALBUM]);
    await renderAt('/music/albums/album-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /generate cover/i }));
    });
    expect(screen.queryByRole('link', { name: 'One-minute drill' })).toBeNull();
    expect(postMock.reportPostFunnelStep).not.toHaveBeenCalled();
  });
});
