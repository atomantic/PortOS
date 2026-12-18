import { Suspense } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import DawStudio from './DawStudio';
import {
  bounceDawSession, createDawSession, getDawSession, importDawBundle, importDawTrack, listDawSessions, openDawTrackProject, patchDawSession,
} from '../../../services/apiDaw.js';
import { useSseProgress } from '../../../hooks/useSseProgress';
import { createTrack, getTrack, listMusicLibrary, searchTrackSummaries, saveSuperColliderTake, uploadTrackAudio } from '../../../services/apiTracks.js';
import { previewMusicCode, renderSuperCollider, writeMusicCode } from '../../../services/apiMusic.js';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';

vi.mock('../../../services/apiDaw.js', () => ({
  listDawSessions: vi.fn(async () => []),
  listDawProjects: vi.fn(async () => ({ sessions: await listDawSessions(), library: [] })),
  openDawTrackProject: vi.fn(), getDawSession: vi.fn(), createDawSession: vi.fn(), patchDawSession: vi.fn(),
  deleteDawSession: vi.fn(), exportDawBundle: vi.fn(), importDawBundle: vi.fn(), importDawTrack: vi.fn(), bounceDawSession: vi.fn(), cancelDawBounce: vi.fn(),
  dawBounceEventsUrl: (jobId) => `/api/daw/bounces/${jobId}/events`,
}));
vi.mock('../../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../../hooks/useSseProgress', () => ({
  useSseProgress: vi.fn(() => ({ latest: null, closed: false })),
  isTerminalSseFrame: (frame) => ['complete', 'error', 'canceled'].includes(frame?.type),
}));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({
  // The audio-intelligence panel reads the rest of the module only for a clip from a library track.
  ...(await importOriginal()),
  getTrack: vi.fn(), searchTrackSummaries: vi.fn(async () => ({ items: [], total: 0 })), listTrackSummaries: vi.fn(async () => []), listMusicLibrary: vi.fn(async () => []), trackAudioUrl: (name) => `/data/music/${name}`,
  createTrack: vi.fn(), uploadTrackAudio: vi.fn(), saveSuperColliderTake: vi.fn(), TRACK_PROMPT_MAX: 8000,
}));
vi.mock('../../../hooks/useDefaultModel', () => ({
  default: () => ({}),
  defaultModelSelection: () => ({ providerId: 'picked', model: 'model', effort: 'medium' }),
}));
vi.mock('../../models/DefaultModelWidget', () => ({ DefaultModelRunsOn: () => <span>Runs on default</span> }));
vi.mock('../../../services/apiMusic.js', () => ({
  writeMusicCode: vi.fn(), previewMusicCode: vi.fn(async () => ({})),
  renderSuperCollider: vi.fn(), cancelSuperColliderRender: vi.fn(async () => ({})),
  superColliderRenderEventsUrl: (jobId) => `/api/music/supercollider/renders/${jobId}/events`,
}));
// The generator panel has its own suite; here it stands in for a finished generation.
vi.mock('../MusicGenPanel', () => ({
  default: ({ prompt, onGenerated }) => (
    <button type="button" onClick={() => onGenerated({ id: 'track-ai', audioFilename: 'keys-2.wav', renders: [
      { id: 'take-1', audioFilename: 'keys-1.wav' }, { id: 'take-2', audioFilename: 'keys-2.wav' },
    ] })}>Generate {prompt}</button>
  ),
}));

// The sandboxed compile frame never runs in jsdom; each test decides what the browser compile returns.
const compiler = vi.hoisted(() => ({ compile: null }));
vi.mock('./useDawSynthCompiler', async (importOriginal) => ({
  ...(await importOriginal()),
  default: () => ({ frameProps: { title: 'Synth lane compiler' }, compile: compiler.compile }),
}));

const engine = vi.hoisted(() => ({ current: null }));
vi.mock('./dawAudioEngine.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createDawEngine: () => {
      engine.current = {
        setSession: vi.fn(), setBuffer: vi.fn(), decode: vi.fn(async () => ({ duration: 8, length: 8, numberOfChannels: 1, getChannelData: () => new Float32Array(8) })),
        start: vi.fn(async () => {}), resume: vi.fn(async () => {}), pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
        position: vi.fn(() => 3), loops: () => 0, analyser: () => null, setTrackLevel: vi.fn(), trackPeaks: () => [0],
        lanePeak: () => 0, dispose: vi.fn(), setLiveSynth: vi.fn(async () => true), liveSynth: vi.fn(() => ({ setRemix: vi.fn() })),
      };
      return engine.current;
    },
  };
});

const SESSION_ID = 'daw-11111111-2222-4333-8444-555555555555';
const blankStrip = { pan: 0, eq: { lowDb: 0, midDb: 0, highDb: 0 }, muted: false, solo: false };
const session = () => ({
  id: SESSION_ID, title: 'Night drive', trackId: null, bpm: 120, timeSignature: [4, 4], key: null, bars: 8, sampleRate: 48000,
  loopRange: null, sections: [], groups: [], ingredients: [], createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z', deleted: false,
  master: { gainDb: 0, limiterTruePeak: true, targetLufs: null, preserveDynamics: false, eq: { lowDb: 0, midDb: 0, highDb: 0 } },
  lanes: [{
    id: 'lane-vox', name: 'Vocal', kind: 'audio', gainDb: 0, duckAmount: 0, ...blankStrip,
    clips: [{ id: 'clip-1', label: 'Verse', audioFilename: 'verse.wav', startSec: 2, durationSec: 4, inSec: 0, outSec: 4, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false }],
  }],
});

function LocationDisplay() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Suspense fallback={<p>loading</p>}>
      <Routes>
        <Route path="/music/:tab" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/daw/track/:trackId" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/:tab/:id" element={<><LocationDisplay /><DawStudio /></>} />
      </Routes>
    </Suspense>
  </MemoryRouter>,
);

describe('<DawStudio>', () => {
  beforeEach(() => {
    searchTrackSummaries.mockResolvedValue({ items: [], total: 0 });
    compiler.compile = vi.fn(() => new Promise(() => {}));
    globalThis.fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
    patchDawSession.mockImplementation(async (_id, body) => ({ ...session(), ...body }));
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useSseProgress.mockImplementation(() => ({ latest: null, closed: false }));
  });

  it('exports and imports a session bundle from the session list', async () => {
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' }]);
    importDawBundle.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');
    fireEvent.click(await screen.findByText('Export bundle', { selector: 'summary' }));
    expect(screen.getByRole('link', { name: 'Download bundle (preview)' })).toHaveAttribute('href', `/api/daw/sessions/${SESSION_ID}/bundle-stream`);
    fireEvent.click(screen.getByText('Project bundles (preview)', { selector: 'summary' }));
    expect(screen.getByText(/External artist portraits and album covers/)).toBeVisible();
    const file = new File(['bundle'], 'test.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByLabelText('Import DAW bundle'), { target: { files: [file] } });
    await waitFor(() => expect(importDawBundle).toHaveBeenCalledWith(file, { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
  });

  it('does not compile imported live Synth source when opening the session', async () => {
    engine.current = null;
    getDawSession.mockResolvedValue({ ...session(), importedCodeInert: true, lanes: [{
      ...session().lanes[0], kind: 'synth', synthSource: 'export default 1;', clips: [],
    }] });
    renderAt(`/music/daw/${SESSION_ID}`);
    await screen.findByDisplayValue('Night drive');
    await waitFor(() => expect(engine.current).not.toBeNull());
    await act(async () => {});
    expect(compiler.compile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'PortOS Synth' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Synth lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    expect(within(inspector).getByText(/Imported source is kept as text/)).toBeInTheDocument();
    expect(within(inspector).queryByRole('button', { name: 'AI code editor' })).not.toBeInTheDocument();
    expect(compiler.compile).not.toHaveBeenCalled();
  });

  it('keeps the new SuperCollider writer and render disabled for imported sessions', async () => {
    getDawSession.mockResolvedValue({ ...session(), importedCodeInert: true });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'SuperCollider' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add SuperCollider lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    expect(within(inspector).queryByRole('button', { name: 'AI code editor' })).not.toBeInTheDocument();
    expect(within(inspector).getByRole('button', { name: /render/i })).toBeDisabled();
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('lists sessions and opens a newly created one', async () => {
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' }]);
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-99999999-2222-4333-8444-555555555555' });
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    expect(await screen.findByRole('link', { name: /Night drive/ })).toHaveAttribute('href', `/music/daw/${SESSION_ID}`);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Sketch' } });
    fireEvent.click(screen.getByRole('button', { name: 'New project' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-99999999'));
    expect(createDawSession).toHaveBeenCalledWith({ title: 'Sketch', bpm: 120 }, { silent: true });
  });

  it('finds older exact code takes and legacy audio directly from the DAW', async () => {
    listDawSessions.mockResolvedValue([]);
    const tracks = [
      { id: 'song', title: 'Tape score', audioFilename: 'new.wav', renders: [
        { id: 'old', audioFilename: 'old.wav', codeProvenance: { language: 'walzer', source: 'score' } },
        ...Array.from({ length: 7 }, (_, i) => ({ id: `new-${i}`, audioFilename: 'new.wav' })),
      ] },
      { id: 'field', title: 'Field recording', audioFilename: 'field.wav', renders: [] },
    ];
    searchTrackSummaries.mockResolvedValue({ items: tracks.map(({ id, title }) => ({ id, title })), total: 2 });
    getTrack.mockImplementation(async (id) => tracks.find((row) => row.id === id));
    renderAt('/music/daw');
    const search = screen.getByRole('combobox', { name: 'Search tracks' });
    expect(searchTrackSummaries).not.toHaveBeenCalled();
    fireEvent.focus(search);
    fireEvent.change(search, { target: { value: 'Tape score' } });
    await waitFor(() => expect(searchTrackSummaries).toHaveBeenCalledWith({ q: 'Tape score', limit: 30 }, { silent: true }));
    fireEvent.keyDown(search, { key: 'Enter' });
    const codeLink = await screen.findByRole('link', { name: 'Edit code for Tape score take old' });
    expect(codeLink).toHaveAttribute('href', '/music/daw/code/synth/song/old');
    expect(screen.getByRole('link', { name: 'Arrange audio for Tape score take old' })).toHaveAttribute('href', '/music/daw/new?trackId=song&renderId=old');
    fireEvent.focus(search);
    fireEvent.click(await screen.findByRole('option', { name: 'Field recording' }));
    expect(await screen.findByRole('link', { name: 'Arrange audio for Field recording' })).toHaveAttribute('href', '/music/daw/new?trackId=field');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(createDawSession).not.toHaveBeenCalled();
  });

  it('opens an unattached library file and creates its arrangement in one request', async () => {
    listDawSessions.mockResolvedValue([]);
    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'room tone.wav', label: 'Room tone' }] });
    createDawSession.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');
    fireEvent.click(await screen.findByRole('button', { name: 'Browse audio files' }));
    fireEvent.click(await screen.findByRole('link', { name: 'Arrange audio file room tone.wav' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Create with this take' }));
    await waitFor(() => expect(createDawSession).toHaveBeenCalledWith({
      title: 'room tone.wav', bpm: 120, source: { libraryFilename: 'room tone.wav' },
    }, { silent: true }));
    expect(importDawTrack).not.toHaveBeenCalled();
  });

  it('loads the session onto the engine, autosaves an edit, and undoes it', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);

    expect(await screen.findByRole('button', { name: 'Clip Verse' })).toBeInTheDocument();
    await waitFor(() => expect(engine.current.setSession).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION_ID })));
    await waitFor(() => expect(engine.current.setBuffer).toHaveBeenCalledWith('verse.wav', expect.anything()));
    expect(globalThis.fetch).toHaveBeenCalledWith('/data/music/verse.wav');

    const bpm = screen.getByLabelText('BPM');
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    await waitFor(() => expect(patchDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({ bpm: 96 }), { silent: true }), { timeout: 2000 });
    expect(patchDawSession.mock.calls[0][1]).not.toHaveProperty('id');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({ bpm: 120 }), { silent: true }), { timeout: 2000 });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('asks before leaving a session whose save failed, and leaving sends the edit again', async () => {
    getDawSession.mockResolvedValue(session());
    listDawSessions.mockResolvedValue([]);
    patchDawSession.mockRejectedValueOnce(new Error('Server unavailable'));
    await act(async () => { renderAt(`/music/daw/${SESSION_ID}`); });
    expect(await screen.findByRole('button', { name: 'Clip Verse' })).toBeInTheDocument();

    const bpm = screen.getByLabelText('BPM');
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    expect(bpm).toHaveValue(96);
    expect(await screen.findByText('Save failed', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(patchDawSession).toHaveBeenCalledTimes(1);
    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);

    fireEvent.change(screen.getByRole('combobox', { name: 'Open DAW project' }), { target: { value: 'manage' } });
    expect(screen.getByRole('button', { name: 'Leave' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`);

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
    expect(patchDawSession).toHaveBeenCalledTimes(2);
    expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({ bpm: 96 }), { silent: true });
  });

  it('opens a library track as a project without a creation form', async () => {
    openDawTrackProject.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw/track/track-fixture');
    expect(await screen.findByDisplayValue('Night drive')).toBeInTheDocument();
    expect(openDawTrackProject).toHaveBeenCalledWith('track-fixture', { silent: true });
    expect(createDawSession).not.toHaveBeenCalled();
    expect(screen.queryByRole('form', { name: 'New DAW project' })).not.toBeInTheDocument();
  });

  it('opens another saved project directly from the editor', async () => {
    const nextId = 'daw-99999999-2222-4333-8444-555555555555';
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive' }, { id: nextId, title: 'Morning edit' }]);
    getDawSession.mockImplementation(async (id) => id === nextId ? { ...session(), id, title: 'Morning edit' } : session());
    renderAt(`/music/daw/${SESSION_ID}`);
    const loader = await screen.findByRole('combobox', { name: 'Open DAW project' });
    expect(await screen.findByRole('option', { name: 'Morning edit' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: 'Night drive' })).not.toBeInTheDocument();
    fireEvent.change(loader, { target: { value: nextId } });
    expect(await screen.findByDisplayValue('Morning edit')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${nextId}`);
  });

  it('sends a failed pending edit when the session unmounts without a running autosave timer', async () => {
    getDawSession.mockResolvedValue(session());
    patchDawSession.mockRejectedValueOnce(new Error('Server unavailable'));
    // Let the initial session and its input synchronization settle before editing.
    let view;
    await act(async () => { view = renderAt(`/music/daw/${SESSION_ID}`); });
    expect(await screen.findByRole('button', { name: 'Clip Verse' })).toBeInTheDocument();

    const bpm = screen.getByLabelText('BPM');
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    expect(bpm).toHaveValue(96);
    expect(await screen.findByText('Save failed', {}, { timeout: 2000 })).toBeInTheDocument();

    view.unmount();
    await waitFor(() => expect(patchDawSession).toHaveBeenCalledTimes(2));
    expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({ bpm: 96 }), { silent: true });
  });

  it('leaves a saved session without asking or warning the tab', async () => {
    getDawSession.mockResolvedValue(session());
    listDawSessions.mockResolvedValue([]);
    renderAt(`/music/daw/${SESSION_ID}`);
    expect(await screen.findByRole('button', { name: 'Clip Verse' })).toBeInTheDocument();
    const saved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);

    fireEvent.change(screen.getByRole('combobox', { name: 'Open DAW project' }), { target: { value: 'manage' } });
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
    expect(screen.queryByRole('button', { name: 'Leave' })).not.toBeInTheDocument();
  });

  it('splits and duplicates the selected clip from the keyboard', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    const clip = await screen.findByRole('button', { name: 'Clip Verse' });
    fireEvent.pointerDown(clip, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(clip, { clientX: 100, pointerId: 1 });
    expect(await screen.findByRole('region', { name: 'Clip inspector' })).toBeInTheDocument();

    // The fake playhead sits at 3 s, one second into the clip.
    act(() => { fireEvent.keyDown(window, { key: 's' }); });
    await waitFor(() => {
      const lanes = patchDawSession.mock.calls.at(-1)?.[1].lanes;
      expect(lanes?.[0].clips.map(({ startSec, durationSec, inSec }) => [startSec, durationSec, inSec])).toEqual([[2, 1, 0], [3, 3, 1]]);
    }, { timeout: 2000 });

    act(() => { fireEvent.keyDown(window, { key: 'd' }); });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[0].clips).toHaveLength(3), { timeout: 2000 });
  });

  it('hands a track take to an existing session as a new lane', async () => {
    getTrack.mockResolvedValue({ id: 'track-1', title: 'Hook demo' });
    listDawSessions.mockResolvedValue([{ id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' }]);
    importDawTrack.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw/new?trackId=track-1&renderId=render-2');

    expect(await screen.findByRole('heading', { name: /Hook demo/ })).toBeInTheDocument();
    const row = (await screen.findByText('Night drive')).closest('li');
    fireEvent.click(within(row).getByRole('button', { name: /Add lane/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
    expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-1', renderId: 'render-2' }, { silent: true });
  });

  it('adds a Synth lane, plays its browser compile live and bounces that compiled score', async () => {
    getDawSession.mockResolvedValue(session());
    bounceDawSession.mockResolvedValue({ jobId: 'job-synth' });
    // What useDawSynthCompiler resolves: the page's validated score plus the frame's plain score.
    compiler.compile = vi.fn(async (source) => {
      const raw = compileSongSynth(source);
      return { ...validateSynthScore({ score: raw }, source), raw };
    });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'PortOS Synth' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Synth lane' }));

    await waitFor(() => {
      const lanes = patchDawSession.mock.calls.at(-1)?.[1].lanes;
      expect(lanes?.map(({ kind }) => kind)).toEqual(['audio', 'synth']);
    }, { timeout: 2000 });
    const synthLane = patchDawSession.mock.calls.at(-1)[1].lanes[1];
    expect(synthLane.synthSource).toContain('bpm: 120');
    await waitFor(() => expect(engine.current.setLiveSynth).toHaveBeenCalledWith(synthLane.id, expect.objectContaining({ ok: true })));
    expect(await screen.findByText(/One 8\.0 s pass from bar 1/)).toBeInTheDocument();
    // Nothing is rendered on the server just to hear or draw the lane.
    expect(engine.current.setBuffer).not.toHaveBeenCalledWith(`synth:${synthLane.id}`, expect.anything());

    useSseProgress.mockImplementation((url) => (url
      ? { latest: { type: 'complete', result: { audioFilename: 'mix.wav', durationSec: 8 } }, closed: true }
      : { latest: null, closed: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Bounce' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));
    await waitFor(() => expect(bounceDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
      synthScores: { [synthLane.id]: compileSongSynth(synthLane.synthSource) },
    }), { silent: true }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Done' }));

    // A blurred edit is one undoable change and one new compile; a failure keeps the last version and holds the bounce.
    const editor = screen.getByLabelText('PortOS Synth source');
    fireEvent.change(editor, { target: { value: 'export default 1;' } });
    fireEvent.blur(editor);
    const inspector = screen.getByRole('region', { name: 'Lane inspector' });
    const alert = await within(inspector).findByRole('alert', {}, { timeout: 2000 });
    expect(alert).toHaveTextContent('The last version keeps playing.');
    expect(compiler.compile).toHaveBeenLastCalledWith('export default 1;');
    fireEvent.click(screen.getByRole('button', { name: 'Bounce' }));
    const held = await screen.findByRole('dialog');
    expect(within(held).getByText(/Synth lane “Synth” does not compile/)).toBeInTheDocument();
    expect(within(held).getByRole('button', { name: 'Bounce' })).toBeDisabled();
  });

  it('adds a mix bus from the mixer and clears lane routing when it is removed', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    const mixer = await screen.findByRole('region', { name: 'Mixer' });
    fireEvent.click(within(mixer).getByRole('button', { name: /Bus/ }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].groups).toEqual([
      expect.objectContaining({ name: 'Bus 1', gainDb: 0, muted: false }),
    ]), { timeout: 2000 });
    fireEvent.click(within(mixer).getByRole('checkbox', { name: 'True-peak limiter' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].master.limiterTruePeak).toBe(false), { timeout: 2000 });

    fireEvent.click(within(mixer).getByRole('button', { name: 'Remove Bus 1' }));
    fireEvent.click(within(mixer).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].groups).toEqual([]), { timeout: 2000 });
  });

  it('saves pending edits, bounces stems of the loop range and lists the files', async () => {
    getDawSession.mockResolvedValue({ ...session(), loopRange: { startSec: 2, endSec: 6 } });
    bounceDawSession.mockResolvedValue({ jobId: 'job-1' });
    useSseProgress.mockImplementation((url) => (url ? {
      latest: { type: 'complete', result: { audioFilename: 'mix.flac', durationSec: 4, trackId: 'track-9', stems: [{ id: 'lane-vox', kind: 'lane', audioFilename: 'vox.flac' }] } },
      closed: true,
    } : { latest: null, closed: false }));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Bounce' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(/Mix and every lane/));
    fireEvent.click(within(dialog).getByLabelText(/Loop range/));
    fireEvent.change(within(dialog).getByLabelText('Format'), { target: { value: 'flac' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));

    await waitFor(() => expect(bounceDawSession).toHaveBeenCalledWith(SESSION_ID, {
      format: 'flac', scope: 'stems', range: { startSec: 2, endSec: 6 }, createTrackTitle: 'Night drive',
    }, { silent: true }));
    expect(useSseProgress).toHaveBeenCalledWith('/api/daw/bounces/job-1/events', { enabled: true });
    const done = await within(dialog).findByText(/Bounced 0:04/);
    expect(within(done.closest('div')).getByRole('link', { name: 'the track' })).toHaveAttribute('href', '/music/daw/library/track-9');
    const downloads = within(dialog).getAllByRole('link', { name: /Download/ }).map((link) => link.getAttribute('href'));
    expect(downloads).toEqual(['/data/music/mix.flac', '/data/music/vox.flac']);
    expect(within(dialog).getByText('Lane Vocal')).toBeInTheDocument();
    // The track the bounce was saved to becomes the session's output track.
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].trackId).toBe('track-9'), { timeout: 2000 });
  });

  it('plays a Synth lane live, edits it from the Synth studio with undo, and compares the output track takes', async () => {
    getDawSession.mockResolvedValue({ ...session(), trackId: 'track-1' });
    getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);

    // The mixer measures the session's output track; with no editor score there is no mix to capture.
    const mixer = await screen.findByRole('region', { name: 'Mixer' });
    expect(within(mixer).getByText('Listen & compare · render analysis')).toBeInTheDocument();
    expect(within(mixer).queryByRole('button', { name: /Measure mix/ })).toBeNull();
    fireEvent.click(within(mixer).getByRole('button', { name: 'Load saved takes' }));
    expect(await within(mixer).findByText('No saved takes.')).toBeInTheDocument();
    expect(getTrack).toHaveBeenCalledWith('track-1', { silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'PortOS Synth' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Synth lane' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes).toHaveLength(2), { timeout: 2000 });
    const synthLane = patchDawSession.mock.calls.at(-1)[1].lanes[1];
    const original = synthLane.synthSource;
    await waitFor(() => expect(engine.current.setLiveSynth).toHaveBeenCalledWith(synthLane.id, expect.objectContaining({ ok: true })));
    expect(compiler.compile).toHaveBeenCalledWith(original);
    expect(await screen.findByText(/Playing live/)).toBeInTheDocument();

    const studio = screen.getByRole('region', { name: 'Synth studio' });
    fireEvent.click(within(studio).getByRole('button', { name: /Synth studio/ }));
    expect(within(studio).getByText(/Sections · 4 bars/)).toBeInTheDocument();
    fireEvent.click(within(studio).getByText(/Piano roll · instrument/));
    fireEvent.click(within(studio).getByRole('button', { name: 'Add layer' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource).not.toBe(original), { timeout: 2000 });
    const edited = patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource;
    // The edit recompiles and swaps into the playing lane.
    await waitFor(() => expect(compiler.compile).toHaveBeenLastCalledWith(edited));
    await waitFor(() => expect(engine.current.setLiveSynth).toHaveBeenLastCalledWith(synthLane.id, expect.objectContaining({ ok: true })));
    expect(engine.current.stop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource).toBe(original), { timeout: 2000 });
  });

  it('revises a Synth lane, applies only on request, and undoes it as one edit', async () => {
    getDawSession.mockResolvedValue(session());
    const proposed = 'export default song({ bpm: 120, bars: 2 }, { lead: note("a4") });';
    writeMusicCode.mockResolvedValueOnce({ code: proposed });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'PortOS Synth' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Synth lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    const source = within(inspector).getByLabelText('PortOS Synth source');
    const original = source.value;
    fireEvent.click(within(inspector).getByRole('button', { name: 'AI code editor' }));
    fireEvent.change(within(inspector).getByLabelText('Describe the lane or an edit'), { target: { value: 'Keep only a lead' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Revise code' }));
    expect(await within(inspector).findByLabelText('Proposed lane source')).toHaveValue(proposed);
    expect(writeMusicCode).toHaveBeenCalledTimes(1);
    expect(writeMusicCode).toHaveBeenCalledWith(expect.objectContaining({
      language: 'synth', current: original, description: 'Keep only a lead', providerId: 'picked', model: 'model',
      effort: 'medium', guidance: expect.stringContaining('120 BPM in 4/4'),
    }), { silent: true });
    expect(source).toHaveValue(original);
    const toggle = within(inspector).getByRole('button', { name: 'AI code editor' });
    fireEvent.click(toggle);
    expect(within(inspector).getByLabelText('Proposed lane source')).not.toBeVisible();
    fireEvent.click(toggle);
    expect(within(inspector).getByLabelText('Proposed lane source')).toHaveValue(proposed);
    await waitFor(() => expect(previewMusicCode).toHaveBeenCalledWith(expect.objectContaining({ current: original }), expect.anything()));
    fireEvent.click(within(inspector).getByRole('button', { name: 'Apply to lane' }));
    expect(source).toHaveValue(proposed);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(source).toHaveValue(original);
  });

  it('keeps a SuperCollider proposal without applying it after the lane source changes', async () => {
    getDawSession.mockResolvedValue(session());
    let finish;
    writeMusicCode.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'SuperCollider' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add SuperCollider lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    fireEvent.change(within(inspector).getByLabelText('Length (s)'), { target: { value: '8' } });
    const source = within(inspector).getByLabelText('SuperCollider code');
    const original = source.value;
    fireEvent.click(within(inspector).getByRole('button', { name: 'AI code editor' }));
    fireEvent.change(within(inspector).getByLabelText('Describe the lane or an edit'), { target: { value: 'Higher notes' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Revise code' }));
    expect(writeMusicCode).toHaveBeenCalledWith(expect.objectContaining({ language: 'supercollider', current: original, durationSec: 8 }), { silent: true });
    fireEvent.change(source, { target: { value: 'Pbind()' } });
    fireEvent.blur(source);
    await act(async () => { finish({ code: 'Pbind(1)' }); });
    expect(await within(inspector).findByLabelText('Proposed lane source')).toHaveValue('Pbind(1)');
    expect(within(inspector).getByRole('button', { name: 'Apply to lane' })).toBeDisabled();
    expect(within(inspector).getByRole('button', { name: 'Download proposal' })).toBeEnabled();
    expect(source).toHaveValue('Pbind()');
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('renders a SuperCollider lane at the session tempo and places the take on that lane', async () => {
    getDawSession.mockResolvedValue(session());
    renderSuperCollider.mockResolvedValue({ jobId: 'sc-job-1' });
    createTrack.mockResolvedValue({ id: 'track-sc' });
    saveSuperColliderTake.mockResolvedValue({ filename: 'sc.wav', track: { id: 'track-sc', renders: [{ id: 'sc-take', audioFilename: 'sc.wav' }] } });
    getTrack.mockResolvedValue({ id: 'track-sc', renders: [{ id: 'sc-take', audioFilename: 'sc.wav', engine: 'supercollider', createdAt: '2026-12-01T00:00:00.000Z' }] });
    importDawTrack.mockImplementation(async (_id, { laneId }) => {
      const current = patchDawSession.mock.calls.at(-1)[1];
      return { ...session(), lanes: current.lanes.map((lane) => (lane.id === laneId ? { ...lane, clips: [{
        id: 'clip-sc', label: 'SC', audioFilename: 'sc.wav', sourceTrackId: 'track-sc', sourceRenderId: 'sc-take',
        startSec: 0, durationSec: 8, inSec: 0, outSec: 8, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false,
      }] } : lane)) };
    });
    useSseProgress.mockImplementation((url) => (url?.includes('/supercollider/')
      ? { latest: { type: 'complete', result: {} }, closed: true } : { latest: null, closed: false }));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'SuperCollider' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add SuperCollider lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[1]?.kind).toBe('supercollider'), { timeout: 2000 });
    const laneId = patchDawSession.mock.calls.at(-1)[1].lanes[1].id;

    fireEvent.change(within(inspector).getByLabelText('Length (s)'), { target: { value: '8' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Render' }));
    await waitFor(() => expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-sc', renderId: 'sc-take', laneId }, { silent: true }));
    expect(renderSuperCollider).toHaveBeenCalledWith({ code: expect.stringContaining('SynthDef'), durationSec: 8, tempoBpm: 120 }, { silent: true });
    expect(createTrack).toHaveBeenCalledWith({ title: 'Night drive · SuperCollider' }, { silent: true });
    expect(saveSuperColliderTake).toHaveBeenCalledWith('track-sc', { jobId: 'sc-job-1', title: 'SuperCollider' }, { silent: true });
    expect(await within(inspector).findByText('On the lane')).toBeInTheDocument();
    expect(within(inspector).getByRole('link', { name: 'Open track' })).toHaveAttribute('href', '/music/daw/library/track-sc');
  });

  it('places each AI generation on its lane and swaps an earlier take back in', async () => {
    getDawSession.mockResolvedValue(session());
    getTrack.mockResolvedValue({ id: 'track-ai', renders: [{ id: 'take-1', audioFilename: 'keys-1.wav' }, { id: 'take-2', audioFilename: 'keys-2.wav' }] });
    importDawTrack.mockImplementation(async (_id, { renderId, laneId }) => {
      const current = patchDawSession.mock.calls.at(-1)[1];
      return { ...session(), lanes: current.lanes.map((lane) => (lane.id === laneId ? { ...lane, clips: [{
        id: `clip-${renderId}`, label: 'Keys', audioFilename: `keys-${renderId.at(-1)}.wav`, sourceTrackId: 'track-ai', sourceRenderId: renderId,
        startSec: 0, durationSec: 8, inSec: 0, outSec: 8, fadeInSec: 0, fadeOutSec: 0, gainDb: 0, playbackRate: 1, loop: false,
      }] } : lane)) };
    });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'AI generator' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add AI lane' }));
    const inspector = await screen.findByRole('region', { name: 'Lane inspector' });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[1]?.kind).toBe('ai'), { timeout: 2000 });
    const laneId = patchDawSession.mock.calls.at(-1)[1].lanes[1].id;

    fireEvent.change(within(inspector).getByLabelText('Prompt'), { target: { value: 'warm keys' } });
    fireEvent.click(within(inspector).getByRole('button', { name: 'Generate warm keys' }));
    await waitFor(() => expect(importDawTrack).toHaveBeenLastCalledWith(SESSION_ID, { trackId: 'track-ai', renderId: 'take-2', laneId }, { silent: true }));

    const earlier = (await within(inspector).findByText(/keys-1\.wav/)).closest('li');
    fireEvent.click(within(earlier).getByRole('button', { name: 'Use' }));
    await waitFor(() => expect(importDawTrack).toHaveBeenLastCalledWith(SESSION_ID, { trackId: 'track-ai', renderId: 'take-1', laneId }, { silent: true }));
  });

  it('uploads audio as a library track and saves a browser format as WAV first', async () => {
    getDawSession.mockResolvedValue(session());
    createTrack.mockResolvedValue({ id: 'track-up' });
    uploadTrackAudio.mockResolvedValue({});
    importDawTrack.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'Record or upload' }))[0]);
    const input = screen.getByLabelText(/Choose audio file/);

    fireEvent.change(input, { target: { files: [new File(['RIFF'], 'Guitar take.wav', { type: 'audio/wav' })] } });
    await waitFor(() => expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-up' }, { silent: true }));
    expect(createTrack).toHaveBeenCalledWith({ title: 'Guitar take' }, { silent: true });
    expect(uploadTrackAudio.mock.calls[0][1].get('track').name).toBe('Guitar take.wav');

    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'Record or upload' }))[0]);
    fireEvent.change(screen.getByLabelText(/Choose audio file/), { target: { files: [new File(['x'], 'memo.webm', { type: 'audio/webm' })] } });
    await waitFor(() => expect(uploadTrackAudio).toHaveBeenCalledTimes(2));
    const converted = uploadTrackAudio.mock.calls[1][1].get('track');
    expect(converted.name).toBe('memo.wav');
    expect(converted.type).toBe('audio/wav');
    expect(engine.current.decode).toHaveBeenCalled();
  });
});
