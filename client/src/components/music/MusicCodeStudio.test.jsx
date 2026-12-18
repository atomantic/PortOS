import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../lib/router/index.js';
import MusicCodeStudio, { STUDIO_STORAGE_KEY, codeSongTitle } from './MusicCodeStudio';
import { copyToClipboard } from '../../lib/clipboard.js';
import { createTrack, getTrack } from '../../services/apiTracks.js';
import { createDawSession } from '../../services/apiDaw.js';

const panel = vi.hoisted(() => ({ props: null, code: '', language: 'synth' }));

vi.mock('../../lib/clipboard.js', () => ({ copyToClipboard: vi.fn() }));
vi.mock('./CodePanel', () => ({
  supportsCodeLanguage: (language) => ['synth', 'walzer', 'tonejs', 'supercollider'].includes(language),
  default: (props) => {
    panel.props = props;
    return (
      <div data-testid="code-panel">
        <span data-testid="language">{props.initialLanguage || 'none'}</span>
        <span data-testid="demo">{String(props.loadDemo)}</span>
        <span data-testid="description">{props.description}</span>
        {props.briefField({ hasCode: true })}
        {props.songLink}
        {panel.code && props.codeActions?.({ code: panel.code, language: panel.language, hasCode: true, locked: false })}
      </div>
    );
  },
}));
vi.mock('../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>runs on</span> }));
vi.mock('../../hooks/useDefaultModel', () => ({
  default: () => ({}),
  defaultModelSelection: () => ({ providerId: 'provider-1', model: 'model-1', effort: 'medium' }),
}));
vi.mock('../../services/apiTracks.js', () => ({ createTrack: vi.fn(), getTrack: vi.fn() }));
vi.mock('../../services/apiDaw.js', () => ({ createDawSession: vi.fn(), listDawProjects: vi.fn(async () => ({ sessions: [], library: [] })) }));

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/music/:tab" element={<><LocationDisplay /><MusicCodeStudio /></>} />
      <Route path="/music/daw/code/:language/:trackId/:renderId" element={<><LocationDisplay /><MusicCodeStudio /></>} />
      <Route path="/music/daw/code/:language" element={<><LocationDisplay /><MusicCodeStudio /></>} />
      <Route path="/music/:tab/:id" element={<><LocationDisplay /><MusicCodeStudio /></>} />
    </Routes>
  </MemoryRouter>,
);

describe('<MusicCodeStudio>', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    panel.props = null;
    panel.code = '';
    panel.language = 'synth';
  });

  it('passes the URL language and demo flag to the panel, on the default model', async () => {
    await act(async () => { renderAt('/music/daw/code/synth?demo=1'); });
    expect(screen.getByTestId('language')).toHaveTextContent('synth');
    expect(screen.getByTestId('demo')).toHaveTextContent('true');
    expect(panel.props).toMatchObject({ providerId: 'provider-1', model: 'model-1', effort: 'medium' });
    expect(panel.props.storageKey).toBe(STUDIO_STORAGE_KEY);
    expect(STUDIO_STORAGE_KEY).not.toBe('portos.musicDesigner.strudelCode');
  });

  it('keeps a picked language and a loaded demo in the URL', async () => {
    renderAt('/music/daw/code/synth?demo=1');
    act(() => panel.props.onDemoLoaded());
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw\/code\/synth$/));
    act(() => panel.props.onLanguageChange('tonejs'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/code/tonejs'));
    expect(screen.getByTestId('language')).toHaveTextContent('tonejs');
  });

  it('loads the exact take and passes its recorded language and code to the editor', async () => {
    const song = { title: 'Daily Synth Sketch', language: 'synth', code: 'saved sketch source', trackId: 'track-1', renderId: 'take-1' };
    getTrack.mockResolvedValue({ title: song.title, renders: [
      { id: 'take-other', codeProvenance: { language: 'tonejs', source: 'other source' } },
      { id: 'take-1', codeProvenance: { language: song.language, source: song.code } },
    ] });
    renderAt('/music/daw/code/synth/track-1/take-1');
    await waitFor(() => expect(panel.props.remixSong).toEqual(song));
    expect(getTrack).toHaveBeenCalledWith('track-1', { silent: true });
  });

  it('updates the address from a library selection, copies the exact take, and clears it for a new track', async () => {
    renderAt('/music/daw/code/synth');
    act(() => panel.props.onSongLoaded({ title: 'Saved song', trackId: 'track-1', renderId: 'take-2', language: 'synth' }, 'synth'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/code/synth/track-1/take-2'));
    expect(getTrack).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Copy track link' }));
    expect(copyToClipboard).toHaveBeenCalledWith(`${window.location.origin}/music/daw/code/synth/track-1/take-2`, 'Track link copied');
    act(() => panel.props.onSongLoaded({ title: '', trackId: null }, 'synth'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw\/code\/synth$/));
    expect(screen.queryByRole('button', { name: 'Copy track link' })).toBeNull();
  });

  it('keeps a rendered take in the DAW and offers its exact audio to the arrangement', async () => {
    renderAt('/music/daw/code/tonejs');
    act(() => panel.props.onRendered({ id: 'track-3', title: 'New take', audioFilename: 'mix.wav', renders: [
      { id: 'mix-1', audioFilename: 'mix.wav', codeProvenance: { language: 'tonejs' } },
    ] }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/code/tonejs/track-3/mix-1'));
    expect(screen.getByRole('link', { name: 'Open project' })).toHaveAttribute('href', '/music/daw/track/track-3');
    expect(getTrack).not.toHaveBeenCalled();
    expect(createDawSession).not.toHaveBeenCalled();
  });

  it('upgrades an old remix URL using the recorded language without reloading the editor', async () => {
    getTrack.mockResolvedValue({ title: 'Old waltz', renders: [{ id: 'take-1', codeProvenance: { language: 'walzer', source: 'score' } }] });
    renderAt('/music/daw/code/tonejs?trackId=track-1&renderId=take-1');
    await waitFor(() => expect(panel.props.remixSong).toBeTruthy());
    act(() => panel.props.onSongLoaded({ ...panel.props.remixSong, language: 'synth' }, 'synth'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw\/code\/synth\/track-1\/take-1$/));
    expect(getTrack).toHaveBeenCalledTimes(1);
  });

  it('offers a way back when the linked take is gone', async () => {
    getTrack.mockResolvedValue({ renders: [] });
    renderAt('/music/daw/code/synth/track-1/deleted');
    expect(await screen.findByText('Could not load this take.')).toBeInTheDocument();
    expect(panel.props.disabled).toBe(true);
    fireEvent.click(screen.getByRole('link', { name: 'Start a new track' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw\/code$/));
    expect(panel.props.disabled).toBe(false);
  });

  it('leaves the editor alone and shows a notice when an older take has no stored code', async () => {
    getTrack.mockResolvedValue({ renders: [{ id: 'legacy-take' }] });
    renderAt('/music/daw/code/tonejs?trackId=track-1&renderId=legacy-take');
    expect(await screen.findByText('This take has no stored code.')).toBeInTheDocument();
    expect(panel.props.initialLanguage).toBeNull();
    expect(panel.props.remixSong).toBeNull();
    expect(panel.props.trackId).toBeNull();
  });

  it('creates the track only when a take is saved, titled from the brief', async () => {
    createTrack.mockResolvedValue({ id: 'track-1' });
    renderAt('/music/daw/code');
    expect(createTrack).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Describe the track you want to create'), { target: { value: 'Night drive\nwith filtered chords' } });
    expect(screen.getByTestId('description')).toHaveTextContent('Night drive');
    let first;
    let second;
    await act(async () => {
      first = await panel.props.resolveTrackId();
      second = await panel.props.resolveTrackId();
    });
    expect([first, second]).toEqual(['track-1', 'track-1']);
    expect(createTrack).toHaveBeenCalledTimes(1);
    expect(createTrack).toHaveBeenCalledWith({ title: 'Night drive' }, { silent: true });
  });

  it('saves a new SuperCollider track with the supplied title instead of the brief', async () => {
    createTrack.mockResolvedValue({ id: 'track-3' });
    renderAt('/music/daw/code/supercollider');
    fireEvent.change(screen.getByLabelText('Describe the track you want to create'), { target: { value: 'Detuned bass and tape hiss' } });
    fireEvent.change(screen.getByLabelText('Track title (optional)'), { target: { value: '  Cold Circuit  ' } });
    expect(panel.props.title).toBe('Cold Circuit');
    expect(createTrack).not.toHaveBeenCalled();
    await act(async () => { await panel.props.resolveTrackId(); });
    expect(createTrack).toHaveBeenCalledWith({ title: 'Cold Circuit' }, { silent: true });
  });

  it('saves a library song to the track it came from, and a demo to a new track under its name', async () => {
    createTrack.mockResolvedValue({ id: 'track-new' });
    renderAt('/music/daw/code');
    expect(panel.props.layout).toBe('studio');
    act(() => panel.props.onSongLoaded({ title: 'Saved song', trackId: 'track-9' }));
    expect(panel.props.trackId).toBe('track-9');
    // An existing track keeps its own title.
    expect(panel.props.title).toBe('');

    act(() => panel.props.onSongLoaded({ title: 'Shipped demo', trackId: null }));
    expect(panel.props.trackId).toBeNull();
    expect(panel.props.title).toBe('Shipped demo');
    await act(async () => { await panel.props.resolveTrackId(); });
    expect(createTrack).toHaveBeenCalledWith({ title: 'Shipped demo' }, { silent: true });
  });

  it('retries track creation after a failure', async () => {
    createTrack.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ id: 'track-2' });
    renderAt('/music/daw/code');
    let failure;
    let id;
    await act(async () => {
      failure = await panel.props.resolveTrackId().catch((error) => error);
      id = await panel.props.resolveTrackId();
    });
    expect(failure?.message).toBe('offline');
    expect(id).toBe('track-2');
  });

  it('opens the Synth code in a new DAW session at its own tempo, only when asked', async () => {
    panel.code = 'import { note, song } from "portos-synth";\nexport default song({ bpm: 96, bars: 2 }, { lead: note("c4") });';
    createDawSession.mockResolvedValue({ id: 'daw-1' });
    renderAt('/music/daw/code/synth');
    fireEvent.change(screen.getByLabelText('Track title (optional)'), { target: { value: 'Night bass' } });
    expect(createDawSession).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Arrange source' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-1'));
    expect(createDawSession).toHaveBeenCalledWith({
      title: 'Night bass', bpm: 96,
      lanes: [expect.objectContaining({ kind: 'synth', name: 'Night bass', synthSource: panel.code, clips: [] })],
    }, { silent: true });
  });

  it('opens SuperCollider code as a lane the DAW renders', async () => {
    panel.code = 'Pbind(\\degree, Pseq([0, 2], inf))';
    panel.language = 'supercollider';
    createDawSession.mockResolvedValue({ id: 'daw-2' });
    renderAt('/music/daw/code/supercollider');
    fireEvent.click(screen.getByRole('button', { name: 'Arrange source' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-2'));
    expect(createDawSession.mock.calls[0][0]).toMatchObject({
      bpm: 120, lanes: [expect.objectContaining({ kind: 'supercollider', scSource: panel.code, clips: [] })],
    });
  });

  it('offers no DAW handoff for code the DAW cannot render', async () => {
    panel.code = 'play(60)';
    panel.language = 'tonejs';
    await act(async () => { renderAt('/music/daw/code/tonejs'); });
    expect(screen.queryByRole('button', { name: 'Arrange source' })).not.toBeInTheDocument();
  });

  it('falls back to a plain title for an empty brief', () => {
    expect(codeSongTitle('  \n ')).toBe('Code song');
  });
});
