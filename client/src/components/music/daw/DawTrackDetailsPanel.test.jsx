import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from '../../../lib/router/index.js';
import toast from '../../ui/Toast';
import DawTrackDetailsPanel from './DawTrackDetailsPanel.jsx';
import {
  createTrack, deleteTrack, deleteTrackRender, getTrack, getTrackUsage, listMusicLibrary, listTrackStems, separateTrackStems, updateTrack, updateTrackRender,
} from '../../../services/apiTracks.js';
import { formatDateTime } from '../../../lib/formatters';
import { useSocketEvent } from '../../../hooks/useSocketEvent';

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
  listTrackSummaries: vi.fn(async () => [{ id: 'track-1', title: 'Example Song' }, { id: 'track-2', title: 'Kept Song' }]),
  updateTrackRender: vi.fn(),
  updateTrack: vi.fn(),
  createTrack: vi.fn(),
  deleteTrackRender: vi.fn(),
  listTrackStems: vi.fn(),
  separateTrackStems: vi.fn(),
  cancelTrackStems: vi.fn(async () => ({})),
}));
vi.mock('../../ui/Toast');
vi.mock('../MusicGenPanel', () => ({ default: () => null }));
vi.mock('../ChiptunePanel', () => ({ default: () => null }));
vi.mock('../TrackWaveformHost', () => ({ default: () => null }));
vi.mock('../TrackSyncedLyricsPanel', () => ({ default: () => null }));
vi.mock('../TrackMidiPanel', () => ({ default: () => null }));
vi.mock('../ArtistPicker', () => ({ default: () => null }));

const track = { id: 'track-1', title: 'Example Song', renders: [] };
const noUsage = { users: [] };
const video = (id, name) => ({ kind: 'Music Video', id, name });

const renderPanel = (props = {}) => render(
  <MemoryRouter><DawTrackDetailsPanel trackId="track-1" {...props} /></MemoryRouter>,
);

beforeEach(() => {
  vi.clearAllMocks();
  getTrack.mockResolvedValue(track);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('DawTrackDetailsPanel track usage', () => {
  it('links each Music Video and game that uses the track', async () => {
    getTrackUsage.mockResolvedValue({
      users: [video('mv-1', 'Video One'), video('mv-2', 'Video Two'), { kind: 'game', id: 'game-1', name: 'Orbit' }],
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

  it('reads every dependent on Delete, names them and still lets the owner delete', async () => {
    let answer;
    getTrackUsage.mockImplementation((_id, { all } = {}) => (all
      ? new Promise((resolve) => { answer = resolve; })
      : Promise.resolve(noUsage)));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    expect(getTrackUsage).toHaveBeenLastCalledWith('track-1', { all: true, silent: true });
    // Not yet known is not "unused".
    expect(screen.getByText('Delete track? Checking what uses it…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();

    await act(async () => answer({ users: [video('mv-1', 'Rain Video'), { kind: 'release', id: 'mp-1', name: 'Premiere' }] }));

    expect(screen.getByText('Delete track? 1 music video uses it: Rain Video. 1 release uses it: Premiere.'
      + ' Music videos will be missing that audio until you choose another. Releases will need another song.')).toBeInTheDocument();
    expect(screen.getByText('Release “Premiere”')).not.toHaveAttribute('href');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(deleteTrack).toHaveBeenCalledWith('track-1', { silent: true }));
  });

  it('says it could not check when the read behind Delete fails', async () => {
    getTrackUsage.mockImplementation((_id, { all } = {}) => (all ? Promise.reject(new Error('offline')) : Promise.resolve(noUsage)));
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: /^Delete$/ }));
    expect(await screen.findByText('Delete track? PortOS could not check what uses it.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeEnabled();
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
    expect(await screen.findByText('Delete track? PortOS could not check what uses it.')).toBeInTheDocument();
    expect(screen.queryByText('Used in:')).toBeNull();
  });
});

describe('DawTrackDetailsPanel takes of one idea', () => {
  it('lists library audio by name, or by date for an unnamed file', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    const updatedAt = '2026-01-02T03:04:00.000Z';
    listMusicLibrary.mockResolvedValueOnce({ tracks: [
      { filename: 'music-a.wav', label: 'music-a', title: 'Door slam', updatedAt },
      { filename: 'music-b.wav', label: 'music-b', updatedAt },
    ] });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Library' }));
    expect(await screen.findByRole('button', { name: 'Door slam' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: `Audio from ${formatDateTime(updatedAt)}` })).toBeInTheDocument();
  });

  it('saves a thumb on a take and shows the stored result', async () => {
    const take = { id: 'r1', audioFilename: 'one.mp3' };
    getTrack.mockResolvedValue({ ...track, renders: [take] });
    getTrackUsage.mockResolvedValue(noUsage);
    updateTrackRender.mockResolvedValue({ track: { ...track, renders: [{ ...take, rating: 'up' }] } });
    renderPanel();
    fireEvent.click(await screen.findByRole('button', { name: 'Thumbs up' }));
    expect(updateTrackRender).toHaveBeenCalledWith('track-1', 'r1', { rating: 'up' }, { silent: true });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Thumbs up' })).toHaveAttribute('aria-pressed', 'true'));
  });

  it('closes the music library with the button that opened it', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    renderPanel();
    const library = await screen.findByRole('button', { name: 'Library' });
    fireEvent.click(library);
    expect(await screen.findByText('Music library is empty.')).toBeInTheDocument();
    fireEvent.click(library);
    expect(library).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText('Music library is empty.')).toBeNull();
  });

  it('merges into a chosen track and shows why a merge was refused', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    const onMergeTrack = vi.fn().mockRejectedValueOnce(new Error('"Example Song" is used by Music Video "Night Drive".')).mockResolvedValue({});
    renderPanel({ onMergeTrack });
    fireEvent.click(await screen.findByRole('button', { name: 'Merge into another track' }));
    const into = await screen.findByLabelText(/Move every take/);
    expect(screen.queryByRole('option', { name: 'Example Song' })).toBeNull();
    fireEvent.change(into, { target: { value: 'track-2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Music Video "Night Drive"');
    fireEvent.click(screen.getByRole('button', { name: 'Merge' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Merge into another track' })).toBeInTheDocument());
    expect(onMergeTrack).toHaveBeenLastCalledWith('track-1', 'track-2');
  });
});

describe('DawTrackDetailsPanel Open in DAW', () => {
  const take = { id: 'r1', audioFilename: 'one.mp3' };
  beforeEach(() => {
    getTrack.mockResolvedValue({ ...track, renders: [take] });
    getTrackUsage.mockResolvedValue(noUsage);
  });

  it('says which track opened in the DAW', async () => {
    const onImportTake = vi.fn(async () => ({ id: 'session-1', lanes: [] }));
    renderPanel({ onImportTake });
    fireEvent.click(await screen.findByRole('button', { name: /Open in DAW/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Opened "Example Song" in the DAW'));
    expect(onImportTake).toHaveBeenCalledWith({ trackId: 'track-1', renderId: 'r1' });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('names the server reason when the take cannot be opened', async () => {
    const onImportTake = vi.fn(async () => { throw new Error('Take audio is missing on disk'); });
    renderPanel({ onImportTake });
    fireEvent.click(await screen.findByRole('button', { name: /Open in DAW/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Take audio is missing on disk'));
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('does not report success when no session comes back', async () => {
    const onImportTake = vi.fn(async () => null);
    renderPanel({ onImportTake });
    fireEvent.click(await screen.findByRole('button', { name: /Open in DAW/ }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('No DAW session is open to put the take in'));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('DawTrackDetailsPanel keyboard focus', () => {
  const take = { id: 'r1', audioFilename: 'one.mp3' };
  const withAudio = { ...track, audioFilename: 'one.mp3', renders: [take] };
  const renderInTab = () => render(
    <MemoryRouter><div role="tabpanel" aria-label="Track"><DawTrackDetailsPanel trackId="track-1" /></div></MemoryRouter>,
  );

  beforeEach(() => {
    getTrack.mockResolvedValue(withAudio);
    getTrackUsage.mockResolvedValue(noUsage);
  });

  it('asks before the take details dialog deletes a take, then focuses the Track panel', async () => {
    const user = userEvent.setup();
    deleteTrackRender.mockResolvedValue({ track: { ...withAudio, renders: [] } });
    renderInTab();
    await user.click(await screen.findByRole('button', { name: 'Details' }));
    const dialog = within(screen.getByRole('dialog'));
    const ask = () => dialog.getByRole('button', { name: 'Delete' }).focus();

    ask();
    await user.keyboard('{Enter}');
    expect(dialog.getByRole('group', { name: 'Delete this render?' })).toHaveFocus();
    expect(deleteTrackRender).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Delete' })).toHaveFocus());

    await user.keyboard('{Enter}');
    await user.click(dialog.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(dialog.getByRole('button', { name: 'Delete' })).toHaveFocus());
    expect(deleteTrackRender).not.toHaveBeenCalled();

    await user.keyboard('{Enter}');
    await user.click(dialog.getByRole('button', { name: 'Delete' }));
    expect(deleteTrackRender).toHaveBeenCalledWith('track-1', 'r1', { silent: true });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('tabpanel')).toHaveFocus();
  });

  it('moves focus into the merge form and back', async () => {
    const user = userEvent.setup();
    renderInTab();
    (await screen.findByRole('button', { name: 'Merge into another track' })).focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByLabelText(/Move every take/)).toHaveFocus());
    screen.getByRole('button', { name: 'Cancel' }).focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('button', { name: 'Merge into another track' })).toHaveFocus();
  });

  it('swaps Separate stems and Cancel under the keyboard', async () => {
    const user = userEvent.setup();
    listTrackStems.mockResolvedValue({ renderId: 'r1', modes: {}, active: [] });
    separateTrackStems.mockResolvedValue({ jobId: 'job-1' });
    const streams = [];
    vi.stubGlobal('EventSource', class { constructor() { streams.push(this); } close() {} });
    renderInTab();
    await user.click(await screen.findByRole('button', { name: 'Stems' }));
    const separate = await screen.findByRole('button', { name: 'Separate stems' });
    await waitFor(() => expect(separate).toBeEnabled());
    separate.focus();
    await user.keyboard('{Enter}');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus());
    act(() => streams.at(-1).onmessage({ data: JSON.stringify({ type: 'canceled' }) }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Separate stems' })).toHaveFocus());
  });

  it('saves two stems in a row and keeps saving the open track', async () => {
    const user = userEvent.setup();
    listTrackStems.mockResolvedValue({ renderId: 'r1', modes: { 'vocals-2': { vocals: 'v.wav', instrumental: 'i.wav' } }, active: [] });
    createTrack.mockImplementation(async (fields) => ({ id: `new-${fields.audioFilename}`, ...fields }));
    updateTrack.mockResolvedValue(withAudio);
    renderInTab();
    await user.click(await screen.findByRole('button', { name: 'Stems' }));
    const vocals = await screen.findByRole('button', { name: 'Save vocals as a track' });
    await user.click(vocals);
    await user.click(screen.getByRole('button', { name: 'Save instrumental as a track' }));
    expect(createTrack).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Save instrumental as a track' })).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Save track' }));
    // Nothing was edited, and the server refuses an empty patch.
    expect(toast.success).toHaveBeenLastCalledWith('Saved');
    expect(updateTrack).not.toHaveBeenCalled();
  });

  it('saves only the edited field, so a take, album or lyric changed elsewhere stays', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    getTrack.mockResolvedValue({ ...track, audioFilename: 'one.mp3', lyrics: 'Old words' });
    updateTrack.mockImplementation(async (id, patch) => ({
      ...track, audioFilename: 'two.mp3', lyrics: 'Words from the other tab', albumId: 'album-2', ...patch, id,
    }));
    renderPanel();
    fireEvent.change(await screen.findByDisplayValue('Example Song'), { target: { value: 'New name' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save track' })); });
    expect(updateTrack).toHaveBeenCalledWith('track-1', { title: 'New name' }, { silent: true });
    expect(screen.getByDisplayValue('Words from the other tab')).toBeInTheDocument();
  });

  it('shows lyrics corrected in the lyrics lane and keeps a title still being typed', async () => {
    getTrackUsage.mockResolvedValue(noUsage);
    getTrack.mockResolvedValue({ ...track, lyrics: 'under nylon' });
    updateTrack.mockImplementation(async (id, patch) => ({ ...track, lyrics: 'under neon', ...patch, id }));
    renderPanel();
    fireEvent.change(await screen.findByDisplayValue('Example Song'), { target: { value: 'New name' } });
    getTrack.mockResolvedValue({ ...track, lyrics: 'under neon' });
    const [, changed] = useSocketEvent.mock.calls.findLast(([event]) => event === 'track:changed');
    await act(async () => { await changed(); });
    expect(await screen.findByDisplayValue('under neon')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save track' })); });
    expect(updateTrack).toHaveBeenCalledWith('track-1', { title: 'New name' }, { silent: true });
  });
});
