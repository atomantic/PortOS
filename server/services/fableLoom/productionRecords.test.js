/** Production batches against real stories, save hooks and visual conditioning. Only the media queue is a stand-in. */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const queue = vi.hoisted(() => {
  const listeners = new Map();
  return {
    jobs: [],
    listQueueJobs: () => queue.jobs,
    listJobs: () => [],
    enqueueJob: vi.fn(),
    cancelJob: vi.fn(),
    mediaJobEvents: {
      on: (event, handler) => listeners.set(event, [...(listeners.get(event) || []), handler]),
      off: (event, handler) => listeners.set(event, (listeners.get(event) || []).filter((other) => other !== handler)),
      emit: (event, job) => (listeners.get(event) || []).forEach((handler) => { handler(job); }),
    },
  };
});
const media = vi.hoisted(() => ({ videos: [] }));

vi.mock('../mediaJobQueue/index.js', () => queue);
vi.mock('../universeBuilder.js', () => ({
  getUniverse: async () => ({ id: 'universe-1', name: 'Example World', characters: [], places: [], objects: [] }),
}));
vi.mock('../voice/profiles.js', () => ({ listVoiceProfiles: async () => [] }));
vi.mock('../loras.js', async (original) => ({ ...await original(), listLoras: async () => [] }));
vi.mock('../settings.js', async (original) => ({
  ...await original(),
  getSettings: async () => ({ imageGen: { local: {}, grok: { enabled: true } }, videoGen: { mode: 'grok' } }),
}));
vi.mock('../videoGen/history.js', async (original) => ({ ...await original(), loadHistory: async () => media.videos }));

const { PATHS } = await import('../../lib/fileUtils.js');
const suitePaths = { data: PATHS.data, images: PATHS.images };
const dir = mkdtempSync(join(tmpdir(), 'fableloom-production-records-'));
Object.assign(PATHS, { data: dir, images: dir });
const records = await import('./records.js');
const { _resetFableLoomBackend } = await import('./store.js');
const production = await import('./production.js');
const { listEpisodeMediaJobs } = await import('./productionConditioning.js');
const { preflightFableLoomExport } = await import('./exports.js');
const { initFableLoomSceneImageHook } = await import('../fableLoomSceneImageHook.js');
const { initFableLoomSceneVideoHook } = await import('../fableLoomSceneVideoHook.js');
initFableLoomSceneImageHook();
initFableLoomSceneVideoHook();

afterAll(() => {
  Object.assign(PATHS, suitePaths);
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  rmSync(join(dir, 'fableloom'), { recursive: true, force: true });
  _resetFableLoomBackend();
  production._resetProductionBatchRuns();
  queue.jobs = [];
  media.videos = [];
  queue.enqueueJob.mockReset().mockImplementation(async (job) => {
    const id = `job-${queue.jobs.length + 1}`;
    queue.jobs.push({ id, status: 'queued', queuedAt: new Date().toISOString(), ...job });
    return { jobId: id, status: 'queued' };
  });
  queue.cancelJob.mockReset().mockResolvedValue({ ok: true, status: 'canceled' });
});

const frame = (name) => { writeFileSync(join(dir, name), name); return name; };
const slot = ({ params: { fableLoom: tag } }) => [tag.nodeId, tag.role, tag.transitionId].filter(Boolean).join(' ');
const open = () => queue.jobs.filter(({ status }) => status === 'queued');
const settle = (job, status, extra) => {
  job.status = status;
  queue.mediaJobEvents.emit(status, { ...job, ...extra });
};
const finish = (job) => {
  if (job.kind === 'image') return settle(job, 'completed', { result: { filename: frame(`${job.id}.png`) } });
  media.videos.push({ id: `clip-${job.id}`, width: job.params.width, height: job.params.height });
  return settle(job, 'completed', { result: { generationId: `clip-${job.id}` } });
};
/** Renders whatever is queued until the batch is over. */
const finishBatch = (run) => vi.waitFor(() => {
  open().forEach(finish);
  expect(run.status).not.toBe('in_progress');
}, { timeout: 5000 });
const queued = (name) => vi.waitFor(() => {
  const job = open().find((candidate) => slot(candidate) === name);
  expect(job, `${name} in the queue`).toBeTruthy();
  return job;
}, { timeout: 5000 });

const go = (id, targetNodeId) => ({ id, targetNodeId, intent: `Go ${id}` });
const ending = (id, extra = {}) => ({ id, isEnding: true, endingLabel: 'The end', ...extra });

async function createStory(scenes) {
  const nodes = scenes.map((scene) => ({
    title: scene.id, prose: `${scene.id} opens.`, imagePrompt: 'A still.', videoPrompt: 'A clip.', playbackMode: 'cut',
    audienceConnection: 'disconnected', protagonistPresence: 'onscreen', transitions: [], ...scene,
  }));
  const loom = await records.createLoom({ name: 'Example Story', universeId: 'universe-1' });
  await records.mutateLoom(loom.id, (current) => {
    current.episodes = [{
      id: 'ep-1', number: 1, title: 'Pilot', startNodeId: nodes[0].id, nodes,
      storyOutline: {
        version: 1,
        startKey: nodes[0].id,
        scenes: nodes.map((node) => ({
          key: node.id, title: node.title, summary: 'Something changes.', playbackMode: node.playbackMode,
          audienceConnection: 'disconnected', protagonistPresence: 'onscreen', isEnding: Boolean(node.isEnding),
          endingLabel: node.endingLabel || '',
          transitions: node.transitions.map(({ targetNodeId, intent }) => ({ targetKey: targetNodeId, intent })),
        })),
        validation: { status: 'valid', issues: [] },
      },
    }];
    return current;
  });
  return loom.id;
}
const twoScenes = (first = {}, last = {}) => createStory([
  { id: 'gate', transitions: [go('enter', 'road')], ...first }, ending('road', last),
]);
const sceneOf = async (loomId, nodeId) => (await records.getLoom(loomId)).episodes[0].nodes.find(({ id }) => id === nodeId);
const start = (loomId, options) => production.startEpisodeProductionBatch(loomId, 'ep-1', options);

describe('fableLoom production batches on real stories', () => {
  it('renders every scene and puts each image and clip on it', async () => {
    const loomId = await twoScenes();
    const run = await start(loomId);
    await finishBatch(run);

    expect(run).toMatchObject({ status: 'completed', error: null });
    expect(queue.jobs.map(slot).sort()).toEqual(['gate entry', 'gate image', 'road entry', 'road image']);
    expect(await sceneOf(loomId, 'road')).toMatchObject({ image: 'job-3.png', videoHistoryId: 'clip-job-4' });
  });

  it('starts with an automatic cut whose path has no label', async () => {
    const loomId = await twoScenes({ transitions: [{ id: 'on', targetNodeId: 'road', intent: '' }] });
    expect((await start(loomId)).status).toBe('in_progress');
  });

  it('renders the rest when a locked scene gets a new image that its author has not approved yet', async () => {
    const approved = {
      mode: 'locked', characterAppearances: [], placeId: null, objectIds: [], storyboardImageApproved: true,
    };
    const loomId = await twoScenes({ visualCanon: approved, videoHistoryId: 'wide-clip' }, { image: frame('road.png') });
    media.videos = [{ id: 'wide-clip', width: 1024, height: 576 }];
    // The image as a batch files it, so its recorded size is the old format.
    await records.attachNodeImage(loomId, 'ep-1', 'gate', {
      filename: frame('gate.png'),
      visualConditioning: {
        version: 1, compilerVersion: 'v', status: 'locked', assetId: 'asset-gate-still', capability: { kind: 'image', backend: 'grok' },
        bindings: {}, assets: [], adapters: [], omitted: [], warnings: [],
        render: { provider: 'grok', parameters: { width: 1024, height: 576 } },
      },
    });
    await records.updateNode(loomId, 'ep-1', 'gate', { visualCanon: approved });
    await records.updateLoom(loomId, { renderSettings: { formatId: 'portrait-9-16' } });

    const waiting = (await production.planEpisodeProduction(loomId, 'ep-1')).plannedAssets.find(({ id }) => id === 'asset-gate-video-entry');
    expect(waiting).toMatchObject({ status: 'blocked', awaitsApproval: true, readiness: { ready: false } });
    const run = await start(loomId);
    await finishBatch(run);
    expect(run).toMatchObject({ status: 'completed', error: null });
    expect(queue.jobs.map(slot).sort()).toEqual(['gate image', 'road entry']);
    expect(run.assets.find(({ id }) => id === 'asset-gate-video-entry')).toMatchObject({
      status: 'skipped', skipReason: 'Locked canon video requires an author-approved storyboard image.',
    });

    // An image that is there can be approved right now, so its clip stops a start until it is.
    await expect(start(loomId)).rejects.toMatchObject({ code: 'PRODUCTION_NOT_READY' });
    await records.updateNode(loomId, 'ep-1', 'gate', { visualCanon: approved });
    await finishBatch(await start(loomId));
    expect(queue.jobs.map(slot).at(-1)).toBe('gate entry');
  });

  it('gives a scene whose old record names a loop as its main clip a main clip of its own', async () => {
    const loomId = await createStory([
      {
        id: 'gate', playbackMode: 'decision', image: frame('gate.png'), transitions: [go('enter', 'road'), go('leave', 'home')],
        videoHistoryId: 'old-loop', playbackAssets: { holdLoopVideoHistoryIds: ['old-loop'] },
      },
      ending('road'), ending('home'),
    ]);
    media.videos = [{ id: 'old-loop', width: 576, height: 1024 }];
    const run = await start(loomId, { nodeIds: ['gate'] });
    const entry = await queued('gate entry');
    finish(await queued('gate hold'));
    finish(await queued('gate exit enter'));
    finish(await queued('gate exit leave'));
    await vi.waitFor(() => expect(run.summary.completed).toBe(4));
    settle(entry, 'failed', { error: 'Example render failed' });
    await vi.waitFor(() => expect(run.status).toBe('failed'));
    production.resumeEpisodeProductionBatch(run.id);
    await finishBatch(run);

    expect(run.status).toBe('completed');
    const again = queue.jobs.at(-1);
    expect(slot(again)).toBe('gate entry');
    expect((await sceneOf(loomId, 'gate')).videoHistoryId).toBe(`clip-${again.id}`);
  });

  it('waits for renders that a restart left in the queue instead of queueing them again', async () => {
    const loomId = await twoScenes();
    await start(loomId);
    finish(await queued('gate image'));
    await queued('gate entry');
    await queued('road image');
    production._resetProductionBatchRuns();

    const plan = await production.planEpisodeProduction(loomId, 'ep-1');
    expect(plan.plannedAssets.map(({ id, status }) => [id, status])).toEqual([
      ['asset-gate-still', 'already_rendered'], ['asset-gate-video-entry', 'queued'],
      ['asset-road-still', 'queued'], ['asset-road-video-entry', 'ready'],
    ]);
    const run = await start(loomId);
    await finishBatch(run);
    expect(run.status).toBe('completed');
    expect(queue.jobs.map(slot).sort()).toEqual(['gate entry', 'gate image', 'road entry', 'road image']);
    expect(basename(queue.jobs.at(-1).params.sourceImagePath)).toBe((await sceneOf(loomId, 'road')).image);
  });

  it('renders a clip again when the batch before it was canceled but its job has not ended yet', async () => {
    const loomId = await twoScenes();
    const first = await start(loomId);
    const image = await queued('gate image');
    await production.cancelEpisodeProductionBatch(first.id);
    queue.jobs.forEach((job) => { job.status = 'running'; job.cancelRequested = true; });

    const run = await start(loomId);
    await vi.waitFor(() => expect(open().map(slot)).toContain('gate image'), { timeout: 5000 });
    settle(image, 'canceled');
    await finishBatch(run);
    expect(run.status).toBe('completed');
    expect((await sceneOf(loomId, 'gate')).image).toBeTruthy();
  });

  it('lets only one of two starts that arrive together through', async () => {
    const loomId = await twoScenes();
    const results = await Promise.allSettled([start(loomId), start(loomId)]);
    expect(results.map(({ status, reason }) => reason?.code || status).sort()).toEqual(['PRODUCTION_RUN_ACTIVE', 'fulfilled']);
    await finishBatch(results.find(({ status }) => status === 'fulfilled').value);
    expect(queue.jobs).toHaveLength(4);
  });

  describe('when the user changes the story while a batch runs', () => {
    it('keeps an image and a clip the user chose for a scene whose own render is under way', async () => {
      const loomId = await twoScenes({ videoHistoryId: 'first-clip', image: frame('first.png') });
      await records.updateLoom(loomId, { renderSettings: { formatId: 'portrait-9-16' } });
      media.videos = [{ id: 'first-clip', width: 1024, height: 576 }];
      const run = await start(loomId);
      await queued('gate entry');
      await records.updateNode(loomId, 'ep-1', 'gate', { videoHistoryId: 'own-clip' });
      await queued('road image');
      await records.attachNodeImage(loomId, 'ep-1', 'road', { filename: frame('own.png'), jobId: null });
      await finishBatch(run);

      expect(run.status).toBe('completed');
      expect((await sceneOf(loomId, 'gate')).videoHistoryId).toBe('own-clip');
      expect((await sceneOf(loomId, 'road')).image).toBe('own.png');
    });

    it('starts a clip from the image the scene has by then', async () => {
      const loomId = await twoScenes({}, { image: frame('old.png') });
      const run = await start(loomId);
      await queued('gate image');
      await records.attachNodeImage(loomId, 'ep-1', 'road', { filename: frame('new.png'), jobId: null });
      await finishBatch(run);

      const clip = queue.jobs.find((job) => slot(job) === 'road entry');
      expect(basename(clip.params.sourceImagePath)).toBe('new.png');
    });

    it('renders nothing for a scene or path that was deleted, and finishes the rest', async () => {
      const loomId = await createStory([
        { id: 'gate', playbackMode: 'decision', transitions: [go('enter', 'road'), go('leave', 'home'), go('hide', 'cave')] },
        ending('road'), ending('home'), ending('cave'),
      ]);
      const run = await start(loomId);
      await queued('gate image');
      await records.deleteNodeTransition(loomId, 'ep-1', 'gate', 'hide');
      await records.deleteNode(loomId, 'ep-1', 'home');
      await finishBatch(run);

      expect(run).toMatchObject({ status: 'completed', error: null });
      expect(queue.jobs.map(slot).filter((name) => /exit|home|entry/.test(name)).sort())
        .toEqual(['cave entry', 'gate entry', 'gate exit enter', 'road entry']);
    });
  });
});

it('lists the renders an episode waits for, from batches and scene buttons', async () => {
  const loomId = await twoScenes();
  await start(loomId, { assetTypes: ['image'], nodeIds: ['gate'] });
  await queued('gate image');
  const button = (extra, episodeId = 'ep-1') => ({
    id: `button-${queue.jobs.length}`, kind: 'video', status: 'running', params: { fableLoom: { loomId, episodeId, nodeId: 'road' } }, ...extra,
  });
  queue.jobs.push(button());
  queue.jobs.push(button({ cancelRequested: true }));
  queue.jobs.push(button({ status: 'completed' }));
  queue.jobs.push(button({}, 'ep-2'));
  expect(listEpisodeMediaJobs(loomId, 'ep-1')).toEqual([
    { jobId: 'job-1', nodeId: 'gate', kind: 'image', role: 'image', status: 'queued' },
    { jobId: 'button-1', nodeId: 'road', kind: 'video', role: null, status: 'running' },
  ]);
});

describe('the render records an export reads', () => {
  const locked = { mode: 'locked', characterAppearances: [], placeId: null, objectIds: [], storyboardImageApproved: true };
  const record = (kind, modelId, extra = {}) => ({
    version: 1, compilerVersion: 'visual-v1', status: 'locked', capability: { kind, backend: 'local', modelId },
    bindings: { inferred: false, characterAppearances: [] }, assets: [], adapters: [], omitted: [], warnings: [], ...extra,
  });
  const image = (loomId, filename, extra) => records.attachNodeImage(loomId, 'ep-1', 'gate', {
    filename, jobId: filename, visualConditioning: record('image', filename, extra),
  });
  const clip = (loomId, videoHistoryId) => records.attachNodeVideo(loomId, 'ep-1', 'gate', {
    videoHistoryId, visualConditioning: record('video', videoHistoryId),
  });
  const approve = (loomId) => records.updateNode(loomId, 'ep-1', 'gate', { visualCanon: locked });
  /** The assets of the scene that the export calls a draft. The delivery is approved, so only a lost record can do it. */
  const drafts = async (loomId) => {
    await records.mutateLoom(loomId, (loom) => {
      loom.productionStatus = { ...loom.productionStatus, deliveryApprovedAt: new Date().toISOString() };
      return loom;
    });
    const { findings } = await preflightFableLoomExport(loomId);
    return findings.filter(({ code, nodeId }) => code === 'EXPORT_ASSET_DRAFT' && nodeId === 'gate')
      .map(({ message }) => message.split(' ')[1]);
  };
  const filed = async (loomId) => Object.fromEntries(Object.entries((await sceneOf(loomId, 'gate')).playbackAssets?.visualConditioningByAsset || {})
    .map(([key, { capability }]) => [key, capability.modelId]));

  it.each([
    ['a rendered clip', (loomId) => clip(loomId, 'clip-1'), []],
    ['a clip without a record, as from fal.ai', (loomId) => records.attachNodeVideo(loomId, 'ep-1', 'gate', { videoHistoryId: 'clip-1' }), ['entry']],
    ['a clip picked from the gallery', (loomId) => records.updateNode(loomId, 'ep-1', 'gate', { videoHistoryId: 'clip-1' }), ['entry']],
  ])('keeps the record of a scene-button image when the scene gets %s', async (_label, attach, expected) => {
    const loomId = await twoScenes({ visualCanon: locked });
    await image(loomId, 'one.png');
    await approve(loomId);
    expect(await drafts(loomId)).not.toContain('still');
    await attach(loomId);
    expect(await drafts(loomId)).toEqual(expected);
  });

  it('keeps one record per image and per clip the scene still has', async () => {
    const loomId = await twoScenes({ visualCanon: locked });
    await image(loomId, 'one.png');
    await clip(loomId, 'clip-1');
    await image(loomId, 'two.png');
    await approve(loomId);
    expect(await drafts(loomId)).toEqual([]);
    expect(await filed(loomId)).toEqual({ 'clip-1': 'clip-1' });

    await clip(loomId, 'clip-2');
    expect(await drafts(loomId)).toEqual([]);
    expect(await filed(loomId)).toEqual({ 'asset-gate-still': 'two.png' });
  });

  it('does not take the record of a batch hold loop for the main clip', async () => {
    const loomId = await twoScenes({ visualCanon: locked, playbackMode: 'decision', videoHistoryId: 'gallery-clip' });
    await records.attachNodePlaybackAsset(loomId, 'ep-1', 'gate', {
      role: 'hold', videoHistoryId: 'loop', visualConditioning: record('video', 'loop', { assetId: 'asset-gate-video-hold-0' }),
    });
    await image(loomId, 'one.png');
    expect(await filed(loomId)).toEqual({ loop: 'loop' });
  });
});
