import { act, render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../lib/router/index.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const musicGenProps = vi.hoisted(() => ({ current: null }));
const chiptuneProps = vi.hoisted(() => ({ current: null }));
const waveformProps = vi.hoisted(() => ({ current: null }));

// Stub the heavy children — this suite pins the MIDI read-through wiring
// (#2477 follow-up), not the editor/generation internals.
vi.mock('./ArtistPicker', () => ({ default: () => <div data-testid="artist-picker" /> }));
vi.mock('./MusicGenPanel', () => ({ default: (props) => {
  musicGenProps.current = props;
  return <div data-testid="gen-panel" />;
} }));
vi.mock('./ChiptunePanel', () => ({ default: (props) => {
  chiptuneProps.current = props;
  return <div data-testid="chiptune-panel" />;
} }));
vi.mock('./TrackWaveformHost', () => ({ default: (props) => {
  waveformProps.current = props;
  return <div data-testid="waveform-panel" />;
} }));
vi.mock('./TrackRenderCard', () => ({ default: ({ render: item, onRemix, onSendToVideo }) => (
  <>
    <button type="button" data-testid="render-card" onClick={() => onRemix(item)}>Remix {item.id}</button>
    <button type="button" data-testid="send-to-video" onClick={() => onSendToVideo(item)}>Audio → Video {item.id}</button>
  </>
) }));
vi.mock('./TrackRenderModal', () => ({ default: () => null }));
vi.mock('./TrackSyncedLyricsPanel', () => ({ default: ({ trackId, hasLyrics }) => <div data-testid="synced-lyrics" data-track={trackId} data-has-lyrics={String(hasLyrics)} /> }));
vi.mock('./TrackMidiPanel', () => ({ default: ({ trackId }) => <div data-testid="track-midi">{trackId}</div> }));
vi.mock('../songs/MidiVisualization.jsx', () => ({
  default: ({ url, model }) => <div data-testid="midi-viz" data-url={url} data-model={model} />,
}));

vi.mock('../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listTracks: vi.fn(),
  createTrack: vi.fn(),
  updateTrack: vi.fn(),
  deleteTrack: vi.fn(),
  uploadTrackAudio: vi.fn(),
  attachTrackAudio: vi.fn(),
  listMusicLibrary: vi.fn(),
  listTrackStems: vi.fn(),
  separateTrackStems: vi.fn(),
  selectTrackRender: vi.fn(),
  deleteTrackRender: vi.fn(),
  TRACK_TITLE_MAX: 200,
  TRACK_LYRICS_MAX: 10000,
  TRACK_PROMPT_MAX: 2000,
}));
vi.mock('../../services/apiAlbums.js', () => ({
  listAlbums: vi.fn(),
}));
vi.mock('../../services/apiMusicVideo.js', () => ({ listMusicVideoMidiSources: vi.fn() }));

import TracksManager from './TracksManager.jsx';
import {
  listTracks,
  createTrack,
  deleteTrack,
  updateTrack,
  uploadTrackAudio,
  listMusicLibrary,
  listTrackStems,
  separateTrackStems,
} from '../../services/apiTracks.js';
import { listAlbums } from '../../services/apiAlbums.js';
import { listMusicVideoMidiSources } from '../../services/apiMusicVideo.js';

const TRACK = { id: 'track-1', title: 'Example Song', audioFilename: 'example.mp3', renders: [] };

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{location.pathname}{location.search}</div>;
}

const renderAt = (id, { observeSelection = false } = {}) => render(
  <MemoryRouter initialEntries={[`/music/daw/library/${id}`]}>
    <Routes>
      <Route path="/music/daw/library" element={<LocationDisplay />} />
      <Route path="/music/daw/library/:id" element={<>{observeSelection && <LocationDisplay />}<TracksManager /></>} />
      <Route path="/music/daw/code/:language?" element={<LocationDisplay />} />
      <Route path="/music/daw/code/:language/:trackId/:renderId" element={<LocationDisplay />} />
      <Route path="/music/generate/:step" element={<LocationDisplay />} />
      <Route path="/media/video" element={<LocationDisplay />} />
    </Routes>
  </MemoryRouter>,
);

describe('<TracksManager> track engine groups', () => {
  afterEach(cleanup);

  it('groups saved code and plain tracks, combines search and engine filter, and preserves the open editor', async () => {
    const take = (language, audioFilename, createdAt = '2026-01-01') => ({
      id: audioFilename, engine: 'code', audioFilename, createdAt, codeProvenance: { language, source: 'score' },
    });
    const fixture = (id, title, renders, options = {}) => ({ id, title, renders, ...options });
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
    listTracks.mockResolvedValue([
      fixture('sc', 'Harbor Lights', [take('supercollider', 'sc.wav'), take('tonejs', 'tone.wav', '2026-01-02')], { audioFilename: 'sc.wav', artist: 'Night Owl' }),
      fixture('tone', 'Keys at Dawn', [take('tonejs', 'keys.wav')], { audioFilename: 'import.mp3' }),
      fixture('synth', 'Old Waltz', [take('walzer', 'waltz.wav')]),
      fixture('strudel', 'Pattern Study', [take('strudel', 'beat.wav')]),
      fixture('legacy', 'Unknown Score', [{ id: 'legacy-take', engine: 'code' }]),
      TRACK,
    ]);

    renderAt('sc', { observeSelection: true });
    const group = (name) => within(screen.getByRole('region', { name }));
    const filter = await screen.findByLabelText('Track engine');
    expect(group('SuperCollider').getByRole('button', { name: 'Harbor Lights' })).toHaveAttribute('aria-current', 'page');
    expect(group('Tone.js').getByRole('button', { name: 'Keys at Dawn' })).toBeVisible();
    expect(group('PortOS Synth').getByRole('button', { name: 'Old Waltz' })).toBeVisible();
    expect(group('Strudel').getByRole('button', { name: 'Pattern Study' })).toBeVisible();
    expect(group('Other code').getByRole('button', { name: 'Unknown Score' })).toBeVisible();
    expect(group('Other audio').getByRole('button', { name: 'Example Song' })).toBeVisible();

    const title = await screen.findByDisplayValue('Harbor Lights');
    fireEvent.change(title, { target: { value: 'Unsaved Harbor' } });
    fireEvent.change(filter, { target: { value: 'tonejs' } });
    expect(screen.queryByRole('button', { name: 'Harbor Lights' })).not.toBeInTheDocument();
    expect(title).toHaveValue('Unsaved Harbor');
    expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/library/sc');

    const search = screen.getByRole('searchbox', { name: 'Search tracks' });
    fireEvent.change(search, { target: { value: 'night owl' } });
    expect(screen.getByRole('status')).toHaveTextContent('No tracks match');
    fireEvent.change(filter, { target: { value: '' } });
    expect(group('SuperCollider').getByRole('button', { name: 'Harbor Lights' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Keys at Dawn' })).not.toBeInTheDocument();
    fireEvent.change(search, { target: { value: 'keys' } });
    fireEvent.click(group('Tone.js').getByRole('button', { name: 'Keys at Dawn' }));
    expect(await screen.findByDisplayValue('Keys at Dawn')).toBeVisible();
    expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/library/tone');
  });
});

describe('<TracksManager> MIDI transcription read-through', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the linked Music Video transcription with a source link', async () => {
    listMusicVideoMidiSources.mockResolvedValue([
      { id: 'mv-new', name: 'New Cut', trackId: 'track-1', midiTranscription: { filename: 'new.mid', model: 'medium', createdAt: '2026-06-01T00:00:00Z' } },
      { id: 'mv-other', name: 'Other', trackId: 'track-2', midiTranscription: { filename: 'other.mid', createdAt: '2026-07-01T00:00:00Z' } },
    ]);
    renderAt('track-1');
    const viz = await screen.findByTestId('midi-viz');
    // Other tracks' sources are ignored (the server already picks the newest per track).
    expect(viz.getAttribute('data-url')).toBe('/data/music/new.mid');
    expect(viz.getAttribute('data-model')).toBe('medium');
    const link = screen.getByRole('link', { name: /from Music Video/ });
    expect(link.getAttribute('href')).toBe('/music-video/mv-new');
  });

  it('renders no MIDI section when the track has no MIDI source', async () => {
    listMusicVideoMidiSources.mockResolvedValue([]);
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');
    expect(screen.queryByTestId('midi-viz')).toBeNull();
    expect(screen.queryByText('MIDI transcription')).toBeNull();
  });
});

describe('<TracksManager> synced lyrics', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('mounts the synced-lyrics panel for a saved track with audio and not for an unsaved one', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, audioFilename: 'take.wav', lyrics: 'La la' }]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
    renderAt('track-1');
    const panel = await screen.findByTestId('synced-lyrics');
    expect(panel.getAttribute('data-track')).toBe('track-1');
    expect(panel.getAttribute('data-has-lyrics')).toBe('true');
    cleanup();
    renderAt('new');
    await screen.findByRole('group', { name: /generation mode/i });
    expect(screen.queryByTestId('synced-lyrics')).toBeNull();
  });
});

describe('<TracksManager> failed load', () => {
  beforeEach(() => {
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows a load error with Retry instead of an empty list or a "not found" track, then hydrates the open track', async () => {
    listTracks.mockRejectedValueOnce(new Error('Server unavailable'));
    renderAt('track-1');
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load tracks — Server unavailable');
    expect(screen.queryByText('No tracks yet.')).toBeNull();
    expect(screen.queryByText(/could not be found/)).toBeNull();

    listTracks.mockResolvedValue([TRACK]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByDisplayValue('Example Song')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('fails the whole load when a secondary read (albums) fails, rather than rendering an album-less editor', async () => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockRejectedValueOnce(new Error('Albums unavailable'));
    renderAt('track-1');
    expect(await screen.findByRole('alert')).toHaveTextContent('Albums unavailable');
  });
});

// #3264: the generator toggle used to live INSIDE the `persisted ?` gate, so a
// brand-new track rendered nothing at all where the generators belong and there
// was no way to learn the two modes existed until after the first save.
describe('<TracksManager> generator mode toggle', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const modeButton = (name) => screen.getByRole('button', { name });

  it('shows audio generation on an unsaved track while keeping chiptune gated', async () => {
    renderAt('new');
    await screen.findByRole('group', { name: /generation mode/i });

    expect(modeButton('Audio model')).toBeInTheDocument();
    expect(modeButton('Chiptune score')).toBeInTheDocument();
    expect(screen.getByTestId('gen-panel')).toBeInTheDocument();
    expect(screen.queryByText(/Save the track first, then generate with an audio model/i)).toBeNull();
    expect(screen.queryByTestId('chiptune-panel')).toBeNull();
    // The renders block's own hint no longer claims to cover generation, so an
    // unsaved track doesn't show two near-identical "save first" sentences.
    expect(screen.getByText(/Save the track first to upload or attach audio/i)).toBeInTheDocument();
    expect(screen.queryByText(/Save the track first to generate, upload/i)).toBeNull();
  });

  it('switches mode before save and names the selected mode in the hint', async () => {
    renderAt('new');
    await screen.findByRole('group', { name: /generation mode/i });

    fireEvent.click(modeButton('Chiptune score'));

    expect(modeButton('Chiptune score')).toHaveAttribute('aria-pressed', 'true');
    expect(modeButton('Audio model')).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText(/Save the track first, then generate a chiptune score/i)).toBeInTheDocument();
    expect(screen.queryByTestId('chiptune-panel')).toBeNull();
  });

  it('keeps a pre-save chiptune choice after Create navigates to the new track', async () => {
    const created = { id: 'track-new', title: 'Fresh Cut', renders: [] };
    createTrack.mockResolvedValue(created);

    renderAt('new');
    await screen.findByRole('group', { name: /generation mode/i });

    fireEvent.click(modeButton('Chiptune score'));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Fresh Cut' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));

    // The hydration effect re-runs on the create → navigate transition; the
    // created track carries no `chiptuneScore`, so a naive re-derivation would
    // snap the editor back to "Audio model" the instant the track existed.
    expect(await screen.findByTestId('chiptune-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('gen-panel')).toBeNull();
    expect(modeButton('Chiptune score')).toHaveAttribute('aria-pressed', 'true');
  });

  it('still opens an existing scored track on the chiptune panel', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, chiptuneScore: { tempo: 120 } }]);
    renderAt('track-1');

    expect(await screen.findByTestId('chiptune-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('gen-panel')).toBeNull();
  });

  it('opens an existing unscored track on the audio panel', async () => {
    renderAt('track-1');

    expect(await screen.findByTestId('gen-panel')).toBeInTheDocument();
    expect(screen.queryByTestId('chiptune-panel')).toBeNull();
  });

  it('passes the current track brief into chiptune mode', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, prompt: 'Rainy arcade chase', lyrics: '[verse]\nRun!' }]);
    renderAt('track-1');
    await screen.findByTestId('gen-panel');
    await screen.findByDisplayValue('Rainy arcade chase');
    fireEvent.click(modeButton('Chiptune score'));

    expect(chiptuneProps.current).toMatchObject({
      sourcePrompt: 'Rainy arcade chase',
      sourceLyrics: '[verse]\nRun!',
    });
  });
});

describe('<TracksManager> generative workflow hand-off', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('saves open edits before loading the same track in the stepped designer', async () => {
    updateTrack.mockResolvedValue({ ...TRACK, prompt: 'A patient analog pulse.' });
    renderAt('track-1');

    const prompt = await screen.findByLabelText(/^Prompt/);
    // The form hydrates from the loaded track in an effect that can commit after
    // the fields mount — `findByLabelText` resolves on the DOM node appearing,
    // not on hydration landing. Type only once it has, or hydration overwrites
    // the typed prompt and the save sends the original.
    await waitFor(() => expect(screen.getByLabelText('Title').value).toBe('Example Song'));
    fireEvent.change(prompt, { target: { value: 'A patient analog pulse.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Design with AI' }));

    await waitFor(() => expect(updateTrack).toHaveBeenCalledWith(
      'track-1',
      {
        title: 'Example Song',
        artistId: '',
        artist: '',
        lyrics: '',
        prompt: 'A patient analog pulse.',
        audioFilename: 'example.mp3',
      },
      { silent: true },
    ));
    expect(await screen.findByTestId('location')).toHaveTextContent('/music/generate/concept?trackId=track-1');
  });

  it('remixes only explicit instrumental modes and restores the authored prompt', async () => {
    listTracks.mockResolvedValue([{
      ...TRACK,
      prompt: 'Current source',
      lyrics: 'Current lyrics',
      renders: [
        {
          id: 'render-explicit', audioFilename: 'explicit.wav', engine: 'acestep', prompt: 'Conditioned prompt',
          authoredPrompt: 'Authored prompt', lyrics: '', instrumentalOnly: true, createdAt: '2026-01-02T00:00:00Z',
        },
        {
          id: 'render-legacy', audioFilename: 'legacy.wav', engine: 'acestep', prompt: 'Legacy vocal texture',
          lyrics: '', createdAt: '2026-01-01T00:00:00Z',
        },
      ],
    }]);
    musicGenProps.current = null;
    renderAt('track-1');
    // Wait for form hydration before interacting with the selected track.
    await screen.findByDisplayValue('Current source');

    fireEvent.click(await screen.findByRole('button', { name: 'Remix render-explicit' }));
    await waitFor(() => expect(musicGenProps.current?.remix).toEqual(expect.objectContaining({ instrumentalOnly: true })));
    expect(musicGenProps.current.prompt).toBe('Authored prompt');

    fireEvent.click(screen.getByRole('button', { name: 'Remix render-legacy' }));
    await waitFor(() => expect(musicGenProps.current?.remix?.nonce).toBe(2));
    expect(musicGenProps.current.remix).not.toHaveProperty('instrumentalOnly');
  });

  it.each([
    ['tonejs', '/music/daw/code/tonejs'],
    ['synth', '/music/daw/code/synth'],
    [undefined, '/music/daw/code/synth'],
  ])('opens a %s code take in the Code studio', async (language, path) => {
    listTracks.mockResolvedValue([{
      ...TRACK,
      renders: [{
        id: 'render-code', audioFilename: 'code.wav', engine: 'code',
        ...(language && { codeProvenance: { language } }),
      }],
    }]);
    renderAt('track-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Remix render-code' }));
    expect(await screen.findByTestId('location')).toHaveTextContent(`${path}/track-1/render-code`);
  });

  it('remixes a drawn take on the track\'s stored sketch, seeded with the take\'s description', async () => {
    const waveSketch = { version: 1, title: 'Glass Tide' };
    listTracks.mockResolvedValue([{
      ...TRACK,
      prompt: 'Current source',
      waveSketch,
      renders: [{ id: 'render-drawn', audioFilename: 'drawn.wav', engine: 'waveform', prompt: 'Glassy', createdAt: '2026-01-02T00:00:00Z' }],
    }]);
    renderAt('track-1');
    await screen.findByDisplayValue('Current source');
    // An unrelated active take opens on the audio panel; the drawn mode is offered.
    expect(screen.getByTestId('gen-panel')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Remix render-drawn' }));

    expect(await screen.findByTestId('waveform-panel')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Drawn waveform' })).toHaveAttribute('aria-pressed', 'true');
    expect(waveformProps.current.track.waveSketch).toBe(waveSketch);
    expect(waveformProps.current.description).toBe('Glassy');
    expect(screen.queryByTestId('location')).toBeNull();
  });

  it('opens a track whose active take was drawn on its drawing', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, engine: 'waveform', waveSketch: { version: 1 } }]);
    renderAt('track-1');
    expect(await screen.findByTestId('waveform-panel')).toBeInTheDocument();
  });

  it('sends a drawn take with no stored sketch to the designer\'s drawn engine', async () => {
    listTracks.mockResolvedValue([{
      ...TRACK,
      renders: [{ id: 'render-drawn', audioFilename: 'drawn.wav', engine: 'waveform', prompt: 'Glassy', createdAt: '2026-01-02T00:00:00Z' }],
    }]);
    renderAt('track-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Remix render-drawn' }));
    expect(await screen.findByTestId('location')).toHaveTextContent('/music/generate/render?trackId=track-1&engine=drawn');
  });
});

describe('<TracksManager> Audio-to-Video hand-off', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([{ ...TRACK, renders: [{ id: 'render-1', audioFilename: 'example take.mp3' }] }]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('deep-links the selected render into the Media Gen Audio-to-Video form', async () => {
    renderAt('track-1');
    fireEvent.click(await screen.findByTestId('send-to-video'));
    expect(screen.getByTestId('location')).toHaveTextContent('/media/video?mode=a2v&audioFilename=example%20take.mp3');
  });
});

// ConfirmButtonPair delete wiring (via useConfirmDelete) and the field-edit
// save path. The hook's own arm/disarm mechanics are unit-tested in
// useConfirmDelete.test.jsx; this covers TracksManager's INTEGRATION of it —
// that the trash button arms without calling the API, that the confirm/cancel
// buttons it renders drive deleteTrack with the exact track id (or not at
// all), and that a field edit reaches updateTrack with the exact payload.
describe('<TracksManager> delete confirm + save wiring', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('arms on the first click with no API call, then confirms with the exact track id', async () => {
    deleteTrack.mockResolvedValue({});
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));

    // Armed: the confirm pair replaces the trash button; no delete fired yet.
    const confirmGroup = await screen.findByRole('group', { name: 'Confirm delete track' });
    expect(within(confirmGroup).getByText('Delete this track?')).toBeInTheDocument();
    expect(deleteTrack).not.toHaveBeenCalled();

    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Yes, delete' }));

    expect(deleteTrack).toHaveBeenCalledTimes(1);
    expect(deleteTrack).toHaveBeenCalledWith('track-1', { silent: true });
    expect(await screen.findByTestId('location')).toHaveTextContent(/^\/music\/daw\/library$/);
  });

  it('disarms on Cancel without ever calling deleteTrack', async () => {
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');

    fireEvent.click(screen.getByRole('button', { name: /delete/i }));
    const confirmGroup = await screen.findByRole('group', { name: 'Confirm delete track' });

    fireEvent.click(within(confirmGroup).getByRole('button', { name: 'Cancel' }));

    // Disarmed: back to the plain trash button, confirm pair gone.
    expect(screen.queryByRole('group', { name: 'Confirm delete track' })).toBeNull();
    expect(screen.getByRole('button', { name: /delete/i })).toBeInTheDocument();
    expect(deleteTrack).not.toHaveBeenCalled();
  });

  it('saves an edited title with the exact update payload', async () => {
    updateTrack.mockResolvedValue({ ...TRACK, title: 'Example Song Updated' });
    renderAt('track-1');
    const titleInput = await screen.findByDisplayValue('Example Song');

    fireEvent.change(titleInput, { target: { value: 'Example Song Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(updateTrack).toHaveBeenCalledTimes(1));
    // `albumId` is dropped when unchanged from the loaded track (see
    // TracksManager's handleSave) — the exact-shape assertion pins that too.
    expect(updateTrack).toHaveBeenCalledWith(
      'track-1',
      {
        title: 'Example Song Updated',
        artistId: '',
        artist: '',
        lyrics: '',
        prompt: '',
        audioFilename: 'example.mp3',
      },
      { silent: true },
    );
  });
});

describe('<TracksManager> album picker', () => {
  beforeEach(() => {
    listAlbums.mockResolvedValue([{ id: 'album-1', title: 'Debut LP' }]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('keeps a linked album the fetched list no longer has selectable, instead of painting the select blank', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, albumId: 'retired-album' }]);
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');
    const select = screen.getByLabelText('Album');
    expect(select.value).toBe('retired-album');
    expect(within(select).getByRole('option', { name: 'Linked album (unavailable)' })).toBeTruthy();
  });

  it('does not add a synthetic option once the linked album is in the fetched list', async () => {
    listTracks.mockResolvedValue([{ ...TRACK, albumId: 'album-1' }]);
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');
    const select = screen.getByLabelText('Album');
    expect(select.value).toBe('album-1');
    expect(within(select).getAllByRole('option', { name: 'Debut LP' })).toHaveLength(1);
  });
});

// #8967: a Suno export is a manual import through the ordinary track upload —
// the open form is saved first so its style prompt + lyrics persist AND ride
// onto the imported take as provenance.
describe('<TracksManager> Suno export import', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('saves the form, then uploads the file tagged as a Suno export with its prompt and lyrics', async () => {
    updateTrack.mockResolvedValue({ ...TRACK, prompt: 'dreamy synth-pop', lyrics: 'la la la' });
    uploadTrackAudio.mockResolvedValue({ track: { ...TRACK, audioFilename: 'music-suno.mp3' } });
    renderAt('track-1');
    await waitFor(() => expect(screen.getByLabelText('Title').value).toBe('Example Song'));
    fireEvent.change(screen.getByLabelText(/^Prompt/), { target: { value: 'dreamy synth-pop' } });

    const file = new File(['ID3'], 'suno-song.mp3', { type: 'audio/mpeg' });
    fireEvent.change(screen.getByLabelText('Import Suno export audio'), { target: { files: [file] } });

    await waitFor(() => expect(uploadTrackAudio).toHaveBeenCalledTimes(1));
    expect(updateTrack).toHaveBeenCalledWith('track-1', expect.objectContaining({ prompt: 'dreamy synth-pop' }), { silent: true });
    const [targetId, fd] = uploadTrackAudio.mock.calls[0];
    expect(targetId).toBe('track-1');
    expect(fd.get('source')).toBe('suno');
    expect(fd.get('prompt')).toBe('dreamy synth-pop');
    expect(fd.get('lyrics')).toBe('la la la');
    expect(fd.get('track').name).toBe('suno-song.mp3');
  });
});

describe('<TracksManager> music library picker', () => {
  beforeEach(() => {
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('releases a pending library read on track switch and ignores it after returning to the same track', async () => {
    listTracks.mockResolvedValue([TRACK, { ...TRACK, id: 'track-2', title: 'Second Song' }]);
    let finishOld;
    let finishCurrent;
    listMusicLibrary
      .mockImplementationOnce(() => new Promise((resolve) => { finishOld = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishCurrent = resolve; }));
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');
    fireEvent.click(screen.getByRole('button', { name: /from library/i }));
    expect(screen.getByRole('button', { name: /from library/i })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: /Second Song/ }));
    await screen.findByDisplayValue('Second Song');
    expect(screen.getByRole('button', { name: /from library/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /Example Song/ }));
    await screen.findByDisplayValue('Example Song');
    fireEvent.click(screen.getByRole('button', { name: /from library/i }));

    await act(async () => finishOld({ tracks: [{ filename: 'old.mp3', label: 'Stale library result' }] }));
    expect(screen.getByRole('button', { name: /from library/i })).toBeDisabled();
    expect(screen.queryByText('Stale library result')).toBeNull();
    await act(async () => finishCurrent({ tracks: [{ filename: 'current.mp3', label: 'Current library result' }] }));
    expect(await screen.findByText('Current library result')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /from library/i })).toBeEnabled();
  });

  it('shows an error row with Retry when listing library fails, instead of claiming empty', async () => {
    listMusicLibrary.mockRejectedValueOnce(new Error('Library storage offline'));
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');

    const libraryButton = screen.getByRole('button', { name: /from library/i });
    fireEvent.click(libraryButton);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Could not load music library — Library storage offline');
    expect(screen.queryByText('The music library is empty — upload a track first.')).toBeNull();

    listMusicLibrary.mockResolvedValue({ tracks: [{ filename: 'song.mp3', label: 'Song Take 1' }] });
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry' }));
    await screen.findByText('Song Take 1');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('renders the empty copy when the library read succeeds with no tracks', async () => {
    listMusicLibrary.mockResolvedValue({ tracks: [] });
    renderAt('track-1');
    await screen.findByDisplayValue('Example Song');

    const libraryButton = screen.getByRole('button', { name: /from library/i });
    fireEvent.click(libraryButton);

    expect(await screen.findByText('The music library is empty — upload a track first.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});


describe('<TracksManager> stems', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('starts the chosen split, shows live progress, and offers each stem for playback, download and saving', async () => {
    const stream = { close: vi.fn() };
    const eventSource = vi.fn(function EventSource() { return stream; });
    vi.stubGlobal('EventSource', eventSource);
    listTracks.mockResolvedValue([TRACK]);
    listAlbums.mockResolvedValue([]);
    listMusicVideoMidiSources.mockResolvedValue([]);
    listTrackStems.mockResolvedValue({ modes: {}, active: [], renderId: 'active-take' });
    separateTrackStems.mockResolvedValue({ jobId: 'stem-job' });
    createTrack.mockResolvedValue({ id: 'track-stem', title: 'Example Song - Vocals', audioFilename: 'vocals.wav' });
    renderAt(TRACK.id);

    fireEvent.click(await screen.findByRole('button', { name: 'Stems' }));
    const split = await screen.findByLabelText('Split mode');
    expect(within(split).getAllByRole('option')).toHaveLength(3);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Separate stems' })).toBeEnabled());
    fireEvent.change(split, { target: { value: '6-stem' } });
    fireEvent.click(screen.getByRole('button', { name: 'Separate stems' }));
    expect(separateTrackStems).toHaveBeenCalledWith(TRACK.id, { mode: '6-stem', renderId: 'active-take' }, { silent: true });
    await waitFor(() => expect(eventSource).toHaveBeenCalledWith('/api/tracks/stems/separate/stem-job/events'));
    act(() => stream.onmessage({ data: JSON.stringify({ type: 'progress', stage: 'separating', percent: 40 }) }));
    expect(await screen.findByRole('progressbar', { name: 'Stem separation progress' })).toHaveAttribute('value', '40');

    const stems = Object.fromEntries(['vocals', 'drums', 'bass', 'guitar', 'piano', 'other'].map((name) => [name, `${name}.wav`]));
    act(() => stream.onmessage({ data: JSON.stringify({ type: 'complete', mode: '6-stem', stems }) }));
    for (const [name, filename] of Object.entries(stems)) {
      expect(await screen.findByLabelText(`Audition ${name}`)).toHaveAttribute('src', `/data/music/${filename}`);
      expect(screen.getByRole('link', { name: `Download ${name}` })).toHaveAttribute('download', filename);
    }
    fireEvent.click(screen.getByRole('button', { name: 'Save vocals as a track' }));
    expect(createTrack).toHaveBeenCalledWith({
      title: 'Example Song - Vocals', audioFilename: 'vocals.wav', artist: '', artistId: '',
    }, { silent: true });
    expect(await screen.findByRole('button', { name: 'Example Song - Vocals' })).toBeVisible();
  });
});
