import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from '../../../lib/router/index.js';
import DawTrackDetailsPanel from './DawTrackDetailsPanel.jsx';
import { deleteTrack, getTrack, getTrackUsage } from '../../../services/apiTracks.js';

vi.mock('../../../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn() }));
vi.mock('../../../hooks/useMediaAnnotations', () => ({ useAnnotationMap: () => ({ annotations: {}, updateAnnotation: vi.fn() }) }));
vi.mock('../../../services/apiAlbums.js', () => ({ listAlbums: vi.fn(async () => []) }));
vi.mock('../../../services/apiArtists.js', () => ({ listArtists: vi.fn(async () => []) }));
vi.mock('../../../services/apiMusicVideo.js', () => ({ listMusicVideoMidiSources: vi.fn(async () => []) }));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrack: vi.fn(),
  getTrackUsage: vi.fn(),
  deleteTrack: vi.fn(async (id) => ({ id })),
  listMusicLibrary: vi.fn(async () => ({ tracks: [] })),
}));
vi.mock('../../ui/Toast');
vi.mock('../MusicGenPanel', () => ({ default: () => null }));
vi.mock('../ChiptunePanel', () => ({ default: () => null }));
vi.mock('../TrackWaveformHost', () => ({ default: () => null }));
vi.mock('../TrackStems', () => ({ default: () => null }));
vi.mock('../TrackSyncedLyricsPanel', () => ({ default: () => null }));
vi.mock('../TrackMidiPanel', () => ({ default: () => null }));
vi.mock('../ArtistPicker', () => ({ default: () => null }));

const track = { id: 'track-1', title: 'Example Song', renders: [] };
const noUsage = { musicVideos: [], games: [] };

const renderPanel = (props = {}) => render(
  <MemoryRouter><DawTrackDetailsPanel trackId="track-1" {...props} /></MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  getTrack.mockResolvedValue(track);
});
afterEach(cleanup);

describe('DawTrackDetailsPanel track usage', () => {
  it('links each Music Video and game that uses the track', async () => {
    getTrackUsage.mockResolvedValue({
      musicVideos: [{ id: 'mv-1', name: 'Video One' }, { id: 'mv-2', name: 'Video Two' }],
      games: [{ id: 'game-1', name: 'Orbit' }],
    });
    renderPanel();
    expect(await screen.findByText('Used in:')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Video One/ })).toHaveAttribute('href', '/music-video/mv-1');
    expect(screen.getByRole('link', { name: /Video Two/ })).toHaveAttribute('href', '/music-video/mv-2');
    expect(screen.getByRole('link', { name: /Orbit/ })).toHaveAttribute('href', '/game/game-1');
    expect(getTrackUsage).toHaveBeenCalledWith('track-1', { silent: true });
  });

  it('shows no Used in line for a track nothing uses', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    renderPanel();
    await screen.findByRole('button', { name: /^Delete$/ });
    expect(screen.queryByText('Used in:')).toBeNull();
  });

  it('names the dependents in the delete confirm and still lets the owner delete', async () => {
    getTrackUsage.mockResolvedValue({ musicVideos: [{ id: 'mv-1', name: 'A' }, { id: 'mv-2', name: 'B' }], games: [] });
    renderPanel();
    await screen.findByText('Used in:');
    fireEvent.click(screen.getByRole('button', { name: /^Delete$/ }));
    expect(await screen.findByText('Delete track? 2 music videos use it: A, B. They will have no song until you choose another.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteTrack).toHaveBeenCalledWith('track-1', { silent: true }));
  });

  it('asks a plain question when nothing uses the track', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    expect(await screen.findByText('Delete track?')).toBeInTheDocument();
  });

  it('still opens the track and offers delete when the usage read fails', async () => {
    getTrackUsage.mockRejectedValue(new Error('offline'));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    expect(await screen.findByText('Delete track? PortOS could not check which Music Videos or games use it.')).toBeInTheDocument();
    expect(screen.queryByText('Used in:')).toBeNull();
  });
});
