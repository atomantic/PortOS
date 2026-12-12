import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from '../../lib/router/index.js';
import MusicCodeStudio, { STUDIO_STORAGE_KEY, codeSongTitle } from './MusicCodeStudio';
import { createTrack, getTrack } from '../../services/apiTracks.js';

const panel = vi.hoisted(() => ({ props: null }));

vi.mock('./CodePanel', () => ({
  default: (props) => {
    panel.props = props;
    return (
      <div data-testid="code-panel">
        <span data-testid="language">{props.initialLanguage || 'none'}</span>
        <span data-testid="demo">{String(props.loadDemo)}</span>
        <span data-testid="description">{props.description}</span>
        {props.briefField}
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

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Routes>
      <Route path="/music/:tab" element={<><LocationDisplay /><MusicCodeStudio /></>} />
      <Route path="/music/:tab/:id" element={<><LocationDisplay /><MusicCodeStudio /></>} />
    </Routes>
  </MemoryRouter>,
);

describe('<MusicCodeStudio>', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    panel.props = null;
  });

  it('passes the URL language and demo flag to the panel, on the default model', () => {
    renderAt('/music/code/synth?demo=1');
    expect(screen.getByTestId('language')).toHaveTextContent('synth');
    expect(screen.getByTestId('demo')).toHaveTextContent('true');
    expect(panel.props).toMatchObject({ providerId: 'provider-1', model: 'model-1', effort: 'medium' });
    expect(panel.props.storageKey).toBe(STUDIO_STORAGE_KEY);
    expect(STUDIO_STORAGE_KEY).not.toBe('portos.musicDesigner.strudelCode');
  });

  it('keeps a picked language and a loaded demo in the URL', async () => {
    renderAt('/music/code/synth?demo=1');
    act(() => panel.props.onDemoLoaded());
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/code\/synth$/));
    act(() => panel.props.onLanguageChange('tonejs'));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/code/tonejs'));
    expect(screen.getByTestId('language')).toHaveTextContent('tonejs');
  });

  it('loads the exact take and passes its recorded language and code to the editor', async () => {
    const song = { title: 'Daily Synth Sketch', language: 'synth', code: 'saved sketch source', trackId: 'track-1' };
    getTrack.mockResolvedValue({ title: song.title, renders: [
      { id: 'take-other', codeProvenance: { language: 'tonejs', source: 'other source' } },
      { id: 'take-1', codeProvenance: { language: song.language, source: song.code } },
    ] });
    renderAt('/music/code/synth?trackId=track-1&renderId=take-1');
    await waitFor(() => expect(panel.props.remixSong).toEqual(song));
    expect(getTrack).toHaveBeenCalledWith('track-1', { silent: true });
  });

  it('leaves the editor alone and shows a notice when an older take has no stored code', async () => {
    getTrack.mockResolvedValue({ renders: [{ id: 'legacy-take' }] });
    renderAt('/music/code/tonejs?trackId=track-1&renderId=legacy-take');
    expect(await screen.findByText('This take has no stored code.')).toBeInTheDocument();
    expect(panel.props.initialLanguage).toBeNull();
    expect(panel.props.remixSong).toBeNull();
    expect(panel.props.trackId).toBeNull();
  });

  it('creates the track only when a take is saved, titled from the brief', async () => {
    createTrack.mockResolvedValue({ id: 'track-1' });
    renderAt('/music/code');
    expect(createTrack).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Ask for a change to this track'), { target: { value: 'Night drive\nwith filtered chords' } });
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

  it('saves a library song to the track it came from, and a demo to a new track under its name', async () => {
    createTrack.mockResolvedValue({ id: 'track-new' });
    renderAt('/music/code');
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
    renderAt('/music/code');
    let failure;
    let id;
    await act(async () => {
      failure = await panel.props.resolveTrackId().catch((error) => error);
      id = await panel.props.resolveTrackId();
    });
    expect(failure?.message).toBe('offline');
    expect(id).toBe('track-2');
  });

  it('falls back to a plain title for an empty brief', () => {
    expect(codeSongTitle('  \n ')).toBe('Code song');
  });
});
