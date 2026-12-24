import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from '../../lib/router/index.js';

vi.mock('./ArtistPicker', () => ({ default: () => <div data-testid="artist-picker" /> }));
vi.mock('./AlbumTrackPicker', () => ({ default: () => <div data-testid="track-picker" /> }));
vi.mock('../imageGen/GalleryImagePicker', () => ({ default: () => null }));
vi.mock('../ui/Toast');
vi.mock('../../hooks/useMediaJobProgress', () => ({ default: () => ({ status: 'idle' }) }));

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
      </Routes>
    </MemoryRouter>,
  );
  await act(async () => {});
};

beforeEach(() => {
  vi.clearAllMocks();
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
  });
});
