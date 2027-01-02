import { Suspense } from 'react';
import { formatDateTime } from '../../../lib/formatters';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Link, MemoryRouter, Route, Routes, useLocation } from '../../../lib/router/index.js';
import DawStudio from './DawStudio';
import {
  bounceDawSession, createDawSession, deleteDawSession, getDawSession, importDawBundle, importDawTrack,
  listDawProjects, listDawSessions, openDawTrackProject, patchDawSession, trustImportedDawSource } from '../../../services/apiDaw.js';
import { useSseProgress } from '../../../hooks/useSseProgress';
import {
  createTrack, deleteTrack, getTrack, listMusicLibrary, saveSuperColliderTake, updateTrack, uploadTrackAudio,
} from '../../../services/apiTracks.js';
import { previewMusicCode, renderSuperCollider, writeMusicCode } from '../../../services/apiMusic.js';
import { encodeMidiFile } from '../../../../../server/lib/midiFile.js';
import { compileSongSynth } from '../../../../../server/lib/songSynth/songSynthLanguage.js';
import { validateSynthScore } from '../synthPlayer';
import { newCodeLane, newLane } from './dawLaneStarters.js';
import { LANGUAGES } from '../codePanelLanguages';

vi.mock('../../../services/apiDaw.js', () => ({
  listDawSessions: vi.fn(async () => []),
  listDawProjects: vi.fn(async () => ({ sessions: await listDawSessions(), library: [] })),
  openDawTrackProject: vi.fn(), getDawSession: vi.fn(), createDawSession: vi.fn(), patchDawSession: vi.fn(),
  deleteDawSession: vi.fn(), importDawBundle: vi.fn(), importDawTrack: vi.fn(), trustImportedDawSource: vi.fn(), bounceDawSession: vi.fn(), cancelDawBounce: vi.fn(),
  dawBounceEventsUrl: (jobId) => `/api/daw/bounces/${jobId}/events`,
}));
vi.mock('../../../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../../../hooks/useSseProgress', () => ({
  useSseProgress: vi.fn(() => ({ latest: null, closed: false })),
  isTerminalSseFrame: (frame) => ['complete', 'error', 'canceled'].includes(frame?.type),
}));
vi.mock('../../../hooks/useSocketEvent', () => ({ useSocketEvent: vi.fn() }));
vi.mock('../../../hooks/useMediaAnnotations', () => ({ useAnnotationMap: () => ({ annotations: {}, updateAnnotation: vi.fn() }) }));
vi.mock('../../../services/apiAlbums.js', () => ({ listAlbums: vi.fn(async () => []) }));
vi.mock('../../../services/apiArtists.js', () => ({ listArtists: vi.fn(async () => []) }));
vi.mock('../../../services/apiMusicVideo.js', () => ({ listMusicVideoMidiSources: vi.fn(async () => ({ sources: [] })) }));
vi.mock('../../../services/apiTrackMidi.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrackMidi: vi.fn(async () => ({ midiTranscription: null, jobId: null })),
  fetchTrackMidiBytes: vi.fn(),
}));
vi.mock('../../../services/apiTracks.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getTrack: vi.fn(),
  listTrackSummaries: vi.fn(async () => []),
  listMusicLibrary: vi.fn(async () => ({ tracks: [] })),
  trackAudioUrl: (name) => `/data/music/${name}`,
  createTrack: vi.fn(),
  deleteTrack: vi.fn(async () => ({})),
  updateTrack: vi.fn(async (_id, fields) => ({ id: 'track-9', ...fields })),
  uploadTrackAudio: vi.fn(),
  saveSuperColliderTake: vi.fn(),
  TRACK_PROMPT_MAX: 8000,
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
vi.mock('../MusicGenPanel', () => ({
  default: ({ prompt, onGenerated }) => (
    <button type="button" onClick={() => onGenerated({ id: 'track-ai', audioFilename: 'keys-2.wav', renders: [
      { id: 'take-1', audioFilename: 'keys-1.wav' }, { id: 'take-2', audioFilename: 'keys-2.wav' },
    ] })}>Generate {prompt}</button>
  ),
}));
vi.mock('../TrackStems', () => ({ default: () => <div data-testid="track-stems" /> }));
vi.mock('../TrackSyncedLyricsPanel', () => ({ default: () => <div data-testid="track-lyrics" /> }));

const compiler = vi.hoisted(() => ({ compile: null }));
vi.mock('./useDawSynthCompiler', async (importOriginal) => ({
  ...(await importOriginal()),
  default: () => ({ frameProps: { title: 'Synth lane compiler' }, compile: compiler.compile }),
}));

const engine = vi.hoisted(() => ({ current: null, created: 0 }));
vi.mock('./dawAudioEngine.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    createDawEngine: () => {
      engine.created += 1;
      engine.current = {
        setSession: vi.fn(), setBuffer: vi.fn(), decode: vi.fn(async () => ({ duration: 8, length: 8, numberOfChannels: 1, getChannelData: () => new Float32Array(8) })),
        start: vi.fn(async () => {}), resume: vi.fn(async () => {}), pause: vi.fn(), stop: vi.fn(), seek: vi.fn(),
        isPlaying: vi.fn(() => false), setAuditionLoop: vi.fn(),
        position: vi.fn(() => 3), loops: () => 0, analyser: () => null, setTrackLevel: vi.fn(), trackPeaks: () => [0],
        lanePeak: () => 0, synthTrackPeak: () => 0, dispose: vi.fn(),
        setLiveSynth: vi.fn(async () => true), liveSynth: vi.fn(() => ({ setRemix: vi.fn(), trackPeaks: () => [0] })),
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

const MULTI_TRACK_SYNTH_SONG = `import { note, song } from "portos-synth";
const kick = note("c2 ~ c2 ~").sound("kick");
const bass = note("c2 e2 g2 a2").sound("sawtooth").gain(0.4);
const lead = note("c4 e4 g4 c5").sound("triangle").gain(0.35);
export default song({ bpm: 120, bars: 4 }, { kick, bass, lead });`;

function LocationDisplay() {
  const location = useLocation();
  return (
    <>
      <div data-testid="location">{`${location.pathname}${location.search}`}</div>
      <Link to="/music/daw">Go elsewhere</Link>
    </>
  );
}

const renderAt = (path) => render(
  <MemoryRouter initialEntries={[path]}>
    <Suspense fallback={<p>loading</p>}>
      <Routes>
        <Route path="/music/:tab" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/daw/track/:trackId" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/daw/code/:language/:trackId?/:renderId?" element={<><LocationDisplay /><DawStudio /></>} />
        <Route path="/music/:tab/:id" element={<><LocationDisplay /><DawStudio /></>} />
      </Routes>
    </Suspense>
  </MemoryRouter>,
);

/** The session with its audio decoded, so nothing is still loading when a test ends. */
const openSession = async (saved = session()) => {
  getDawSession.mockResolvedValue(saved);
  renderAt(`/music/daw/${SESSION_ID}`);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Play' })).toBeEnabled());
};

describe('<DawStudio>', () => {
  // The library page does not load the studio, so the first project open would otherwise wait on this
  // module's import inside a test's own timeout. Load it once up front. The mocks above still apply, and
  // importing the module creates no audio engine: the engine count in the library test still proves that.
  beforeAll(() => import('./DawWorkspace'));

  it('selects across lanes, auditions without saving, and duplicates with one undo', async () => {
    const saved = session();
    const vocal = saved.lanes[0];
    saved.lanes.push({ ...vocal, id: 'lane-keys', name: 'Keys', clips: [
      { ...vocal.clips[0], id: 'clip-keys', startSec: 4, durationSec: 2, outSec: 2, label: 'Keys take' },
    ] });
    await openSession(saved);
    const timeline = screen.getByRole('group', { name: 'Timeline' });
    const [firstLane, secondLane] = timeline.querySelectorAll('[data-daw-lane-id]');
    const track = firstLane.querySelector('[data-daw-range-track]');
    const pxPerSec = Number.parseFloat(track.style.width) / 16;
    vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 224 });
    vi.spyOn(firstLane, 'getBoundingClientRect').mockReturnValue({ bottom: 100 });
    vi.spyOn(secondLane, 'getBoundingClientRect').mockReturnValue({ bottom: 180 });
    const drag = (origin, from, to, modifier = {}) => {
      fireEvent.pointerDown(origin, { button: 0, pointerId: 1, clientX: 224 + from * pxPerSec, clientY: 60, ...modifier });
      fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 224 + to * pxPerSec, clientY: 140, ...modifier });
      fireEvent.pointerUp(timeline, { pointerId: 1, clientX: 224 + to * pxPerSec, clientY: 140, ...modifier });
    };

    drag(track, 0.3, 6.1);
    expect(timeline.querySelectorAll('[data-time-selection]')).toHaveLength(2);
    expect(engine.current.seek).toHaveBeenLastCalledWith(0.5);
    const clipButton = firstLane.querySelector('[data-clip-id] button');
    drag(clipButton, 2.25, 6.25, { shiftKey: true, altKey: true });
    expect(engine.current.seek).toHaveBeenLastCalledWith(2.25);

    fireEvent.keyDown(window, { key: 'l', ctrlKey: true });
    expect(engine.current.setAuditionLoop).toHaveBeenLastCalledWith(expect.objectContaining({ startSec: 2.25, endSec: 6.25 }));
    expect(timeline.querySelector('[data-audition-loop]')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    expect(patchDawSession).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(engine.current.setAuditionLoop).toHaveBeenLastCalledWith(null);
    expect(timeline.querySelector('[data-time-selection]')).toBeNull();
    expect(timeline.querySelector('[data-audition-loop]')).toBeNull();

    drag(track, 0, 6);
    fireEvent.keyDown(window, { key: 'd', metaKey: true });
    expect(timeline.querySelectorAll('[data-clip-id]')).toHaveLength(4);
    expect(engine.current.seek).toHaveBeenLastCalledWith(6);
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(timeline.querySelectorAll('[data-clip-id]')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
  });

  beforeEach(() => {
    window.localStorage.clear();
    listDawSessions.mockResolvedValue([]);
    listDawProjects.mockImplementation(async () => ({ sessions: await listDawSessions(), library: [] }));
    compiler.compile = vi.fn(() => new Promise(() => {}));
    globalThis.fetch = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(8) }));
    patchDawSession.mockImplementation(async (_id, body) => ({ ...session(), ...body }));
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useSseProgress.mockImplementation(() => ({ latest: null, closed: false }));
  });

  it('shows the project library on /music/daw and imports a bundle straight into the workspace', async () => {
    listDawSessions.mockResolvedValue([{
      id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, kinds: ['audio'], updatedAt: '2026-12-01T00:00:00.000Z',
    }]);
    importDawBundle.mockResolvedValue(session());
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-99999999-2222-4333-8444-555555555555' });
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    // The library is the full-width page: projects and tracks, with no studio panels.
    expect(await screen.findByText('Night drive')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Export/ })).toHaveAttribute('href', `/api/daw/sessions/${SESSION_ID}/bundle-stream`);

    // Bundles tab imports a DAW zip straight into the workspace.
    fireEvent.click(screen.getByRole('tab', { name: 'Bundles' }));
    expect(screen.getByText(/External artist portraits and album covers/)).toBeVisible();
    const file = new File(['bundle'], 'test.zip', { type: 'application/zip' });
    fireEvent.change(screen.getByLabelText('Import DAW bundle'), { target: { files: [file] } });
    await waitFor(() => expect(importDawBundle).toHaveBeenCalledWith(file, { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
  });

  it('shows projects and tracks full width with no studio mounted until a project opens', async () => {
    engine.created = 0;
    listDawSessions.mockResolvedValue([{
      id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, kinds: ['audio'], updatedAt: '2026-12-01T00:00:00.000Z',
    }]);
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    expect(await screen.findByRole('region', { name: 'DAW projects' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Open DAW project/ })).not.toBeInTheDocument();
    expect(engine.created).toBe(0);

    fireEvent.click(screen.getByRole('button', { name: /^Night drive/ }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
    expect(await screen.findByRole('button', { name: /^Open DAW project/ })).toBeInTheDocument();
    expect(engine.created).toBeGreaterThan(0);
  });

  it('keeps the library off the screen while a requested project is still loading', async () => {
    listDawSessions.mockResolvedValue([{
      id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, kinds: ['audio'], updatedAt: '2026-12-01T00:00:00.000Z',
    }]);
    getDawSession.mockImplementation(() => new Promise(() => {}));
    renderAt(`/music/daw/${SESSION_ID}`);

    expect(await screen.findByText('Loading project…')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'DAW projects' })).not.toBeInTheDocument();
  });

  it('creates a new project directly from the embedded DAW project browser', async () => {
    listDawSessions.mockResolvedValue([]);
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-99999999-2222-4333-8444-555555555555' });
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Sketch' } });
    fireEvent.change(screen.getByLabelText('Start with'), { target: { value: 'blank' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-99999999'));
    expect(createDawSession).toHaveBeenCalledWith({ title: 'Sketch', bpm: 120, lanes: [] }, { silent: true });
  });

  it('filters library tracks by search and engine, expands takes, and opens them directly in the DAW without leaving pages', async () => {
    listDawProjects.mockResolvedValue({
      sessions: [],
      library: [
        { trackId: 'song', title: 'Copper Pulse', artist: 'Test Artist', language: 'synth', durationSec: 173, renderCount: 2, audioFilename: 'new.wav' },
        { trackId: 'field', title: 'Field recording', artist: '', language: null, durationSec: 40, renderCount: 1, audioFilename: 'field.wav' },
      ],
    });
    getTrack.mockResolvedValue({
      id: 'song', title: 'Copper Pulse', audioFilename: 'new.wav', renders: [
        { id: 'old', audioFilename: 'old.wav', codeProvenance: { language: 'walzer', source: MULTI_TRACK_SYNTH_SONG } },
        { id: 'new', audioFilename: 'new.wav', codeProvenance: { language: 'synth', source: MULTI_TRACK_SYNTH_SONG } },
      ],
    });
    openDawTrackProject.mockResolvedValue({
      ...session(),
      trackId: 'song',
      lanes: [{ id: 'lane-synth', name: 'Copper Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }],
    });
    getDawSession.mockResolvedValue({
      ...session(),
      trackId: 'song',
      lanes: [{ id: 'lane-synth', name: 'Copper Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }],
    });
    renderAt('/music/daw');

    expect(await screen.findByText('Copper Pulse')).toBeInTheDocument();
    expect(screen.getByText('Field recording')).toBeInTheDocument();
    // No separate page-leaving Track details / Edit code / Arrange audio buttons on the card.
    expect(screen.queryByRole('link', { name: /Track details/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Edit code/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Arrange audio/i })).not.toBeInTheDocument();

    const engineGroup = screen.getByRole('group', { name: 'Filter by engine' });
    fireEvent.click(within(engineGroup).getByRole('button', { name: 'PortOS Synth' }));
    expect(screen.getByText('Copper Pulse')).toBeInTheDocument();
    expect(screen.queryByText('Field recording')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^Takes of / }));
    const openButtons = await screen.findAllByRole('button', { name: /^Open in DAW/ });
    fireEvent.click(openButtons[1]); // older take 'old'
    await waitFor(() => expect(openDawTrackProject).toHaveBeenCalledWith('song', { renderId: 'old', silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
  });

  it('opens an unnamed audio file from the Audio Files browser tab in one request, named by its date', async () => {
    const updatedAt = '2026-01-02T03:04:00.000Z';
    const name = `Audio from ${formatDateTime(updatedAt)}`;
    listMusicLibrary.mockResolvedValueOnce({ tracks: [{ filename: 'room tone.wav', label: 'room tone', updatedAt }] });
    createDawSession.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw');

    fireEvent.click(await screen.findByRole('tab', { name: 'Audio Files' }));
    expect(await screen.findByText(name)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search DAW projects and tracks'), { target: { value: 'audio from' } });
    fireEvent.click(screen.getByRole('button', { name: `Open project from ${name}` }));
    await waitFor(() => expect(createDawSession).toHaveBeenCalledWith({
      title: name, bpm: 120, source: { libraryFilename: 'room tone.wav' },
    }, { silent: true }));
    expect(importDawTrack).not.toHaveBeenCalled();
  });

  it('expands a compiled PortOS Synth project into all its named tracks on the timeline with per-track controls and code viewer', async () => {
    const synthSession = {
      ...session(),
      title: 'Copper Pulse',
      trackId: 'track-synth',
      lanes: [{
        id: 'lane-synth', name: 'Copper Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip,
        clips: [], synthSource: MULTI_TRACK_SYNTH_SONG,
      }],
    };
    getDawSession.mockResolvedValue(synthSession);
    compiler.compile = vi.fn(async (source) => {
      const raw = compileSongSynth(source);
      return { ...validateSynthScore({ score: raw }, source), raw };
    });
    renderAt(`/music/daw/${SESSION_ID}`);

    // All three tracks declared in song(...) appear as individual DAW timeline rows, not one audio clip.
    expect(await screen.findByRole('button', { name: 'Mute kick' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mute bass' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Mute lead' })).toBeInTheDocument();
    expect(screen.getByText('3 tracks')).toBeInTheDocument();

    // Code dock panel auto-focuses for coded projects and lists track jump chips + syntax-highlighted editor.
    const codePanel = screen.getByRole('region', { name: 'DAW code viewer' });
    expect(within(codePanel).getByLabelText('PortOS Synth source')).toHaveValue(MULTI_TRACK_SYNTH_SONG);
    const chips = within(codePanel).getByRole('group', { name: 'Synth tracks in code' });
    expect(within(chips).getByRole('button', { name: 'kick' })).toBeInTheDocument();
    expect(within(chips).getByRole('button', { name: 'bass' })).toBeInTheDocument();
    expect(within(chips).getByRole('button', { name: 'lead' })).toBeInTheDocument();

    // Advance the autosave debounce without making either edit depend on wall-clock time.
    vi.useFakeTimers();
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Mute bass' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({
        lanes: [expect.objectContaining({ id: 'lane-synth', synthMix: expect.objectContaining({ muted: ['bass'] }) })],
      }), { silent: true });

      fireEvent.click(within(codePanel).getByRole('button', { name: 'New ambient sketch' }));
      const sketch = within(codePanel).getByLabelText('PortOS Synth source').value;
      expect(sketch).not.toBe(MULTI_TRACK_SYNTH_SONG);
      await act(async () => { await vi.advanceTimersByTimeAsync(700); });
      expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({
        lanes: [expect.objectContaining({ id: 'lane-synth', synthSource: sketch })],
      }), { silent: true });
      const [updated] = patchDawSession.mock.lastCall[1].lanes;
      expect(updated.synthMix).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('displays Tone.js and Strudel code in the DAW Code panel and keeps imported sessions inert', async () => {
    const toneCode = 'const synth = new Tone.Synth().toDestination();\nsynth.triggerAttackRelease("C4", "8n");';
    getDawSession.mockResolvedValue({
      ...session(),
      importedCodeInert: true,
      lanes: [{
        id: 'lane-tone', name: 'Lead Tone', kind: 'tonejs', gainDb: 0, duckAmount: 0, ...blankStrip,
        clips: [], codeSource: toneCode,
      }],
    });
    renderAt(`/music/daw/${SESSION_ID}`);

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    expect(within(codePanel).getByLabelText('Tone.js code')).toHaveValue(toneCode);
    expect(within(codePanel).getByText(/Imported source is kept as text/)).toBeInTheDocument();
    expect(within(codePanel).queryByRole('button', { name: /Audition/i })).not.toBeInTheDocument();
    expect(within(codePanel).queryByRole('button', { name: 'AI code editor' })).not.toBeInTheDocument();
    expect(document.querySelector('iframe[title*="Tone.js"]')).toBeNull();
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

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    expect(within(codePanel).getByText(/Imported source is kept as text/)).toBeInTheDocument();
    expect(within(codePanel).queryByRole('button', { name: 'AI code editor' })).not.toBeInTheDocument();
    expect(compiler.compile).not.toHaveBeenCalled();

    // Imported project bundles are read-only and must not offer Synth studio / MIDI import.
    fireEvent.click(screen.getByRole('button', { name: 'Vocal' }));
    fireEvent.click(screen.getByRole('tab', { name: /Inspector/ }));
    expect(await screen.findByRole('region', { name: 'Lane inspector' })).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Synth studio' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Import .mid')).not.toBeInTheDocument();
  });

  it('compiles imported Synth source only after the reviewed trust action, and undo keeps it trusted', async () => {
    const imported = { ...session(), revision: 1, importedCodeInert: true, bundleImport: { archiveSha256: 'a'.repeat(64) }, lanes: [{
      ...session().lanes[0], kind: 'synth', synthSource: 'export default 1;', clips: [],
    }] };
    getDawSession.mockResolvedValue(imported);
    trustImportedDawSource.mockResolvedValue({ ...imported, revision: 2, importedCodeInert: false });
    patchDawSession.mockImplementation(async (_id, body) => ({ ...imported, ...body, importedCodeInert: false, revision: 3 }));
    renderAt(`/music/daw/${SESSION_ID}`);

    const trust = await screen.findByRole('button', { name: 'Trust imported source' });
    expect(trust).toBeDisabled();
    expect(compiler.compile).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed this source/ }));
    fireEvent.click(trust);

    await waitFor(() => expect(compiler.compile).toHaveBeenCalledWith('export default 1;'));
    expect(trustImportedDawSource).toHaveBeenCalledWith(SESSION_ID, { silent: true });
    expect(screen.queryByRole('button', { name: 'Trust imported source' })).not.toBeInTheDocument();
    expect(engine.current.start).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(screen.queryByRole('button', { name: 'Trust imported source' })).not.toBeInTheDocument();
  });

  it('keeps the SuperCollider writer and render disabled for imported sessions', async () => {
    getDawSession.mockResolvedValue({ ...session(), importedCodeInert: true });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'SuperCollider' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add SuperCollider lane' }));

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    expect(within(codePanel).queryByRole('button', { name: 'AI code editor' })).not.toBeInTheDocument();
    expect(within(codePanel).getByRole('button', { name: /render/i })).toBeDisabled();
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('loads the session onto the engine, autosaves an edit, and undoes it', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);

    expect(await screen.findByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();
    await waitFor(() => expect(engine.current.setSession).toHaveBeenCalledWith(expect.objectContaining({ id: SESSION_ID })));
    await waitFor(() => expect(engine.current.setBuffer).toHaveBeenCalledWith('verse.wav', expect.anything()));
    expect(globalThis.fetch).toHaveBeenCalledWith('/data/music/verse.wav');

    const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    await waitFor(() => expect(patchDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({ bpm: 96 }), { silent: true }), { timeout: 2000 });
    expect(patchDawSession.mock.calls[0][1]).not.toHaveProperty('id');

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession).toHaveBeenLastCalledWith(SESSION_ID, expect.objectContaining({ bpm: 120 }), { silent: true }), { timeout: 2000 });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('keeps its place after Enter in a field: Space plays and Tab returns to the field', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    expect(await screen.findByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();
    const user = userEvent.setup();
    const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
    await user.clear(bpm);
    await user.type(bpm, '96{Enter}');
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'BPM' }));
    await user.keyboard(' ');
    await waitFor(() => expect(engine.current.start).toHaveBeenCalledOnce());
    await user.tab();
    expect(document.activeElement).toBe(bpm);
    expect(bpm).toHaveValue(96);
  });

  it('asks before leaving a session whose save failed, and leaving sends the edit again', async () => {
    getDawSession.mockResolvedValue(session());
    listDawSessions.mockResolvedValue([]);
    patchDawSession.mockRejectedValue(new Error('Server unavailable'));
    await act(async () => { renderAt(`/music/daw/${SESSION_ID}`); });
    expect(await screen.findByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();

    const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
    fireEvent.change(bpm, { target: { value: '96' } });
    fireEvent.blur(bpm);
    expect(bpm).toHaveValue(96);
    expect(await screen.findByText('Save failed', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(patchDawSession).toHaveBeenCalledTimes(1);
    const closing = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(closing);
    expect(closing.defaultPrevented).toBe(true);

    // "Retry save" goes away when it is pressed: its place keeps the keyboard.
    act(() => screen.getByRole('button', { name: 'Retry save' }).focus());
    fireEvent.click(document.activeElement);
    expect(screen.getByRole('group', { name: 'Save' })).toHaveFocus();
    expect(await screen.findByText('Save failed')).toBeInTheDocument();
    expect(patchDawSession).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: /^Open DAW project/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close project' }));
    expect(screen.getByRole('button', { name: 'Leave' })).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`);

    fireEvent.click(screen.getByRole('button', { name: 'Leave' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
    expect(patchDawSession).toHaveBeenCalledTimes(3);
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

  it('offers the named take the project lacks, and adds it as a lane or drops the offer', async () => {
    const pendingTake = { trackId: 'track-fixture', renderId: 'render-2', title: 'Harbor Lights' };
    openDawTrackProject.mockResolvedValue({ ...session(), pendingTake });
    getDawSession.mockResolvedValue(session());
    const [vocal] = session().lanes;
    importDawTrack.mockResolvedValue({
      ...session(),
      lanes: [vocal, { ...vocal, id: 'lane-new', name: 'Harbor take', clips: [{ ...vocal.clips[0], id: 'clip-2', sourceRenderId: 'render-2' }] }],
    });
    const notice = 'New take of Harbor Lights is not in this project.';
    renderAt('/music/daw/track/track-fixture?renderId=render-2');
    expect(await screen.findByText(notice)).toBeInTheDocument();
    expect(openDawTrackProject).toHaveBeenCalledWith('track-fixture', { renderId: 'render-2', silent: true });

    fireEvent.click(screen.getByRole('button', { name: 'Add as a lane' }));
    await waitFor(() => expect(screen.queryByText(notice)).not.toBeInTheDocument());
    expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-fixture', renderId: 'render-2' }, { silent: true });

    cleanup();
    importDawTrack.mockClear();
    renderAt('/music/daw/track/track-fixture?renderId=render-2');
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByText(notice)).not.toBeInTheDocument());
    expect(importDawTrack).not.toHaveBeenCalled();
  });

  it('switches to another saved project directly from the DAW header browser', async () => {
    const nextId = 'daw-99999999-2222-4333-8444-555555555555';
    listDawSessions.mockResolvedValue([
      { id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' },
      { id: nextId, title: 'Morning edit', bpm: 110, timeSignature: [4, 4], laneCount: 2, updatedAt: '2026-12-02T00:00:00.000Z' },
    ]);
    getDawSession.mockImplementation(async (id) => (id === nextId ? { ...session(), id, title: 'Morning edit' } : session()));
    renderAt(`/music/daw/${SESSION_ID}`);

    fireEvent.click(await screen.findByRole('button', { name: /^Open DAW project/ }));
    const dialog = await screen.findByRole('dialog', { name: 'DAW projects and tracks' });
    fireEvent.click(await within(dialog).findByRole('button', { name: /^Morning edit/ }));
    expect(await screen.findByDisplayValue('Morning edit')).toBeInTheDocument();
    expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${nextId}`);
  });

  it('sends a failed pending edit when the session unmounts without a running autosave timer', async () => {
    getDawSession.mockResolvedValue(session());
    patchDawSession.mockRejectedValueOnce(new Error('Server unavailable'));
    let view;
    await act(async () => { view = renderAt(`/music/daw/${SESSION_ID}`); });
    expect(await screen.findByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();

    const bpm = screen.getByRole('spinbutton', { name: 'BPM' });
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
    expect(await screen.findByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();
    const saved = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(saved);
    expect(saved.defaultPrevented).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: /^Open DAW project/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Close project' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
    expect(screen.queryByRole('button', { name: 'Leave' })).not.toBeInTheDocument();
  });

  it('closes the active project and drops pending edits when deleting the currently open session from the browser', async () => {
    getDawSession.mockResolvedValue(session());
    listDawSessions.mockResolvedValue([
      { id: SESSION_ID, title: 'Night drive', bpm: 120, timeSignature: [4, 4], laneCount: 1, updatedAt: '2026-12-01T00:00:00.000Z' },
    ]);
    deleteDawSession.mockResolvedValue({});
    renderAt(`/music/daw/${SESSION_ID}`);

    const bpm = await screen.findByRole('spinbutton', { name: 'BPM' });
    fireEvent.change(bpm, { target: { value: '108' } });
    fireEvent.blur(bpm);

    fireEvent.click(screen.getByRole('button', { name: /^Open DAW project/ }));
    const dialog = await screen.findByRole('dialog', { name: 'DAW projects and tracks' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Delete Night drive' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));

    await waitFor(() => expect(deleteDawSession).toHaveBeenCalledWith(SESSION_ID));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
    expect(screen.queryByRole('dialog', { name: 'DAW projects and tracks' })).not.toBeInTheDocument();
    expect(patchDawSession).not.toHaveBeenCalled();
  });

  it('returns a track to the Music library after its project is deleted', async () => {
    listDawProjects
      .mockResolvedValueOnce({ sessions: [{ id: SESSION_ID, title: 'Night drive', timeSignature: [4, 4] }], library: [] })
      .mockResolvedValue({ sessions: [], library: [{ trackId: 'track-1', title: 'Night drive source', renderCount: 0 }] });
    deleteDawSession.mockResolvedValue({});
    renderAt('/music/daw');

    fireEvent.click(await screen.findByRole('button', { name: 'Delete Night drive' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    expect(await screen.findByText('Night drive source')).toBeInTheDocument();
  });

  it('leaves the arrow keys to a focused dock tab or splitter and seeks from anywhere else', async () => {
    await openSession();
    const press = (key) => fireEvent.keyDown(document.activeElement, { key });

    act(() => screen.getByRole('tab', { name: 'Inspector' }).focus());
    press('ArrowRight');
    expect(screen.getByRole('tab', { name: 'Code' })).toHaveAttribute('aria-selected', 'true');
    press('End');
    await act(async () => {}); // the Track panel mounts and reads its lists
    expect(screen.getByRole('tab', { name: 'Track' })).toHaveFocus();
    press('Home');
    expect(screen.getByRole('tab', { name: 'Inspector' })).toHaveFocus();

    const splitter = screen.getByRole('separator', { name: 'Resize Arrangement and Inspector' });
    const before = splitter.getAttribute('aria-valuenow');
    act(() => splitter.focus());
    press('ArrowRight');
    expect(splitter).not.toHaveAttribute('aria-valuenow', before);
    expect(engine.current.seek).not.toHaveBeenCalled();

    // Position 3 s is in bar two: the ruler and an ordinary button each move one bar, once.
    act(() => screen.getByRole('slider', { name: 'Timeline ruler' }).focus());
    press('ArrowRight');
    expect(engine.current.seek.mock.calls).toEqual([[4]]);
    act(() => screen.getByRole('button', { name: 'Tools and layout' }).focus());
    press('ArrowRight');
    expect(engine.current.seek).toHaveBeenCalledTimes(2);
  });

  it('leaves Space and the arrows with the song after a mouse press, and with the control after a key press', async () => {
    const user = userEvent.setup();
    await openSession();
    const mute = screen.getByRole('button', { name: 'Mute Vocal' });
    for (const control of [screen.getByRole('button', { name: 'Clip Verse, bar 2' }), mute, screen.getByRole('tab', { name: 'Code' })]) {
      engine.current.start.mockClear();
      engine.current.seek.mockClear();
      await user.click(control);
      await user.keyboard('{ArrowRight}');
      expect(engine.current.seek).toHaveBeenCalledTimes(1);
      await user.keyboard(' ');
      await waitFor(() => expect(engine.current.start).toHaveBeenCalledTimes(1));
      await user.click(screen.getByRole('button', { name: 'Stop' }));
    }
    expect(mute).toHaveAttribute('aria-pressed', 'true');

    // A slider keeps its arrows and lets Space through.
    act(() => screen.getByRole('slider', { name: 'Vocal level' }).focus());
    engine.current.start.mockClear();
    engine.current.seek.mockClear();
    await user.keyboard('{ArrowRight}');
    expect(engine.current.seek).not.toHaveBeenCalled();
    await user.keyboard(' ');
    await waitFor(() => expect(engine.current.start).toHaveBeenCalledTimes(1));

    act(() => mute.focus());
    await user.keyboard(' ');
    expect(mute).toHaveAttribute('aria-pressed', 'false');
    expect(mute).toHaveFocus();
  });

  it('gives a text field its text before a mouse press elsewhere takes the keys', async () => {
    const user = userEvent.setup();
    await openSession();
    const title = screen.getByRole('textbox', { name: 'Project' });
    await user.clear(title);
    await user.type(title, 'Day drive');
    await user.click(screen.getByRole('button', { name: 'Mute Vocal' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].title).toBe('Day drive'), { timeout: 2000 });
  });

  it('works on the clip that has keyboard focus, also when another one is selected', async () => {
    const two = session();
    two.lanes[0].clips.push({ ...two.lanes[0].clips[0], id: 'clip-2', label: 'Hook', startSec: 8 });
    await openSession(two);
    fireEvent.click(screen.getByRole('button', { name: 'Clip Verse, bar 2' }));
    act(() => screen.getByRole('button', { name: 'Clip Hook, bar 5' }).focus());
    fireEvent.keyDown(document.activeElement, { key: 'd' });
    const copy = screen.getByRole('button', { name: 'Clip Hook, bar 7' });
    expect(copy).toHaveFocus();
    fireEvent.keyDown(copy, { key: 'Delete' });
    expect(screen.getAllByRole('button', { name: /^Clip / }).map((clip) => clip.getAttribute('aria-label'))).toEqual(['Clip Verse, bar 2', 'Clip Hook, bar 5']);
  });

  it('changes the bars of a Synth track from the inspector and keeps the fields while the song compiles', async () => {
    const saved = session();
    saved.lanes = [{ id: 'lane-synth', name: 'Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }];
    getDawSession.mockResolvedValue(saved);
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);
    await screen.findByRole('button', { name: 'Mute bass' });
    fireEvent.click(screen.getByTitle('Inspect bass'));
    fireEvent.click(screen.getByRole('tab', { name: 'Inspector' }));

    const fields = await screen.findByRole('group', { name: 'Bars bass plays in' });
    const set = (label, value) => {
      const field = within(fields).getByRole('spinbutton', { name: label });
      act(() => field.focus());
      fireEvent.change(field, { target: { value } });
      fireEvent.keyDown(field, { key: 'Enter' });
      expect(field).toBeInTheDocument();
    };
    set('First bar', '2');
    set('Last bar', '3');
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[0].synthSource).toContain('.gain(0.4).during("1-3");'), { timeout: 2000 });
    expect(within(fields).getByRole('spinbutton', { name: 'Last bar' })).toHaveValue(3);
  });

  it('shows the code of a selected Synth track without taking the keys from the song, and jumps to it on request', async () => {
    const user = userEvent.setup();
    const saved = session();
    saved.lanes = [{ id: 'lane-synth', name: 'Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }];
    getDawSession.mockResolvedValue(saved);
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);
    const bass = await screen.findByTitle('Inspect bass');
    const editor = screen.getByLabelText('PortOS Synth source');
    const box = editor.closest('[data-studio-editor]');
    // Five lines of 20 px in a box that shows three: "bass" on line 3 is at its edge.
    Object.defineProperty(editor, 'scrollHeight', { value: 100 });
    Object.defineProperty(box, 'clientHeight', { value: 60 });

    act(() => bass.focus());
    await user.keyboard('{Enter}');
    expect(bass).toHaveAttribute('aria-pressed', 'true');
    expect(bass).toHaveFocus();
    expect(box.scrollTop).toBe(20);

    await user.click(screen.getByTitle('Inspect kick'));
    await user.keyboard(' ');
    await waitFor(() => expect(engine.current.start).toHaveBeenCalledTimes(1));
    expect(editor).toHaveValue(MULTI_TRACK_SYNTH_SONG);

    await user.click(screen.getByTitle('Jump to lead in code'));
    expect(editor).toHaveFocus();
    expect([editor.selectionStart, editor.selectionEnd]).toEqual(Array(2).fill(MULTI_TRACK_SYNTH_SONG.indexOf('const lead')));
  });

  it('keeps Apply in place and says what became of the code', async () => {
    const saved = session();
    saved.lanes = [{ id: 'lane-synth', name: 'Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }];
    getDawSession.mockResolvedValue(saved);
    compiler.compile = vi.fn(async (source) => {
      if (source.includes('broken')) throw new Error('Line 6 is broken');
      return validateSynthScore({ score: compileSongSynth(source) }, source);
    });
    renderAt(`/music/daw/${SESSION_ID}`);
    const panel = within(await screen.findByRole('region', { name: 'DAW code viewer' }));
    const live = await panel.findByText(/^Live ·/);
    const box = live.closest('[role="status"]');
    const apply = panel.getByRole('button', { name: /^Apply \(/ });
    expect(apply).toHaveAttribute('aria-disabled', 'true');

    const editor = panel.getByLabelText('PortOS Synth source');
    act(() => editor.focus());
    fireEvent.change(editor, { target: { value: `${MULTI_TRACK_SYNTH_SONG}\nbroken` } });
    expect(apply).toHaveAttribute('aria-disabled', 'false');
    fireEvent.keyDown(editor, { key: 'Enter', metaKey: true });
    expect(apply).toHaveAttribute('aria-disabled', 'true');
    expect(await panel.findByRole('alert')).toHaveTextContent('Line 6 is broken The last version keeps playing.');
    expect(box).toBeInTheDocument();
    expect(editor).toHaveFocus();
  });

  it('keeps the transport readout, the playhead and the next key press together while the song is stopped', async () => {
    await openSession();
    const ruler = screen.getByRole('slider', { name: 'Timeline ruler' });
    let held = 0;
    engine.current.position.mockImplementation(() => held);
    engine.current.seek.mockImplementation((at) => { held = at; });

    fireEvent.keyDown(ruler, { key: 'End' });
    expect(screen.getByLabelText('Current bar')).toHaveTextContent('Bar 08.1');
    fireEvent.keyDown(document.body, { key: 'ArrowLeft' });
    expect(held).toBe(12);
    expect(ruler).toHaveAttribute('aria-valuetext', 'Bar 7');
    expect(document.querySelector('[data-playhead]').style.transform).toBe('translateX(480px)');
  });

  it('splits and duplicates the selected clip from the keyboard', async () => {
    getDawSession.mockResolvedValue(session());
    renderAt(`/music/daw/${SESSION_ID}`);
    const clip = await screen.findByRole('button', { name: 'Clip Verse, bar 2' });
    fireEvent.pointerDown(clip, { clientX: 100, pointerId: 1 });
    fireEvent.pointerUp(clip, { clientX: 100, pointerId: 1 });
    expect(await screen.findByRole('region', { name: 'Clip inspector' })).toBeInTheDocument();

    act(() => { fireEvent.keyDown(window, { key: 's' }); });
    await waitFor(() => {
      const lanes = patchDawSession.mock.calls.at(-1)?.[1].lanes;
      expect(lanes?.[0].clips.map(({ startSec, durationSec, inSec }) => [startSec, durationSec, inSec])).toEqual([[2, 1, 0], [3, 3, 1]]);
    }, { timeout: 2000 });

    act(() => { fireEvent.keyDown(window, { key: 'd' }); });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[0].clips).toHaveLength(3), { timeout: 2000 });
  });

  it('trims a clip from the inspector as its edges do', async () => {
    await openSession();
    fireEvent.click(screen.getByRole('button', { name: 'Clip Verse, bar 2' }));
    const set = (label, value) => {
      const field = screen.getByRole('spinbutton', { name: label });
      fireEvent.change(field, { target: { value } });
      fireEvent.blur(field);
    };
    set('Trim start (s)', '1');
    set('Length (s)', '2');
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[0].clips[0])
      .toMatchObject({ startSec: 3, inSec: 1, durationSec: 2, outSec: 3 }), { timeout: 2000 });
  });

  it('keeps a place for the keyboard when a clip, a lane or the last undo step goes away', async () => {
    const two = session();
    two.lanes.push({ ...two.lanes[0], id: 'lane-2', name: 'Chorus', clips: [{ ...two.lanes[0].clips[0], id: 'clip-2', label: 'Hook' }] });
    await openSession(two);
    const press = (name) => {
      const button = screen.getByRole('button', { name });
      act(() => button.focus());
      fireEvent.click(button);
    };
    press('Clip Verse, bar 2');
    fireEvent.keyDown(document.activeElement, { key: 'Delete' });
    expect(screen.queryByRole('button', { name: 'Clip Verse, bar 2' })).toBeNull();
    expect(screen.getByRole('group', { name: two.lanes[0].name })).toHaveFocus();

    press('Clip Hook, bar 2');
    press('Delete');
    expect(screen.getByRole('tabpanel', { name: 'Inspector' })).toHaveFocus();

    press('Remove Chorus');
    fireEvent.click(within(screen.getByRole('group', { name: 'Confirm remove Chorus' })).getByRole('button', { name: 'Remove' }));
    expect(screen.queryByRole('group', { name: 'Chorus' })).toBeNull();
    expect(screen.getByRole('group', { name: two.lanes[0].name })).toHaveFocus();

    for (let step = 0; step < 3; step += 1) press('Undo');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('button', { name: 'Clip Verse, bar 2' })).toBeInTheDocument();
  });

  it('hands the keyboard on when an undo removes the control that has it', async () => {
    await openSession();
    const on = (name) => { act(() => screen.getByRole('button', { name }).focus()); };
    const undo = () => fireEvent.keyDown(document.activeElement, { key: 'z', ctrlKey: true });

    on('Clip Verse, bar 2');
    fireEvent.keyDown(document.activeElement, { key: 'd' });
    expect(screen.getByRole('button', { name: 'Clip Verse, bar 4' })).toHaveFocus();
    undo();
    expect(screen.getByRole('group', { name: 'Vocal' })).toHaveFocus();

    on('Clip Verse, bar 2');
    fireEvent.click(document.activeElement);
    on('Duplicate (D)');
    fireEvent.click(document.activeElement);
    undo();
    expect(screen.getByRole('region', { name: 'Lane inspector' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Bus' }));
    on('Mute Bus 1');
    undo();
    expect(screen.getByRole('region', { name: 'Mixer' })).toHaveFocus();
  });

  it('opens a /music/daw/new take handoff straight into a DAW session without an intermediate form', async () => {
    getTrack.mockResolvedValue({ id: 'track-1', title: 'Hook demo' });
    createDawSession.mockResolvedValue(session());
    getDawSession.mockResolvedValue(session());
    renderAt('/music/daw/new?trackId=track-1&renderId=render-2');

    await waitFor(() => expect(createDawSession).toHaveBeenCalledWith({
      title: 'Hook demo', bpm: 120, source: { trackId: 'track-1', renderId: 'render-2' },
    }, { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`));
  });

  it('opens /music/daw/code/tonejs directly into the DAW with a Tone.js code lane', async () => {
    const toneSession = {
      ...session(),
      id: 'daw-tone',
      lanes: [{ id: 'lane-tone', name: 'Tone.js', kind: 'tonejs', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], codeSource: '// tone' }],
    };
    createDawSession.mockResolvedValue(toneSession);
    getDawSession.mockResolvedValue(toneSession);
    renderAt('/music/daw/code/tonejs');

    await waitFor(() => expect(createDawSession).toHaveBeenCalledWith(expect.objectContaining({
      lanes: [expect.objectContaining({ kind: 'tonejs' })],
    }), { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-tone'));
    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    expect(within(codePanel).getByLabelText('Tone.js code')).toHaveValue('// tone');
    const take = within(codePanel).getByRole('spinbutton', { name: 'Take (s)' });
    fireEvent.change(take, { target: { value: '121' } });
    expect(take).toHaveAccessibleDescription('Use a whole number from 4 to 120 seconds.');
  });

  it('reopens the untouched code sketch of a language instead of creating another on every visit', async () => {
    const sketchSummary = {
      id: 'daw-sketch', title: 'Strudel sketch', bpm: 120, laneCount: 1, kinds: ['strudel'],
      createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-20T00:00:00.000Z',
    };
    listDawSessions.mockResolvedValue([sketchSummary]);
    getDawSession.mockResolvedValue({ ...session(), id: 'daw-sketch', lanes: [newCodeLane('strudel', 120)] });
    renderAt('/music/daw/code/strudel');

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-sketch'));
    expect(createDawSession).not.toHaveBeenCalled();
  });

  it('creates a fresh code sketch once the newest one of that language has been edited', async () => {
    listDawSessions.mockResolvedValue([{
      id: 'daw-edited', title: 'Strudel sketch', bpm: 120, laneCount: 1, kinds: ['strudel'],
      createdAt: '2026-12-20T00:00:00.000Z', updatedAt: '2026-12-21T00:00:00.000Z',
    }]);
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-fresh' });
    getDawSession.mockResolvedValue({ ...session(), id: 'daw-fresh' });
    renderAt('/music/daw/code/strudel');

    await waitFor(() => expect(createDawSession).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Strudel sketch', lanes: [expect.objectContaining({ kind: 'strudel' })],
    }), { silent: true }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/music/daw/daw-fresh'));
  });

  it.each([
    ['reopens an untouched demo project', '2026-12-20T00:00:00.000Z', 'daw-demo'],
    ['creates a new demo project after an edit', '2026-12-21T00:00:00.000Z', 'daw-fresh'],
  ])('%s', async (_name, updatedAt, expectedId) => {
    const { title, song } = LANGUAGES.synth.demo;
    listDawSessions.mockResolvedValue([{
      id: 'daw-demo', title, bpm: 120, laneCount: 1, kinds: ['synth'], createdAt: '2026-12-20T00:00:00.000Z', updatedAt,
    }]);
    getDawSession.mockResolvedValue({ ...session(), id: 'daw-demo', lanes: [newLane('synth', title, { synthSource: song })] });
    createDawSession.mockResolvedValue({ ...session(), id: 'daw-fresh' });
    renderAt('/music/daw/code/synth?demo=1');

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${expectedId}`));
    expect(createDawSession).toHaveBeenCalledTimes(expectedId === 'daw-fresh' ? 1 : 0);
  });

  it('adds a Synth lane, plays its browser compile live and bounces that compiled score', async () => {
    let saved = { ...session(), revision: 1 };
    getDawSession.mockImplementation(async () => saved);
    patchDawSession.mockImplementation(async (_id, { expectedRevision: _expectedRevision, ...patch }) => {
      saved = { ...saved, ...patch, revision: saved.revision + 1 };
      return saved;
    });
    bounceDawSession.mockImplementationOnce(async () => {
      saved = {
        ...saved, revision: saved.revision + 1, trackId: 'track-synth',
        bounces: [{ id: 'job-synth', audioFilename: 'mix.wav', durationSec: 8, trackId: 'track-synth' }],
      };
      return { jobId: 'job-synth' };
    });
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
    expect(engine.current.setBuffer).not.toHaveBeenCalledWith(`synth:${synthLane.id}`, expect.anything());

    useSseProgress.mockImplementation((url) => (url
      ? { latest: { type: 'complete', result: { audioFilename: 'mix.wav', durationSec: 8, trackId: 'track-synth' } }, latestUrl: url, closed: true }
      : { latest: null, closed: false }));
    fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bounce' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));
    await waitFor(() => expect(bounceDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
      synthScores: { [synthLane.id]: compileSongSynth(synthLane.synthSource) },
    }), { silent: true }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Done' }));

    const codePanel = screen.getByRole('region', { name: 'DAW code viewer' });
    const editor = within(codePanel).getByLabelText('PortOS Synth source');
    fireEvent.change(editor, { target: { value: 'export default 1;' } });
    fireEvent.blur(editor);
    const alert = await within(codePanel).findByRole('alert', {}, { timeout: 2000 });
    expect(alert).toHaveTextContent('The last version keeps playing.');
    expect(compiler.compile).toHaveBeenLastCalledWith('export default 1;');
    fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bounce' }));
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

  it('keeps the keyboard in the bounce dialog from Bounce to Cancel bounce to Done (#25938)', async () => {
    const user = userEvent.setup();
    getDawSession.mockResolvedValue(session());
    bounceDawSession.mockResolvedValue({ jobId: 'job-1' });
    let frame = { latest: null, closed: false };
    useSseProgress.mockImplementation((url) => (url ? { ...frame, latestUrl: frame.latest ? url : null } : { latest: null, closed: false }));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Tools and layout' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bounce' }));
    const dialog = within(await screen.findByRole('dialog'));
    dialog.getByRole('button', { name: 'Bounce' }).focus();
    await user.keyboard('{Enter}');
    expect(await dialog.findByRole('button', { name: 'Cancel bounce' })).toHaveFocus();
    frame = { latest: { type: 'complete', result: { audioFilename: 'mix.wav', durationSec: 8 } }, closed: true };
    fireEvent.change(dialog.getByLabelText('Format'), { target: { value: 'flac' } });
    expect(await dialog.findByRole('button', { name: 'Done' })).toHaveFocus();
  });

  it('bounces loop stems, adopts the saved track, and opens its details inside the DAW', async () => {
    const initial = { ...session(), revision: 1, loopRange: { startSec: 2, endSec: 6 } };
    const result = {
      audioFilename: 'mix.flac', durationSec: 4, trackId: 'track-9',
      stems: [{ id: 'lane-vox', kind: 'lane', audioFilename: 'vox.flac' }],
    };
    getDawSession.mockResolvedValue(initial);
    getTrack.mockResolvedValue({ id: 'track-9', title: 'Bounced Track', artist: 'Test Artist', prompt: 'Warm keys', lyrics: '', audioFilename: 'mix.flac', renders: [] });
    bounceDawSession.mockImplementationOnce(async () => {
      getDawSession.mockResolvedValue({ ...initial, revision: 2, trackId: result.trackId, bounces: [{ id: 'job-1', ...result }] });
      return { jobId: 'job-1' };
    });
    useSseProgress.mockImplementation((url) => (url ? {
      latest: { type: 'complete', result }, latestUrl: url, closed: true,
    } : { latest: null, closed: false }));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Tools and layout' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Bounce' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByLabelText(/Mix and every lane/));
    fireEvent.click(within(dialog).getByLabelText(/Loop range/));
    fireEvent.change(within(dialog).getByLabelText('Format'), { target: { value: 'flac' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bounce' }));

    await waitFor(() => expect(bounceDawSession).toHaveBeenCalledWith(SESSION_ID, {
      format: 'flac', scope: 'stems', range: { startSec: 2, endSec: 6 }, createTrackTitle: 'Night drive',
    }, { silent: true }));
    expect(useSseProgress).toHaveBeenCalledWith('/api/daw/bounces/job-1/events', { maxFrames: 0 });
    const done = await within(dialog).findByText(/Bounced 0:04/);
    expect(done).toHaveAttribute('role', 'status');
    expect(within(done).queryAllByRole('link')).toEqual([]);
    const downloads = within(dialog).getAllByRole('link', { name: /Download/ }).map((link) => link.getAttribute('href'));
    expect(downloads).toEqual(['/data/music/mix.flac', '/data/music/vox.flac']);
    expect(within(dialog).getByText('Lane Vocal')).toBeInTheDocument();
    await waitFor(() => expect(getDawSession).toHaveBeenCalledTimes(2));
    expect(getDawSession).toHaveBeenLastCalledWith(SESSION_ID, { silent: true });
    expect(patchDawSession).not.toHaveBeenCalled();

    // Opening the saved track focuses the in-DAW Track panel instead of navigating away.
    fireEvent.click(within(done.closest('div')).getByRole('button', { name: 'the track' }));
    expect(await screen.findByDisplayValue('Bounced Track')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Track' })).toHaveFocus();
    expect(screen.getByTestId('location')).toHaveTextContent(`/music/daw/${SESSION_ID}`);
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Bounced Track v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save track' }));
    await waitFor(() => expect(updateTrack).toHaveBeenCalledWith('track-9', expect.objectContaining({ title: 'Bounced Track v2' }), { silent: true }));
  });

  it('plays a Synth lane live, edits it from the Synth studio with undo, and compares the output track takes', async () => {
    getDawSession.mockResolvedValue({ ...session(), trackId: 'track-1' });
    getTrack.mockResolvedValue({ id: 'track-1', renders: [] });
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);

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

    // Switch the right dock pane to Inspector to open Synth studio on the selected lane.
    fireEvent.click(screen.getByRole('tab', { name: /Inspector/ }));
    const studio = await screen.findByRole('region', { name: 'Synth studio' });
    fireEvent.click(within(studio).getByRole('button', { name: /Synth studio/ }));
    expect(within(studio).getByText(/Sections · 4 bars/)).toBeInTheDocument();
    fireEvent.click(within(studio).getByText(/Piano roll · instrument/));
    fireEvent.click(within(studio).getByRole('button', { name: 'Add layer' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource).not.toBe(original), { timeout: 2000 });
    const edited = patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource;
    await waitFor(() => expect(compiler.compile).toHaveBeenLastCalledWith(edited));
    await waitFor(() => expect(engine.current.setLiveSynth).toHaveBeenLastCalledWith(synthLane.id, expect.objectContaining({ ok: true })));
    expect(engine.current.stop).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)[1].lanes[1].synthSource).toBe(original), { timeout: 2000 });
  });

  it('appends the bars of the timeline loop from the Synth studio', async () => {
    getDawSession.mockResolvedValue({
      ...session(),
      // Bars 2 and 3 at 120 BPM in 4/4.
      loopRange: { startSec: 2, endSec: 6 },
      lanes: [{ id: 'lane-synth', name: 'Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }],
    });
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByTitle('Inspect bass'));
    fireEvent.click(screen.getByRole('tab', { name: /Inspector/ }));
    const studio = await screen.findByRole('region', { name: 'Synth studio' });
    fireEvent.click(within(studio).getByText(/Sections · 4 bars/));
    fireEvent.click(within(studio).getByRole('button', { name: 'Append selected loop' }));

    const appended = within(studio).getByRole('group', { name: 'Section 2: Reprise' });
    expect(within(appended).getByRole('spinbutton', { name: 'First bar' })).toHaveValue(2);
    expect(within(appended).getByRole('spinbutton', { name: 'Last bar' })).toHaveValue(3);
  });

  it('imports a .mid file into a Synth lane and restores the previous source on one undo', async () => {
    const initialSource = 'export default song({ title: "Original", bpm: 100, bars: 1 }, { lead: note("c4") });';
    getDawSession.mockResolvedValue({
      ...session(),
      lanes: [{ id: 'lane-synth', name: 'Synth', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: initialSource }],
    });
    compiler.compile = vi.fn(async (source) => validateSynthScore({ score: compileSongSynth(source) }, source));
    renderAt(`/music/daw/${SESSION_ID}`);

    await waitFor(() => expect(compiler.compile).toHaveBeenCalledWith(initialSource));
    fireEvent.click(await screen.findByTitle('Inspect lead'));
    fireEvent.click(screen.getByRole('tab', { name: /Inspector/ }));
    const studio = await screen.findByRole('region', { name: 'Synth studio' });

    const bytes = encodeMidiFile({
      tempos: [{ timeSec: 0, bpm: 120 }],
      tracks: [{ name: 'Lead', program: 80 }],
      notes: [{ midi: 60, startSec: 0, durationSec: 0.5 }, { midi: 67, startSec: 0.5, durationSec: 0.5 }],
    });
    const file = new File([bytes], 'Imported Motif.mid', { type: 'audio/midi' });
    fireEvent.change(within(studio).getByLabelText('Import .mid'), { target: { files: [file] } });

    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[0].synthSource).toContain('Imported Motif'), { timeout: 2000 });
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[0].synthSource).toBe(initialSource), { timeout: 2000 });
  });

  it('keeps the Synth studio open and the keyboard on the pressed control while an edit compiles, and when it fails', async () => {
    const user = userEvent.setup();
    getDawSession.mockResolvedValue({
      ...session(),
      lanes: [{ id: 'lane-synth', name: 'Pulse', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: MULTI_TRACK_SYNTH_SONG }],
    });
    const compile = async (source) => validateSynthScore({ score: compileSongSynth(source) }, source);
    compiler.compile = vi.fn(compile);
    renderAt(`/music/daw/${SESSION_ID}`);
    await user.click(await screen.findByTitle('Inspect bass'));
    await user.click(screen.getByRole('tab', { name: /Inspector/ }));
    const studio = await screen.findByRole('region', { name: 'Synth studio' });
    await user.click(within(studio).getByText(/Sections · 4 bars/));
    const sections = within(studio).getByText(/Sections · 4 bars/).closest('details');
    const save = within(studio).getByRole('button', { name: 'Apply arrangement' });
    const bars = within(studio).getByRole('spinbutton', { name: 'Last bar' });

    // The next compile waits for `finish`.
    let finish;
    compiler.compile.mockImplementationOnce(async (source) => { await new Promise((resolve) => { finish = resolve; }); return compile(source); });
    fireEvent.change(bars, { target: { value: '2' } });
    act(() => save.focus());
    const calls = compiler.compile.mock.calls.length;
    await user.keyboard('{Enter}');
    await waitFor(() => expect(compiler.compile).toHaveBeenCalledTimes(calls + 1));
    expect(within(studio).getByText('Compiling…')).toBeInTheDocument();
    expect(save).toHaveFocus();
    expect(save).toHaveAttribute('aria-disabled', 'true');
    await user.keyboard('{Enter}');
    await act(async () => finish());
    expect(await within(studio).findByText(/Sections · 2 bars/)).toBeInTheDocument();
    expect(compiler.compile).toHaveBeenCalledTimes(calls + 1);
    expect(sections).toBeInTheDocument();
    expect(sections.open).toBe(true);
    expect(save).toHaveFocus();
    expect(save).not.toHaveAttribute('aria-disabled');

    // A version that does not compile leaves the last one in the editors, to correct and apply again.
    compiler.compile.mockRejectedValueOnce(new Error('The arrangement is too long.'));
    fireEvent.change(bars, { target: { value: '3' } });
    await user.keyboard('{Enter}');
    expect(await within(studio).findByRole('alert')).toHaveTextContent('The arrangement is too long. The last version keeps playing.');
    expect(save).toHaveFocus();
    fireEvent.change(bars, { target: { value: '4' } });
    await user.keyboard('{Enter}');
    expect(await within(studio).findByText(/Sections · 4 bars/)).toBeInTheDocument();
    expect(save).toHaveFocus();

    // An added layer opens in the same piano roll, and undo takes it away again.
    const addLayer = within(studio).getByRole('button', { name: 'Add layer' });
    act(() => addLayer.focus());
    await user.keyboard('{Enter}');
    await waitFor(() => expect(within(studio).getByLabelText('Edit layer')).toHaveDisplayValue('Layer 2'));
    expect(within(studio).getByLabelText('Edit lane')).toHaveValue('bass');
    expect(addLayer).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(within(studio).getByLabelText('Edit layer')).toHaveDisplayValue('Layer 1'));
    expect(addLayer).toBeInTheDocument();
  });

  it('warns in the code panel and the Synth studio when a live lane ducks from a missing kick, and refuses a named unknown source', async () => {
    const song = (duck) => `export default song({ bpm: 120, bars: 1 }, { drums: sound("kick*4 snare"), pad: note("a3").duck(${duck}) });`;
    getDawSession.mockResolvedValue({
      ...session(),
      lanes: [{ id: 'duck-lane', name: 'Synth', kind: 'synth', gainDb: 0, duckAmount: 0, ...blankStrip, clips: [], synthSource: song('0.6') }],
    });
    compiler.compile = vi.fn(async (source) => {
      const validated = validateSynthScore({ score: compileSongSynth(source) }, source);
      if (!validated.ok) throw new Error(validated.error);
      return validated;
    });
    renderAt(`/music/daw/${SESSION_ID}`);
    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    expect(await within(codePanel).findByText(/no track has that name, so these play without ducking: pad\./)).toBeInTheDocument();
    expect(within(codePanel).getByText(/^Live ·/)).toBeInTheDocument();
    expect(engine.current.setLiveSynth).toHaveBeenCalledWith('duck-lane', expect.objectContaining({ ok: true }));

    fireEvent.click(screen.getByTitle('Select Synth Synth group'));
    fireEvent.click(screen.getByRole('tab', { name: /Inspector/ }));
    const studio = await screen.findByRole('region', { name: 'Synth studio' });
    fireEvent.click(within(studio).getByRole('button', { name: /Synth studio/ }));
    expect(within(studio).getByText(/without ducking: pad\./)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /Code/ }));
    const editor = within(codePanel).getByLabelText('PortOS Synth source');
    fireEvent.change(editor, { target: { value: song('0.6, 0.2, "kik"') } });
    fireEvent.blur(editor);
    expect(await within(codePanel).findByRole('alert', {}, { timeout: 2000 }))
      .toHaveTextContent('Track "pad": duck() listens to a track named "kik"; no track has that name. Tracks: drums, pad. The last version keeps playing.');
    expect(within(codePanel).queryByText(/without ducking/)).toBeNull();
  });

  it('revises a Synth lane from the DAW Code panel, applies only on request, and undoes it as one edit', async () => {
    getDawSession.mockResolvedValue(session());
    const proposed = 'export default song({ bpm: 120, bars: 2 }, { lead: note("a4") });';
    writeMusicCode.mockResolvedValueOnce({ code: proposed });
    renderAt(`/music/daw/${SESSION_ID}`);
    fireEvent.click(await screen.findByRole('button', { name: 'Add lane' }));
    fireEvent.click((await screen.findAllByRole('tab', { name: 'PortOS Synth' }))[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Add Synth lane' }));

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    const source = within(codePanel).getByLabelText('PortOS Synth source');
    const original = source.value;
    fireEvent.click(within(codePanel).getByRole('button', { name: 'AI code editor' }));
    fireEvent.change(within(codePanel).getByLabelText('Describe the lane or an edit'), { target: { value: 'Keep only a lead' } });
    fireEvent.click(within(codePanel).getByRole('button', { name: 'Revise code' }));
    expect(await within(codePanel).findByLabelText('Proposed lane source')).toHaveValue(proposed);
    expect(writeMusicCode).toHaveBeenCalledTimes(1);
    expect(writeMusicCode).toHaveBeenCalledWith(expect.objectContaining({
      language: 'synth', current: original, description: 'Keep only a lead', providerId: 'picked', model: 'model',
      effort: 'medium', guidance: expect.stringContaining('120 BPM in 4/4'),
    }), { silent: true });
    expect(source).toHaveValue(original);
    const toggle = within(codePanel).getByRole('button', { name: 'AI code editor' });
    fireEvent.click(toggle);
    expect(within(codePanel).getByLabelText('Proposed lane source')).not.toBeVisible();
    fireEvent.click(toggle);
    expect(within(codePanel).getByLabelText('Proposed lane source')).toHaveValue(proposed);
    await waitFor(() => expect(previewMusicCode).toHaveBeenCalledWith(expect.objectContaining({ current: original }), expect.anything()));
    fireEvent.click(within(codePanel).getByRole('button', { name: 'Apply to lane' }));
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

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    fireEvent.change(within(codePanel).getByLabelText('Length (s)'), { target: { value: '8' } });
    const source = within(codePanel).getByLabelText('SuperCollider code');
    const original = source.value;
    fireEvent.click(within(codePanel).getByRole('button', { name: 'AI code editor' }));
    fireEvent.change(within(codePanel).getByLabelText('Describe the lane or an edit'), { target: { value: 'Higher notes' } });
    fireEvent.click(within(codePanel).getByRole('button', { name: 'Revise code' }));
    expect(writeMusicCode).toHaveBeenCalledWith(expect.objectContaining({ language: 'supercollider', current: original, durationSec: 8 }), { silent: true });
    fireEvent.change(source, { target: { value: 'Pbind()' } });
    fireEvent.blur(source);
    await act(async () => { finish({ code: 'Pbind(1)' }); });
    expect(await within(codePanel).findByLabelText('Proposed lane source')).toHaveValue('Pbind(1)');
    expect(within(codePanel).getByRole('button', { name: 'Apply to lane' })).toBeDisabled();
    expect(within(codePanel).getByRole('button', { name: 'Download proposal' })).toBeEnabled();
    expect(source).toHaveValue('Pbind()');
    expect(renderSuperCollider).not.toHaveBeenCalled();
  });

  it('renders a SuperCollider lane at the session tempo, places the take on that lane, and opens Track details in-DAW', async () => {
    getDawSession.mockResolvedValue(session());
    renderSuperCollider.mockResolvedValue({ jobId: 'sc-job-1' });
    createTrack.mockResolvedValue({ id: 'track-sc' });
    saveSuperColliderTake.mockResolvedValue({ filename: 'sc.wav', track: { id: 'track-sc', renders: [{ id: 'sc-take', audioFilename: 'sc.wav' }] } });
    getTrack.mockResolvedValue({ id: 'track-sc', title: 'SC Track', renders: [{ id: 'sc-take', audioFilename: 'sc.wav', engine: 'supercollider', createdAt: '2026-12-01T00:00:00.000Z' }] });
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

    const codePanel = await screen.findByRole('region', { name: 'DAW code viewer' });
    await waitFor(() => expect(patchDawSession.mock.calls.at(-1)?.[1].lanes[1]?.kind).toBe('supercollider'), { timeout: 2000 });
    const laneId = patchDawSession.mock.calls.at(-1)[1].lanes[1].id;

    fireEvent.change(within(codePanel).getByLabelText('Length (s)'), { target: { value: '8' } });
    fireEvent.click(within(codePanel).getByRole('button', { name: 'Render' }));
    await waitFor(() => expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-sc', renderId: 'sc-take', laneId }, { silent: true }));
    expect(renderSuperCollider).toHaveBeenCalledWith({ code: expect.stringContaining('SynthDef'), durationSec: 8, tempoBpm: 120 }, { silent: true });
    expect(createTrack).toHaveBeenCalledWith({ title: 'Night drive · SuperCollider' }, { silent: true });
    expect(saveSuperColliderTake).toHaveBeenCalledWith('track-sc', { jobId: 'sc-job-1', title: 'SuperCollider' }, { silent: true });
    expect(await within(codePanel).findByText('On the lane')).toBeInTheDocument();
    expect(within(codePanel).getByRole('button', { name: 'Track details' })).toBeInTheDocument();
    expect(within(codePanel).queryByRole('link', { name: 'Open track' })).not.toBeInTheDocument();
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
    within(earlier).getByRole('button', { name: /^Use / }).focus();
    fireEvent.click(document.activeElement);
    await waitFor(() => expect(importDawTrack).toHaveBeenLastCalledWith(SESSION_ID, { trackId: 'track-ai', renderId: 'take-1', laneId }, { silent: true }));
    expect(await within(earlier).findByText('On the lane')).toBeInTheDocument();
    expect(earlier).toHaveFocus();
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

  describe('a microphone recording', () => {
    const STAYS = 'Still recording. Stop to keep the take, or discard it.';
    let microphone;
    let getUserMedia;
    beforeEach(() => {
      microphone = { stop: vi.fn() };
      getUserMedia = vi.fn(async () => ({ getTracks: () => [microphone] }));
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } });
      vi.stubGlobal('MediaRecorder', function MediaRecorder(stream) {
        this.stream = stream;
        this.state = 'inactive';
        this.mimeType = 'audio/webm';
        this.start = () => { this.state = 'recording'; };
        this.stop = () => {
          this.state = 'inactive';
          queueMicrotask(() => act(() => {
            this.ondataavailable({ data: new Blob(['take']) });
            this.onstop?.();
          }));
        };
      });
      createTrack.mockResolvedValue({ id: 'track-mic' });
      uploadTrackAudio.mockResolvedValue({});
      importDawTrack.mockResolvedValue(session());
      getTrack.mockResolvedValue({ id: 'track-mic', renders: [] });
    });
    afterEach(() => {
      cleanup();
      delete navigator.mediaDevices;
      vi.unstubAllGlobals();
    });

    const openRecorder = async (user) => {
      await openSession();
      await user.click(screen.getByRole('button', { name: 'Add lane' }));
      await user.click(await screen.findByRole('tab', { name: 'Record or upload' }));
      return screen.getByRole('dialog', { name: 'Add a lane' });
    };
    const record = async (user) => {
      const dialog = await openRecorder(user);
      await user.click(within(dialog).getByRole('button', { name: 'Record microphone' }));
      await within(dialog).findByRole('button', { name: /^Stop recording/ });
      return dialog;
    };

    it('goes on through Escape, a click beside the dialog and another tab, and Stop saves it on a lane', async () => {
      const user = userEvent.setup();
      const dialog = await record(user);
      for (const leave of [
        () => user.keyboard('{Escape}'),
        () => user.click(dialog.parentElement),
        () => user.click(within(dialog).getByRole('tab', { name: 'From Tracks' })),
      ]) {
        const before = within(dialog).queryByRole('alert');
        await leave();
        const answer = within(dialog).getByRole('alert');
        expect(answer).toHaveTextContent(STAYS);
        expect(answer).not.toBe(before);
        expect(within(dialog).getByRole('button', { name: /^Stop recording/ })).toBeInTheDocument();
      }
      expect(microphone.stop).not.toHaveBeenCalled();

      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      await waitFor(() => expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-mic' }, { silent: true }));
      expect(microphone.stop).toHaveBeenCalled();
      expect(uploadTrackAudio.mock.calls[0][1].get('track').name).toMatch(/^recording-.*\.wav$/);
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Add a lane' })).not.toBeInTheDocument());
      // The next visit starts free of the last recording.
      await user.click(screen.getByRole('button', { name: 'Add lane' }));
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Add a lane' })).not.toBeInTheDocument();
    });

    it('is dropped by Discard only: the microphone closes, nothing is sent and the dialog can close', async () => {
      const user = userEvent.setup();
      const dialog = await record(user);
      within(dialog).getByRole('button', { name: 'Discard' }).focus();
      await user.keyboard('{Enter}');
      expect(microphone.stop).toHaveBeenCalled();
      expect(within(dialog).getByRole('button', { name: 'Record microphone' })).toHaveFocus();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Add a lane' })).not.toBeInTheDocument();
      expect(createTrack).not.toHaveBeenCalled();
    });

    it('is kept when saving it failed, and can be saved again', async () => {
      const user = userEvent.setup();
      createTrack.mockRejectedValueOnce(new Error('Server unavailable'));
      const dialog = await record(user);
      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      const again = await within(dialog).findByRole('button', { name: 'Save the recording again' });
      expect(within(dialog).getByRole('alert')).toHaveTextContent('Server unavailable');
      await user.keyboard('{Escape}');
      expect(within(dialog).getByText('The recording is not saved. Save it again, or discard it.')).toBeInTheDocument();
      await user.click(again);
      await waitFor(() => expect(importDawTrack).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
    });

    it('saves to the same track on each try after a failed upload', async () => {
      const user = userEvent.setup();
      uploadTrackAudio.mockRejectedValueOnce(new Error('Upload failed')).mockRejectedValueOnce(new Error('Upload failed'));
      const dialog = await record(user);
      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      await user.click(await within(dialog).findByRole('button', { name: 'Save the recording again' }));
      await waitFor(() => expect(uploadTrackAudio).toHaveBeenCalledTimes(2));
      await user.click(await within(dialog).findByRole('button', { name: 'Save the recording again' }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(createTrack).toHaveBeenCalledTimes(1);
      expect(uploadTrackAudio.mock.calls.map(([id]) => id)).toEqual(['track-mic', 'track-mic', 'track-mic']);
      expect(importDawTrack).toHaveBeenCalledTimes(1);
      expect(deleteTrack).not.toHaveBeenCalled();
    });

    it('only adds the lane on the next try when the audio is already saved', async () => {
      const user = userEvent.setup();
      importDawTrack.mockRejectedValueOnce(new Error('Lane failed'));
      const dialog = await record(user);
      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      await user.click(await within(dialog).findByRole('button', { name: 'Save the recording again' }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(uploadTrackAudio).toHaveBeenCalledTimes(1);
      expect(importDawTrack).toHaveBeenCalledTimes(2);
      expect(deleteTrack).not.toHaveBeenCalled();
    });

    it('uploads nothing again when a failed upload had reached the server', async () => {
      const user = userEvent.setup();
      uploadTrackAudio.mockRejectedValueOnce(new Error('Response lost'));
      getTrack.mockResolvedValue({ id: 'track-mic', audioFilename: 'arrived.wav' });
      const dialog = await record(user);
      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      await user.click(await within(dialog).findByRole('button', { name: 'Save the recording again' }));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(uploadTrackAudio).toHaveBeenCalledTimes(1);
      expect(importDawTrack).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['removes', { id: 'track-mic', renders: [] }, 1],
      ['keeps', { id: 'track-mic', audioFilename: 'arrived.wav' }, 0],
    ])('discard after a failed upload %s the track', async (_verb, saved, removals) => {
      const user = userEvent.setup();
      uploadTrackAudio.mockRejectedValueOnce(new Error('Upload failed'));
      getTrack.mockResolvedValue(saved);
      const dialog = await record(user);
      await user.click(within(dialog).getByRole('button', { name: /^Stop recording/ }));
      await within(dialog).findByRole('button', { name: 'Save the recording again' });
      await user.click(within(dialog).getByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(getTrack).toHaveBeenCalledWith('track-mic', { silent: true }));
      await waitFor(() => expect(deleteTrack).toHaveBeenCalledTimes(removals));
    });

    it('removes the empty track of a failed file when another file is chosen', async () => {
      const user = userEvent.setup();
      createTrack.mockResolvedValueOnce({ id: 'track-first' }).mockResolvedValueOnce({ id: 'track-second' });
      uploadTrackAudio.mockRejectedValueOnce(new Error('Upload failed'));
      getTrack.mockResolvedValue({ id: 'track-first', renders: [] });
      await openRecorder(user);
      const choose = (name) => fireEvent.change(screen.getByLabelText(/Choose audio file/), { target: { files: [new File(['RIFF'], name, { type: 'audio/wav' })] } });
      choose('one.wav');
      await screen.findByRole('button', { name: 'Save one.wav again' });
      choose('two.wav');
      await waitFor(() => expect(deleteTrack).toHaveBeenCalledWith('track-first', { silent: true }));
      await waitFor(() => expect(importDawTrack).toHaveBeenCalledWith(SESSION_ID, { trackId: 'track-second' }, { silent: true }));
      expect(deleteTrack).toHaveBeenCalledTimes(1);
    });

    it('asks before the page is left', async () => {
      const user = userEvent.setup();
      const dialog = await record(user);
      const closing = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(closing);
      expect(closing.defaultPrevented).toBe(true);

      fireEvent.click(screen.getByText('Go elsewhere'));
      await user.click(await within(dialog).findByRole('button', { name: 'Stay' }));
      expect(microphone.stop).not.toHaveBeenCalled();
      fireEvent.click(screen.getByText('Go elsewhere'));
      const question = await within(dialog).findByRole('group', { name: 'Discard the microphone recording' });
      await user.click(within(question).getByRole('button', { name: 'Discard' }));
      await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/music\/daw$/));
      expect(microphone.stop).toHaveBeenCalled();
    });

    it('does not start when the dialog was closed while the browser asked for the microphone', async () => {
      const user = userEvent.setup();
      let allow;
      getUserMedia.mockImplementation(() => new Promise((resolve) => { allow = resolve; }));
      const dialog = await openRecorder(user);
      await user.click(within(dialog).getByRole('button', { name: 'Record microphone' }));
      await user.keyboard('{Escape}');
      expect(dialog).not.toBeInTheDocument();
      await act(async () => allow({ getTracks: () => [microphone] }));
      expect(microphone.stop).toHaveBeenCalled();
    });
  });

  describe('DAW workspace layout menu', () => {
    const DOCK_KEY = 'portos.dock.music-daw.v2';
    const PRESETS = [
      { label: 'Arrange (3-column)', panel: 'Arrangement' },
      { label: 'Mix console', panel: 'Mixer' },
      { label: 'Synth & code', panel: 'Code' },
    ];
    let widthSpy;
    const setWidth = (px) => {
      widthSpy?.mockRestore();
      widthSpy = vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(px);
    };
    // One panel mounts at a time here, so the Play button is not on screen: wait for the Tools & layout menu instead.
    const openNarrowSession = async () => {
      getDawSession.mockResolvedValue(session());
      renderAt(`/music/daw/${SESSION_ID}`);
      await screen.findByRole('button', { name: 'Tools and layout' });
    };
    const choose = async (name) => {
      fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
      // Presets are radio items; panels and reset are plain menu items.
      await screen.findByRole('menu');
      const item = screen.queryByRole('menuitemradio', { name }) ?? screen.getByRole('menuitem', { name });
      fireEvent.click(item);
    };
    const shownPanel = () => screen.getAllByRole('tab').find((tab) => tab.getAttribute('aria-selected') === 'true')?.textContent;

    afterEach(() => {
      widthSpy?.mockRestore();
      widthSpy = null;
    });

    describe('in a narrow window (390 px, one panel on screen)', () => {
      beforeEach(() => setWidth(390));

      it.each(PRESETS)('opens the main panel of $label when it is chosen', async ({ label, panel }) => {
        await openNarrowSession();
        await choose(label);
        await waitFor(() => expect(shownPanel()).toMatch(panel));
      });

      it('opens the main panel again when the active preset is chosen after another panel was shown', async () => {
        await openNarrowSession();
        await choose('Mix console');
        await waitFor(() => expect(shownPanel()).toMatch('Mixer'));
        await choose('Track');
        await waitFor(() => expect(shownPanel()).toMatch('Track'));
        await choose('Mix console');
        await waitFor(() => expect(shownPanel()).toMatch('Mixer'));
      });

      it('shows the Arrangement panel again when the layout is reset', async () => {
        await openNarrowSession();
        await choose('Synth & code');
        await waitFor(() => expect(shownPanel()).toMatch('Code'));
        await choose('Reset layout');
        await waitFor(() => expect(shownPanel()).toMatch('Arrangement'));
      });

      it('marks the chosen preset and keeps it as the saved layout', async () => {
        await openNarrowSession();
        await choose('Mix console');
        await waitFor(() => expect(JSON.parse(window.localStorage.getItem(DOCK_KEY)).presetId).toBe('mix'));
        fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
        expect(await screen.findByRole('menuitemradio', { name: 'Mix console' })).toHaveAttribute('aria-checked', 'true');
        expect(screen.getByRole('menuitemradio', { name: 'Arrange (3-column)' })).toHaveAttribute('aria-checked', 'false');
      });
    });

    describe('in a wide window (1440 px)', () => {
      beforeEach(() => setWidth(1440));

      it.each(PRESETS)('applies the $label layout and marks it active', async ({ label }) => {
        await openSession();
        await choose(label);
        await waitFor(() => expect(JSON.parse(window.localStorage.getItem(DOCK_KEY)).presetId).toBe(
          { 'Arrange (3-column)': 'arrange', 'Mix console': 'mix', 'Synth & code': 'synth' }[label],
        ));
        fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
        expect(await screen.findByRole('menuitemradio', { name: label })).toHaveAttribute('aria-checked', 'true');
      });

      it('keeps a preset chosen while narrow as the wide layout, and a later wide choice still applies', async () => {
        await openSession();
        // Narrow choice, then back to wide: the wide view shows the chosen preset, not a stale one.
        setWidth(390);
        await choose('Mix console');
        await waitFor(() => expect(JSON.parse(window.localStorage.getItem(DOCK_KEY)).presetId).toBe('mix'));
        cleanup();
        setWidth(1440);
        await openSession();
        fireEvent.click(screen.getByRole('button', { name: 'Tools and layout' }));
        expect(await screen.findByRole('menuitemradio', { name: 'Mix console' })).toHaveAttribute('aria-checked', 'true');
        fireEvent.click(screen.getByRole('menuitemradio', { name: 'Synth & code' }));
        await waitFor(() => expect(JSON.parse(window.localStorage.getItem(DOCK_KEY)).presetId).toBe('synth'));
      });
    });
  });

  describe('contextual studio bar, shortcuts popover, and empty-library onboarding', () => {
    it('omits idle disabled range buttons, reveals contextual range actions with loop override, and commits selection as arrangement loop', async () => {
      await openSession({ ...session(), loopRange: { startSec: 0, endSec: 4 } });

      // No permanently disabled range buttons when idle.
      expect(screen.queryByRole('button', { name: 'Duplicate range' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Loop selection' })).not.toBeInTheDocument();
      expect(screen.queryByRole('region', { name: 'Range actions' })).not.toBeInTheDocument();

      // Drag a range across bars 2–4 (2s to 8s at 120 BPM 4/4).
      const timeline = screen.getByRole('group', { name: 'Timeline' });
      const firstLane = timeline.querySelector('[data-daw-lane-id]');
      const track = firstLane.querySelector('[data-daw-range-track]');
      const pxPerSec = Number.parseFloat(track.style.width) / 16;
      vi.spyOn(track, 'getBoundingClientRect').mockReturnValue({ left: 224 });
      vi.spyOn(firstLane, 'getBoundingClientRect').mockReturnValue({ bottom: 100 });
      fireEvent.pointerDown(track, { button: 0, pointerId: 1, clientX: 224 + 2 * pxPerSec, clientY: 60 });
      fireEvent.pointerMove(timeline, { pointerId: 1, clientX: 224 + 8 * pxPerSec, clientY: 60 });
      fireEvent.pointerUp(timeline, { pointerId: 1, clientX: 224 + 8 * pxPerSec, clientY: 60 });

      const rangeBar = screen.getByRole('region', { name: 'Range actions' });
      expect(within(rangeBar).getByText('Bars 2–4 selected')).toBeInTheDocument();
      expect(within(rangeBar).getByRole('button', { name: 'Duplicate range' })).toBeEnabled();
      expect(within(rangeBar).getByRole('button', { name: 'Loop selection' })).toHaveAttribute('aria-pressed', 'false');

      // Activate selection loop and verify explicit override cue.
      fireEvent.click(within(rangeBar).getByRole('button', { name: 'Loop selection' }));
      expect(within(rangeBar).getByRole('button', { name: 'Loop selection' })).toHaveAttribute('aria-pressed', 'true');
      expect(within(rangeBar).getByText('Auditioning selection (overrides arrangement loop)')).toBeInTheDocument();
      expect(timeline.querySelector('[data-loop]')).toHaveAttribute('data-overridden', 'true');
      expect(timeline.querySelector('[data-audition-loop]')).toBeInTheDocument();

      // Commit selection as the persistent arrangement loop in one click.
      fireEvent.click(within(rangeBar).getByRole('button', { name: 'Set as arrangement loop' }));
      expect(engine.current.setAuditionLoop).toHaveBeenLastCalledWith(null);
      await waitFor(() => expect(patchDawSession).toHaveBeenCalledWith(SESSION_ID, expect.objectContaining({
        loopRange: { startSec: 2, endSec: 8 },
      }), { silent: true }), { timeout: 2000 });

      // Clear (Esc) button clears selection.
      fireEvent.click(within(rangeBar).getByRole('button', { name: 'Clear (Esc)' }));
      expect(screen.queryByRole('region', { name: 'Range actions' })).not.toBeInTheDocument();
    });

    it('discards inline project title edits on Escape without saving, and commits edits on Enter', async () => {
      const user = userEvent.setup();
      await openSession();
      const projectGroup = screen.getByRole('group', { name: 'Project' });
      expect(within(projectGroup).getAllByRole('button')).toHaveLength(1);
      expect(within(projectGroup).getByRole('button', { name: 'Open DAW project, now Night drive' })).toBeInTheDocument();
      const title = screen.getByRole('textbox', { name: 'Project' });
      expect(title).toHaveValue('Night drive');

      await user.clear(title);
      await user.type(title, 'Discarded title{Escape}');
      expect(title).toHaveValue('Night drive');
      expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Project' }));
      expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'true');
      expect(patchDawSession).not.toHaveBeenCalled();

      await user.clear(title);
      await user.type(title, 'Saved title{Enter}');
      expect(title).toHaveValue('Saved title');
      expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Project' }));
      expect(screen.getByRole('button', { name: 'Undo' })).toHaveAttribute('aria-disabled', 'false');
      await waitFor(() => expect(patchDawSession).toHaveBeenCalledWith(
        SESSION_ID,
        expect.objectContaining({ title: 'Saved title' }),
        { silent: true },
      ), { timeout: 2000 });
    });

    it('opens the Shortcuts popover with accurate timeline, automation, and keyboard gesture cues', async () => {
      await openSession();
      fireEvent.click(screen.getByRole('button', { name: 'Keyboard shortcuts and gestures' }));
      const dialog = await screen.findByRole('dialog', { name: 'DAW shortcuts and gestures' });
      expect(within(dialog).getByText('Drag empty space')).toBeInTheDocument();
      expect(within(dialog).getByText('Shift + Drag clips')).toBeInTheDocument();
      expect(within(dialog).getByText('Alt / Ctrl + Wheel')).toBeInTheDocument();
      expect(within(dialog).getByText('⌘/Ctrl + D')).toBeInTheDocument();
      expect(within(dialog).getByText('⌘/Ctrl + L')).toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole('button', { name: 'Close shortcuts' }));
      expect(screen.queryByRole('dialog', { name: 'DAW shortcuts and gestures' })).not.toBeInTheDocument();
    });

    it('shows onboarding empty state on an empty library and filter-mismatch state with Clear filters when filtered', async () => {
      listDawSessions.mockResolvedValue([]);
      createDawSession.mockResolvedValue({ ...session(), id: 'daw-demo-open' });
      getDawSession.mockResolvedValue({ ...session(), id: 'daw-demo-open' });
      renderAt('/music/daw');

      const onboarding = await screen.findByRole('region', { name: 'Get started with Music DAW' });
      expect(within(onboarding).getByRole('button', { name: 'New project' })).toBeInTheDocument();
      expect(within(onboarding).getByRole('button', { name: 'Browse demos' })).toBeInTheDocument();

      // Applying a search filter switches to filter-mismatch copy with Clear filters.
      const search = screen.getByLabelText('Search DAW projects and tracks');
      fireEvent.change(search, { target: { value: 'nonexistent-song' } });
      expect(screen.getByText('No matching projects or tracks')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
      expect(search).toHaveValue('');
      expect(screen.getByRole('region', { name: 'Get started with Music DAW' })).toBeInTheDocument();

      // Clicking Browse demos opens the Demos tab.
      fireEvent.click(screen.getByRole('button', { name: 'Browse demos' }));
      expect(screen.getByRole('tab', { name: 'Demos' })).toHaveAttribute('aria-selected', 'true');
    });
  });
});
