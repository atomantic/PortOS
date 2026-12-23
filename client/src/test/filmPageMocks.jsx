/**
 * Shared mock scaffold for the Film page suites (`pages/Film*.test.jsx`).
 *
 * **Importing this module registers the mocks.** `vi.mock` is hoisted only within the
 * file that writes it, so these registrations run when this module is evaluated: each
 * Film suite imports it before any mocked module (services, Toast) so its own bindings
 * are the mocked ones.
 */
import { beforeAll, expect, vi } from 'vitest';
import { act, render, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from '../lib/router/index.js';
import Film from '../pages/Film.jsx';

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

vi.mock('../services/apiWritersRoom.js', () => ({
  getWritersRoomWork: vi.fn(), listWritersRoomWorks: vi.fn(), createWritersRoomWork: vi.fn(), importFilmBundle: vi.fn(),
  saveWritersRoomDraft: vi.fn(), snapshotWritersRoomDraft: vi.fn(), updateWritersRoomWork: vi.fn(), setWritersRoomActiveDraft: vi.fn(), deleteWritersRoomWork: vi.fn(),
  getWorkCast: vi.fn(async () => ({
    characters: [{ id: 'c-1', type: 'character', name: 'Captain', physicalDescription: 'A long white beard.' }], places: [],
  })),
  listWritersRoomAnalyses: vi.fn(), getWritersRoomAnalysis: vi.fn(),
}));
vi.mock('../services/apiFilm.js', () => ({
  createFilmChapterCut: vi.fn(), exportFilmOtio: vi.fn(), listFilmCuts: vi.fn(async () => []), updateFilmCut: vi.fn(),
  saveWritersRoomSoundtrack: vi.fn(), renderFilmVoiceLines: vi.fn(), readFilmLine: vi.fn(),
  readElevenLabsAccount: vi.fn(), readFilmLineWithElevenLabs: vi.fn(), previewFilmAudioCue: vi.fn(), actOnFilmAudioCue: vi.fn(),
  saveWritersRoomFinishing: vi.fn(), saveWritersRoomPreviz: vi.fn(),
  listFilmStills: vi.fn(async () => ({ jobs: [], failed: [] })), previewFilmStills: vi.fn(), queueFilmStills: vi.fn(),
  cancelQueuedFilmStills: vi.fn(), retryFailedFilmStills: vi.fn(),
  listFilmClips: vi.fn(async () => ({ jobs: [], failed: [] })), previewFilmClips: vi.fn(), queueFilmClips: vi.fn(),
  cancelQueuedFilmClips: vi.fn(), retryFailedFilmClips: vi.fn(),
}));
// The shot editor reads its repair pins once it opens (#25126); pages under test start with none.
vi.mock('../services/apiTakeRepairPins.js', () => ({
  takeRepairPinApi: () => ({ read: async () => ({ pins: {} }), write: vi.fn(), check: vi.fn() }),
}));
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...(await importOriginal()), listThreads: async () => ({ threads: [] }), developIdea: vi.fn() }));
vi.mock('../services/apiBrainIdeas.js', () => ({ getIdeaSuggestions: vi.fn(async () => ({ ideas: [] })) }));
vi.mock('../services/apiMediaJobs.js', async (importOriginal) => ({ ...(await importOriginal()), runMediaJobNext: vi.fn() }));

// The page loads its editor on demand (Film.lazyWorkspace.test.jsx covers that). Loading it here keeps a
// cold module graph out of the first test's 5 s lookup.
beforeAll(() => import('../components/film/FilmWorkspace'));

// The 3D viewport needs WebGL; this stand-in reports the frame the Film clock asked it to draw.
vi.mock('../components/musicVideo/PrevizCanvas.jsx', () => ({
  default: ({ frame, orbit }) => (
    <output data-testid="previz-frame" data-orbit={String(Boolean(orbit))}>
      {`${frame.cut.sceneId}: ${frame.actors.filter((actor) => actor.visible).map((actor) => actor.name).join(', ') || 'nobody'} at ${frame.camera.position.map((n) => n.toFixed(2)).join(' ')}`}
    </output>
  ),
}));

// The Development library: an in-memory library per test, updated by the import call.
const devLibrary = vi.hoisted(() => ({ current: null }));
vi.mock('../services/apiFilmDevelopment.js', () => ({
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
  uploadFilmDevelopmentFile: vi.fn(),
  updateFilmDevelopmentFile: vi.fn(), restoreFilmDevelopmentVersion: vi.fn(), addFilmDevelopmentNote: vi.fn(),
  resolveFilmDevelopmentNote: vi.fn(), reviewFilmDevelopmentFile: vi.fn(), deleteFilmDevelopmentFile: vi.fn(),
  filmDevelopmentFileUrl: (workId, artifactId, version = null) => `/api/writers-room/works/${workId}/development/${artifactId}/file${version ? `?version=${version}` : ''}`,
}));

vi.mock('../services/apiImageVideo.js', async importOriginal => ({
  ...await importOriginal(),
  uploadGalleryVideo: vi.fn(), uploadGalleryImage: vi.fn(),
  // Saved takes look up their delivery shortfall (#24706); none of these fixtures was delivered short.
  getGalleryImages: vi.fn(async () => []), getVideoHistoryByIds: vi.fn(async () => []),
  // The picture-style editor lists the curated presets; none is needed for these fixtures.
  listImageStylePresets: vi.fn(async () => []),
}));

vi.mock('../services/apiSystem.js', () => ({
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

vi.mock('../services/apiTracks.js', () => ({
  uploadMusicLibraryFile: vi.fn(), listMusicLibrary: vi.fn(), createTrack: vi.fn(), getTrack: vi.fn(),
  importTrackFromSuno: vi.fn(), importTrackFromYoutube: vi.fn(), cancelTrackImport: vi.fn(), trackImportEventsUrl: (jobId) => `/api/tracks/import/${jobId}/events`,
  trackAudioUrl: (filename) => `/data/music/${filename}`,
}));

// The Project popover's link selects read these name lists once the page opens.
vi.mock('../services/apiMoodBoard.js', async importOriginal => ({ ...await importOriginal(), listMoodBoardNames: vi.fn(async () => [{ id: 'mb-1', name: 'Neon alley' }]) }));
vi.mock('../services/apiNavNames.js', async importOriginal => ({ ...await importOriginal(), listUniverseNames: vi.fn(async () => [{ id: 'uni-1', name: 'Glass City' }]) }));

vi.mock('../services/apiCatalog.js', async importOriginal => ({
  ...await importOriginal(),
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

export function open(path) {
  render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/film" element={<Film />} />
    <Route path="/film/:workId" element={<Film />} />
    <Route path="/film/:workId/script/:shotId?" element={<Film script />} />
    <Route path="/film/:workId/shot/:shotId" element={<Film />} />
    <Route path="/media/:kind" element={<Destination />} />
  </Routes></MemoryRouter>);
}

export { socketListeners, devLibrary };
