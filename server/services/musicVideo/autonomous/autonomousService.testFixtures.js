// Shared project store, provider doubles and run fixtures for autonomous Music Video tests.
//
// Existing engine cases isolate the creative review boundary; explicit approval-flow
// cases below switch to the real model and verify pause/resume without providers.
const creativeReview = vi.hoisted(() => ({ real: false, readiness: {} }));
vi.mock('../productionReview.js', async (load) => {
  const actual = await load();
  return { ...actual,
    assertProductionApproval: (...args) => creativeReview.real ? actual.assertProductionApproval(...args) : undefined,
    productionReadiness: (...args) => creativeReview.real ? actual.productionReadiness(...args) : {
      art: { approved: true }, storyboard: { approved: true }, proof: { approved: true }, basis: { proof: 'test-proof' }, readyForProduction: true,
      alignment: { status: 'verified' }, ...creativeReview.readiness,
    },
  };
});
// Footage needs image-to-video: one fake model is text-only, every other id is not installed.
vi.mock('../production/productionPool.js', async (load) => ({
  ...(await load()),
  loadPoolEnv: async () => ({
    resolveVideoModel: async (id) => ({ modelId: id, model: id === 'example-text-only' ? { id, name: 'Example Text Model', supportedModes: ['text'] } : null }),
  }),
}));
vi.mock('../production/productionReviewService.js', () => ({
  prepareProductionReview: vi.fn(async () => {}),
  renderProductionProof: vi.fn(async () => ({ jobId: 'proof-example' })),
  attachProductionPilotProof: vi.fn(async () => {}),
}));
/**
 * Fully-autonomous Music Video run — orchestration contract. The project store
 * is an in-memory double with the real store's serialized read-modify-write;
 * every stage's provider (LLM, mood board, Suno, track store, production) is a
 * double, so these tests pin what the run owns: stage order and persistence,
 * checkpoints, failure parking and retry, and the hand-off to production.
 */

import { expect, vi, beforeEach, afterEach } from 'vitest';
import { createFileWriteQueue } from '../../../lib/fileWriteQueue.js';

const store = new Map();
const queueProjectWrite = createFileWriteQueue();
const clone = (v) => JSON.parse(JSON.stringify(v));
// A project saved before lock removal: per-shot locks carried from the covering board approval,
// with the approver stamped on the named shots. Nothing writes these now.
const legacyShotLocks = (actual, sceneIds, fields) => {
  const stored = clone(store.get('mv-auto'));
  const project = { ...stored, productionReview: { ...stored.productionReview, approvals: { ...stored.productionReview?.approvals,
    storyboard: { basis: actual.productionReviewBasis(stored).storyboard } } } };
  const carried = actual.carryShotLocks(project, project);
  for (const id of sceneIds) carried.productionReview.shotApprovals[id] = { ...carried.productionReview.shotApprovals[id], ...fields };
  return carried;
};
vi.mock('../projects/projects.js', () => {
  return {
    getProject: async (id) => (store.has(id) ? clone(store.get(id)) : null),
    mutateProjectRecord: (id, transform) => queueProjectWrite(() => {
      if (!store.has(id)) throw Object.assign(new Error('Project not found'), { status: 404 });
      const current = clone(store.get(id));
      const out = transform(current);
      store.set(id, clone(out.project));
      return { ...out, project: clone(out.project) };
    }),
  };
});

const { musicVideoEvents } = await import('../events.js');
const service = await import('./autonomousService.js');

const BRIEF = {
  title: 'Neon Rain',
  musicalDescription: 'Synthwave with a melancholic arc',
  sunoStyle: 'synthwave, dreamy, 100 bpm',
  concept: { prompt: 'A courier crosses a rainy city at night', style: 'neon noir' },
  moodBoard: { name: 'Neon Rain', description: 'wet streets', notes: ['teal and magenta'], stylePrompt: 'neon noir', negativePrompt: 'daylight' },
};

let calls;
let doubles;
const stub = (name, impl) => vi.fn(async (...args) => { calls.push(name); return impl(...args); });

beforeEach(() => {
  creativeReview.real = false;
  creativeReview.readiness = {};
  store.clear();
  calls = [];
  doubles = {
    assertReviewerEligible: vi.fn(async () => {}),
    localVideoTakesSongAudio: vi.fn(async () => false),
    createProject: stub('createProject', async (input) => {
      const project = { id: 'mv-auto', productionReview: { proof: { basis: 'test-proof', excerptId: 'test-proof' } }, excerpts: [{ id: 'test-proof', status: 'complete', filename: 'test-proof.mp4' }], ...input };
      store.set(project.id, clone(project));
      return project;
    }),
    updateProject: stub('updateProject', async (id, patch) => {
      const next = { ...store.get(id), ...patch };
      store.set(id, clone(next));
      return next;
    }),
    // Registry doubles: no provider configured → llmOf falls back to the run's own pin.
    resolveLlm: vi.fn(async () => ({ provider: null, selectedModel: null, route: null })),
    draftCreativeBrief: stub('brief', async () => ({ brief: BRIEF })),
    writeLyrics: stub('lyrics', async () => ({ lyrics: '[verse]\nrain on glass' })),
    createMoodBoard: stub('board', async () => ({ id: 'board-1' })),
    generateSunoSong: stub('suno', async (_fields, opts) => {
      await opts.onSubmitted(['song-a', 'song-b']);
      return { songId: 'song-a', songIds: ['song-a', 'song-b'], filename: 'music-song-a.mp3' };
    }),
    // The song checkpoint's submit-only path: renders are made, nothing is downloaded.
    submitSunoSong: stub('suno-submit', async (_fields, opts) => {
      await opts.onSubmitted(['song-a', 'song-b']);
      return ['song-a', 'song-b'];
    }),
    generateLocalSong: stub('local', async ({ trackId, onSubmitted }) => {
      await onSubmitted('job-local');
      return { trackId, filename: 'song.wav', jobId: 'job-local' };
    }),
    cancelLocalSong: stub('cancel-local', async () => true),
    createTrack: stub('track', async () => ({ id: 'track-1' })),
    attachAudio: stub('attach', async () => ({})),
    probeDuration: stub('probe', async () => 187),
    analyzeSong: stub('analyze', async () => ({})),
    designCoverArt: vi.fn(async () => ({})),
    startProduction: stub('production', async () => ({ run: { id: 'mvpr-1' } })),
    // The media queue holds no job unless a test adds one.
    mediaQueue: vi.fn(async () => ({ getJob: () => null, canCheckAgain: (job) => job.status === 'failed' && Boolean(job.remoteRequest) })),
    resumeProduction: stub('resume-production', async () => ({})),
    stopProduction: stub('stop-production', async () => ({})),
    cancelProduction: stub('cancel-production', async () => ({})),
    generateCode: stub('code', async () => ({})),
    generateDocument: stub('document', async () => ({ document: { directory: 'music-video/mv-auto/composition/example' } })),
    acceptDocument: stub('accept-document', async (id, directory) => { store.get(id).composition.document = { directory }; return {}; }),
    renderVideo: stub('render', async () => ({ jobId: 'render-1' })),
    // The overlay text pass before a final render: clean unless a test says otherwise.
    checkOverlayText: stub('text-check', async () => ({ status: 'complete', samples: 12, textSamples: 8, findings: [] })),
    // The render job stays live until a test settles it with a `render` event.
    activeRenderJobId: vi.fn(async () => 'render-1'),
    cancelRender: vi.fn(async () => true),
    resumeInterruptedCastAndSets: vi.fn(async () => false),
  };
  service.__setAutonomousDepsForTests(doubles);
});

// Tests share project id `mv-auto`: settle any in-flight advance loop before the next test clears
// the store, or `advance()` sees the stale entry in `inflight` and drops the new run's loop.
afterEach(() => service.__testing.settleBackground());

const runOf = (id = 'mv-auto') => store.get(id)?.autonomousRun;
const settled = (status) => vi.waitFor(() => expect(runOf()?.status).toBe(status));

// A finished project whose song a new run reuses; everything but the song is its own look.
const SONG_SOURCE = {
  id: 'mv-src', name: 'Example Song', trackId: 'track-src', uploadedAudioFilename: null, status: 'ready',
  concept: { prompt: 'Its own concept', songStyle: 'post-punk, driving drums, -metal' },
  visualSpec: { moodBoardId: 'board-src', references: [{ id: 'ref-1', imageId: 'img-1' }] },
  audioAnalysis: { durationSec: 20, bpm: 120, sections: [{ id: 'chorus', label: 'Chorus', startSec: 0, endSec: 20 }] },
  midiTranscription: { filename: 'song.mid' },
  lyricCues: [{ id: 'c1', text: 'rain on glass', startSec: 1, endSec: 4, words: [
    { w: 'rain', startSec: 1, endSec: 2, conf: 'interpolated' }, { w: 'on', startSec: 2, endSec: 3, conf: 'interpolated' }, { w: 'glass', startSec: 3, endSec: 4, conf: 'interpolated' }] }],
  lyricMarkers: [{ cueIndex: 0, kind: 'section', text: 'Chorus' }],
  phrases: [{ id: 'mp-1', label: 'hook', intent: 'lift', startSec: 1, endSec: 4 }],
  vocalStemFilename: 'vocals.wav', performanceConditioningSource: 'vocal-stem', lyricAlignSource: 'vocal-stem', lyricAlignSilentWords: 0,
  scenes: [{ sceneId: 'mvs-src', startSec: 0, endSec: 20 }],
  castAndSets: { status: 'complete', cast: 'Its own lead' },
  treatment: { brief: 'Its own treatment' },
  filmLook: { preset: 'example' },
  productionReview: { draft: { lyricsMode: 'vocal', timingStatus: 'verified', storyboard: [{ sceneId: 'mvs-src' }] } },
};

export {
  BRIEF,
  calls,
  clone,
  creativeReview,
  doubles,
  legacyShotLocks,
  musicVideoEvents,
  runOf,
  service,
  SONG_SOURCE,
  queueProjectWrite,
  settled,
  store,
  stub,
};
