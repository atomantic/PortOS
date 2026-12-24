const catalogDispatch = vi.hoisted(() => ({ getProject: vi.fn(async () => null), hydrate: vi.fn(async project => project) }));
vi.mock('../../services/musicVideo/projects/projects.js', () => ({ getProject: (...args) => catalogDispatch.getProject(...args) }));
vi.mock('../../services/musicVideo/catalogCheckin.js', async original => ({ ...await original(), withCatalogCheckin: (...args) => catalogDispatch.hydrate(...args) }));
vi.mock('../../services/catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: vi.fn(async id => id) }));
import { vi, beforeEach, afterAll } from 'vitest';
import express from '../../lib/http/index.js';
import { resolveImageCleaners } from '../../lib/image/imageCleanDefaults.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

// The annotated-regen path stages its init-image snapshot under PATHS.imageRefs
// (imageGen.js's `ensureDir(PATHS.imageRefs)` + init-<uuid>.png write). Without
// this redirect the suite wrote that snapshot into the developer's live data/
// tree on every run of the "stages the flattened annotation" case (#6176).
vi.mock('../../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-imagegen-') }));
// `fileUtils.js` re-exports pathSafety.js's resolvers (resolveGalleryImage,
// resolveImageInputPath, …), but those read PATHS from `paths.js` directly —
// the fileUtils.js mock above never touches that binding. Mirror the same
// temp root here too, so the runner's own re-validation of the staged init
// path (`fileUtils.resolveImageInputPath`) agrees with where the write above
// actually landed.
vi.mock('../../lib/paths.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('portos-imagegen-') }));
afterAll(cleanupTempDataRoots);


import imageGenRoutes from '../imageGen.js';
import * as fileUtils from '../../lib/fileUtils.js';
import * as regen from '../../services/imageGen/regen.js';
import * as mediaSketches from '../../services/mediaSketches.js';
import { access, mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { getImageModels } from '../../lib/mediaModels.js';
import { downloadHfRepo } from '../../services/hfDownload.js';

vi.mock('../../lib/mediaModels.js', async original => {
  const actual = await original();
  return { ...actual, getImageModels: vi.fn(actual.getImageModels) };
});
vi.mock('../../services/hfDownload.js', () => ({ downloadHfRepo: vi.fn() }));
vi.mock('../../services/modelManifest.js', async original => ({
  ...await original(),
  recordModelInstall: vi.fn(async () => null),
}));

const attachNodeImage = vi.hoisted(() => vi.fn(async () => ({})));
const getLoom = vi.hoisted(() => vi.fn(async () => null));
vi.mock('../../services/fableLoom/records.js', () => ({ attachNodeImage, getLoom }));

const compiledVisual = vi.hoisted(() => ({
  version: 1, compilerVersion: '1.0.0', status: 'locked', assets: [], adapters: [], omitted: [], warnings: [],
}));
const compileFableLoomVisualRequest = vi.hoisted(() => vi.fn(async ({ authoredPrompt, authoredNegativePrompt }) => ({
  prompt: authoredPrompt,
  negativePrompt: authoredNegativePrompt || '',
  referenceImagePaths: [],
  referenceImageStrengths: [],
  loraFilenames: [],
  loraScales: [],
  visualConditioning: compiledVisual,
})));
const fableLoomImageCapabilities = vi.hoisted(() => vi.fn(() => ({ version: 1, kind: 'image' })));
vi.mock('../../services/fableLoom/visualConditioning.js', () => ({
  compileFableLoomVisualRequest,
  fableLoomImageCapabilities,
  fableLoomAdapterDigest: (...args) => vi.importActual('../../services/fableLoom/visualConditioning.js')
    .then(actual => actual.fableLoomAdapterDigest(...args)),
}));


vi.mock('../../services/imageGen/index.js', () => ({
  checkConnection: vi.fn(),
  buildAvatarPrompt: () => 'a photographic portrait',
  getActiveJob: vi.fn(async () => null),
  getActiveJobs: vi.fn(async () => []),
  IMAGE_GEN_MODE: { EXTERNAL: 'external', LOCAL: 'local', CODEX: 'codex', GROK: 'grok', AGY: 'agy', FAL: 'fal' },
  IMAGE_GEN_MODES: ['external', 'local', 'codex', 'grok', 'agy', 'fal'],
  CLOUD_IMAGE_GEN_MODES: ['codex', 'grok', 'agy'],
  resolveImageCleaners,
  local: {
    listImageModels: vi.fn(() => []),
    listGallery: vi.fn(async () => []),
    assertGalleryFilename: vi.fn(),
    readImageSidecar: vi.fn(async () => ({ path: '', metadata: {} })),
    saveUploadedGalleryImage: vi.fn(async () => ({ filename: 'upload-abcd1234.png', path: '/data/images/upload-abcd1234.png' })),
  },
}));

// Default to the external queue runner.
// Spread the real module (rather than replacing it outright) so `settingsEvents`
// stays a real EventEmitter — `authGate.js` (reached via imageGenSetup.js's
// `resolveSetupInterpreter`, #9015) subscribes to it at import time.
vi.mock('../../services/settings.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getSettings: vi.fn(async () => ({ imageGen: { mode: 'external', sdapiUrl: 'https://example.test' } })),
}));

// Route tests assert the historical local default (`dev`) and python setup
// errors, not host admission. Use a stable capable host so those assertions
// behave the same on macOS, Linux, and Windows runners.
vi.mock('../../lib/systemCapabilities.js', async () => {
  const actual = await vi.importActual('../../lib/systemCapabilities.js');
  return {
    ...actual,
    captureSystemCapabilities: vi.fn(() => ({
      version: actual.SYSTEM_CAPABILITIES_VERSION,
      platform: 'darwin',
      arch: 'arm64',
      appleSilicon: true,
      cpuCount: 8,
      totalMemoryGb: 128,
      cuda: {
        status: 'absent',
        gpus: [],
        maxVramGb: null,
        primaryComputeCap: null,
        error: null,
      },
    })),
  };
});

vi.mock('../../services/mediaJobQueue/index.js', async () => ({
  assertMediaQueueRoom: vi.fn(),
  mediaJobEvents: new (await import('node:events')).EventEmitter(),
  enqueueJob: vi.fn(({ kind }, options) => ({ jobId: options?.jobId ?? `mock-${kind}-job`, position: 1, status: 'queued' })),
  attachSseClient: vi.fn(() => false),
  cancelJob: vi.fn(async () => ({ ok: true, status: 'canceling' })),
  listJobs: vi.fn(() => []),
  laneConcurrencyFor: vi.fn(() => 1),
}));

const recordUserAction = vi.hoisted(() => vi.fn(async () => ({ id: 'evt' })));
vi.mock('../../services/userActions.js', () => ({ recordUserAction }));
const remoteDelete = vi.hoisted(() => ({
  deleteMediaAnywhere: vi.fn(async () => ({ status: 'pending', pendingDelete: { peerId: 'rec-owner', queuedAt: '2026-01-01T00:00:00.000Z' }, peerName: 'Example Owner' })),
  cancelPendingDelete: vi.fn(async () => ({ ok: true, cancelled: true })),
}));
vi.mock('../../services/mediaRemoteDelete.js', () => remoteDelete);
const mediaUsage = vi.hoisted(() => ({ assertMediaDeletable: vi.fn(async () => {}) }));
vi.mock('../../services/mediaUsage.js', () => mediaUsage);

// The /generate route resolves an optional universeRun collection target via
// findOrCreateUniverseCollection. Mock it so the universeRun test asserts the
// tag-resolution wiring without touching real collection storage.
// The federated branch resolves the peer + capacity preflight through this
// helper; mock it so the route test asserts its own validation and enqueue
// wiring without standing up a peer registry.
const federatedPeerId = '00000000-0000-4000-8000-0000000000f1';
vi.mock('../../services/federatedMedia/remoteSubmission.js', () => ({
  prepareRemoteMediaJob: vi.fn(async ({ peerId, kind, request, inputAssets }) => ({
    peer: { id: peerId },
    capability: { kind, engine: request.engine, modelId: request.modelId },
    remoteMedia: { wireVersion: 1, peerId, reconcile: false, cancelRequested: false, request, ...(inputAssets?.length ? { inputAssets } : {}) },
  })),
}));

vi.mock('../../services/mediaCollections.js', () => ({
  findOrCreateUniverseCollection: vi.fn(async ({ universeId }) => ({ id: `col-${universeId}` })),
}));

// POST /avatar folds character-avatar persistence in when persistToCharacter is
// set. Mock the service so the test asserts the wiring without touching the
// real singleton character store.
vi.mock('../../services/character.js', () => ({
  setAvatar: vi.fn(async (avatarPath) => ({ name: 'Gandalf', avatarPath })),
}));



import * as imageGen from '../../services/imageGen/index.js';
import * as characterService from '../../services/character.js';
import * as mediaJobQueue from '../../services/mediaJobQueue/index.js';
import { getSettings } from '../../services/settings.js';
import { findOrCreateUniverseCollection } from '../../services/mediaCollections.js';
import { prepareRemoteMediaJob } from '../../services/federatedMedia/remoteSubmission.js';

let app;

beforeEach(() => {
  app = express();
  app.use(express.json());
  // Mirror the password-free loopback authorization context used in production.
  app.use((req, _res, next) => {
    req.portosAuthContext = { enabled: false, authenticated: false, method: null };
    next();
  });
  app.use('/api/image-gen', imageGenRoutes);
  app.use(errorMiddleware);
  vi.clearAllMocks();
});

export {
  catalogDispatch,
  fileUtils,
  access,
  mkdir,
  mkdtemp,
  writeFile,
  rm,
  getImageModels,
  downloadHfRepo,
  remoteDelete,
  mediaUsage,
  imageGen,
  mediaJobQueue,
  getSettings,
  app,
  getLoom,
  compileFableLoomVisualRequest,
  fableLoomImageCapabilities,
  attachNodeImage,
  recordUserAction,
  characterService,
  findOrCreateUniverseCollection,
  federatedPeerId,
  prepareRemoteMediaJob,
  regen,
  mediaSketches,
};
