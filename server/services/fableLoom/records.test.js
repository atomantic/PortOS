import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real per-suite tmpdir backing the fableloom/ collectionStore layout (the
// NODE_ENV=test escape-hatch backend). Wiped per test.
const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'fableloom-records-test-'));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT },
  };
});

// The next story write fails with this error, once.
const saveFailure = vi.hoisted(() => ({ next: null }));
vi.mock('./store.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    writeRaw: async (...args) => {
      const failure = saveFailure.next;
      saveFailure.next = null;
      if (failure) throw failure;
      return actual.writeRaw(...args);
    },
  };
});

// createLoom/updateLoom validate soft refs through these services; default to
// "exists" so fixtures with a universeId/seriesId pass, and individual tests
// flip them to null to exercise the rejection.
const getUniverseMock = vi.hoisted(() => vi.fn(async (id) => ({ id })));
vi.mock('../universeBuilder.js', () => ({ getUniverse: getUniverseMock }));
const getSeriesMock = vi.hoisted(() => vi.fn(async (id) => ({ id })));
vi.mock('../pipeline/series.js', () => ({ getSeries: getSeriesMock }));

const {
  LOOM_LIMITS, addEpisode, addNode, addNodeTransition, attachNodeImage,
  attachNodePlaybackAsset, attachNodeVideo, createLoom,
  deleteEpisode, deleteLoom, deleteNode, deleteNodeTransition, getLoom,
  listLooms, listLoomSummaries, mergeLoomsFromSync, pruneTombstonedLooms,
  restoreLoom, sanitizeLoom, updateEpisode, updateLoom,
  mutateLoom, updateNode, updateNodeTransition,
} = await import('./records.js');
const { fableLoomEvolutionEvidenceRefs } = await import('./records.js');
const { answersRefusedBecause, evaluateFableLoomLiveInput, resolvePlaybackPhaseAsset } = await import('../../lib/fableLoom/fableLoomPlayback.js');
const { liveInputAllowed } = await import('./static-player/runtime.js');
const { fableLoomExportAssetRequests } = await import('../../lib/fableLoom/fableLoomExport.js');
const { buildEpisodeProductionPlan } = await import('../../lib/fableLoom/fableLoomProduction.js');
const { evolutionEvidenceStatus } = await import('../../lib/characterEvolution.js');
const { _resetFableLoomBackend } = await import('./store.js');
const conflictJournal = await import('../../lib/conflictJournal.js');
const { recordEvents, registerSubscriptionAdapter, __resetSubscriptionAdapter } = await import('../sharing/recordEvents.js');
const autoSubscribeMock = vi.fn(async () => []);

beforeEach(() => {
  rmSync(join(TEST_DATA_ROOT, 'fableloom'), { recursive: true, force: true });
  rmSync(join(TEST_DATA_ROOT, 'sharing'), { recursive: true, force: true });
  rmSync(join(TEST_DATA_ROOT, 'conflict-journal'), { recursive: true, force: true });
  conflictJournal.__resetBaseHashCacheForTests();
  _resetFableLoomBackend();
  getUniverseMock.mockClear().mockImplementation(async (id) => ({ id }));
  getSeriesMock.mockClear().mockImplementation(async (id) => ({ id }));
  autoSubscribeMock.mockClear();
  registerSubscriptionAdapter({ autoSubscribeRecordToAllPeers: autoSubscribeMock });
});

afterAll(() => {
  __resetSubscriptionAdapter();
  rmSync(TEST_DATA_ROOT, { recursive: true, force: true });
});

const makeLoom = (fields = {}) => createLoom({ name: 'The Hollow Crown', ...fields });

describe('sanitizeLoom', () => {
  it('rejects records without an id or name', () => {
    expect(sanitizeLoom(null)).toBeNull();
    expect(sanitizeLoom({ id: 'loom-1' })).toBeNull();
    expect(sanitizeLoom({ name: 'x' })).toBeNull();
  });

  it('drops malformed nodes and transitions but keeps authored dangling targets', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{
        id: 'ep-1',
        startNodeId: 'n1',
        nodes: [
          { id: 'n1', title: 'A', transitions: [
            { id: 't1', targetNodeId: 'n-gone', intent: 'leap' }, // dangling: kept (validation surfaces it)
            { targetNodeId: '', intent: 'no target' },            // no target: dropped
            'garbage',
          ] },
          { title: 'no id — dropped' },
        ],
      }],
    });
    expect(loom.episodes[0].nodes).toHaveLength(1);
    expect(loom.episodes[0].nodes[0].transitions).toHaveLength(1);
    expect(loom.episodes[0].nodes[0].transitions[0].targetNodeId).toBe('n-gone');
  });

  it('repoints a missing startNodeId at the first node', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{ id: 'ep-1', startNodeId: 'gone', nodes: [{ id: 'n1' }] }],
    });
    expect(loom.episodes[0].startNodeId).toBe('n1');
  });

  it('preserves single-cut video direction and camera movement metadata', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{ id: 'ep-1', nodes: [{
        id: 'n1', videoPrompt: 'A figure turns as the camera arcs.', cameraMovement: 'cinematic-arc',
      }] }],
    });
    expect(loom.episodes[0].nodes[0]).toMatchObject({
      videoPrompt: 'A figure turns as the camera arcs.', cameraMovement: 'cinematic-arc', playbackMode: 'decision',
    });
  });

  it('keeps known playback modes and defaults legacy or invalid nodes to decision', () => {
    const loom = sanitizeLoom({
      id: 'loom-1', name: 'X', episodes: [{ id: 'ep-1', nodes: [
        { id: 'n1', playbackMode: 'cut' },
        { id: 'n2', playbackMode: 'unknown' },
        { id: 'n3' },
      ] }],
    });
    expect(loom.episodes[0].nodes.map((node) => node.playbackMode)).toEqual(['cut', 'decision', 'decision']);
  });

  it('defaults the scene format and keeps only a known one', () => {
    expect(sanitizeLoom({ id: 'loom-1', name: 'X' }).format).toBe('prose');
    expect(sanitizeLoom({ id: 'loom-1', name: 'X', format: 'teleplay' }).format).toBe('teleplay');
    expect(sanitizeLoom({ id: 'loom-1', name: 'X', format: 'haiku' }).format).toBe('prose');
  });

  it('preserves legacy protagonist behavior and connects only the decision scenes of an old story', () => {
    const loom = sanitizeLoom({
      id: 'loom-1', name: 'X', episodes: [{ id: 'ep-1', nodes: [{ id: 'n1' }, { id: 'n2', playbackMode: 'cut' }] }],
    });
    expect(loom.participationMode).toBe('protagonist');
    expect(loom.audienceCommunicationMedium).toBe('');
    expect(loom.episodes[0].nodes.map((node) => node.audienceConnection)).toEqual(['connected', 'disconnected']);
  });

  it('round-trips the canonical protagonist wardrobe pin and per-scene presence', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      protagonistCharacterId: 'char-1',
      protagonistWardrobeId: 'wardrobe-field',
      protagonistWardrobeLocked: true,
      episodes: [{
        id: 'ep-1',
        nodes: [{ id: 'n1', protagonistPresence: 'offscreen' }],
      }],
    });

    expect(loom).toMatchObject({
      protagonistCharacterId: 'char-1',
      protagonistWardrobeId: 'wardrobe-field',
      protagonistWardrobeLocked: true,
    });
    expect(loom.episodes[0].nodes[0].protagonistPresence).toBe('offscreen');
  });

  it('keeps a partial play pin but collapses an all-empty one to null', () => {
    const pinned = sanitizeLoom({
      id: 'loom-1', name: 'X', playSettings: { providerId: '  claude  ', model: '', effort: null },
    });
    expect(pinned.playSettings).toEqual({ providerId: 'claude', model: null, effort: null });
    expect(sanitizeLoom({ id: 'loom-1', name: 'X', playSettings: { providerId: '' } }).playSettings).toBeNull();
    expect(sanitizeLoom({ id: 'loom-1', name: 'X' }).playSettings).toBeNull();
  });

  it('rejects unsafe image filenames', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{ id: 'ep-1', nodes: [{ id: 'n1', image: '../../etc/passwd' }, { id: 'n2', image: 'render.png' }] }],
    });
    expect(loom.episodes[0].nodes[0].image).toBeNull();
    expect(loom.episodes[0].nodes[1].image).toBe('render.png');
  });

  it('sanitizes the series plan and clears episode references that no longer resolve', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{ id: 'ep-1', number: 1 }],
      seriesPlan: {
        storyArc: 'A long transformation.',
        plotPoints: [{ title: 'Midpoint', description: 'The truth lands.', episodeId: 'ep-1' }],
        sideQuests: [{ title: 'Map', description: 'Find it.', status: 'bogus', startEpisodeId: 'gone', endEpisodeId: 'ep-1' }],
      },
    });
    expect(loom.seriesPlan.storyArc).toBe('A long transformation.');
    expect(loom.seriesPlan.plotPoints[0]).toMatchObject({ title: 'Midpoint', episodeId: 'ep-1' });
    expect(loom.seriesPlan.plotPoints[0].id).toMatch(/^plot-/);
    expect(loom.seriesPlan.sideQuests[0]).toMatchObject({ status: 'idea', startEpisodeId: null, endEpisodeId: 'ep-1' });
  });

  it('sanitizes optional series delivery beats without accepting dangling episode ids', () => {
    const loom = sanitizeLoom({
      id: 'loom-1',
      name: 'X',
      episodes: [{ id: 'ep-1', number: 1 }, { id: 'ep-2', number: 2 }],
      seriesPlan: {
        storyArc: '', plotPoints: [], sideQuests: [],
        deliveryOptions: { overnightVoicemails: true, nextSeasonTeaser: true },
        interEpisodeVoicemails: [{
          id: 'vm-1', fromEpisodeId: 'ep-1', toEpisodeId: 'gone',
          title: 'Night call', transcript: 'The signal is still there.',
        }],
        nextSeasonTeaser: { title: 'Beyond', transcript: 'Something answers.' },
      },
    });

    expect(loom.seriesPlan.deliveryOptions).toEqual({ overnightVoicemails: true, nextSeasonTeaser: true });
    expect(loom.seriesPlan.interEpisodeVoicemails[0]).toMatchObject({
      id: 'vm-1', fromEpisodeId: 'ep-1', toEpisodeId: null, transcript: 'The signal is still there.',
    });
    expect(loom.seriesPlan.nextSeasonTeaser).toEqual({ title: 'Beyond', transcript: 'Something answers.' });
  });

  it('round-trips an episode beat outline and invalidates it when the synopsis changes', async () => {
    let loom = await makeLoom();
    loom = await addEpisode(loom.id, { title: 'Pilot', synopsis: 'A signal appears.' });
    const episodeId = loom.episodes[0].id;
    const storyOutline = {
      startKey: 's1',
      scenes: [
        { key: 's1', title: 'Signal', summary: 'A signal appears.', playbackMode: 'cut', transitions: [{ targetKey: 's2', intent: 'follow it' }] },
        { key: 's2', title: 'Choice', summary: 'The signal asks for a sacrifice.', playbackMode: 'decision', transitions: [{ targetKey: 's3', intent: 'answer' }, { targetKey: 's4', intent: 'wait' }] },
        { key: 's3', title: 'Answer', summary: 'The answer opens a door.', isEnding: true },
        { key: 's4', title: 'Wait', summary: 'The silence closes in.', isEnding: true },
      ],
      validation: { status: 'valid', issues: [] },
    };
    const saved = await updateEpisode(loom.id, episodeId, { storyOutline });
    expect(saved.episodes[0].storyOutline).toMatchObject({ version: 1, startKey: 's1' });
    expect(saved.episodes[0].storyOutline.validation.status).toBe('draft');

    const revised = await updateEpisode(loom.id, episodeId, { synopsis: 'The signal moves.' });
    expect(revised.episodes[0].storyOutline.validation).toEqual({ status: 'draft', issues: [] });
  });

  it('re-mints duplicate planning ids so each editable row remains addressable', () => {
    const loom = sanitizeLoom({
      id: 'loom-1', name: 'X',
      seriesPlan: {
        storyArc: '',
        plotPoints: [
          { id: 'plot-same', title: 'One', description: '' },
          { id: 'plot-same', title: 'Two', description: '' },
        ],
        sideQuests: [],
      },
    });
    expect(new Set(loom.seriesPlan.plotPoints.map((item) => item.id)).size).toBe(2);
  });
});

describe('loom CRUD', () => {
  it('creates, lists, patches, and deletes a loom', async () => {
    const loom = await makeLoom({ logline: 'A crown that remembers.', universeId: 'uni-1' });
    expect(loom.id).toMatch(/^loom-/);
    expect(loom.universeId).toBe('uni-1');
    expect(autoSubscribeMock).toHaveBeenCalledWith('fableLoom', loom.id);

    expect((await listLooms()).map((l) => l.id)).toEqual([loom.id]);

    const patched = await updateLoom(loom.id, { logline: 'New logline', seriesId: 'ser-9' });
    expect(patched.logline).toBe('New logline');
    expect(patched.seriesId).toBe('ser-9');
    // Absent keys preserve current values.
    expect(patched.universeId).toBe('uni-1');

    await deleteLoom(loom.id);
    expect(await getLoom(loom.id)).toBeNull();
    expect(await getLoom(loom.id, { includeDeleted: true })).toMatchObject({
      id: loom.id,
      deleted: true,
    });
    expect(await listLooms()).toEqual([]);
    expect(await listLooms({ includeDeleted: true })).toHaveLength(1);
  });

  it('merges peer records by updatedAt and lets tombstones converge', async () => {
    const local = await makeLoom({ name: 'Local draft' });
    const newer = {
      ...local,
      name: 'Peer draft',
      updatedAt: '2099-01-01T00:00:00.000Z',
    };
    // An applied merge tells open pages without an 'updated' emit, which would push it back to peers.
    const invalidated = vi.fn();
    const updated = vi.fn();
    recordEvents.on('invalidated', invalidated);
    recordEvents.on('updated', updated);
    expect(await mergeLoomsFromSync([newer])).toEqual({ applied: true, count: 1 });
    expect((await getLoom(local.id)).name).toBe('Peer draft');
    expect(invalidated.mock.calls).toEqual([[{ recordKind: 'fableLoom', recordId: local.id }]]);

    const stale = { ...newer, name: 'Stale peer draft', updatedAt: '2000-01-01T00:00:00.000Z' };
    expect(await mergeLoomsFromSync([stale])).toEqual({ applied: false, count: 0 });
    expect((await getLoom(local.id)).name).toBe('Peer draft');
    expect(invalidated).toHaveBeenCalledTimes(1);
    expect(updated).not.toHaveBeenCalled();
    recordEvents.off('invalidated', invalidated);
    recordEvents.off('updated', updated);

    const tombstone = {
      ...newer,
      deleted: true,
      deletedAt: '2100-01-01T00:00:00.000Z',
      updatedAt: '2100-01-01T00:00:00.000Z',
    };
    expect(await mergeLoomsFromSync([tombstone])).toEqual({ applied: true, count: 1 });
    expect(await getLoom(local.id)).toBeNull();
  });

  it('preserves v2 visual production fields when a v1 peer wins an unrelated LWW edit', async () => {
    let loom = await makeLoom({ name: 'Local production' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    loom = await addNode(loom.id, loom.episodes[0].id, {
      title: 'Bound shot',
      visualCanon: { mode: 'locked', characterAppearances: [{ characterId: 'char-a' }] },
    });
    const node = loom.episodes[0].nodes[0];
    await attachNodeImage(loom.id, loom.episodes[0].id, node.id, {
      filename: 'bound-shot.png',
      jobId: 'job-visual',
      visualConditioning: {
        version: 1, compilerVersion: '1.0.0', status: 'locked', universeId: 'uni-1',
      },
    });
    loom = await getLoom(loom.id);
    const remoteV1 = {
      ...loom,
      name: 'Renamed by v1 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      episodes: loom.episodes.map((episode) => ({
        ...episode,
        nodes: episode.nodes.map(({ visualCanon: _canon, visualConditioning: _conditioning, ...rest }) => rest),
      })),
    };

    await mergeLoomsFromSync([remoteV1], { senderSchemaVersions: { fableLoom: 1 } });
    const mergedNode = (await getLoom(loom.id)).episodes[0].nodes[0];
    expect(mergedNode.visualCanon).toMatchObject({ mode: 'locked', characterAppearances: [{ characterId: 'char-a' }] });
    expect(mergedNode.visualConditioning).toMatchObject({ version: 1, compilerVersion: '1.0.0' });
  });

  it.each(['unchanged', 'image-changed', 'job-changed', 'manifest-changed', 'video-changed', 'current-version',
    'v1-unchanged', 'v2-unchanged', 'v1-image-changed', 'v1-video-changed', 'v2-manifest-changed',
    'v12-unchanged', 'v12-image-changed', 'v12-manifest-changed'])(
    'preserves v12 replay evidence and v13 canon fingerprints only for an unchanged peer render: %s', async scenario => {
      let loom = await makeLoom();
      loom = await addEpisode(loom.id, { title: 'Pilot' });
      const episodeId = loom.episodes[0].id;
      loom = await addNode(loom.id, episodeId, { title: 'Still' });
      const imageId = loom.episodes[0].nodes[0].id;
      loom = await addNode(loom.id, episodeId, { title: 'Motion' });
      const videoId = loom.episodes[0].nodes[1].id;
      const manifest = (kind, assetId) => ({
        version: 1, compilerVersion: 'visual-v1', status: 'locked', assetId,
        capability: { kind, backend: 'local' },
        assets: [
          { role: 'character-neutral', bindingId: 'hero', required: true, filename: 'hero.png', inputRoot: 'images', sha256: 'd'.repeat(64) },
          { role: 'request-init', bindingId: null, required: true, filename: ' 風.png', inputRoot: 'imageRefs', sha256: 'a'.repeat(64), strength: 0.4 },
        ],
        adapters: [
          { characterId: 'hero', filename: 'canon.safetensors', source: 'Canon adapter', sha256: 'c'.repeat(64), scale: 1 },
          { characterId: null, filename: ' 角色.safetensors', relativePath: 'style/ 角色.safetensors', source: 'Request adapter', sha256: 'b'.repeat(64), scale: 0.75 },
        ],
        authoredPrompt: '  authored\n', authoredNegativePrompt: '  negative  ',
        compiledPrompt: '  composed\n', compiledNegativePrompt: '  no gloss\n', renderedPrompt: '  triggers and prompt\n',
        visualProfile: { version: 1, generation: { enabled: true, lighting: '  exact light  ' } },
        visualProfileOverride: null, referenceImageStrengths: [0.6],
      });
      await attachNodeImage(loom.id, episodeId, imageId, { filename: 'still.png', jobId: 'still-job', visualConditioning: manifest('image', 'still-asset') });
      await attachNodePlaybackAsset(loom.id, episodeId, videoId, { role: 'entry', videoHistoryId: 'clip-1', visualConditioning: manifest('video', 'planned-video') });
      loom = await getLoom(loom.id);
      const [localImage, localVideo] = loom.episodes[0].nodes;
      expect(localImage.visualConditioning).toMatchObject({ authoredPrompt: '  authored\n', compiledPrompt: '  composed\n', renderedPrompt: '  triggers and prompt\n',
        assets: [
          { filename: 'hero.png', inputRoot: 'images', sha256: 'd'.repeat(64) },
          { filename: ' 風.png', inputRoot: 'imageRefs', sha256: 'a'.repeat(64), strength: 0.4 },
        ],
        adapters: [
          { filename: 'canon.safetensors', source: 'Canon adapter', sha256: 'c'.repeat(64), scale: 1 },
          { filename: ' 角色.safetensors', relativePath: 'style/ 角色.safetensors', source: 'Request adapter' },
        ] });
      const remote = structuredClone(loom);
      remote.name = 'Peer edit';
      remote.updatedAt = '2099-01-01T00:00:00.000Z';
      const [peerImage, peerVideo] = remote.episodes[0].nodes;
      const v11 = value => {
        const old = structuredClone(value);
        for (const key of ['authoredPrompt', 'authoredNegativePrompt', 'renderedPrompt', 'visualProfile', 'visualProfileOverride']) delete old[key];
        old.compiledPrompt = old.compiledPrompt.trim().slice(0, 8000);
        old.compiledNegativePrompt = old.compiledNegativePrompt.trim().slice(0, 8000);
        old.assets = old.assets.map(({ inputRoot: _root, sha256: _sha, strength: _strength, ...asset }) => ({ ...asset, filename: asset.filename.trim() }));
        old.adapters = old.adapters.map(({ source: _source, relativePath: _path, ...adapter }) => ({ ...adapter, filename: adapter.filename.trim() }));
        return old;
      };
      // A v12 sanitizer keeps request evidence but has no canon image fingerprints.
      const v12 = value => ({ ...structuredClone(value), assets: value.assets.map(({ inputRoot, sha256, ...asset }) => (
        asset.role.startsWith('request-') ? { ...asset, inputRoot, sha256 } : asset)) });
      const version = scenario.startsWith('v1-') ? 1 : scenario.startsWith('v2-') ? 2 : scenario.startsWith('v12-') ? 12
        : scenario === 'current-version' ? 13 : 11;
      const project = version === 12 ? v12 : v11;
      for (const node of [peerImage, peerVideo]) {
        node.visualConditioning = project(node.visualConditioning);
        node.playbackAssets.visualConditioningByAsset = Object.fromEntries(Object.entries(node.playbackAssets.visualConditioningByAsset).map(([key, value]) => [key, project(value)]));
      }
      if (version < 3) {
        for (const node of [peerImage, peerVideo]) {
          if (version < 2) node.visualConditioning = null;
          delete node.playbackAssets.visualConditioningByAsset;
        }
      }
      if (['image-changed', 'v1-image-changed', 'v12-image-changed'].includes(scenario)) peerImage.image = 'replacement.png';
      if (scenario === 'job-changed') peerImage.imageJobId = 'replacement-job';
      if (['manifest-changed', 'v2-manifest-changed', 'v12-manifest-changed'].includes(scenario)) {
        peerImage.visualConditioning.compiledPrompt = 'new direction';
        if (version >= 3) peerImage.playbackAssets.visualConditioningByAsset['still-asset'].compiledPrompt = 'new direction';
      }
      if (['video-changed', 'v1-video-changed'].includes(scenario)) { peerVideo.videoHistoryId = 'clip-2'; peerVideo.playbackAssets.entryVideoHistoryId = 'clip-2'; }
      expect(await mergeLoomsFromSync([remote], { senderSchemaVersions: { fableLoom: version } })).toEqual({ applied: true, count: 1 });
      const [image, video] = (await getLoom(loom.id)).episodes[0].nodes;
      const keepImage = ['unchanged', 'video-changed', 'v1-unchanged', 'v2-unchanged', 'v1-video-changed', 'v12-unchanged'].includes(scenario);
      const keepVideo = !['video-changed', 'current-version', 'v1-video-changed'].includes(scenario);
      expect(image.visualConditioning).toEqual(keepImage ? localImage.visualConditioning : peerImage.visualConditioning);
      expect(image.playbackAssets?.visualConditioningByAsset?.['still-asset']).toEqual(keepImage ? localImage.playbackAssets.visualConditioningByAsset['still-asset'] : peerImage.playbackAssets.visualConditioningByAsset?.['still-asset']);
      expect(video.visualConditioning).toEqual(keepVideo ? localVideo.visualConditioning : peerVideo.visualConditioning);
      expect(video.playbackAssets?.visualConditioningByAsset?.['clip-1']).toEqual(keepVideo ? localVideo.playbackAssets.visualConditioningByAsset['clip-1'] : peerVideo.playbackAssets.visualConditioningByAsset?.['clip-1']);
    },
  );

  it.each([
    ['adapter path', {}, { relativePath: '../ok.safetensors' }],
    ['canon image root', { inputRoot: 'sprites', sha256: 'c'.repeat(64) }, {}],
    ['canon image digest', { inputRoot: 'images', sha256: 'not-a-digest' }, {}],
    ['canon image strength', { inputRoot: 'images', sha256: 'c'.repeat(64), strength: 0.5 }, {}],
  ])('rejects malformed replay identity rather than normalizing it into different input evidence: %s', async (_name, canonEvidence, adapterEvidence) => {
    let loom = await makeLoom();
    loom = await addEpisode(loom.id, {});
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, {});
    const nodeId = loom.episodes[0].nodes[0].id;
    const visualConditioning = { version: 1, assets: [
      { role: 'character-neutral', filename: 'hero.png', ...canonEvidence },
      { role: 'request-reference', filename: 'ok.png', inputRoot: 'images', sha256: 'a'.repeat(64) },
    ],
      adapters: [{ filename: 'ok.safetensors', source: 'Request adapter', relativePath: 'ok.safetensors', sha256: 'b'.repeat(64), scale: 1, ...adapterEvidence }],
      authoredPrompt: '  do not trim  ' };
    const node = await attachNodeImage(loom.id, episodeId, nodeId, { filename: 'still.png', jobId: 'still-job', visualConditioning });
    expect(node.image).toBe('still.png');
    expect(node.visualConditioning).toBeNull();
  });

  it('preserves canonical protagonist continuity fields when a v3 peer wins an unrelated LWW edit', async () => {
    let loom = await makeLoom({
      name: 'Local production',
      protagonistCharacterId: 'char-1',
      protagonistWardrobeId: 'wardrobe-field',
      protagonistWardrobeLocked: true,
    });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    loom = await addNode(loom.id, loom.episodes[0].id, { protagonistPresence: 'offscreen' });
    const remoteV3 = {
      ...loom,
      name: 'Renamed by v3 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      protagonistCharacterId: undefined,
      protagonistWardrobeId: undefined,
      protagonistWardrobeLocked: undefined,
      episodes: loom.episodes.map((episode) => ({
        ...episode,
        nodes: episode.nodes.map(({ protagonistPresence: _presence, ...rest }) => rest),
      })),
    };

    await mergeLoomsFromSync([remoteV3], { senderSchemaVersions: { fableLoom: 3 } });
    const merged = await getLoom(loom.id);
    expect(merged).toMatchObject({
      protagonistCharacterId: 'char-1',
      protagonistWardrobeId: 'wardrobe-field',
      protagonistWardrobeLocked: true,
    });
    expect(merged.episodes[0].nodes[0].protagonistPresence).toBe('offscreen');
  });

  it('preserves the render format when a v4 peer wins an unrelated LWW edit', async () => {
    let loom = await makeLoom({
      name: 'Local production',
      renderSettings: { formatId: 'portrait-9-16' },
    });
    loom = await updateLoom(loom.id, {
      productionStatus: {
        editorialApprovedAt: '2026-08-30T12:00:00.000Z',
        editorialApprovalSource: 'manual',
        deliveryApprovedAt: '2026-08-30T13:00:00.000Z',
      },
    });
    const remoteV4 = {
      ...loom,
      name: 'Renamed by v4 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      renderSettings: undefined,
      productionStatus: undefined,
    };

    await mergeLoomsFromSync([remoteV4], { senderSchemaVersions: { fableLoom: 4 } });

    expect(await getLoom(loom.id)).toMatchObject({
      name: 'Renamed by v4 peer',
      renderSettings: {
        formatId: 'portrait-9-16', aspectRatio: '9:16', width: 576, height: 1024,
      },
      productionStatus: {
        editorialApprovedAt: '2026-08-30T12:00:00.000Z',
        editorialApprovalSource: 'manual',
        deliveryApprovedAt: '2026-08-30T13:00:00.000Z',
      },
    });
  });

  it('preserves render preferences when a v5 peer wins an unrelated LWW edit', async () => {
    const loom = await makeLoom({
      name: 'Local production',
      renderSettings: {
        formatId: 'portrait-9-16',
        imageMode: 'local',
        imageModel: 'image-model',
        videoMode: 'grok',
        effort: 'high',
      },
    });
    const remoteV5 = {
      ...loom,
      name: 'Renamed by v5 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      renderSettings: { formatId: 'landscape-16-9' },
    };

    await mergeLoomsFromSync([remoteV5], { senderSchemaVersions: { fableLoom: 5 } });

    expect(await getLoom(loom.id)).toMatchObject({
      name: 'Renamed by v5 peer',
      renderSettings: {
        formatId: 'landscape-16-9',
        imageMode: 'local',
        imageModel: 'image-model',
        videoMode: 'grok',
        videoModel: null,
        effort: 'high',
      },
    });
  });

  it.each([
    [10, 'runway', 'runway', null],
    [15, 'google', 'google', 'google'],
  ])('preserves only render modes a v%i peer cannot represent', async (version, imageMode, videoMode, expectedVideo) => {
    const loom = await makeLoom({ renderSettings: { imageMode, videoMode, effort: 'high' } });
    const remote = {
      ...loom, name: 'Renamed on peer', updatedAt: '2099-01-01T00:00:00.000Z',
      renderSettings: { formatId: 'portrait-9-16', imageMode: null, imageModel: 'older-model', videoMode: null },
    };
    await mergeLoomsFromSync([remote], { senderSchemaVersions: { fableLoom: version } });
    expect(await getLoom(loom.id)).toMatchObject({
      name: remote.name,
      renderSettings: { formatId: 'portrait-9-16', imageMode, imageModel: null, videoMode: expectedVideo, effort: null },
      updatedAt: '2099-01-01T00:00:00.001Z',
    });

    await mergeLoomsFromSync([{ ...remote, updatedAt: '2099-01-02T00:00:00.000Z' }], { senderSchemaVersions: { fableLoom: 16 } });
    expect(await getLoom(loom.id)).toMatchObject({
      renderSettings: { imageMode: null, imageModel: 'older-model', videoMode: null },
      updatedAt: '2099-01-02T00:00:00.000Z',
    });
  });

  it('preserves v7 shot and character references from older peers while accepting current explicit clears', async () => {
    let loom = await makeLoom({ name: 'A timed episode' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, {
      title: 'Arrival', shot: { dramaticSceneId: 'arrival', dramaticSceneTitle: 'Arrival', durationSeconds: 8, framing: 'Wide' },
      visualCanon: { mode: 'draft', characterAppearances: [{ characterId: 'courier', referenceImage: 'courier.png' }] },
    });
    const remote = structuredClone(loom);
    remote.updatedAt = '2099-01-01T00:00:00.000Z';
    remote.name = 'Renamed on older peer';
    delete remote.episodes[0].nodes[0].shot;
    delete remote.episodes[0].nodes[0].visualCanon.characterAppearances[0].referenceImage;
    remote.episodes[0].nodes[0].visualCanon.characterAppearances[0].expression = 'smiling';
    await mergeLoomsFromSync([remote], { senderSchemaVersions: { fableLoom: 6 } });
    const saved = await getLoom(loom.id);
    expect(saved.name).toBe(remote.name);
    expect(saved.episodes[0].nodes[0].shot).toEqual(loom.episodes[0].nodes[0].shot);
    expect(saved.episodes[0].nodes[0].visualCanon.characterAppearances[0]).toMatchObject({ referenceImage: 'courier.png', expression: 'smiling' });
    remote.updatedAt = '2099-01-02T00:00:00.000Z';
    await mergeLoomsFromSync([remote], { senderSchemaVersions: { fableLoom: 7 } });
    const cleared = (await getLoom(loom.id)).episodes[0].nodes[0];
    expect(cleared.shot).toBeUndefined();
    expect(cleared.visualCanon.characterAppearances[0].referenceImage).toBeUndefined();
  });

  it('preserves playable challenge mappings when a v4 peer wins an unrelated edit', async () => {
    let loom = await makeLoom({ name: 'Local challenge plan' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, {
      title: 'The keypad', plotPointId: 'plot-lock', challengePhase: 'setup',
    });
    const nodeId = loom.episodes[0].nodes[0].id;
    loom = await updateLoom(loom.id, {
      seriesPlan: {
        storyArc: 'The courier crosses the first blockade.',
        plotPoints: [{
          id: 'plot-lock', kind: 'challenge', title: 'Open the sealed door',
          description: 'Recall the planted code.', episodeId,
        }],
        sideQuests: [],
      },
    });
    loom = await updateEpisode(loom.id, episodeId, {
      storyOutline: {
        startKey: nodeId,
        scenes: [{
          key: nodeId, title: 'The keypad', summary: 'The planted code becomes actionable.',
          plotPointId: 'plot-lock', challengePhase: 'setup', isEnding: true, transitions: [],
        }],
        validation: { status: 'draft', issues: [] },
      },
    });
    const remoteV4 = {
      ...loom,
      name: 'Renamed by v4 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      seriesPlan: {
        ...loom.seriesPlan,
        plotPoints: loom.seriesPlan.plotPoints.map(({ kind: _kind, ...item }) => item),
      },
      episodes: loom.episodes.map((episode) => ({
        ...episode,
        storyOutline: {
          ...episode.storyOutline,
          scenes: episode.storyOutline.scenes.map(({
            plotPointId: _plotPointId, challengePhase: _challengePhase, ...scene
          }) => scene),
        },
        nodes: episode.nodes.map(({
          plotPointId: _plotPointId, challengePhase: _challengePhase, ...node
        }) => node),
      })),
    };

    await mergeLoomsFromSync([remoteV4], { senderSchemaVersions: { fableLoom: 4 } });
    const merged = await getLoom(loom.id);
    expect(merged.seriesPlan.plotPoints[0].kind).toBe('challenge');
    expect(merged.episodes[0].nodes[0]).toMatchObject({
      plotPointId: 'plot-lock', challengePhase: 'setup',
    });
    expect(merged.episodes[0].storyOutline.scenes[0]).toMatchObject({
      plotPointId: 'plot-lock', challengePhase: 'setup',
    });
  });

  // Beat outlines and the series delivery plan both arrived with fableLoom
  // wire schema v4, so a v3 sender omitting them means "cannot represent" while
  // a v4 sender omitting them means the author cleared them.
  const seedDeliveryAndOutlineLoom = async () => {
    let loom = await makeLoom({ name: 'Local delivery plan' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, { title: 'The keypad' });
    const nodeId = loom.episodes[0].nodes[0].id;
    loom = await updateLoom(loom.id, {
      seriesPlan: {
        storyArc: 'The courier crosses the first blockade.',
        plotPoints: [],
        sideQuests: [],
        deliveryOptions: { overnightVoicemails: true, nextSeasonTeaser: true },
        interEpisodeVoicemails: [{
          id: 'voicemail-1',
          fromEpisodeId: episodeId,
          toEpisodeId: null,
          title: 'Between blockades',
          transcript: 'Call the courier when the lights go out.',
        }],
        nextSeasonTeaser: { title: 'Season two', transcript: 'The blockade moves north.' },
      },
    });
    loom = await updateEpisode(loom.id, episodeId, {
      storyOutline: {
        startKey: nodeId,
        scenes: [{
          key: nodeId, title: 'The keypad', summary: 'The planted code becomes actionable.',
          isEnding: true, transitions: [],
        }],
        validation: { status: 'draft', issues: [] },
      },
    });
    return loom;
  };

  const stripDeliveryAndOutline = (loom, name) => ({
    ...loom,
    name,
    updatedAt: '2099-01-01T00:00:00.000Z',
    seriesPlan: { storyArc: loom.seriesPlan.storyArc, plotPoints: [], sideQuests: [] },
    episodes: loom.episodes.map(({ storyOutline: _outline, ...episode }) => episode),
  });

  it('preserves the delivery plan and beat outline when a v3 peer wins an unrelated LWW edit', async () => {
    const loom = await seedDeliveryAndOutlineLoom();
    const remoteV3 = stripDeliveryAndOutline(loom, 'Renamed by v3 peer');

    await mergeLoomsFromSync([remoteV3], { senderSchemaVersions: { fableLoom: 3 } });

    const merged = await getLoom(loom.id);
    expect(merged.name).toBe('Renamed by v3 peer');
    expect(merged.seriesPlan).toMatchObject({
      deliveryOptions: { overnightVoicemails: true, nextSeasonTeaser: true },
      interEpisodeVoicemails: [{
        id: 'voicemail-1', transcript: 'Call the courier when the lights go out.',
      }],
      nextSeasonTeaser: { title: 'Season two', transcript: 'The blockade moves north.' },
    });
    expect(merged.episodes[0].storyOutline).toEqual(loom.episodes[0].storyOutline);
  });

  it('lets a v4 peer clear the delivery plan and beat outline it fully understands', async () => {
    const loom = await seedDeliveryAndOutlineLoom();
    const remoteV4 = stripDeliveryAndOutline(loom, 'Renamed by v4 peer');

    await mergeLoomsFromSync([remoteV4], { senderSchemaVersions: { fableLoom: 4 } });

    const merged = await getLoom(loom.id);
    expect(merged.name).toBe('Renamed by v4 peer');
    expect(merged.seriesPlan.deliveryOptions).toBeUndefined();
    expect(merged.seriesPlan.interEpisodeVoicemails).toBeUndefined();
    expect(merged.seriesPlan.nextSeasonTeaser).toBeUndefined();
    expect(merged.episodes[0].storyOutline).toBeUndefined();
  });

  it('journals divergent story edits and can restore the authored snapshot', async () => {
    const local = await makeLoom({ name: 'Local story', premise: 'Local premise' });
    const base = { ...local, name: 'Shared story', premise: 'Shared premise' };
    await conflictJournal.setSyncBaseHash(
      'fableLoom',
      local.id,
      conflictJournal.contentHashForRecord('fableLoom', base),
    );

    const remote = {
      ...local,
      name: 'Remote story',
      premise: 'Remote premise',
      updatedAt: '2099-01-01T00:00:00.000Z',
    };
    await mergeLoomsFromSync([remote], {
      source: { via: 'peer-push', peerId: 'peer-example' },
    });

    const entries = await conflictJournal.conflictJournalStore().loadAll();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      recordKind: 'fableLoom',
      recordId: local.id,
      source: { via: 'peer-push', peerId: 'peer-example' },
      localSnapshot: { name: 'Local story', premise: 'Local premise' },
      remoteSnapshot: { name: 'Remote story', premise: 'Remote premise' },
    });

    await restoreLoom(local.id, entries[0].localSnapshot);
    expect(await getLoom(local.id)).toMatchObject({
      name: 'Local story',
      premise: 'Local premise',
    });
  });

  it('hard-prunes only tombstones older than the safe federation cutoff', async () => {
    const loom = await makeLoom();
    await mergeLoomsFromSync([{
      ...loom,
      deleted: true,
      deletedAt: '2099-01-01T00:00:00.000Z',
      updatedAt: '2099-01-01T00:00:00.000Z',
    }]);
    expect(await conflictJournal.getSyncBaseHash('fableLoom', loom.id)).not.toBeNull();
    expect(await pruneTombstonedLooms(Date.parse('2999-01-01T00:00:00.000Z')))
      .toEqual({ pruned: 1 });
    expect(await getLoom(loom.id, { includeDeleted: true })).toBeNull();
    expect(await conflictJournal.getSyncBaseHash('fableLoom', loom.id)).toBeNull();
  });

  it('rejects creating a loom without a name', async () => {
    await expect(createLoom({ name: '   ' })).rejects.toMatchObject({ code: 'VALIDATION_ERROR' });
  });

  it('rejects refs to a missing universe or series at the service layer', async () => {
    getUniverseMock.mockResolvedValue(null);
    await expect(createLoom({ name: 'X', universeId: 'uni-gone' }))
      .rejects.toMatchObject({ code: 'INVALID_UNIVERSE' });

    const loom = await makeLoom();
    getSeriesMock.mockResolvedValue(null);
    await expect(updateLoom(loom.id, { seriesId: 'ser-gone' }))
      .rejects.toMatchObject({ code: 'INVALID_SERIES' });
    // Clearing a ref is always allowed — no lookup fires for null.
    const cleared = await updateLoom(loom.id, { seriesId: null });
    expect(cleared.seriesId).toBeNull();
  });
});

describe('format, render, and play settings round-trip', () => {
  it('keeps them across an unrelated patch, and accepts them at create', async () => {
    const loom = await makeLoom({
      format: 'teleplay',
      playSettings: { providerId: 'claude', model: 'opus', effort: null },
      renderSettings: { formatId: 'portrait-9-16' },
    });
    expect(loom.format).toBe('teleplay');
    expect(loom.playSettings).toEqual({ providerId: 'claude', model: 'opus', effort: null });
    expect(loom.renderSettings).toEqual({
      formatId: 'portrait-9-16', aspectRatio: '9:16', width: 576, height: 1024,
    });

    // A rename must not silently reset the pin or the format — the exact drift
    // a PATCH_FIELDS / schema mismatch would produce.
    const renamed = await updateLoom(loom.id, { name: 'Renamed' });
    expect(renamed.format).toBe('teleplay');
    expect(renamed.playSettings).toEqual({ providerId: 'claude', model: 'opus', effort: null });
    expect(renamed.renderSettings).toEqual(loom.renderSettings);

    const cleared = await updateLoom(loom.id, { playSettings: null });
    expect(cleared.playSettings).toBeNull();
    expect(cleared.format).toBe('teleplay');
    expect(cleared.renderSettings).toEqual(loom.renderSettings);
  });

  it('backfills an explicit 16:9 default for existing records', async () => {
    const loom = await makeLoom();
    expect(loom.renderSettings).toEqual({
      formatId: 'landscape-16-9', aspectRatio: '16:9', width: 1024, height: 576,
    });
  });

  it('round-trips render preferences and keeps them through a format-only patch', async () => {
    const loom = await makeLoom({
      renderSettings: {
        formatId: 'portrait-9-16',
        imageMode: 'local',
        imageModel: 'image-model',
        videoMode: 'grok',
        effort: 'high',
      },
    });
    expect(loom.renderSettings).toEqual({
      formatId: 'portrait-9-16',
      aspectRatio: '9:16',
      width: 576,
      height: 1024,
      imageMode: 'local',
      imageModel: 'image-model',
      videoMode: 'grok',
      videoModel: null,
      effort: 'high',
    });

    const updated = await updateLoom(loom.id, { renderSettings: { formatId: 'square-1-1' } });
    expect(updated.renderSettings).toEqual({
      formatId: 'square-1-1',
      aspectRatio: '1:1',
      width: 1024,
      height: 1024,
      imageMode: 'local',
      imageModel: 'image-model',
      videoMode: 'grok',
      videoModel: null,
      effort: 'high',
    });
  });

  it('reopens only the production approvals affected by a later change', async () => {
    let loom = await makeLoom({ premise: 'A courier must cross the city.' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    loom = await addNode(loom.id, loom.episodes[0].id, { title: 'Opening' });
    loom = await updateLoom(loom.id, {
      productionStatus: {
        editorialApprovedAt: '2026-08-30T12:00:00.000Z',
        editorialApprovalSource: 'manual',
        deliveryApprovedAt: '2026-08-30T13:00:00.000Z',
      },
    });

    await attachNodeImage(loom.id, loom.episodes[0].id, loom.episodes[0].nodes[0].id, {
      filename: 'new-storyboard.png', jobId: 'job-storyboard',
    });
    let updated = await getLoom(loom.id);
    expect(updated.productionStatus).toMatchObject({
      editorialApprovedAt: '2026-08-30T12:00:00.000Z',
      editorialApprovalSource: 'manual',
      deliveryApprovedAt: null,
    });

    updated = await updateLoom(loom.id, { premise: 'A courier must cross a flooded city.' });
    expect(updated.productionStatus).toEqual({
      editorialApprovedAt: null,
      editorialApprovalSource: null,
      deliveryApprovedAt: null,
    });
  });
});

describe('audience participation round-trip', () => {
  it('requires a communication medium in helper mode and persists connection state', async () => {
    await expect(makeLoom({ participationMode: 'helper' }))
      .rejects.toMatchObject({ code: 'AUDIENCE_MEDIUM_REQUIRED' });

    let loom = await makeLoom({
      participationMode: 'helper',
      audienceCommunicationMedium: 'A hand-cranked radio carried by the protagonist.',
    });
    expect(loom).toMatchObject({
      participationMode: 'helper',
      audienceCommunicationMedium: 'A hand-cranked radio carried by the protagonist.',
    });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    loom = await addNode(loom.id, loom.episodes[0].id);
    expect(loom.episodes[0].nodes[0]).toMatchObject({
      audienceConnection: 'disconnected',
      playbackMode: 'cut',
    });
    loom = await addNode(loom.id, loom.episodes[0].id, { audienceConnection: 'connected' });
    expect(loom.episodes[0].nodes[1].audienceConnection).toBe('connected');

    await expect(updateLoom(loom.id, { audienceCommunicationMedium: '' }))
      .rejects.toMatchObject({ code: 'AUDIENCE_MEDIUM_REQUIRED' });
  });
});

describe('live answers in a protagonist story', () => {
  const answers = (node) => [
    evaluateFableLoomLiveInput({ node, phase: 'hold' }).allowed, liveInputAllowed(node, 'hold').allowed,
  ];

  it('are accepted on a decision scene added by hand, and on a cut or ending that becomes one', async () => {
    const { id, episodes: [{ id: episodeId }] } = await addEpisode((await makeLoom()).id, {});
    const add = async (fields) => (await addNode(id, episodeId, fields)).episodes[0].nodes.at(-1);
    const patch = async (nodeId, fields) => (await updateNode(id, episodeId, nodeId, fields)).episodes[0].nodes.find((node) => node.id === nodeId);

    expect(answers(await add({}))).toEqual([true, true]);
    expect((await add({ audienceConnection: 'disconnected' })).audienceConnection).toBe('disconnected');
    for (const passive of [{ playbackMode: 'cut' }, { isEnding: true }]) {
      const scene = await add(passive);
      expect(scene.audienceConnection).toBe('disconnected');
      expect(answers(await patch(scene.id, { playbackMode: 'decision', isEnding: false }))).toEqual([true, true]);
      // The author's own choice stays on later edits.
      await patch(scene.id, { audienceConnection: 'disconnected' });
      expect(answers(await patch(scene.id, { title: 'Gate', playbackMode: 'decision' }))).toEqual([false, false]);
    }
  });

  it('are accepted in a story that an older release saved at any date, and a later "off" stays', () => {
    const saved = (updatedAt, participationMode = 'protagonist', mark = {}) => {
      const nodes = [
        { id: 'gate', playbackMode: 'decision', transitions: [{ id: 't1', targetNodeId: 'hall' }, { id: 't2', targetNodeId: 'end' }] },
        { id: 'hall', playbackMode: 'cut', transitions: [{ id: 't3', targetNodeId: 'end' }] },
        { id: 'end', isEnding: true },
      ];
      return sanitizeLoom({
        id: 'loom-1', name: 'X', participationMode, audienceCommunicationMedium: 'A radio.', ...mark,
        episodes: [{
          id: 'e1', createdAt: updatedAt, updatedAt, startNodeId: 'gate', nodes,
          storyOutline: { startKey: 'gate', scenes: nodes.map(({ id, playbackMode, isEnding }) => ({ key: id, playbackMode, isEnding })) },
        }],
      });
    };
    const refused = (loom) => loom.episodes[0].nodes.map((node) => answersRefusedBecause(loom, node));
    const connections = ({ episodes: [{ nodes, storyOutline }] }) => [nodes, storyOutline.scenes]
      .map((scenes) => scenes.map((scene) => scene.audienceConnection));
    const off = ['disconnected', 'disconnected', 'disconnected'];

    for (const date of ['2026-08-01T00:00:00.000Z', '2027-02-01T00:00:00.000Z']) {
      const old = saved(date);
      expect(refused(old)[0]).toBeNull();
      expect(connections(old)).toEqual([['connected', ...off.slice(1)], ['connected', ...off.slice(1)]]);
      expect(old.episodes[0].updatedAt).toBe(date);

      const turnedOff = sanitizeLoom(sanitizeLoom(saved(date, 'protagonist', { answersSettled: true })));
      expect(refused(turnedOff)[0]).toBe('AUDIENCE_DISCONNECTED');
      expect(connections(turnedOff)).toEqual([off, off]);
    }

    const helper = saved('2026-08-01T00:00:00.000Z', 'helper');
    expect(connections(helper)).toEqual([off, off]);
    const { answersSettled, ...unmarked } = helper;
    expect(answersSettled).toBe(true);
    const hash = (loom) => conflictJournal.contentHashForRecord('fableLoom', loom);
    expect(hash(helper)).toBe(hash(unmarked));
  });
});

describe('series plan round-trip', () => {
  it('persists ordered plot points and side quests without changing them on unrelated patches', async () => {
    let loom = await makeLoom();
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    const seriesPlan = {
      storyArc: 'The courier learns to lead.',
      plotPoints: [{ id: 'plot-1', kind: 'beat', title: 'Refusal', description: 'She turns away.', episodeId }],
      sideQuests: [{ id: 'quest-1', title: 'The map', description: 'A hidden route.', status: 'planned', startEpisodeId: episodeId, endEpisodeId: null }],
    };
    const planned = await updateLoom(loom.id, { seriesPlan });
    expect(planned.seriesPlan).toEqual(seriesPlan);
    const renamed = await updateLoom(loom.id, { name: 'Renamed' });
    expect(renamed.seriesPlan).toEqual(seriesPlan);
  });
});

describe('listLoomSummaries', () => {
  it('projects counts without the episode graphs', async () => {
    const loom = await makeLoom({ logline: 'A crown that remembers.' });
    const withEp = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = withEp.episodes[0].id;
    await addNode(loom.id, episodeId, { title: 'A' });
    await addNode(loom.id, episodeId, { title: 'B', isEnding: true });

    const [summary] = await listLoomSummaries();
    expect(summary).toMatchObject({
      id: loom.id,
      name: 'The Hollow Crown',
      logline: 'A crown that remembers.',
      episodeCount: 1,
      sceneCount: 2,
      endingCount: 1,
    });
    expect(summary.episodes).toBeUndefined();
  });

  it('scopes the list to one series when seriesId is passed', async () => {
    const linked = await makeLoom({ name: 'Linked', seriesId: 'ser-1' });
    await makeLoom({ name: 'Other series', seriesId: 'ser-2' });
    await makeLoom({ name: 'Standalone' });

    const scoped = await listLoomSummaries({ seriesId: 'ser-1' });
    expect(scoped.map((l) => l.id)).toEqual([linked.id]);
    expect(await listLoomSummaries()).toHaveLength(3);
  });

  it('returns nothing (never throws) for a series id nothing links to', async () => {
    await makeLoom({ name: 'Standalone' });
    expect(await listLoomSummaries({ seriesId: 'ser-deleted' })).toEqual([]);
  });
});

describe('episodes', () => {
  it('adds episodes with sequential numbers and deletes them', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, { title: 'Pilot' });
    updated = await addEpisode(loom.id, { title: 'Second' });
    expect(updated.episodes.map((e) => [e.number, e.title])).toEqual([[1, 'Pilot'], [2, 'Second']]);

    const [first] = updated.episodes;
    updated = await updateEpisode(loom.id, first.id, { synopsis: 'It begins.' });
    expect(updated.episodes[0].synopsis).toBe('It begins.');

    updated = await deleteEpisode(loom.id, first.id);
    expect(updated.episodes.map((e) => e.title)).toEqual(['Second']);
    await expect(deleteEpisode(loom.id, 'ep-missing')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('nodes and transitions', () => {
  const setup = async () => {
    const loom = await makeLoom();
    const withEp = await addEpisode(loom.id, { title: 'Pilot' });
    return { loomId: loom.id, episodeId: withEp.episodes[0].id };
  };

  it('first node becomes the start node; fromNodeId wires a branch', async () => {
    const { loomId, episodeId } = await setup();
    let updated = await addNode(loomId, episodeId, { title: 'Opening', prose: 'You wake.' });
    const ep = () => updated.episodes[0];
    const start = ep().nodes[0];
    expect(ep().startNodeId).toBe(start.id);

    updated = await addNode(loomId, episodeId, {
      title: 'The Door', fromNodeId: start.id, fromIntent: 'open the door',
    });
    const startNow = updated.episodes[0].nodes.find((n) => n.id === start.id);
    const door = updated.episodes[0].nodes.find((n) => n.title === 'The Door');
    expect(startNow.transitions).toHaveLength(1);
    expect(startNow.transitions[0]).toMatchObject({ targetNodeId: door.id, intent: 'open the door' });
  });

  it('patches node fields and replaces transitions', async () => {
    const { loomId, episodeId } = await setup();
    let updated = await addNode(loomId, episodeId, { title: 'A' });
    updated = await addNode(loomId, episodeId, { title: 'B' });
    const [a, b] = updated.episodes[0].nodes;

    updated = await updateNode(loomId, episodeId, a.id, {
      prose: 'New prose',
      isEnding: false,
      transitions: [{ targetNodeId: b.id, intent: 'press on', triggers: ['keep going'] }],
    });
    const aNow = updated.episodes[0].nodes.find((n) => n.id === a.id);
    expect(aNow.prose).toBe('New prose');
    expect(aNow.transitions[0]).toMatchObject({ targetNodeId: b.id, intent: 'press on', triggers: ['keep going'] });
    expect(aNow.transitions[0].id).toMatch(/^tr-/);
  });

  it('deleting a node strips inbound transitions and repoints the start', async () => {
    const { loomId, episodeId } = await setup();
    let updated = await addNode(loomId, episodeId, { title: 'A' });
    const a = updated.episodes[0].nodes[0];
    updated = await addNode(loomId, episodeId, { title: 'B', fromNodeId: a.id, fromIntent: 'go' });
    const b = updated.episodes[0].nodes.find((n) => n.title === 'B');

    updated = await deleteNode(loomId, episodeId, b.id);
    const aNow = updated.episodes[0].nodes.find((n) => n.id === a.id);
    expect(aNow.transitions).toEqual([]);

    updated = await deleteNode(loomId, episodeId, a.id);
    expect(updated.episodes[0].startNodeId).toBeNull();
  });
});

describe('transition sub-resources', () => {
  const setup = async () => {
    const created = await makeLoom();
    const withEp = await addEpisode(created.id, { title: 'Pilot' });
    const episodeId = withEp.episodes[0].id;
    let updated = await addNode(created.id, episodeId, { title: 'A' });
    updated = await addNode(created.id, episodeId, { title: 'B' });
    updated = await addNode(created.id, episodeId, { title: 'C' });
    const [a, b, c] = updated.episodes[0].nodes;
    return { loomId: created.id, episodeId, a, b, c };
  };
  const rowsOf = (record, episodeId, nodeId) => record.episodes.find((e) => e.id === episodeId)
    .nodes.find((n) => n.id === nodeId).transitions;

  it('adds one path and hands back the minted row', async () => {
    const { loomId, episodeId, a, b } = await setup();
    const { loom, transition } = await addNodeTransition(loomId, episodeId, a.id, {
      targetNodeId: b.id, intent: 'press on', triggers: ['keep going', ''],
    });
    expect(transition.id).toMatch(/^tr-/);
    expect(transition).toMatchObject({ targetNodeId: b.id, intent: 'press on', triggers: ['keep going'] });
    expect(rowsOf(loom, episodeId, a.id)).toEqual([transition]);
  });

  it('adding a second path leaves the first one alone', async () => {
    const { loomId, episodeId, a, b, c } = await setup();
    const first = (await addNodeTransition(loomId, episodeId, a.id, { targetNodeId: b.id, intent: 'left' })).transition;
    const second = (await addNodeTransition(loomId, episodeId, a.id, { targetNodeId: c.id, intent: 'right' })).transition;
    const rows = rowsOf(await getLoom(loomId), episodeId, a.id);
    expect(rows.map((t) => t.id)).toEqual([first.id, second.id]);
    expect(rows[0].intent).toBe('left');
  });

  it('patches only the provided fields and keeps the id', async () => {
    const { loomId, episodeId, a, b, c } = await setup();
    const { transition } = await addNodeTransition(loomId, episodeId, a.id, {
      targetNodeId: b.id, intent: 'press on', triggers: ['keep going'], description: 'the long way',
    });
    const updated = await updateNodeTransition(loomId, episodeId, a.id, transition.id, {
      intent: '', targetNodeId: c.id,
    });
    expect(rowsOf(updated, episodeId, a.id)[0]).toMatchObject({
      id: transition.id,
      targetNodeId: c.id,
      intent: '',
      triggers: ['keep going'],
      description: 'the long way',
    });
  });

  it('deletes one path without touching its siblings', async () => {
    const { loomId, episodeId, a, b, c } = await setup();
    const doomed = (await addNodeTransition(loomId, episodeId, a.id, { targetNodeId: b.id, intent: 'left' })).transition;
    const kept = (await addNodeTransition(loomId, episodeId, a.id, { targetNodeId: c.id, intent: 'right' })).transition;
    const updated = await deleteNodeTransition(loomId, episodeId, a.id, doomed.id);
    expect(rowsOf(updated, episodeId, a.id).map((t) => t.id)).toEqual([kept.id]);
  });

  it('404s on an unknown transition and refuses to exceed the cap', async () => {
    const { loomId, episodeId, a, b } = await setup();
    await expect(updateNodeTransition(loomId, episodeId, a.id, 'tr-nope', { intent: 'x' }))
      .rejects.toMatchObject({ status: 404 });
    await expect(deleteNodeTransition(loomId, episodeId, a.id, 'tr-nope'))
      .rejects.toMatchObject({ status: 404 });

    for (let i = 0; i < LOOM_LIMITS.TRANSITIONS_MAX; i += 1) {
      await addNodeTransition(loomId, episodeId, a.id, { targetNodeId: b.id, intent: `path ${i}` });
    }
    await expect(addNodeTransition(loomId, episodeId, a.id, { targetNodeId: b.id, intent: 'one too many' }))
      .rejects.toMatchObject({ status: 400, code: 'LIMIT_REACHED' });
  });
});

describe('attachNodeImage', () => {
  it('files a completed render onto its node', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, { title: 'A' });
    const node = updated.episodes[0].nodes[0];

    const attached = await attachNodeImage(loom.id, episodeId, node.id, { filename: 'job-1.png', jobId: 'job-1' });
    expect(attached).toMatchObject({ id: node.id, image: 'job-1.png', imageJobId: 'job-1' });
    expect((await getLoom(loom.id)).episodes[0].nodes[0].image).toBe('job-1.png');
  });

  it('stores render provenance and clears storyboard approval when a new image lands', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, {
      title: 'A', visualCanon: { mode: 'locked', storyboardImageApproved: true },
    });
    const node = updated.episodes[0].nodes[0];
    const visualConditioning = {
      version: 1, compilerVersion: '1.0.0', status: 'locked',
      assetId: 'asset-node-still',
      capability: { kind: 'image', backend: 'local', referenceRoles: ['character-neutral'], injected: 'x'.repeat(1000) },
      bindings: { inferred: false, characterAppearances: [{ characterId: 'char-a' }], injected: 'x'.repeat(1000) },
      assets: [{ role: 'character-neutral', bindingId: 'char-a', filename: 'identity.png', path: '/private/identity.png' }],
      adapters: [], omitted: [], warnings: [],
    };
    const attached = await attachNodeImage(loom.id, episodeId, node.id, {
      filename: 'job-2.png', jobId: 'job-2', visualConditioning,
    });
    expect(attached.visualCanon.storyboardImageApproved).toBe(false);
    expect(attached.visualConditioning).toMatchObject({ version: 1, status: 'locked' });
    expect(attached.playbackAssets.visualConditioningByAsset['asset-node-still'])
      .toMatchObject({ version: 1, status: 'locked' });
    expect(JSON.stringify(attached.visualConditioning)).not.toContain('/private/');
    expect(attached.visualConditioning.capability.injected).toBeUndefined();
    expect(attached.visualConditioning.bindings.injected).toBeUndefined();
  });

  it('drops stale image provenance while retaining video provenance on replacement', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, {
      title: 'A',
      playbackAssets: {
        visualConditioningByAsset: {
          'old-still': {
            version: 1, compilerVersion: 'visual-v1', status: 'locked', assetId: 'old-still',
            capability: { kind: 'image', backend: 'local' },
          },
          'entry-video': {
            version: 1, compilerVersion: 'visual-v1', status: 'locked', assetId: 'entry-video',
            capability: { kind: 'video', backend: 'local' },
          },
        },
      },
    });

    const attached = await attachNodeImage(loom.id, episodeId, updated.episodes[0].nodes[0].id, {
      filename: 'replacement.png',
      jobId: 'job-replacement',
      visualConditioning: {
        version: 1, compilerVersion: 'visual-v1', status: 'locked', assetId: 'new-still',
        capability: { kind: 'image', backend: 'local' },
      },
    });

    expect(attached.playbackAssets.visualConditioningByAsset).not.toHaveProperty('old-still');
    expect(attached.playbackAssets.visualConditioningByAsset).toHaveProperty('entry-video');
    expect(attached.playbackAssets.visualConditioningByAsset).toHaveProperty('new-still');
  });

  it('returns null (no throw) when the target is gone or the filename is unsafe', async () => {
    const loom = await makeLoom();
    const updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    expect(await attachNodeImage(loom.id, episodeId, 'node-gone', { filename: 'x.png' })).toBeNull();
    expect(await attachNodeImage(loom.id, episodeId, 'node-gone', { filename: '../x.png' })).toBeNull();
    expect(await attachNodeImage('loom-missing', episodeId, 'node-gone', { filename: 'x.png' })).toBeNull();
  });

  it('reports a failed save instead of a missing scene', async () => {
    const loom = await makeLoom();
    const episodeId = (await addEpisode(loom.id, {})).episodes[0].id;
    const nodeId = (await addNode(loom.id, episodeId, { title: 'A' })).episodes[0].nodes[0].id;
    saveFailure.next = new Error('disk full');
    await expect(attachNodeImage(loom.id, episodeId, nodeId, { filename: 'x.png' })).rejects.toThrow('disk full');
    expect((await getLoom(loom.id)).episodes[0].nodes[0].image).toBeNull();
  });
});

describe('attachNodeVideo', () => {
  it('files a completed video history id onto its node', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, { title: 'A' });
    const node = updated.episodes[0].nodes[0];

    const attached = await attachNodeVideo(loom.id, episodeId, node.id, { videoHistoryId: 'video-1' });
    expect(attached).toMatchObject({ id: node.id, videoHistoryId: 'video-1' });
    expect((await getLoom(loom.id)).episodes[0].nodes[0].videoHistoryId).toBe('video-1');
  });

  it('returns null when the target or history id is unsafe', async () => {
    const loom = await makeLoom();
    const updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    expect(await attachNodeVideo(loom.id, episodeId, 'node-gone', { videoHistoryId: '../video' })).toBeNull();
    expect(await attachNodeVideo(loom.id, episodeId, 'node-gone', { videoHistoryId: 'video-1' })).toBeNull();
  });
});

describe('the main clip of a scene', () => {
  const manifest = (modelId) => ({
    version: 1, compilerVersion: 'visual-v1', status: 'draft',
    capability: { kind: 'video', backend: 'local', modelId, modelRevision: null },
    bindings: { inferred: false, characterAppearances: [] }, assets: [], adapters: [], omitted: [], warnings: [],
  });

  async function setup() {
    const loom = await makeLoom();
    const episodeId = (await addEpisode(loom.id, {})).episodes[0].id;
    const nodeId = (await addNode(loom.id, episodeId, { title: 'Gate', prose: 'The gate opens.' })).episodes[0].nodes[0].id;
    const read = async () => (await getLoom(loom.id)).episodes[0];
    const target = [loom.id, episodeId, nodeId];
    const batch = (role, videoHistoryId, extra = {}) => attachNodePlaybackAsset(...target, {
      role, videoHistoryId, visualConditioning: manifest(videoHistoryId), ...extra,
    });
    // The clip that Play, an export and the next plan each use for this scene.
    const inUse = async () => {
      const episode = await read();
      const [node] = episode.nodes;
      return {
        play: resolvePlaybackPhaseAsset({ node, phase: 'entry' }).videoHistoryId,
        export: fableLoomExportAssetRequests(node).find(({ role }) => role === 'entry').sourceId,
        plan: buildEpisodeProductionPlan({ episode }).plannedAssets.find(({ role }) => role === 'entry').existingAssetId,
      };
    };
    return { target, read, batch, inUse };
  }

  it.each([
    ['a scene render', (target) => attachNodeVideo(...target, { videoHistoryId: 'new', visualConditioning: manifest('new') })],
    ['an attached gallery video', (target) => updateNode(...target, { videoHistoryId: 'new' })],
    ['a later batch', (target) => attachNodePlaybackAsset(...target, { role: 'entry', videoHistoryId: 'new', visualConditioning: manifest('new') })],
  ])('is replaced after a batch by %s', async (_label, replace) => {
    const { target, read, batch, inUse } = await setup();
    await batch('entry', 'old', { audioOccupancy: { durationMs: 5000 } });
    await batch('hold', 'loop');
    await replace(target);

    expect(await inUse()).toEqual({ play: 'new', export: 'new', plan: 'new' });
    const [node] = (await read()).nodes;
    // Peers on older versions read either field.
    expect(node).toMatchObject({ videoHistoryId: 'new', playbackAssets: { entryVideoHistoryId: 'new', holdLoopVideoHistoryIds: ['loop'] } });
    expect(Object.keys(node.playbackAssets.visualConditioningByAsset)).not.toContain('old');
    expect(node.playbackAssets.visualConditioningByAsset.loop).toBeTruthy();
    expect(node.playbackAssets.audioOccupancy).toEqual({});
  });

  it.each([
    ['two different clips', { videoHistoryId: 'newer', playbackAssets: { entryVideoHistoryId: 'batch' } }, 'newer', 'newer'],
    ['a hold loop next to an entry clip', {
      videoHistoryId: 'loop', playbackAssets: { entryVideoHistoryId: 'batch', holdLoopVideoHistoryIds: ['loop'] },
    }, 'batch', 'batch'],
    ['only a scene-button clip', { videoHistoryId: 'own', playbackAssets: { exitByTransition: { go: 'exit' } } }, 'own', null],
  ])('is the same in both fields after any save of an old record that names %s', async (_label, fields, main, entry) => {
    const { target, read } = await setup();
    await mutateLoom(target[0], (loom) => {
      Object.assign(loom.episodes[0].nodes[0], fields, { visualConditioning: manifest('kept') });
      return loom;
    });
    await updateNode(...target, { title: 'Renamed' });
    expect((await read()).nodes[0]).toMatchObject({
      title: 'Renamed', videoHistoryId: main, playbackAssets: { entryVideoHistoryId: entry },
      visualConditioning: { capability: { modelId: 'kept' } },
    });
  });

  it('is cleared everywhere, and the hold loop stays', async () => {
    const { target, read, batch, inUse } = await setup();
    await batch('entry', 'old');
    await batch('hold', 'loop');
    await updateNode(...target, { videoHistoryId: null });
    expect(await inUse()).toEqual({ play: 'loop', export: null, plan: null });
    expect((await read()).nodes[0].playbackAssets.holdLoopVideoHistoryIds).toEqual(['loop']);
  });

  it('is still to be rendered when the hold loop finishes first', async () => {
    const { read, batch } = await setup();
    await batch('hold', 'loop');
    const episode = await read();
    expect(episode.nodes[0].videoHistoryId).toBeNull();
    const plan = buildEpisodeProductionPlan({ episode }).plannedAssets;
    expect(plan.find(({ role }) => role === 'entry')).toMatchObject({ existingAssetId: null, status: 'ready' });
    expect(plan.find(({ role }) => role === 'hold')).toMatchObject({ existingAssetId: 'loop', status: 'already_rendered' });
  });
});

describe('attachNodePlaybackAsset and node playback fields', () => {
  it('attaches entry, hold loops, exit transitions, and audio occupancy', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, {
      title: 'Courtyard',
      interactionWindow: {
        enabled: true,
        protagonistCharacterId: 'char-1',
        protagonistPresence: 'offscreen',
        ambientDuckDb: -10,
      },
    });
    const node = updated.episodes[0].nodes[0];

    // Attach entry
    let attached = await attachNodePlaybackAsset(loom.id, episodeId, node.id, {
      role: 'entry',
      videoHistoryId: 'video-entry-1',
      visualConditioning: {
        version: 1,
        compilerVersion: 'visual-v1',
        status: 'locked',
        capability: { kind: 'video', backend: 'local', modelId: 'video-model', modelRevision: 'revision-1' },
        bindings: { inferred: false, characterAppearances: [] },
        assets: [],
        adapters: [],
        omitted: [],
        warnings: [],
      },
    });
    expect(attached.playbackAssets.entryVideoHistoryId).toBe('video-entry-1');
    expect(attached.videoHistoryId).toBe('video-entry-1'); // back-compat
    expect(attached.playbackAssets.visualConditioningByAsset['video-entry-1'])
      .toMatchObject({ capability: { modelRevision: 'revision-1' } });

    // Attach hold loop with occupancy manifest
    attached = await attachNodePlaybackAsset(loom.id, episodeId, node.id, {
      role: 'hold',
      videoHistoryId: 'video-hold-1',
      visualConditioning: {
        version: 1,
        compilerVersion: 'visual-v1',
        status: 'locked',
        capability: { kind: 'video', backend: 'local', modelId: 'video-model', modelRevision: 'revision-2' },
        bindings: { inferred: false, characterAppearances: [] },
        assets: [],
        adapters: [],
        omitted: [],
        warnings: [],
      },
      audioOccupancy: {
        durationMs: 5000,
        music: [{ startMs: 0, endMs: 5000 }],
      },
    });
    expect(attached.playbackAssets.holdLoopVideoHistoryIds).toEqual(['video-hold-1']);
    expect(attached.playbackAssets.audioOccupancy['video-hold-1'].safeForLiveVoice).toBe(true);

    // Attach exit transition
    attached = await attachNodePlaybackAsset(loom.id, episodeId, node.id, {
      role: 'exit',
      transitionId: 'tr-escape',
      videoHistoryId: 'video-exit-1',
    });
    expect(attached.playbackAssets.exitByTransition['tr-escape']).toBe('video-exit-1');

    const reloaded = await getLoom(loom.id);
    const reloadedNode = reloaded.episodes[0].nodes[0];
    expect(reloadedNode.interactionWindow).toMatchObject({
      enabled: true,
      protagonistCharacterId: 'char-1',
      protagonistPresence: 'offscreen',
      ambientDuckDb: -10,
    });
    expect(reloadedNode.playbackAssets).toMatchObject({
      entryVideoHistoryId: 'video-entry-1',
      holdLoopVideoHistoryIds: ['video-hold-1'],
      exitByTransition: { 'tr-escape': 'video-exit-1' },
      visualConditioningByAsset: {
        'video-entry-1': { capability: { modelRevision: 'revision-1' } },
        'video-hold-1': { capability: { modelRevision: 'revision-2' } },
      },
    });
  });

  it('updates interactionWindow and playbackAssets through updateNode', async () => {
    const loom = await makeLoom();
    let updated = await addEpisode(loom.id, {});
    const episodeId = updated.episodes[0].id;
    updated = await addNode(loom.id, episodeId, { title: 'Tavern' });
    const nodeId = updated.episodes[0].nodes[0].id;

    const patchedLoom = await updateNode(loom.id, episodeId, nodeId, {
      interactionWindow: {
        enabled: true,
        protagonistCharacterId: 'char-2',
        ambientDuckDb: -6,
      },
      playbackAssets: {
        entryVideoHistoryId: 'vid-e',
        holdLoopVideoHistoryIds: ['vid-h1', 'vid-h2'],
      },
    });

    const targetNode = patchedLoom.episodes[0].nodes.find((n) => n.id === nodeId);
    expect(targetNode.videoHistoryId).toBe('vid-e');
    expect(targetNode.interactionWindow.enabled).toBe(true);
    expect(targetNode.interactionWindow.ambientDuckDb).toBe(-6);
    expect(targetNode.playbackAssets.holdLoopVideoHistoryIds).toEqual(['vid-h1', 'vid-h2']);
  });
});

describe('per-character evolution lens on the series plan (#6440)', () => {
  const lens = (outcome, stages) => ({
    characterId: 'chr-mara',
    characterName: 'Mara',
    evolution: { outcome, stages },
  });

  const seedLoomWithLens = async () => {
    let loom = await makeLoom({ name: 'A lensed loom' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    return updateLoom(loom.id, {
      seriesPlan: {
        ...loom.seriesPlan,
        characterEvolutions: [lens('tragic-refusal', [
          { stageId: 'control-strategy-failing', testedBelief: 'winning is safety' },
          { stageId: 'final-proof', characterChoice: 'burns the ledger', evidence: { episodeId } },
        ])],
      },
    });
  };

  it('leaves a plan that never opted in byte-identical', async () => {
    const loom = await makeLoom({ name: 'A plain loom' });
    expect(Object.hasOwn(loom.seriesPlan, 'characterEvolutions')).toBe(false);
    expect(JSON.stringify(sanitizeLoom(loom).seriesPlan)).toBe(JSON.stringify(loom.seriesPlan));
  });

  it('round-trips an authored lens through save, load and re-sanitize', async () => {
    const saved = await seedLoomWithLens();
    const reloaded = await getLoom(saved.id);
    expect(reloaded.seriesPlan.characterEvolutions).toEqual(saved.seriesPlan.characterEvolutions);
    expect(JSON.stringify(sanitizeLoom(reloaded).seriesPlan))
      .toBe(JSON.stringify(reloaded.seriesPlan));
    // The evidence anchor resolves against the loom's live episodes; a lens
    // pointing at a deleted one must report stale rather than pass as proof.
    const refs = fableLoomEvolutionEvidenceRefs(reloaded);
    const proof = reloaded.seriesPlan.characterEvolutions[0].evolution.stages[1];
    expect(evolutionEvidenceStatus(proof.evidence, refs)).toBe('anchored');
    const afterDelete = await deleteEpisode(reloaded.id, reloaded.episodes[0].id);
    expect(afterDelete.seriesPlan.characterEvolutions[0].evolution.stages[1].evidence.episodeId)
      .toBe(proof.evidence.episodeId);
    expect(evolutionEvidenceStatus(
      afterDelete.seriesPlan.characterEvolutions[0].evolution.stages[1].evidence,
      fableLoomEvolutionEvidenceRefs(afterDelete),
    )).toBe('stale');
  });

  it('resolves an anchor at an expanded scene that has no outline beat', async () => {
    // A graph-first episode has node ids and no outline; before #6444 the ref
    // set was built from outline scene keys alone, so a live scene read as a
    // deleted one and the stage could never be verified.
    let loom = await makeLoom({ name: 'A graph-first loom' });
    loom = await addEpisode(loom.id, { title: 'Pilot' });
    const episodeId = loom.episodes[0].id;
    loom = await addNode(loom.id, episodeId, { title: 'The Split' });
    const { id: nodeId } = loom.episodes[0].nodes[0];
    expect(loom.episodes[0].storyOutline).toBeFalsy();

    const refs = fableLoomEvolutionEvidenceRefs(loom);
    expect(evolutionEvidenceStatus({ episodeId, sceneKey: nodeId }, refs)).toBe('anchored');
    expect(evolutionEvidenceStatus({ episodeId, sceneKey: 'node-deleted' }, refs)).toBe('stale');
  });

  it('preserves the lens when a v7 peer wins an unrelated LWW edit', async () => {
    const loom = await seedLoomWithLens();
    const { characterEvolutions: _dropped, ...planWithoutLens } = loom.seriesPlan;
    const remoteV7 = {
      ...loom,
      name: 'Renamed by v7 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      seriesPlan: planWithoutLens,
    };

    await mergeLoomsFromSync([remoteV7], { senderSchemaVersions: { fableLoom: 7 } });

    const merged = await getLoom(loom.id);
    expect(merged.name).toBe('Renamed by v7 peer');
    // A v7 sanitizer cannot represent the lens, so its omission is "cannot
    // represent", not "the author deleted it".
    expect(merged.seriesPlan.characterEvolutions).toEqual(loom.seriesPlan.characterEvolutions);
  });

  it('lets a v8 peer clear the lens it fully understands, and round-trips one it sends', async () => {
    const loom = await seedLoomWithLens();
    const { characterEvolutions: _dropped, ...planWithoutLens } = loom.seriesPlan;

    await mergeLoomsFromSync([{
      ...loom,
      name: 'Cleared by v8 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      seriesPlan: planWithoutLens,
    }], { senderSchemaVersions: { fableLoom: 8 } });
    expect((await getLoom(loom.id)).seriesPlan.characterEvolutions).toBeUndefined();

    await mergeLoomsFromSync([{
      ...loom,
      updatedAt: '2099-01-02T00:00:00.000Z',
      seriesPlan: {
        ...planWithoutLens,
        characterEvolutions: [lens('flat-testing', [{ stageId: 'cost-tested', characterChoice: 'holds' }])],
      },
    }], { senderSchemaVersions: { fableLoom: 8 } });
    const restored = await getLoom(loom.id);
    expect(restored.seriesPlan.characterEvolutions[0].evolution).toMatchObject({
      outcome: 'flat-testing',
      stages: [{ stageId: 'cost-tested', characterChoice: 'holds' }],
    });
  });
});

describe('author-owned series design on the series plan (#7204)', () => {
  const renewableDesign = {
    mode: 'renewable',
    episodeActivity: 'Mara decodes one dangerous signal with the audience.',
    conflictSource: 'Every sender needs a different sacrifice.',
    audiencePromise: 'A choice changes who learns the truth.',
    continuingTensions: 'The relay keeps revealing incompatible histories.',
    endingCondition: '',
  };

  const seedLoomWithDesign = async () => {
    const loom = await makeLoom({ name: 'The Signal Relay' });
    return updateLoom(loom.id, {
      seriesPlan: { ...loom.seriesPlan, seriesDesign: renewableDesign },
    });
  };

  it('keeps a legacy plan byte-identical and does not inherit from a linked Pipeline series', async () => {
    getSeriesMock.mockResolvedValueOnce({ id: 'series-1', arc: { seriesDesign: renewableDesign } });
    const loom = await makeLoom({ name: 'Linked but independent', seriesId: 'series-1' });

    expect(Object.hasOwn(loom.seriesPlan, 'seriesDesign')).toBe(false);
    expect(JSON.stringify(sanitizeLoom(loom).seriesPlan)).toBe(JSON.stringify(loom.seriesPlan));
  });

  it('round-trips the exact bounded brief and clears it through a wholesale plan patch', async () => {
    const saved = await seedLoomWithDesign();
    expect((await getLoom(saved.id)).seriesPlan.seriesDesign).toEqual(renewableDesign);

    const { seriesDesign: _cleared, ...planWithoutDesign } = saved.seriesPlan;
    const cleared = await updateLoom(saved.id, { seriesPlan: planWithoutDesign });
    expect(Object.hasOwn(cleared.seriesPlan, 'seriesDesign')).toBe(false);

    const explicitClear = await updateLoom(saved.id, {
      seriesPlan: { ...cleared.seriesPlan, seriesDesign: null },
    });
    expect(explicitClear.seriesPlan).toHaveProperty('seriesDesign', null);
  });

  it('preserves the brief from a v8 omission and lets a v9 sender clear it', async () => {
    const loom = await seedLoomWithDesign();
    const { seriesDesign: _dropped, ...planWithoutDesign } = loom.seriesPlan;

    await mergeLoomsFromSync([{
      ...loom,
      name: 'Renamed by v8 peer',
      updatedAt: '2099-01-01T00:00:00.000Z',
      seriesPlan: planWithoutDesign,
    }], { senderSchemaVersions: { fableLoom: 8 } });
    expect((await getLoom(loom.id)).seriesPlan.seriesDesign).toEqual(renewableDesign);

    await mergeLoomsFromSync([{
      ...loom,
      name: 'Cleared by v9 peer',
      updatedAt: '2099-01-02T00:00:00.000Z',
      seriesPlan: planWithoutDesign,
    }], { senderSchemaVersions: { fableLoom: 9 } });
    const cleared = await getLoom(loom.id);
    expect(cleared.name).toBe('Cleared by v9 peer');
    expect(Object.hasOwn(cleared.seriesPlan, 'seriesDesign')).toBe(false);
  });
});
