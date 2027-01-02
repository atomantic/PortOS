/**
 * Shared mock scaffold for the Film page suites (`pages/Film*.test.jsx`).
 *
 * **Importing this module registers the mocks.** `vi.mock` is hoisted only within the
 * file that writes it, so these registrations run when this module is evaluated: each
 * Film suite imports it before any mocked module (services, Toast) so its own bindings
 * are the mocked ones.
 *
 * The helpers at the end are how the suites reach a control. Each looks inside the control's own
 * panel, region or dialog, so a rename is one edit here and a namesake elsewhere breaks nothing.
 * Wait for one with `await waitFor(helper)`; a `queryBy` helper also serves absence checks.
 */
import { useImperativeHandle } from 'react';
import { beforeAll, expect, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import { mockApi } from './mockApi.js';
import Film from '../pages/Film.jsx';
import { getWritersRoomWork } from '../services/apiWritersRoom.js';
import { getFilmSpend } from '../services/apiFilm.js';

// A stand-in for the server's push channel: tests emit the events the real socket would deliver.
const socketListeners = vi.hoisted(() => new Map());
vi.mock('../components/threads/RecordThreadsStrip.jsx', () => ({ default: ({ kind, id }) => <div data-testid="thread-strip" data-kind={kind} data-id={id} /> }));
// The practice link reads feature and POST state of its own; its suite covers when it shows.
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../components/media/HouseRulesLine.jsx', () => ({ default: () => null }));
vi.mock('../services/apiProductionRules.js', async (importOriginal) => ({ ...(await importOriginal()), getProductionRules: async () => ({ rules: [] }) }));
vi.mock('../services/socket', () => ({
  default: {
    on: (event, handler) => socketListeners.set(event, [...(socketListeners.get(event) || []), handler]),
    off: (event, handler) => socketListeners.set(event, (socketListeners.get(event) || []).filter((item) => item !== handler)),
    emit: vi.fn(), connected: false,
  },
}));
// A query can find the page's text before React runs the passive effects that subscribe, and an event
// emitted then reaches nobody. Wait for a subscriber, so a push is never silently dropped.
export const pushSocket = async (event, payload) => {
  await waitFor(() => expect(socketListeners.get(event) ?? [], `no ${event} subscriber`).not.toHaveLength(0));
  act(() => { socketListeners.get(event).forEach((handler) => handler(payload)); });
};
export const pushWorkChanged = (payload) => pushSocket('writers-room:work-changed', { workId: 'example', draftId: null, ...payload });

vi.mock('../services/apiWritersRoom.js', (importOriginal) => mockApi(importOriginal, {
  // A choice about a take saves itself, so an unscripted save answers like the server.
  saveWritersRoomDraft: vi.fn(async (id, body) => ({ ...await getWritersRoomWork(id), activeDraftBody: body })),
  getWorkCast: vi.fn(async () => ({
    characters: [{ id: 'c-1', type: 'character', name: 'Captain', physicalDescription: 'A long white beard.' }], places: [],
  })),
}));
vi.mock('../services/apiFilm.js', (importOriginal) => mockApi(importOriginal, {
  listFilmCuts: vi.fn(async () => []),
  listFilmStills: vi.fn(async () => ({ jobs: [], failed: [] })),
  listFilmClips: vi.fn(async () => ({ jobs: [], failed: [] })),
}));
// The shot editor reads its repair pins once it opens (#25126); pages under test start with none.
vi.mock('../services/apiTakeRepairPins.js', (importOriginal) => mockApi(importOriginal, {
  takeRepairPinApi: () => ({ read: async () => ({ pins: {} }), write: vi.fn(), check: vi.fn() }),
}));
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...(await importOriginal()), listThreads: async () => ({ threads: [] }), developIdea: vi.fn() }));
vi.mock('../services/apiBrainIdeas.js', (importOriginal) => mockApi(importOriginal, {
  getIdeaSuggestions: vi.fn(async () => ({ ideas: [] })),
}));
vi.mock('../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), runMediaJobNext: vi.fn() }));

// The page loads its editor on demand (Film.lazyWorkspace.test.jsx covers that). Loading it here keeps a
// cold module graph out of the first test's 5 s lookup.
beforeAll(() => import('../components/film/FilmWorkspace'));

// The 3D viewport needs WebGL; this stand-in reports the frame the Film clock asked it to draw. `previzStage.people` holds what
// a press or a drag of a person calls, and `previzStage.view` is where the orbit view stands.
const previz3d = vi.hoisted(() => ({ people: null, view: null }));
export const previzStage = previz3d;
vi.mock('../components/musicVideo/PrevizCanvas.jsx', () => ({
  default: ({ frame, orbit, castModels, drawnAspect, orbitLensMm, orbitRef, actorHandle }) => {
    useImperativeHandle(orbit ? orbitRef : null, () => ({ getView: () => previz3d.view }));
    previz3d.people = orbit ? actorHandle : null;
    return (
      <output data-testid="previz-frame" data-orbit={String(Boolean(orbit))} data-cast-models={JSON.stringify(castModels)} data-aspect={frame.camera.aspect} data-drawn-aspect={drawnAspect} data-orbit-lens={orbitLensMm}>
        {`${frame.cut.sceneId}: ${frame.actors.filter((actor) => actor.visible).map((actor) => actor.name).join(', ') || 'nobody'} at ${frame.camera.position.map((n) => n.toFixed(2)).join(' ')}`}
      </output>
    );
  },
}));

// The Development library: an in-memory library per test, updated by the import call.
const devLibrary = vi.hoisted(() => ({ current: null }));
vi.mock('../services/apiFilmDevelopment.js', (importOriginal) => mockApi(importOriginal, {
  getFilmDevelopment: vi.fn(async (workId, { query }) => {
    const { devArtifacts = [], updatedAt = null } = devLibrary.current || {};
    if (query.view === 'detail') return { artifact: devArtifacts.find(a => a.id === query.artifactId) || null };
    if (query.view === 'page') {
      const results = devArtifacts.filter(a => !!a.deleted === !!query.removed && (!query.shotId || a.links.shotIds.includes(query.shotId))
        && (!query.q || a.title.includes(query.q)) && (!query.kind || a.kind === query.kind) && (!query.status || a.status === query.status));
      const start = Number(query.cursor || 0);
      return { items: results.slice(start, start + 32), total: results.length, nextCursor: start + 32 < results.length ? String(start + 32) : null };
    }
    const active = devArtifacts.filter(a => !a.deleted);
    const shotCounts = {};
    for (const a of active) for (const shot of a.links.shotIds) shotCounts[shot] = (shotCounts[shot] || 0) + 1;
    return { workId, updatedAt, studies: [], shotCounts, stats: { total: active.length, removed: devArtifacts.length - active.length,
      versions: active.length, bytes: 1024, removedBytes: 0 } };
  }),
  filmDevelopmentFileUrl: (workId, artifactId, version = null) => `/api/writers-room/works/${workId}/development/${artifactId}/file${version ? `?version=${version}` : ''}`,
}));

vi.mock('../services/apiImageVideo.js', async importOriginal => ({
  ...await importOriginal(),
  uploadGalleryVideo: vi.fn(), uploadGalleryImage: vi.fn(), renderTimelineProject: vi.fn(),
  getVideoGenModelContext: vi.fn(async () => ({ usableBackends: ['local', 'grok', 'gemini', 'fal'], models: [] })),
  // Saved takes look up their delivery shortfall (#24706); none of these fixtures was delivered short.
  getGalleryImages: vi.fn(async () => []), getVideoHistoryByIds: vi.fn(async () => []),
  // A shown clip take reads the model it was rendered with, to offer Extend; this one cannot extend.
  getVideoHistoryItem: vi.fn(async () => ({ modelId: 'ltx-2.5' })),
  // The picture-style editor lists the curated presets; none is needed for these fixtures.
  listImageStylePresets: vi.fn(async () => []),
}));

vi.mock('../services/apiSystem.js', (importOriginal) => mockApi(importOriginal, {
  getSettings: vi.fn(async () => ({ filmLookPresets: [] })),
  updateSettings: vi.fn(async () => ({})),
}));

// Effect tiles paint with the render's canvas painter, which needs a real 2D canvas.
vi.mock('../../../server/lib/musicVideo/musicVideoGlitchCanvas.js', () => ({
  createMusicVideoGlitchPainter: () => () => {},
}));
vi.mock('../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));

vi.mock('../services/apiPipeline.js', async importOriginal => ({
  ...await importOriginal(),
  listPipelineTtsVoices: vi.fn(async () => ({ voices: [
    { id: 'piper:alpha', engine: 'piper', voice: 'alpha', name: 'alpha' },
    { id: 'piper:beta', engine: 'piper', voice: 'beta', name: 'beta' },
  ] })),
  previewPipelineTtsVoice: vi.fn(),
}));

vi.mock('../services/apiVoice.js', (importOriginal) => mockApi(importOriginal, {
  getVoiceStudioStatus: vi.fn(async () => ({
    supported: true, ready: true, busy: false, state: 'idle',
    zonos: { supported: true, small: true, mini: true, busy: false, state: 'idle', detail: '' },
  })),
}));

vi.mock('../services/apiTracks.js', (importOriginal) => mockApi(importOriginal, {
  trackImportEventsUrl: (jobId) => `/api/tracks/import/${jobId}/events`,
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));

// The Project popover's link selects read these name lists once the page opens.
vi.mock('../services/apiMoodBoard.js', async importOriginal => ({ ...await importOriginal(), listMoodBoardNames: vi.fn(async () => [{ id: 'mb-1', name: 'Neon alley' }]) }));
vi.mock('../services/apiNavNames.js', async importOriginal => ({ ...await importOriginal(), listUniverseNames: vi.fn(async () => [{ id: 'uni-1', name: 'Glass City' }]) }));

vi.mock('../services/apiCatalog.js', async importOriginal => ({
  ...await importOriginal(),
  listCatalogIngredientsMedia: vi.fn(async () => ({})),
  listCatalogIngredientsForRef: vi.fn(async () => [{
    role: 'cast', ingredient: { id: 'c-1', type: 'character', name: 'Captain', payload: { physicalDescription: 'A long white beard.' } },
  }]),
}));

export const draft = { id: 'example', title: 'A Journey', activeDraftBody: `Title: A Journey

EXT. HARBOUR - DAY

[[SHOT pier 4s | Long lens.]]
[[TAKE pier.png | Frame]]
[[TAKE test.mp4 | Motion]]
A boat drifts.

ME (V.O.)
My return.
[[SOUND A gull.]]

INT. CABIN - DAY

[[SHOT cabin 6s | Close.]]
A door opens.

CAPTAIN
Come in.` };

export function Destination() {
  const { state, pathname, search } = useLocation();
  return <><p>{pathname}{search} • {state.mediaPrompt}</p>
    {state.imageStylePreset && <p data-testid="image-style-handoff">{JSON.stringify(state.imageStylePreset)}</p>}
  </>;
}

let spendReadsAtOpen = 0;

/** Render the Film page at `path`, serving `work` when one is given. */
export function open(path, work) {
  spendReadsAtOpen = getFilmSpend.mock.calls.length;
  if (work) getWritersRoomWork.mockResolvedValue(work);
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/film" element={<Film />} />
    <Route path="/film/:workId" element={<Film />} />
    <Route path="/film/:workId/script/:shotId?" element={<Film script />} />
    <Route path="/film/:workId/shot/:shotId" element={<Film />} />
    <Route path="/media/:kind" element={<Destination />} />
  </Routes></MemoryRouter>);
}

export { socketListeners, devLibrary };

/**
 * Let the loaded film's mount reads (links, spend, chapters, version changes) land inside act. The page can
 * show before the passive effects that start them have run, so a test ending on synchronous steps would
 * otherwise receive their answers outside act. The spend read proves those effects ran.
 */
export async function settleFilm() {
  await waitFor(() => expect(getFilmSpend.mock.calls.length).toBeGreaterThan(spendReadsAtOpen));
  await act(() => new Promise((resolve) => setTimeout(resolve)));
}

/** `work` as the server answers a read or switch with `slotsFor`: the other versions come without their settings. */
export const answerSlotsFor = (work, slotsFor) => (!slotsFor ? work : {
  ...work,
  drafts: work.drafts.map((version) => {
    if (version.id === slotsFor || version.id === work.activeDraftVersionId) return version;
    const { finishing: _finishing, soundtrack: _soundtrack, previz: _previz, audioCue: _audioCue, ...row } = version;
    return { ...row, slotsOmitted: true };
  }),
});

/** A work with one saved version, the shape most tests load. */
export const savedWork = (version, work) => {
  const saved = { id: 'one', ...version };
  return { ...draft, ...work, activeDraftVersionId: saved.id, drafts: [saved] };
};
export const openFilm = async (work, path = '/film/example') => {
  open(path, work);
  await screen.findAllByText('A boat drifts.');
  await settleFilm();
};
export const boatLine = (scope = screen) => scope.queryByText('A boat drifts.');
export const cabinLine = () => screen.getByText('Come in.', { selector: 'blockquote' });
export const errorAlert = (scope = screen) => scope.getByRole('alert');

const PANELS = {
  blocking: /Blocking/, development: /Development/, effects: /Effects/, look: /Film Look/,
  shots: /Shots/, soundtrack: /Soundtrack/, stage: /Stage/, takes: /Takes & Prompt/,
};
export const openPanel = (key) => fireEvent.click(screen.getByRole('tab', { name: PANELS[key] }));
export const panel = (key) => within(screen.getByRole('tabpanel', { name: PANELS[key] }));

// The header has no landmark role; its bar is the only one on the page.
const header = () => within(document.querySelector('.port-studio-bar'));
// Shown only while there are unsaved changes.
export const saveScriptButton = () => header().queryByRole('button', { name: 'Save script' });
export const saveScript = () => fireEvent.click(saveScriptButton());
export const newVersionButton = () => header().getByRole('button', { name: 'New version' });
// A slot save holds "New version" until its result has rendered; an edit made before that builds on the old slot.
// `hidden` because an open drawer hides the header from role queries.
export const slotsSaved = () => waitFor(() => expect(header().getByRole('button', { name: 'New version', hidden: true })).toBeEnabled());
export const rehearseButton = () => header().getByRole('button', { name: 'Rehearse' });
export const allDraftsLink = () => header().getByRole('link', { name: /All drafts/ });
export const savedStatus = () => header().getByText('Saved in Writers Room');
// The Project popover's version switcher: the button names the active version and opens the list.
export const activeVersion = () => header().getByRole('button', { name: /^Active version/ });
export const switchVersion = (label) => {
  if (activeVersion().getAttribute('aria-expanded') !== 'true') fireEvent.click(activeVersion());
  fireEvent.click(within(header().getByRole('list', { name: 'Versions' })).getByRole('button', { name: new RegExp(label) }));
};
// Each label below is written once here; the suites and the helpers share it.
export const projectSummary = (scope = screen) => scope.getByText('Project', { selector: 'summary' });
export const openProjectMenu = async () => {
  await settleFilm();
  fireEvent.click(projectSummary());
};
export const workspaceLayoutButton = (scope = screen) => scope.getByRole('button', { name: 'Film workspace layout' });
export const exportBundleSummary = (scope = screen) => scope.getByText('Export bundle', { selector: 'summary' });
// The review drawer's title. Its stand-in in Film.test.jsx reads it at render time, so the mock can use it.
export const REQUEST_REVIEW = 'Request review';
export const requestReviewButton = (scope = screen) => scope.getByRole('button', { name: REQUEST_REVIEW });
export const openChapters = async (work, path = '/film/example/script') => {
  if (work) open(path, work);
  await settleFilm();
  fireEvent.click(screen.getByRole('button', { name: 'Render & export' }));
  fireEvent.click(screen.getByText('Chapters', { selector: 'summary' }));
  fireEvent.click(screen.getByText('Advanced · Separate timeline and export', { selector: 'summary' }));
};
export const addChapter = (title, position) => {
  fireEvent.change(header().getByLabelText('Chapter title'), { target: { value: title } });
  fireEvent.change(header().getByLabelText('Position'), { target: { value: position } });
  fireEvent.click(header().getByRole('button', { name: 'Add chapter' }));
};
export const chapterRow = (title) => header().getByText(title, { selector: 'p' }).closest('li');
export const fullCutButton = () => header().getByRole('button', { name: 'Prepare separate full-film cut' });
export const exportButtons = () => header().getAllByRole('button', { name: 'Export timeline (.otio)' });
export const cutLink = (name) => header().getByRole('link', { name: `Open separate timeline for ${name}` });
export const staleBadges = () => header().queryAllByText(/^Earlier edit ·/);
// One side of the Shot editor's take comparison, 'Left' or 'Right'.
export const compareSide = (dialog, side) => within(dialog.getByRole('region', { name: `${side} take` }));
export const screenplay = () => within(screen.getByRole('region', { name: 'Screenplay' }));
export const shotText = (id = 'pier') => screenplay().getByLabelText(`Shot ${id} text`);
export const editButton = () => screenplay().getByRole('button', { name: 'Edit shot pier' });
export const editShot = () => {
  fireEvent.click(editButton());
  return shotText();
};
export const openScript = async (work) => {
  open('/film/example/script/pier', work);
  await settleFilm();
  await waitFor(editButton);
};
export const fullScreenplay = () => screenplay().getByLabelText('Full screenplay');
export const editFullText = () => fireEvent.click(screenplay().getByRole('button', { name: 'Edit full text' }));
export const doneButton = () => screenplay().getByRole('button', { name: 'Done editing' });
export const finishEditing = () => fireEvent.click(doneButton());
export const durationField = () => screenplay().getByLabelText('Duration in seconds');
export const importPicker = () => screenplay().queryByLabelText('Import .fountain');
export const shotList = () => within(panel('shots').getByRole('list', { name: 'Shot list' }));
export const shotRow = (id) => shotList().getByRole('button', { name: new RegExp(`${id} ·`) }).closest('li');
export const stillSpinner = (id) => within(shotRow(id)).queryByLabelText('Rendering a still');
export const clipSpinner = (id) => within(shotRow(id)).queryByLabelText('Rendering a clip');
export const stillFailed = (id) => within(shotRow(id)).queryByText('Still failed');
const STEPS = { next: 'Next shot', previous: 'Previous shot' };
export const stepShot = (direction) => fireEvent.click(panel('shots').getByRole('button', { name: STEPS[direction] }));
export const stillsButton = (count) => panel('shots').getByRole('button', { name: `Stills for shots without a picture (${count})` });
export const stillsBatch = () => within(panel('shots').getByRole('region', { name: 'Render stills' }));
export const queueStrip = (noun) => within(panel('shots').getByRole('status', { name: `${noun} in the queue` }).parentElement);
export const retryFailed = (strip) => fireEvent.click(strip.getByRole('button', { name: /^Retry failed/ }));
export const cancelQueued = (strip) => {
  fireEvent.click(strip.getByRole('button', { name: 'Cancel queued' }));
  fireEvent.click(panel('shots').getByRole('button', { name: 'Cancel queued' }));
};
export const removeNarrationButton = () => panel('shots').queryByRole('button', { name: 'Remove voice.webm' });
export const shotTakesRegion = () => panel('takes').getByRole('region', { name: 'Shot takes' });
export const shotTakes = () => within(shotTakesRegion());
export const motionTake = (scope = shotTakes()) => scope.getByRole('button', { name: /Motion/ });
export const pickMotionTake = () => fireEvent.click(motionTake());
export const motionClip = (scope = panel('stage')) => scope.queryByLabelText('Motion');
// Offered only for a take approved earlier that another one replaced.
export const defaultButton = (scope = panel('takes')) => scope.queryAllByRole('button', { name: 'Use in cut' }).at(-1) ?? null;
export const removeFromShot = (scope = panel('takes')) => {
  const direct = scope.queryByRole('button', { name: 'Remove from shot' });
  if (direct) return fireEvent.click(direct);
  fireEvent.click(scope.getByRole('button', { name: /^More actions/ }));
  return fireEvent.click(screen.getByRole('menuitem', { name: 'Remove from shot' }));
};
export const tryClip = (file) => fireEvent.change(panel('takes').getByLabelText('Upload frames or clips'), { target: { files: [file] } });
export const keepTakeButton = () => panel('takes').queryByRole('button', { name: 'Keep this take' });
export const promptTools = () => panel('takes').getByText('Prepare a frame or clip');
export const openPromptTools = () => {
  fireEvent.click(promptTools());
  fireEvent.click(panel('takes').getByText('Advanced prompts and generators'));
};
export const visualPrompt = () => panel('takes').getByLabelText('Visual prompt for this shot');
export const shotEditor = () => within(screen.getByRole('dialog', { name: 'Shot editor' }));
export const openShotEditor = () => {
  fireEvent.click(panel('stage').getByRole('button', { name: 'Shot editor' }));
  return shotEditor();
};
export const expectShotEditor = (id) => waitFor(() => expect(shotEditor().getByText(`Shot editor · ${id}`)).toBeVisible());
export const closeButton = () => shotEditor().getByRole('button', { name: 'Close' });
export const closeShotEditor = () => fireEvent.click(closeButton());
export const editorSaveButton = () => shotEditor().queryByRole('button', { name: 'Save script' });
export const approve = (scope = panel('takes')) => fireEvent.click(scope.getByRole('button', { name: 'Approve' }));
export const findVoices = (scope = screen) => scope.findAllByRole('option', { name: 'alpha' });
/** Open the film on its Soundtrack panel; the voice pickers load their catalog when it opens. */
export const openSoundtrack = async (work, path) => {
  await openFilm(work, path);
  openPanel('soundtrack');
  await findVoices();
};
export const muteScore = () => panel('soundtrack').getByLabelText('Mute Score');
export const soundtrackAudio = (key) => document.querySelector(`audio[data-soundtrack="${key}"]`);
export const renderVoicesButton = () => panel('soundtrack').getByRole('button', { name: 'Render voice lines' });
export const staleVoiceLines = () => panel('soundtrack').queryByText(/Voice lines are out of date/);
export const audioChooser = (name) => within(panel('soundtrack').getByRole('region', { name: `Audio source for ${name}` }));
export const openSources = (name) => {
  fireEvent.click(panel('soundtrack').getByRole('button', { name: `Try another source for ${name}` }));
  return audioChooser(name);
};
export const takeUseButton = (scope) => scope.getByRole('button', { name: 'Use this take' });
export const keepAlternativeButton = (scope) => scope.getByRole('button', { name: 'Keep as alternative' });
export const speakButton = (scope) => scope.getByRole('button', { name: 'Speak line' });
export const timeline = () => within(screen.getByRole('region', { name: 'Timeline' }));
export const kodakTile = () => panel('look').getByRole('button', { name: 'Kodak Vision3 500T' });
export const gradedStage = () => document.querySelector('[data-film-look="exact"]');
export const previzFrame = () => screen.queryByTestId('previz-frame');
export const changedElsewhere = () => screen.queryByText(/saved text changed elsewhere/);
export const findChangedElsewhere = () => screen.findByText(/saved text changed elsewhere/);
export const keepEditing = () => fireEvent.click(within(errorAlert()).getByRole('button', { name: 'Keep editing' }));
