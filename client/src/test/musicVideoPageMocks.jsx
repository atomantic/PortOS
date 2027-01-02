/**
 * Shared mock scaffold for the Music Video page suites: the routing and shell
 * suites (`pages/MusicVideo*.test.jsx`) and the per-step container suites under
 * `components/musicVideo/stages/use*StageWiring.test.jsx`, which all drive the
 * real page at its public boundary.
 *
 * **Importing this module registers the mocks.** `vi.mock` is hoisted to the top
 * of the file it is written in, so these registrations run when this module is
 * evaluated: import it before any mocked module (services, Toast) so the suite's
 * own bindings are the mocked ones. The relative specifiers resolve identically
 * from here and from `pages/`. Each suite calls `installMusicVideoPageHooks()`
 * once at top level for the shared per-test reset.
 */
import { expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, act } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate, useLocation } from '../lib/router/index.js';
import { mockApi } from './mockApi.js';
import { MockEventSource } from './mockEventSource.js';
import MusicVideo from '../pages/MusicVideo.jsx';
import { locator } from './locator.js';
import { modalDialog } from './musicVideoControls.js';
import { listMusicVideoProjects, listMusicVideoProjectSummaries, listMusicVideoProjectVersions, getMusicVideoProject, getMusicVideoProjectCard, getMusicVideoCatalogCompletion } from '../services/apiMusicVideo.js';
import { getTrack, listTrackSummaries } from '../services/apiTracks.js';
vi.mock('../hooks/useMediaUsages', () => ({ useMediaUsages: () => ({}), refreshMediaUsages: () => Promise.resolve() }));
vi.mock('../components/threads/RecordThreadsStrip.jsx', () => ({ default: () => null }));
vi.mock('../components/media/HouseRulesLine.jsx', () => ({ default: () => null }));
vi.mock('../components/meatspace/post/RenderPracticeOffer.jsx', () => ({ default: () => null }));
vi.mock('../services/apiCatalog.js', async (importOriginal) => ({ ...await importOriginal(), listCatalogIngredientsMedia: vi.fn(async ids => Object.fromEntries(ids.map(id => [id, []]))) }));
vi.mock('../hooks/usePrevizJobs.js', () => ({ default: () => ({ running: [], finished: null, drafted: 0, setCount: 0, step: null }) }));
vi.mock('../services/apiRunwayCatalog.js', async (importOriginal) => ({ ...await importOriginal(), loadRunwayCatalog: vi.fn().mockResolvedValue(undefined) }));
// The project index reads open Brain threads for each card's next step.
vi.mock('../services/apiBrainThreads.js', async (importOriginal) => ({ ...await importOriginal(), listThreads: async () => ({ threads: [] }), developIdea: vi.fn(async () => ({})) }));
vi.mock('../services/apiBrainIdeas.js', (importOriginal) => mockApi(importOriginal, { getIdeaSuggestions: vi.fn(async () => ({ ideas: [] })) }));
vi.mock('../services/apiMediaJobs.js', async (importOriginal) => ({ ...await importOriginal(), listQueueMediaJobs: vi.fn(async () => []), listMediaHolds: vi.fn(async () => []) }));
vi.mock('../services/apiExportReview.js', async (importOriginal) => ({ ...await importOriginal(), listExportReviews: vi.fn(async () => []) }));
vi.mock('../services/apiMusicVideoStories.js', async (importOriginal) => ({ ...await importOriginal(), getMusicVideoResearchRuns: vi.fn(async () => ({ runs: [] })) }));
vi.mock('../services/apiMusicVideoPublishing.js', async (importOriginal) => ({ ...await importOriginal(), getPostReminders: vi.fn(async () => ({ actions: [] })) }));

const PROJECT_WITH_CLIP = {
  id: 'mv-1', name: 'Neon Run', mode: 'director', status: 'ready',
  trackId: 't1', uploadedAudioFilename: null, audioAnalysis: null, renderHistoryId: null,
  videoSettings: { backend: 'local' },
  scenes: [{ sceneId: 's1', order: 0, prompt: 'a', referenceImageId: 'img1', videoHistoryId: 'h1' }],
};
const PROJECT_NO_CLIP = {
  ...PROJECT_WITH_CLIP, id: 'mv-2', name: 'No Clips',
  scenes: [{ sceneId: 's1', order: 0, prompt: 'a', referenceImageId: 'img1', videoHistoryId: null }],
};

// This page suite exercises existing controls with production approvals already granted.
// ProductionReviewPanel and route integration suites exercise the real approval refusals.
const feedbackCalls = vi.hoisted(() => ({ resolveFeedback: vi.fn(async () => null), syncLyricAnchors: vi.fn(async () => null), removeStaleRows: vi.fn(async () => null), revise: vi.fn(async () => ({ revision: { sceneIds: ['s-a'] } })) }));
const sharedMedia = vi.hoisted(() => ({
  generateVideo: vi.fn(),
  renderMusicVideoSceneFrame: vi.fn(async () => ({ status: 'queued', jobId: 'example-frame-job' })),
}));
vi.mock('../components/musicVideo/hooks/useMusicVideoProductionReview.js', () => ({ default: ({ project }) => ({
  ...feedbackCalls,
  readiness: project?.productionReadiness || { readyForProduction: true, basis: {}, art: { approved: true, problems: [] }, storyboard: { approved: true, problems: [] }, proof: { approved: true, problems: [] } },
  busy: false, error: null, proof: { active: false }, save: vi.fn(), prepare: vi.fn(), approve: vi.fn(), renderProof: vi.fn(),
}) }));

vi.mock('../services/apiMusicVideo.js', async (importOriginal) => ({
  // The in-test project store the suites seed; the real module exports no such function (see the mock guard).
  listMusicVideoProjects: vi.fn(async () => []),
  ...await mockApi(importOriginal, {
    listMusicVideoCuts: vi.fn(async () => ({ cuts: [] })),
    // The dock asks before it plays a document; these projects stay in the isolated worker.
    getMusicVideoCompositionPlayback: vi.fn(async () => ({ native: false })),
    mixMusicVideoColdOpenAudio: vi.fn(async () => ({})),
    // Sheet cards ask once whether this host can print them to PDF.
    getMusicVideoPdfExportAvailability: vi.fn(async () => ({ available: true, reason: null })),
    // Never settles: the create drawer's character-style list is covered in TrackSelectors.test.jsx.
    listMusicVideoCharacterStyles: vi.fn(() => new Promise(() => {})),
    getMusicVideoMakingOfCatalog: vi.fn(async id => ({ project: { id, name: 'Example making-of project', version: 1 }, snapshot: 'a'.repeat(64), assets: [] })),
    listMusicVideoProjectPicker: vi.fn(async () => ({ items: [], total: 0, nextCursor: null })),
    labelMusicVideoReferencesFromCatalog: vi.fn(async () => ({ labels: {} })),
    listMusicVideoProjectVersions: vi.fn(async () => []),
    getMusicVideoCatalogCompletion: vi.fn(async () => []),
    updateMusicVideoProject: vi.fn(async (id, patch) => ({
      id,
      ...patch,
      ...(patch.videoSettings ? { videoSettings: { backend: 'local', ...patch.videoSettings } } : {}),
    })),
    prepareMusicVideoSong: vi.fn((id) => Promise.resolve({ project: { id }, analyzed: false, alignJobId: null })),
    getMusicVideoLyricOverlayPreview: vi.fn(() => new Promise(() => {})),
    verifyMusicVideoLyrics: vi.fn(async () => ({ jobId: 'verify' })),
    musicVideoLyricVerifyEventsUrl: (jobId) => `/api/music-video/lyrics/verify/${jobId}/events`,
    cancelMusicVideoLyricVerify: vi.fn(async () => ({ ok: true })),
    musicVideoLyricAlignEventsUrl: (jobId) => `/api/music-video/lyrics/align/${jobId}/events`,
    cancelMusicVideoLyricAlign: vi.fn(async () => ({ ok: true })),
    getMusicVideoActiveJobs: vi.fn(async () => ({ alignment: null, separation: null, midi: null })),
    separateMusicVideoVocals: vi.fn(async () => ({ jobId: 'sep-job-1' })),
    musicVideoVocalSeparationEventsUrl: (jobId) => `/api/music-video/vocal-stem/separate/${jobId}/events`,
    cancelMusicVideoVocalSeparation: vi.fn(async () => ({ ok: true })),
    getMusicVideoActiveRender: vi.fn(async () => ({ jobId: null })),
    getMusicVideoPreviousFinal: vi.fn(async () => ({ previous: null })),
    // Composed views read these after a debounce; slower runs must still have a valid transport.
    getMusicVideoFilmLooks: vi.fn(async () => ({ available: false, total: 0, looks: [] })),
    getMusicVideoShotRenders: vi.fn(async () => ({ available: false, shots: [], outro: null, ready: 0, total: 0 })),
    getMusicVideoSharingCopy: vi.fn(async () => ({ copy: null, jobId: null })),
    prepareMusicVideoSharingCopy: vi.fn(async () => ({ jobId: 'sharing-example' })),
    musicVideoSharingCopyDownloadUrl: id => `/api/music-video/${id}/sharing-copy/download`,
    getMusicVideoSceneJobs: vi.fn(async () => ({ jobs: [] })),
    renderMusicVideoSceneFrame: sharedMedia.renderMusicVideoSceneFrame,
    renderMusicVideoSceneClip: (_id, _sceneId, body) => sharedMedia.generateVideo(body),
    renderMusicVideoProject: vi.fn(async () => ({ jobId: 'job-1' })),
    musicVideoRenderEventsUrl: (jobId) => `/api/music-video/render/${jobId}/events`,
    cancelMusicVideoRender: vi.fn(async () => ({ ok: true })),
    transcribeMusicVideoMidi: vi.fn(async () => ({ jobId: 'midi-job-1', model: 'medium' })),
    getMusicVideoMidiPlanning: vi.fn(async () => ({ facts: null })),
    musicVideoMidiEventsUrl: (jobId) => `/api/music-video/transcribe-midi/${jobId}/events`,
    cancelMusicVideoMidiTranscription: vi.fn(async () => ({ ok: true })),
    upgradeMusicVideoShots: vi.fn(async () => ({ dryRun: true, method: 'upscale', shots: [], totalCostUsd: 0 })),
    renderMusicVideoExcerpt: vi.fn(async () => ({ jobId: 'mve-job-1', excerptId: 'mve-job-1' })),
    musicVideoExcerptRenderEventsUrl: (jobId) => `/api/music-video/excerpt/${jobId}/events`,
    musicVideoDcpEventsUrl: (jobId) => `/api/music-video/dcp/${jobId}/events`,
    musicVideoDcpReportUrl: (id, artifactId) => `/api/music-video/${id}/dcp/${artifactId}/report`,
    buildMusicVideoPublishKit: vi.fn(async () => ({ jobId: 'mvpk-job-1' })),
    musicVideoPublishKitEventsUrl: (jobId) => `/api/music-video/publish-kit/${jobId}/events`,
    cancelMusicVideoPublishKit: vi.fn(async () => ({ ok: true })),
    getMusicVideoFestivalPacket: vi.fn(async () => ({
      packet: { version: 1, fields: {}, rights: 'unknown', musicRights: 'unknown', consent: 'unknown', festivals: [], include: [] },
      fields: [{ id: 'title', label: 'Title', group: 'Film' }], festivalFields: [], rightsLabels: {}, suggestions: [],
      measurements: { status: 'unavailable' }, assets: { render: false, poster: false, still: false, captions: false },
    })),
    saveMusicVideoFestivalPacket: vi.fn(async (_id, packet) => ({ packet })),
    previewMusicVideoFestivalPacket: vi.fn(async () => ({ text: 'Festival submission packet', measurements: { status: 'unavailable' } })),
    getMusicVideoFestivalVariants: vi.fn(async () => ({ variants: [], blocker: null, destinations: [{ id: 'youtube-unlisted', label: 'YouTube (Unlisted)' }] })),
    createMusicVideoFestivalVariant: vi.fn(async () => ({ variants: [], blocker: null, destinations: [] })),
    updateMusicVideoFestivalVariant: vi.fn(async () => ({ variants: [], blocker: null, destinations: [] })),
    deleteMusicVideoFestivalVariant: vi.fn(async () => ({ variants: [], blocker: null, destinations: [] })),
    renderMusicVideoFestivalVariant: vi.fn(async () => ({ jobId: 'job-1' })),
    publishMusicVideoFestivalVariant: vi.fn(async () => ({ variants: [], blocker: null, destinations: [] })),
    getMusicVideoPromotionPlan: vi.fn(async () => ({ steps: [] })),
    getMusicVideoPublishPlatforms: vi.fn(async () => ({ platforms: {}, history: {} })),
    getMusicVideoPublishDrafts: vi.fn(async () => ({ drafts: [] })),
    cancelMusicVideoExcerptRender: vi.fn(async () => ({ ok: true })),
    getMusicVideoDependencyImpact: vi.fn(async () => ({ shots: [], evidence: [] })),
    getMusicVideoCodeDocument: vi.fn(async () => ({ html: '<!doctype html><html><body></body></html>', durationSec: 2, fps: 24, width: 1280, height: 720, song: { sections: [] }, timeline: { sections: [] } })),
    getMusicVideoCastAndSets: vi.fn(async () => ({ catalogCheckin: { items: [], problems: [] } })),
    musicVideoDevArtifactFileUrl: (id, artifactId, version) => `/api/music-video/${id}/dev-artifacts/${artifactId}/file${version ? `?version=${version}` : ''}`,
    // Blender film: read only for a project in that render style; a test that opens one supplies the state.
    musicVideoFilmApi: await mockApi(async () => (await importOriginal()).musicVideoFilmApi, {
      getMusicVideoBlender: vi.fn(() => new Promise(() => {})),
      listMusicVideoBlenderModels: vi.fn(async () => ({ models: [] })),
      listMusicVideoBlenderCatalogModels: vi.fn(async () => ({ items: [] })),
      listMusicVideoBlenderFiles: vi.fn(async () => ({ files: [] })),
      getMusicVideoBlenderUsage: vi.fn(() => new Promise(() => {})),
      musicVideoBlenderMediaUrl: (id, path) => `/api/music-video/${id}/blender/media?path=${encodeURIComponent(path)}`,
    }),
    musicVideoBlenderMediaUrl: (id, path) => `/api/music-video/${id}/blender/media?path=${encodeURIComponent(path)}`,
  }),
}));
// Server pushes (production runs, the Cast & Sets check-in) arrive over the
// socket; tests deliver them through this registry.
const socketHandlers = vi.hoisted(() => new Map());
vi.mock('../services/socket', () => ({
  default: {
    on: (event, fn) => {
      if (!socketHandlers.has(event)) socketHandlers.set(event, new Set());
      socketHandlers.get(event).add(fn);
    },
    off: (event, fn) => { socketHandlers.get(event)?.delete(fn); },
    emit: (event, payload) => {
      if (event !== 'generated-preview:open') return;
      const sessionId = `00000000-0000-4000-8000-${String(socketHandlers.size + 1).padStart(12, '0')}`;
      const opened = {
        requestId: payload.requestId, sessionId, durationSec: 60, fps: 24, width: 1920, height: 1080, audio: 'none', revision: payload.revision,
      };
      for (const fn of socketHandlers.get('generated-preview:opened') || []) fn(opened);
      for (const fn of socketHandlers.get('generated-preview:frame') || []) fn({ ...opened, generation: 0, mime: 'image/jpeg', data: btoa('frame') });
    },
    connected: true,
  },
}));
const pushSocket = (event, payload) => act(async () => {
  for (const fn of socketHandlers.get(event) || []) fn(payload);
});
// The Compose stage's Film style picker reads the catalog from apiCodeAnimation.
vi.mock('../services/apiCodeAnimation.js', async (importOriginal) => ({
  ...(await importOriginal()),
  listFilmStyles: vi.fn(async () => []),
  getFilmStyle: vi.fn(async () => null),
}));
vi.mock('../services/apiUniverseBuilder.js', (importOriginal) => mockApi(importOriginal, { listUniverseNames: vi.fn(async () => []) }));
vi.mock('../lib/downloadBlob.js', () => ({ downloadBlob: vi.fn() }));
vi.mock('../services/apiSystem.js', (importOriginal) => mockApi(importOriginal, { getSettings: vi.fn(async () => ({})) }));
vi.mock('../services/apiInstances.js', (importOriginal) => mockApi(importOriginal, { getInstances: vi.fn(async () => ({ peers: [] })) }));
vi.mock('../services/apiMoodBoard.js', (importOriginal) => mockApi(importOriginal, {
  listMoodBoardNames: vi.fn(async () => []),
  listMoodBoards: vi.fn(async () => []),
}));
const providerModelsState = vi.hoisted(() => ({ selectedProviderId: '', providers: [] }));
vi.mock('../hooks/useProviderModels', () => ({
  default: () => ({
    providers: providerModelsState.providers, selectedProviderId: providerModelsState.selectedProviderId, selectedModel: '', availableModels: [],
    setSelectedProviderId: vi.fn(), setSelectedModel: vi.fn(), loading: false,
  }),
}));
vi.mock('../hooks/useDefaultModel', () => ({
  default: () => ({ mode: 'auto', providerId: '', model: '', effort: '', activeProvider: null, loading: false }),
  defaultModelSelection: () => ({ providerId: '', model: '', effort: '' }),
}));
// MIDI loading/parsing is covered by useMidiNotes; this page checks the link.
vi.mock('../components/songs/useMidiNotes.js', () => ({
  default: () => ({ status: 'idle', data: null, error: null, reload: vi.fn() }),
}));
vi.mock('../services/apiImageVideo.js', (importOriginal) => mockApi(importOriginal, {
  generateImage: vi.fn(async () => ({ status: 'queued', jobId: 'example-frame-job' })),
  listMediaCollectionSummaries: vi.fn(async () => []),
  listImageModels: vi.fn(async () => []),
  generateVideo: sharedMedia.generateVideo,
  listOvernightRenders: vi.fn(async () => ({ batches: [] })),
  previewVideoPrompt: vi.fn(async () => ({ backend: 'local', shotPreviewUnavailable: true })),
  previewImagePrompt: vi.fn(async (body) => ({ sentPrompt: body.prompt, promptAdditions: [] })),
  getClipTravel: vi.fn(async () => ({ travel: {} })),
  listLorasFull: vi.fn(async () => [{
    filename: 'audio-reactive.safetensors',
    name: 'Audio Reactive',
    loraCompatKey: 'ltx-video',
    recommendedScale: 1.2,
  }, {
    filename: 'audio-reactive-v2.safetensors',
    name: 'Audio Reactive V2',
    loraCompatKey: 'ltx-video',
    recommendedScale: 1.2,
  }]),
  getVideoGenModelContext: vi.fn(async () => ({
    connected: true,
    defaultModel: 'ltx23_distilled_q4',
    models: [
      { id: 'ltx23_distilled_q4', name: 'LTX-2.3 Distilled Q4', runtime: 'ltx2' },
      { id: 'wan22_t2v_a14b', name: 'Wan T2V', mode: 't2v' },
    ],
  })),
  // Sidecar lookup behind useHydratedPreviewRoute: the board's scene prompt is
  // only a label — `useMusicVideoSceneMedia` suffixes `concept.style` onto it
  // before rendering, so only the sidecar knows what the renderer was sent.
  getGalleryImages: vi.fn(async (filenames) => (filenames.includes('img1')
    ? [{ filename: 'img1', prompt: 'a wide desert shot, neon noir', seed: 7, cleanedFrom: 'img0' }]
    : [])),
  // By-id resolver behind useVideoFileSrc (#4165) — 404s (rejects) for any
  // other id, exactly as the real endpoint does.
  getVideoHistoryItem: vi.fn(async (id) => {
    if (id === 'rh-9') return { id, filename: 'final.mp4' };
    if (id === 'fixture-final') return { id, filename: 'final.mp4', songStartSec: 49 / 24, songDurationSec: 10, fps: 24 };
    throw Object.assign(new Error('Not found'), { status: 404 });
  }),
  // Scene refs are a projection, so the lightbox resolves variant lineage and
  // any variant it opens through the gallery rather than this page's list.
  listImageVariants: vi.fn(async () => ({ items: [] })),
  listMediaGalleryPage: vi.fn(async ({ kind } = {}) => kind === 'video'
    ? { items: [{ kind: 'video', data: { id: 'rh-9', filename: 'final.mp4', compact: true } }], total: 1 }
    : { items: [], total: 0 }),
}));
vi.mock('../services/apiTracks.js', (importOriginal) => mockApi(importOriginal, {
  listTrackSummaries: vi.fn(async () => []),
  getTrack: vi.fn(async (id) => ({ id })),
  trackAudioUrl: (filename) => `/data/music/${encodeURIComponent(filename)}`,
  importTrackFromYoutube: vi.fn(async () => ({ jobId: 'yt-job-1' })),
  importTrackFromSuno: vi.fn(async () => ({ jobId: 'suno-job-1' })),
  trackImportEventsUrl: (jobId) => `/api/tracks/import/${jobId}/events`,
  cancelTrackImport: vi.fn(async () => ({ ok: true })),
}));
vi.mock('../hooks/useSceneRenderLifecycle.js', () => ({
  default: () => ({ genScenes: {}, startScene: vi.fn(), clearScene: vi.fn(), trackJob: vi.fn() }),
}));
vi.mock('../components/ui/Toast', () => ({ default: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));
vi.mock('../components/PageHeader', () => ({ default: ({ title, actions }) => <div>{title}{actions}</div> }));

const PROJECT_ANALYZED = {
  ...PROJECT_NO_CLIP,
  id: 'mv-3',
  name: 'Analyzed Track',
  audioAnalysis: {
    bpm: 120,
    beats: [0, 0.5, 1, 1.5],
    downbeats: [0],
    waveform: [0.1, 0.4, 1, 0.6, 0.2],
    sections: [{ label: 'Intro', startSec: 0, endSec: 10, energy: 0.5 }],
    durationSec: 10,
    tempoSource: 'windowed',
    tempoConfidence: 0.72,
    tempoWindow: { startSec: 40, endSec: 70 },
  },
};

// The page now selects the open project via the route param
// (/music-video/:projectId), so tests render it inside a router that
// serves the same component at both the index and the :projectId route —
// clicking a project navigates to its id'd URL, and the component re-reads
// useParams() to open its board (no remount: both routes render the same
// component type, so React preserves the instance across the param change).
const MV_ROUTES = (
  <Routes>
    <Route path="/music-video" element={<MusicVideo />} />
    <Route path="/music-video/:projectId" element={<MusicVideo />} />
    <Route path="/music-video/:projectId/:stage" element={<MusicVideo />} />
    <Route path="/music-video/:projectId/:stage/scene/:sceneId" element={<MusicVideo />} />
    <Route path="/music-video/:projectId/scene/:sceneId" element={<MusicVideo />} />
    <Route path="/music-video/:projectId/dev/:artifactId" element={<MusicVideo />} />
    <Route path="/music-video/:projectId/:stage/dev/:artifactId" element={<MusicVideo />} />
  </Routes>
);
const renderMV = (path = '/music-video', probes = null) => render(
  <MemoryRouter initialEntries={[path]}>{probes}{MV_ROUTES}</MemoryRouter>,
);

// Flush pending pre-resolved mock promises inside act so their .then setState
// callbacks can't land outside it after the test body.
const settle = () => act(async () => {});

const projectOpened = async (projectId, projectName) => {
  // The open project's header has its own picker, so read it again.
  await waitFor(() => expect(screen.getByLabelText('Project')).toHaveValue(projectId));
  // The route can select an option before either the project read or the
  // lazy workspace has committed. The real workspace owns the tablist.
  await waitFor(() => {
    expect(screen.queryByLabelText('Music video steps'),
      `Project workspace for "${projectId}" did not mount`).not.toBeNull();
    if (projectName) expect(screen.getByText(projectName, { selector: 'h2' })).toBeInTheDocument();
  });
  // Flush the mounted workspace's resolved mock reads before continuing.
  await settle();
  return screen.getByLabelText('Project');
};

// The picker renders disabled before the project-list promise settles. Waiting
// only for the select itself races that loading state under CI contention: a
// change fired against the disabled picker can be ignored, leaving the board
// unopened. Wait for both the enabled state and the requested option before
// navigating, then confirm the route-driven selection landed.
const selectProject = async (projectId, projectName) => {
  const picker = await screen.findByLabelText('Project');
  await waitFor(() => {
    expect(picker).toHaveProperty('disabled', false);
    expect(Array.from(picker.options, (option) => option.value)).toContain(projectId);
  });
  await act(async () => {
    fireEvent.change(picker, { target: { value: projectId } });
  });
  return projectOpened(projectId, projectName);
};

// The page is a set of steps (deep-linked as /music-video/:id/:stage); a
// control is only on screen while its step is open, so tests say which one.
// Compose is part of Shots now; Plan holds the planning tools. The phone's step bar is the tablist.
const STAGE_TABS = {
  setup: /^Song/, story: /^Story(?!board)/, 'cast-sets': /^Look/, board: /^Storyboard/, previz: /^Previz/, produce: /^Shots/, compose: /^Shots/, review: /^Final render/, publish: /^Publish/,
};
// The header's overflow menu holds Rename, Project settings, review, export and an idle autopilot.
const openProjectMenu = () => {
  projectActionsButton.click();
  return within(projectActionsMenu.get());
};
const chooseProjectAction = (name) => fireEvent.click(openProjectMenu().getByRole('menuitem', { name }));
const openSettings = async (tab = 'Project') => {
  projectSettingsItem.click(openProjectMenu());
  const drawerTab = await screen.findByRole('tab', { name: new RegExp(`^${tab}`) });
  // Opening a drawer tab mounts panels whose mount effects read resolved mocks (TrackPanel's
  // `useTrackRecord`); settle them inside act so the update cannot land after the test body (#24767).
  await act(async () => { fireEvent.click(drawerTab); });
};
const closeSettings = () => fireEvent.click(screen.getByRole('button', { name: 'Close project settings' }));
const openStage = async (stage, selectFirstScene = true) => {
  const tab = await screen.findByRole('tab', { name: STAGE_TABS[stage] });
  await act(async () => { fireEvent.click(tab); });
  // The selected tab can commit while its lazy panel still shows the fallback.
  await waitFor(() => {
    expect(screen.getByRole('tab', { name: STAGE_TABS[stage] })).toHaveAttribute('aria-selected', 'true');
    const panel = screen.getByRole('tabpanel', { name: STAGE_TABS[stage] });
    expect(within(panel).queryByRole('status', { name: 'Loading step' })).not.toBeInTheDocument();
  });
  // Scene controls now belong to one URL-selected inspector. The existing
  // generation/edit tests enter it through the visible thumbnail first.
  if (stage === 'produce' && selectFirstScene) {
    const thumbnails = await screen.findByLabelText('Storyboard thumbnails');
    const first = within(thumbnails).queryAllByRole('button')[0];
    if (first) await act(async () => { fireEvent.click(first); });
  }
};

// `phase` optionally labels each step for failure evidence (testPhaseDiagnostics).
const untracked = (_name, operation) => operation();
const openProject = async (project, stage = null, phase = untracked) => {
  listMusicVideoProjects.mockResolvedValue([project]);
  // The picker leaves archived projects out, so open one by its address.
  const archived = project.libraryArchived === true;
  renderMV(archived ? `/music-video/${project.id}` : undefined);
  await phase('project-workspace', () => (archived ? projectOpened : selectProject)(project.id, project.name));
  if (stage) await phase('open-stage', () => openStage(stage));
};

// The header hides New project / Autonomous while a project is open, so step
// back to the project list via the picker first.
const clickNewProject = async () => {
  const picker = screen.getByLabelText('Project');
  const previous = picker.value;
  if (!screen.queryByRole('button', { name: /New project/i })) {
    fireEvent.change(picker, { target: { value: '' } });
  }
  fireEvent.click(await screen.findByRole('button', { name: /New project/i }));
  // Keep the drawer open and return to the project the test was on.
  if (previous) await selectProject(previous);
};

const openCreateForm = clickNewProject;

// Job streams run the real `useSseProgress` over `MockEventSource`, so a frame redraws the page the way
// a server frame does. Both helpers wait for the page to subscribe, and fail naming the URL if it never does.
const findStream = (url) => waitFor(() => {
  const stream = MockEventSource.instances.findLast((source) => source.url === url && !source.closed);
  if (!stream) throw new Error(`The page has no open stream on ${url}`);
  return stream;
});
const sendStreamFrame = async (url, frame) => {
  const stream = await findStream(url);
  await act(async () => { stream.onopen?.(); stream.emit(frame); });
};
const dropStream = async (url) => {
  const stream = await findStream(url);
  await act(async () => { stream.fail(); });
};

// Probes/harness for the URL-nav backstop test: a location readout plus a
// button that navigates via the router (standing in for a deep link / browser
// Back / ⌘K jump, which bypass the in-app selectProject guard).
function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="loc">{loc.pathname}{loc.hash}</div>;
}
function NavTo({ to }) {
  const navigate = useNavigate();
  return <button onClick={() => navigate(to)}>{`go-${to}`}</button>;
}
const renderMVWithNav = (to) => renderMV('/music-video', <><LocationProbe /><NavTo to={to} /></>);

// Open one project straight at a stage (and shot), as a deep link does. Stage interaction tests enter here
// to avoid mounting the default step and scanning its DOM for the picker and stage tabs on every run.
const renderProjectStage = async (project, stage, sceneId) => {
  listMusicVideoProjects.mockResolvedValue([project]);
  const path = `/music-video/${project.id}/${stage}${sceneId ? `/scene/${sceneId}` : ''}`;
  await act(async () => { renderMV(path); });
};

// The shot editor shows the frames or the clip, one at a time.
const showFrames = async () => fireEvent.click(within(await screen.findByRole('tablist', { name: 'Show' })).getByRole('tab', { name: /^(Still|Frames)$/ }));

export * from './musicVideoControls.js';
// Controls more than one page suite reaches, each named once (see locator.js).
export const addSceneButton = locator('Role', 'button', { name: /Add scene/ });
export const aiPlanButton = locator('Role', 'button', { name: /AI Plan/i });
export const autonomousRunRegion = locator('Role', 'region', { name: 'Autonomous run' });
export const collapsePreviewButton = locator('Role', 'button', { name: 'Collapse preview' });
export const createDialog = locator('Role', 'dialog', { name: 'New music video' });
export const deleteRegion = locator('Role', 'region', { name: 'Fork and delete' });
export const designAndCompositionMediaField = locator('LabelText', 'Design and composition media');
export const dontSendPierButton = locator('Role', 'button', { name: "Don't send Pier" });
export const downloadBundleLink = locator('Role', 'link', { name: 'Download bundle' });
export const draftExcerptPreview = locator('LabelText', 'Draft excerpt preview');
export const draftsRegion = locator('Role', 'region', { name: 'Drafts and proofs' });
export const exportProjectBundleItem = locator('Role', 'menuitem', { name: 'Export project bundle (preview)' });
export const finalRenderPreview = locator('LabelText', 'Final render preview');
export const finalRenderRegion = locator('Role', 'region', { name: 'Final render' });
export const framesGroup = locator('Role', 'group', { name: 'Start and end frames' });
export const locationReadout = locator('TestId', 'loc');
export const needsAttentionRegion = locator('Role', 'region', { name: 'Needs attention' });
export const newProjectButton = locator('Role', 'button', { name: /New project/i });
export const noProjectsInProgressText = locator('Text', /No projects in progress/);
export const noTracksInTheMusicLibraryText = locator('Text', /No tracks in the music library yet/);
export const previewPanel = locator('Role', 'complementary', { name: 'Preview' });
export const previewSourceField = locator('LabelText', 'Preview source');
export const productionReviewRegion = locator('Role', 'region', { name: 'Production review' });
export const projectGrid = locator('TestId', 'mv-project-grid');
export const projectNotFoundText = locator('Text', /Project not found/);
export const projectSelect = locator('Role', 'combobox', { name: 'Project' });
export const projectActionsButton = locator('Role', 'button', { name: 'Project actions' });
export const projectActionsMenu = locator('Role', 'menu', { name: 'Project actions' });
export const projectSettingsItem = locator('Role', 'menuitem', { name: 'Project settings' });
export const projectSwitcher = locator('LabelText', 'Project');
export const projectTitleField = locator('LabelText', 'Project title');
export const renderOnField = locator('LabelText', 'Render on');
export const restoreButton = locator('Role', 'button', { name: /Restore/ });
export const saveButton = locator('Role', 'button', { name: 'Save' });
export const settingsDialog = locator('Role', 'dialog', { name: 'Project settings' });
export const noStoryboardText = locator('Text', 'No storyboard for this video');
export const stepNeedsRegion = locator('Role', 'region', { name: 'What this step needs' });
export const stillRegion = locator('Role', 'region', { name: 'Still' });
export const trackStepRegion = locator('Role', 'region', { name: 'Step 1: Track' });
export const useButton = locator('Role', 'button', { name: /Use/ });
export const castGuideField = locator('LabelText', 'Cast guide', undefined, productionReviewRegion);
export const changeTrackField = locator('LabelText', 'Change track', undefined, trackStepRegion);
export const deleteProjectControl = locator('Title', 'Delete project', undefined, deleteRegion);
export const doneCheckbox = locator('Role', 'checkbox', { name: 'Done' }, modalDialog);
export const draftClipBackendField = locator('LabelText', 'Draft clip backend', undefined, settingsDialog);
export const finalRenderIsOutOfDateText = locator('Text', /Final render is out of date/i, undefined, stepNeedsRegion);
export const frameTakesList = locator('Role', 'list', { name: /Frame takes/ }, framesGroup);
export const midiButton = locator('Role', 'button', { name: /^MIDI$/ }, settingsDialog);
export const projectNameField = locator('PlaceholderText', 'Project name', undefined, createDialog);
export const referencesSelectedForTheFramesGroup = locator('Role', 'group', { name: 'References selected for the frames' }, stillRegion);
export const renderExcerptButton = locator('Role', 'button', { name: /Render excerpt/i }, draftsRegion);
export const renderFinalButton = locator('Role', 'button', { name: /^Render final$/ }, finalRenderRegion);
export const startFrameField = locator('LabelText', 'Start frame', undefined, modalDialog);
export const startOneFrameLaterButton = locator('Role', 'button', { name: 'Start one frame later' }, modalDialog);
export const viewScene1ReferenceFrameFullButton = locator('Role', 'button', { name: 'View scene 1 reference frame full size' }, framesGroup);

// The hidden or locked wrapper around `el`, when there is one.
export const inertAround = (el) => el.closest('[inert]');

/** The suite-wide per-test reset every Music Video page suite shares. */
export function installMusicVideoPageHooks() {
  beforeAll(async () => {
    // Preload the real implementation so cold Vite transforms happen before
    // the interaction deadline. The page still owns the lazy mount.
    await import('../components/musicVideo/ProjectWorkspace.jsx');
  });

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    const socket = (await import('../services/socket.js')).default;
    delete socket.id;
    // Keep the real artifact iframe and src assertions without navigating to its API URL.
    window.happyDOM.settings.navigation.disableChildFrameNavigation = true;
    vi.clearAllMocks();
    listMusicVideoProjects.mockReset();
    listMusicVideoProjects.mockResolvedValue([]);
    listMusicVideoProjectSummaries.mockReset();
    listMusicVideoProjectSummaries.mockImplementation(async (params, options) => {
      const res = await listMusicVideoProjects(params, options);
      return Array.isArray(res) ? { items: res, total: res.length, nextCursor: null } : res;
    });
    listMusicVideoProjectVersions.mockReset().mockResolvedValue([]);
    getMusicVideoProject.mockReset();
    getMusicVideoProject.mockImplementation(async id => (await listMusicVideoProjects({ silent: true })).find(project => project.id === id));
    getMusicVideoProjectCard.mockReset();
    getMusicVideoProjectCard.mockImplementation(async id => (await listMusicVideoProjects({ silent: true })).find(project => project.id === id));
    getMusicVideoCatalogCompletion.mockReset();
    listTrackSummaries.mockReset().mockResolvedValue([]);
    getTrack.mockReset().mockImplementation(async (id) => ({ id }));
    MockEventSource.reset();
    globalThis.EventSource = MockEventSource;
  });
}

// A board edit reply's edit result (server/services/musicVideo/editResult.js) for the shots a test changed:
// `scenes` are the board after the edit, `changed` the ids whose presentation changed.
const editResult = (scenes, changed = scenes.map((scene) => scene.sceneId), { updatedAt = null, project = {} } = {}) => ({
  updatedAt, sceneIds: scenes.map((scene) => scene.sceneId), scenes: scenes.filter((scene) => changed.includes(scene.sceneId)), project, removed: [],
});
// An updateMusicVideoProject (`edit: true`) implementation answering like the PATCH route: the edit result
// carries the patched fields beside the shots `project` already has.
const savedProjectEdits = (project) => async (_id, patch) => ({ edit: editResult(project.scenes || [], [], { project: patch }) });
// An updateMusicVideoScene implementation that saves each patch onto a running copy of `project`'s shots
// (object fields merge one level, as the server merges the shot sheet) and answers like the route.
const savedSceneReplies = (project) => {
  let scenes = project.scenes || [];
  return async (_id, sceneId, patch) => {
    scenes = scenes.map((scene) => (scene.sceneId !== sceneId ? scene : Object.fromEntries([...Object.entries(scene), ...Object.entries(patch).map(([key, value]) => [key,
      value && typeof value === 'object' && !Array.isArray(value) && scene[key] && typeof scene[key] === 'object' ? { ...scene[key], ...value } : value])])));
    return { ...scenes.find((scene) => scene.sceneId === sceneId), edit: editResult(scenes, [sceneId], { updatedAt: project.updatedAt ?? null }) };
  };
};

export {
  editResult,
  savedProjectEdits,
  savedSceneReplies,
  PROJECT_WITH_CLIP,
  PROJECT_NO_CLIP,
  feedbackCalls,
  sharedMedia,
  socketHandlers,
  pushSocket,
  providerModelsState,
  PROJECT_ANALYZED,
  MV_ROUTES,
  renderMV,
  settle,
  selectProject,
  STAGE_TABS,
  openProjectMenu,
  chooseProjectAction,
  openSettings,
  closeSettings,
  openStage,
  untracked,
  openProject,
  clickNewProject,
  openCreateForm,
  sendStreamFrame,
  dropStream,
  LocationProbe,
  NavTo,
  renderMVWithNav,
  renderProjectStage,
  showFrames,
};
