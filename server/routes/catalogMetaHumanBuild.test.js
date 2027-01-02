import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import express from '../lib/http/index.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { request } from '../lib/testHelper.js';
import { humanoidModelRevision } from '../lib/voice/riggedAvatar.js';
import { buildProceduralHumanoidGlb } from '../lib/humanoidAvatars/proceduralHumanoidGlb.js';
import { parseGlb, serializeGlb } from '../lib/humanoidAvatars/glbContainer.js';
import { AVATAR_PRESETS } from '../lib/humanoidAvatars/humanoidAvatarSpec.js';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../lib/mockPathsDataRoot.js';

const root = () => lazyTempDataRoot('cast-metahuman-build-test-');
vi.mock('../lib/paths.js', async original => makePathsProxy(await original(), { dataRoot: root }));
const mocks = vi.hoisted(() => ({
  task: vi.fn(), activeTask: vi.fn(), writable: vi.fn(), get: vi.fn(), media: vi.fn(), addTask: vi.fn(), running: vi.fn(), provider: vi.fn(), attachMedia: vi.fn(), emitToOperators: vi.fn(),
}));
vi.mock('../services/catalogDB/identityAccess.js', () => ({ assertCatalogIdentityWritable: mocks.writable }));
vi.mock('../services/catalogDB/ingredients.js', () => ({ getIngredient: mocks.get }));
vi.mock('../services/catalogDB/media.js', () => ({ listMediaForIngredient: mocks.media }));
vi.mock('../services/catalog/catalogPrimitives.js', () => ({ getPrimitiveContext: vi.fn(), setPrimitiveOwner: vi.fn(), forkPrimitive: vi.fn() }));
vi.mock('../services/catalog/catalogMedia.js', () => ({ uploadIngredientMediaFile: mocks.attachMedia }));
vi.mock('../services/cos/cos.js', () => ({ isRunning: mocks.running }));
vi.mock('../services/cos/cosTaskStore.js', () => ({ addTask: mocks.addTask }));
vi.mock('../services/cos/cosTaskViews.js', () => ({ getTaskById: mocks.task, findActiveTask: mocks.activeTask }));
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'example-instance' }));
vi.mock('../services/provider/pickedProvider.js', () => ({ resolvePickedProvider: mocks.provider }));
vi.mock('../services/provider/providers.js', () => ({ getActiveProvider: mocks.provider }));
vi.mock('../services/socketIo.js', () => ({ emitToOperators: mocks.emitToOperators }));
// Only Blender and its OS sandbox are stand-ins: the check's own file admission and hashing run for real.
const blender = vi.hoisted(() => ({ mode: 'trusted-local', staged: [] }));
vi.mock('../services/codeAnimation/execution.js', () => ({
  getCodeAnimationExecution: async () => ({ executionMode: blender.mode }),
  resolveBlenderTool: async () => ({ executable: process.execPath, version: '5.3.0' }),
}));
vi.mock('../services/codeAnimation/containedWorker.js', () => ({
  currentContainmentMechanism: async () => ({ id: 'macos-seatbelt', supported: true, reason: null }),
  runContainedWorker: async ({ files }) => { blender.staged.push(files.at(-1)); return { status: 'failed', reason: 'exit', exitCode: null, signal: 'SIGSEGV' }; },
}));

const { PATHS } = await import('../lib/paths.js');
const { importMetaHumanAvatar, getHumanoidAvatarGlbPath, listHumanoidAvatars } = await import('../services/humanoidAvatars/humanoidAvatarService.js');
const { default: router } = await import('./catalogPrimitives.js');
const { prepareCastMetaHumanBuildWorkspace } = await import('../services/catalog/catalogMetaHumanBuild.js');
const { blenderChecksSettled, getBlenderCheck } = await import('../services/blenderChecks/checks.js');
const { buildQueuedTask } = await import('../services/cos/cosTaskIntake.js');
const { resolveAgentCliCwd } = await import('../lib/spawnCwd.js');
const { getTaskOutputHook } = await import('../services/taskTypeHooks.js');
const app = express();
app.use(express.json());
app.use((req, _res, next) => { if (req.headers.authorization === 'Bearer example-session') req.portosAuthContext = { enabled: true, authenticated: true, method: 'session' }; next(); });
app.use('/ingredients/:id', router); app.use(errorMiddleware);
const buildUrl = id => `/ingredients/${id}/media/metahuman-build`;
const post = (url, body) => request(app).post(url).set('Authorization', 'Bearer example-session').send(body);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1ioAAAAASUVORK5CYII=', 'base64');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const img = (mediaKey, library = {}, kind = 'reference') => ({ mediaKey, kind, library });
const map = (mediaKey, source, type, ok) => ({ ...img(mediaKey, {
  derivedFrom: { mediaKey: source, kind: 'reference' }, map: { type, ...(ok === undefined ? {} : { check: { ok, reasons: [] } }) },
}), role: `map:${type}` });
/** The model with its head's vertices moved: `move(x, y, z, vertex)` in the head's own metres. */
const reshape = (glb, move) => {
  const { doc, bin } = parseGlb(new Uint8Array(glb));
  const accessor = doc.accessors[doc.meshes.find(mesh => mesh.name === 'Head').primitives[0].attributes.POSITION];
  const view = doc.bufferViews[accessor.bufferView];
  const bytes = new DataView(bin.buffer, bin.byteOffset + (view.byteOffset || 0) + (accessor.byteOffset || 0));
  for (let vertex = 0; vertex < accessor.count; vertex++) {
    const at = vertex * (view.byteStride || 12);
    const next = move(...[0, 4, 8].map(axis => bytes.getFloat32(at + axis, true)), vertex);
    next.forEach((value, axis) => bytes.setFloat32(at + axis * 4, value, true));
  }
  return Buffer.from(serializeGlb(doc, bin));
};
const smoother = glb => reshape(glb, (x, y, z) => [x * 1.04, y, z]);
// Every second vertex of the face's front pushed 3 mm out, the rest 3 mm in.
const crumpled = glb => reshape(glb, (x, y, z, vertex) => [x, y, z > 0.08 ? z + (vertex % 2 ? 0.003 : -0.003) : z]);
const refs = [
  img('front.png', { view: { slot: 'front' } }),
  img('side.png', { view: { slot: 'side' } }),
  img('portrait.png', {}, 'portrait'),
  img('guide.png', { guide: true }),
  img('bad.png', { review: { status: 'bad' } }),
  map('depth.png', 'front.png', 'depth', true),
  map('unchecked.png', 'side.png', 'mask'),
  map('failed.png', 'front.png', 'mask', false),
  { ...map('bad-reviewed.png', 'front.png', 'normals', true), library: { ...map('bad-reviewed.png', 'front.png', 'normals', true).library, review: { status: 'bad' } } },
  { ...map('mismatch.png', 'front.png', 'normals', true), library: {
    derivedFrom: { mediaKey: 'front.png', kind: 'reference' },
    map: { type: 'normals', check: { ok: true }, registration: { status: 'mismatch', sourceKey: 'front.png' } },
  } },
  map('stale.png', 'old.png', 'normals', true),
];
let baseAvatarId;
let baseBytes;
let candidate;
let runsDir;
let queuedTasks;

beforeEach(async () => {
  vi.resetAllMocks();
  await mkdir(PATHS.images, { recursive: true });
  await mkdir(PATHS.imageRefs, { recursive: true });
  await mkdir(PATHS.models, { recursive: true });
  for (const row of refs.filter(row => !['bad.png', 'bad-reviewed.png', 'failed.png', 'mismatch.png', 'stale.png'].includes(row.mediaKey))) {
    await writeFile(join(row.mediaKey === 'portrait.png' ? PATHS.imageRefs : PATHS.images, row.mediaKey), png);
  }
  mocks.writable.mockImplementation(async id => id);
  mocks.get.mockImplementation(async id => ({ id, type: 'character', name: 'Example cast', payload: { physicalDescription: 'Example likeness', notes: 'Unrelated private narrative' } }));
  mocks.media.mockResolvedValue(refs);
  mocks.running.mockReturnValue(true);
  mocks.provider.mockResolvedValue({ id: 'codex', enabled: true, type: 'cli' });
  queuedTasks = new Map();
  mocks.addTask.mockImplementation(async input => {
    const task = buildQueuedTask(input, 'user');
    queuedTasks.set(task.id, { ...task, status: 'in_progress' });
    return task;
  });
  mocks.task.mockImplementation(async id => queuedTasks.get(id));
  mocks.activeTask.mockImplementation(async predicate => {
    for (const task of queuedTasks.values()) {
      if (['pending', 'in_progress', 'blocked'].includes(task.status) && predicate(task)) return task;
    }
    return null;
  });
  mocks.attachMedia.mockImplementation(async ({ dataBase64 }) => {
    await writeFile(join(PATHS.models, 'example-model.glb'), Buffer.from(dataBase64, 'base64'));
    return { mediaKey: 'example-model.glb' };
  });
  const base = buildProceduralHumanoidGlb(AVATAR_PRESETS[0].spec);
  candidate = buildProceduralHumanoidGlb(AVATAR_PRESETS[1].spec).glb;
  const uploaded = await importMetaHumanAvatar({ name: 'Synthetic fixture', filename: 'base.glb', dataBase64: Buffer.from(base.glb).toString('base64') });
  baseAvatarId = uploaded.avatar.id;
  baseBytes = await readFile(await getHumanoidAvatarGlbPath(baseAvatarId));
  runsDir = join(PATHS.data, 'humanoid-avatar-builds');
});
afterAll(cleanupTempDataRoots);

describe('Cast MetaHuman modeling routes', () => {
  it('hands the agent a mismatched map only when the person chose it, with the verdict and the choice', async () => {
    const verdict = { status: 'mismatch', sourceKey: 'front.png', method: 'normalized-frame-v1:alpha:binary-mask' };
    const mismatched = (mediaKey, override) => ({ ...map(mediaKey, 'front.png', 'mask', true), library: {
      derivedFrom: { mediaKey: 'front.png', kind: 'reference' }, map: { type: 'mask', check: { ok: true }, registration: verdict, ...(override && { override }) },
    } });
    mocks.media.mockResolvedValue([refs[0], mismatched('depth.png', verdict), mismatched('mismatch.png')]);
    const queued = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const { maps, excludedMaps } = JSON.parse(await readFile(join(runsDir, queued.body.runId, 'manifest.json'), 'utf8'));
    expect(maps).toEqual([expect.objectContaining({ mediaKey: 'depth.png', map: expect.objectContaining({ registration: verdict, override: verdict }) })]);
    expect(excludedMaps).toBe(1);
    expect(mocks.addTask.mock.calls[0][0].prompt).toContain('A map with map.override was chosen by the person in spite of the alignment verdict');
  });

  it('queues a selected agent with the exact local reference/map snapshot; imports a derivative, attaches it with lineage, and does not replace the base', async () => {
    const queued = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex', model: 'example-model', effort: 'max', direction: 'Retain the costume', likenessTarget: 'production' });
    expect(queued.status, JSON.stringify(queued.body)).toBe(202);
    const runId = queued.body.runId;
    const directory = join(runsDir, runId);
    const manifestPath = join(directory, 'manifest.json');
    const manifestText = await readFile(manifestPath, 'utf8');
    const manifest = JSON.parse(manifestText);
    const task = queuedTasks.get(queued.body.taskId);
    expect(task.id).toBe(`task-cast-metahuman-${runId}`);
    expect(task.metadata.castMetaHumanBuildManifestSha256).toBe(sha(manifestText));
    expect(await prepareCastMetaHumanBuildWorkspace(task)).toBe(directory);
    expect(resolveAgentCliCwd({ task, workspacePath: PATHS.root, fallbackRoot: PATHS.root })).toBe(directory);
    expect(manifest).toMatchObject({ castIngredientId: 'cast-example', base: { avatarId: baseAvatarId, sha256: sha(baseBytes) },
      builtFrom: { front: 'front.png', side: 'side.png' }, appearance: { physicalDescription: 'Example likeness' },
      missingViews: ['back'], excludedMaps: 4, direction: 'Retain the costume', likenessTarget: { level: 'production', landmarkTolerance: 0.015, contourTolerance: 0.01, requiredSourceMediaKeys: ['front.png', 'side.png', 'portrait.png'], requiredNormalizers: { 'front.png': 'body-height', 'side.png': 'body-height', 'portrait.png': 'face-width' } } });
    expect(manifest.appearance.notes).toBeUndefined();
    expect(manifest.references.map(row => row.mediaKey)).toEqual(['front.png', 'side.png', 'portrait.png', 'guide.png']);
    expect(manifest.maps.map(row => row.mediaKey)).toEqual(['depth.png', 'unchecked.png']);
    for (const row of [...manifest.references, ...manifest.maps]) expect(await readFile(join(directory, row.file))).toEqual(png);
    expect(mocks.addTask).toHaveBeenCalledWith(expect.objectContaining({
      provider: 'codex', model: 'example-model', effort: 'max', targetInstanceId: 'example-instance',
      useWorktree: false, noCodeOutput: true, openPR: false,
      prompt: expect.stringContaining(`/ingredients/cast-example/media/metahuman-build/${runId}/complete`),
    }), 'user');

    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('MEASURE BEFORE EDITING');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('Do not stop after a first plausible pass');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('Freeze those estimated cameras');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('Do not use raw RGB pixel difference');
    const hook = await getTaskOutputHook('cast-metahuman-build');
    expect(await hook({ task })).toMatchObject({ accepted: false });
    const output = join(directory, 'candidate.glb');
    const complete = buildUrl('cast-example') + `/${runId}/complete`;
    const report = { report: 'Synthetic fixture tested the rig and appearance.' };
    await writeFile(output, baseBytes);
    // The agent can edit its workspace, but not the authoritative CoS digest.
    await writeFile(manifestPath, JSON.stringify({ ...manifest, base: { ...manifest.base, sha256: 'a'.repeat(64) } }));
    expect((await post(complete, report)).status).toBe(409);
    await expect(prepareCastMetaHumanBuildWorkspace(task)).rejects.toThrow(/manifest changed/);
    await writeFile(manifestPath, manifestText);
    const stagedBase = join(directory, manifest.base.file);
    await writeFile(stagedBase, candidate);
    expect((await post(complete, report)).status).toBe(409);
    await writeFile(stagedBase, baseBytes);
    expect((await post(complete, report)).status).toBe(422);
    const { doc, bin } = parseGlb(baseBytes);
    doc.asset.generator = 'different generator metadata';
    doc.meshes[0].name = 'renamed mesh';
    await writeFile(output, serializeGlb(doc, bin));
    expect((await post(complete, report)).status).toBe(422);
    expect(mocks.attachMedia).not.toHaveBeenCalled();
    await writeFile(output, candidate);
    queuedTasks.set(task.id, { ...task, status: 'completed' });
    expect((await post(complete, report)).status).toBe(409);
    queuedTasks.delete(task.id);
    expect((await post(complete, report)).status).toBe(409);
    queuedTasks.set(task.id, task);
    expect((await post(buildUrl('other-cast') + `/${runId}/complete`, report)).status).toBe(409);
    // The operator can replace a view while an agent runs. The result must still attest to the queued inputs, not the live selection.
    const updatedRefs = refs.map(row => row.mediaKey === 'front.png' ? img('new-front.png', { view: { slot: 'front' } }) : row);
    mocks.media.mockResolvedValue(updatedRefs);
    const fitEvidence = { status: 'measured', method: 'Synthetic fixed-camera annotation and local fit', metrics: [{
      sourceMediaKey: 'front.png', region: 'Jaw', metric: 'landmark-rmse', normalizer: 'face-width',
      split: 'holdout', sampleCount: 4, before: 0.06, after: 0.025,
    }], limitations: 'Synthetic fixture; not independently verified.' };
    // Evidence belongs to the queued references, not a replacement view selected mid-run.
    expect((await post(complete, { ...report, fitEvidence: { ...fitEvidence,
      metrics: [{ ...fitEvidence.metrics[0], sourceMediaKey: 'new-front.png' }] } })).status).toBe(422);
    expect((await post(complete, { ...report, fitEvidence: { ...fitEvidence,
      metrics: [{ ...fitEvidence.metrics[0], before: -1 }] } })).status).toBe(400);
    for (const invalid of [{ before: 1e308 }, { after: 1000.01 }, { sampleCount: 10_000_001 }]) {
      expect((await post(complete, { ...report, fitEvidence: { ...fitEvidence,
        metrics: [{ ...fitEvidence.metrics[0], ...invalid }] } })).status).toBe(400);
    }
    const likenessIteration = { stop: 'target-met', iterationCount: 4, visualChecksPassed: true, reason: 'Synthetic target claim with incomplete view coverage.' };
    // All body-view goals are met, but the pinned portrait uses an invalid canvas-based landmark denominator.
    fitEvidence.metrics = ['front.png', 'side.png'].flatMap((sourceMediaKey, index) => [
      { ...fitEvidence.metrics[0], sourceMediaKey, regionScope: 'body', normalizer: 'body-height', split: index ? 'holdout' : 'fit', after: 0.009 },
      { ...fitEvidence.metrics[0], sourceMediaKey, regionScope: 'body', normalizer: 'body-height', split: 'fit', metric: 'contour-mean-absolute', sampleCount: 12, after: 0.008 },
    ]);
    fitEvidence.metrics.push(
      { ...fitEvidence.metrics[0], sourceMediaKey: 'portrait.png', regionScope: 'face', normalizer: 'image-height', after: 0.01 },
      { ...fitEvidence.metrics[1], sourceMediaKey: 'portrait.png', regionScope: 'face', normalizer: 'face-width', after: 0.008 },
    );
    const delivered = await post(complete, { ...report, fitEvidence, likenessIteration });
    expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
    expect(delivered.body.avatar.id).not.toBe(baseAvatarId);
    expect(delivered.body.avatar.build).toMatchObject({ backend: 'metahuman', voiceLipSyncReady: true, castReferenceBuild: {
      runId, baseAvatarId, castIngredientId: 'cast-example', manifestSha256: sha(manifestText), builtFrom: manifest.builtFrom, report: report.report, fitEvidence,
      likeness: { target: manifest.likenessTarget, status: 'unverified', iteration: likenessIteration },
    } });
    expect(mocks.attachMedia).toHaveBeenCalledWith(expect.objectContaining({ ingredientId: 'cast-example', role: 'humanoid-avatar',
      library: expect.objectContaining({ builtFrom: manifest.builtFrom, humanoidAvatar: expect.objectContaining({ voiceLipSyncReady: true }) }),
    }));
    expect(await readFile(await getHumanoidAvatarGlbPath(baseAvatarId))).toEqual(baseBytes);
    queuedTasks.set(task.id, { ...task, status: 'completed' });
    expect((await post(complete, report)).body.avatar.id).toBe(delivered.body.avatar.id);
    expect(mocks.attachMedia).toHaveBeenCalledTimes(1);
    const attached = mocks.attachMedia.mock.calls[0][0];
    mocks.media.mockResolvedValueOnce([...refs, { kind: 'model', mediaKey: 'example-model.glb', library: attached.library }]);
    expect(await hook({ task })).toEqual({ accepted: true });
    mocks.media.mockResolvedValueOnce([...refs, { kind: 'model', mediaKey: 'example-model.glb', library: attached.library }]);
    await unlink(join(PATHS.models, 'example-model.glb'));
    expect(await hook({ task })).toMatchObject({ accepted: false });
    expect((await listHumanoidAvatars({ castIngredientId: 'cast-example' })).some(avatar => avatar.id === delivered.body.avatar.id)).toBe(true);
  });

  it('checks its own candidate or base in PortOS Blender only while its bound task runs, and delivers nothing', async () => {
    const queued = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    const { runId, taskId } = queued.body;
    const check = `${buildUrl('cast-example')}/${runId}/check`;
    const { prompt } = mocks.addTask.mock.calls[0][0];
    expect(prompt).toContain(`/media/metahuman-build/${runId}/check`);
    expect(prompt).toMatch(/never replaces the native MetaHuman import and rig validation/);

    expect((await request(app).post(check).send({})).status).toBe(403);
    expect((await post(check, { file: '../manifest.json' })).status).toBe(400);
    expect((await post(check, { script: 'import os' })).status).toBe(400);
    expect((await post(`${buildUrl('other-cast')}/${runId}/check`, {})).status).toBe(409);
    expect((await post(check, {})).status).toBe(404);

    const output = join(runsDir, runId, 'candidate.glb');
    const elsewhere = join(PATHS.data, 'elsewhere.glb');
    await writeFile(elsewhere, candidate);
    await symlink(elsewhere, output);
    expect((await post(check, {})).status).toBe(400);
    await unlink(output);
    await writeFile(output, candidate);
    blender.mode = 'contained';
    const blocked = await post(check, {});
    expect([blocked.status, blocked.body.error]).toEqual([409, expect.stringMatching(/Trusted local/)]);
    blender.mode = 'trusted-local';
    expect(blender.staged).toEqual([]);

    const started = await post(check, { expressions: ['jaw-open'] });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    const manifestSha256 = queuedTasks.get(taskId).metadata.castMetaHumanBuildManifestSha256;
    expect(started.body).toMatchObject({
      input: { kind: 'cast-metahuman-build', name: 'candidate.glb', runId, castIngredientId: 'cast-example', manifestSha256, sha256: sha(candidate) },
      tool: { version: '5.3.0', executableSha256: expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    await post(check, { file: 'base' });
    await blenderChecksSettled();
    expect(blender.staged.map(({ path, content }) => [path, sha(content)])).toEqual([['asset.glb', sha(candidate)], ['asset.glb', sha(baseBytes)]]);
    expect(await getBlenderCheck(started.body.id)).toMatchObject({ status: 'error', failure: { code: 'crashed' }, previews: [] });
    // A failed check changes neither the run's files nor the Cast.
    expect(await readFile(output)).toEqual(Buffer.from(candidate));
    expect(mocks.attachMedia).not.toHaveBeenCalled();

    queuedTasks.set(taskId, { ...queuedTasks.get(taskId), status: 'completed' });
    expect((await post(check, {})).status).toBe(409);
  });

  it('refines the exact saved attachment into an independent candidate with current references and previous lineage, repeatably', async () => {
    const saved = [];
    mocks.attachMedia.mockImplementation(async ({ filename, dataBase64, library }) => {
      await writeFile(join(PATHS.models, filename), Buffer.from(dataBase64, 'base64'));
      saved.push({ kind: 'model', mediaKey: filename, library });
      return { mediaKey: filename };
    });
    const start = async body => {
      const queued = await post(buildUrl('cast-example'), body);
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      const directory = join(runsDir, queued.body.runId);
      return { queued, directory, manifest: JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')),
        complete: buildUrl('cast-example') + `/${queued.body.runId}/complete` };
    };
    const first = await start({ baseAvatarId, provider: 'codex', model: 'example-model', effort: 'max' });
    await writeFile(join(first.directory, 'candidate.glb'), candidate);
    const result = await post(first.complete, { report: 'First modeling pass' });
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    const parent = result.body.avatar;
    const parentBytes = await readFile(join(PATHS.models, parent.castMediaKey));
    const refinement = { mediaKey: parent.castMediaKey, revision: humanoidModelRevision(parent) };
    const latest = refs.map(row => row.mediaKey === 'front.png' ? img('next-front.png', { view: { slot: 'front' } }) : row);
    await writeFile(join(PATHS.images, 'next-front.png'), png);
    mocks.media.mockResolvedValue([...latest, ...saved]);
    expect((await post(buildUrl('cast-example'), { baseAvatarId: parent.id, refinement: { ...refinement, revision: 'stale' } })).status).toBe(409);
    expect((await post(buildUrl('other-cast'), { baseAvatarId: parent.id, refinement })).status).toBe(409);
    await writeFile(join(PATHS.models, parent.castMediaKey), baseBytes);
    expect((await post(buildUrl('cast-example'), { baseAvatarId: parent.id, refinement })).status).toBe(409);
    await writeFile(join(PATHS.models, parent.castMediaKey), parentBytes);
    const second = await start({ baseAvatarId: parent.id, refinement, direction: 'Improve facial detail', provider: 'codex', model: 'example-model', effort: 'max', likenessTarget: 'high' });
    expect(await readFile(join(second.directory, 'base.glb'))).toEqual(parentBytes);
    expect(second.manifest.likenessTarget.level).toBe('high');
    expect(second.manifest.comparison).toMatchObject({ sheet: 'comparison.png', receipt: 'comparison.json' });
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('Before making changes, read comparison.json');
    // A refused renderer never holds the agent or changes its selected snapshot.
    blender.mode = 'contained';
    try {
      const task = queuedTasks.get(second.queued.body.taskId);
      expect(await prepareCastMetaHumanBuildWorkspace(task)).toBe(second.directory);
      expect(JSON.parse(await readFile(join(second.directory, 'comparison.json')))).toMatchObject({
        status: 'unavailable', reason: expect.stringMatching(/Trusted local/), model: { avatarId: parent.id, sha256: sha(parentBytes) },
      });
      await expect(readFile(join(second.directory, 'comparison.png'))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      blender.mode = 'trusted-local';
    }
    expect(second.manifest).toMatchObject({ direction: 'Improve facial detail', builtFrom: { front: 'next-front.png' },
      base: { avatarId: parent.id, sha256: sha(parentBytes) }, refinement: {
        ...refinement, avatarId: parent.id, rootAvatarId: baseAvatarId, iteration: 1, runId: first.queued.body.runId,
        report: 'First modeling pass', builtFrom: { front: 'front.png' },
      } });
    await writeFile(join(second.directory, 'candidate.glb'), parentBytes);
    expect((await post(second.complete, { report: 'Unchanged' })).status).toBe(422);
    await writeFile(join(second.directory, 'candidate.glb'), buildProceduralHumanoidGlb(AVATAR_PRESETS[2].spec).glb);
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('MEASURE BEFORE EDITING');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('Do not stop after a first plausible pass');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('or explain concretely');
    expect(mocks.addTask.mock.lastCall[0].prompt).toContain('restart from clean.glb');
    const unavailable = { status: 'unavailable', reason: 'No reliable semantic landmarks for this synthetic rig.' };
    const refined = await post(second.complete, { report: 'Second modeling pass', fitEvidence: unavailable });
    expect(refined.status, JSON.stringify(refined.body)).toBe(200);
    expect(refined.body.avatar.id).not.toBe(parent.id);
    expect(refined.body.avatar.build.castReferenceBuild.refinement).toEqual(second.manifest.refinement);
    expect(refined.body.avatar.build.castReferenceBuild.fitEvidence).toEqual(unavailable);
    expect(refined.body.avatar.build.castReferenceBuild.likeness).toMatchObject({ status: 'unverified', target: second.manifest.likenessTarget });
    expect(refined.body.avatar.spec.name).toContain('refinement 1');
    expect(await readFile(join(PATHS.models, parent.castMediaKey))).toEqual(parentBytes);
    expect(await readFile(await getHumanoidAvatarGlbPath(parent.id))).toEqual(parentBytes);
    const child = refined.body.avatar;
    mocks.media.mockResolvedValue([...latest, ...saved]);
    const third = await start({ baseAvatarId: child.id, refinement: { mediaKey: child.castMediaKey, revision: humanoidModelRevision(child) } });
    expect(third.manifest.refinement).toMatchObject({ avatarId: child.id, rootAvatarId: baseAvatarId, iteration: 2, runId: second.queued.body.runId });
  });

  describe('surface quality', () => {
    const start = async (body) => {
      const queued = await post(buildUrl('cast-example'), { provider: 'codex', ...body });
      expect(queued.status, JSON.stringify(queued.body)).toBe(202);
      const directory = join(runsDir, queued.body.runId);
      const url = `${buildUrl('cast-example')}/${queued.body.runId}`;
      return { queued, directory, manifest: JSON.parse(await readFile(join(directory, 'manifest.json'), 'utf8')),
        put: bytes => writeFile(join(directory, 'candidate.glb'), bytes),
        measure: () => request(app).get(`${url}/surface`).set('Authorization', 'Bearer example-session'),
        deliver: (body = {}) => post(`${url}/complete`, { report: 'Synthetic pass', ...body }) };
    };
    const avatarBytes = async id => readFile(await getHumanoidAvatarGlbPath(id));
    /** A saved Cast model made before surfaces were measured, damaged by its earlier pass. */
    const damagedParent = async () => {
      const saved = [];
      mocks.attachMedia.mockImplementation(async ({ filename, dataBase64, library }) => {
        await writeFile(join(PATHS.models, filename), Buffer.from(dataBase64, 'base64'));
        saved.push({ kind: 'model', mediaKey: filename, library });
        mocks.media.mockResolvedValue([...refs, ...saved]);
        return { mediaKey: filename };
      });
      const { avatar } = await importMetaHumanAvatar({ name: 'Earlier pass', filename: 'earlier.glb', dataBase64: crumpled(baseBytes).toString('base64'), castIngredientId: 'cast-example', attachToCast: true },
        { castReferenceBuild: { runId: 'earlier-run', castIngredientId: 'cast-example', baseAvatarId, baseSha256: sha(baseBytes), builtFrom: {}, report: 'Lower landmark error' } });
      return { avatar, body: { baseAvatarId: avatar.id, refinement: { mediaKey: avatar.castMediaKey, revision: humanoidModelRevision(avatar) } } };
    };

    it('refuses to deliver a damaged surface on a new build, whatever the agent reports, then takes a smooth one', async () => {
      const run = await start({ baseAvatarId, likenessTarget: 'high' });
      expect(run.manifest.surfaceBaseline).toMatchObject({ role: 'selected-base', file: 'base.glb', sha256: sha(baseBytes) });
      expect((await run.measure()).status).toBe(422);
      await run.put(crumpled(baseBytes));
      const measured = await run.measure();
      expect(measured.body).toMatchObject({ status: 'rejected', candidateSha256: sha(crumpled(baseBytes)), baseline: { role: 'selected-base' } });
      const passed = { result: 'passed' };
      const qualityChecks = { startedFrom: 'selected', reliefRenders: passed, texture: passed, blink: passed, lipContact: passed, facialAnimation: passed };
      const refused = await run.deliver({ qualityChecks });
      expect([refused.status, refused.body.code]).toEqual([422, 'CAST_METAHUMAN_SURFACE_REJECTED']);
      expect(refused.body.error).toMatch(/clean baseline: .*folds turned/);
      expect(refused.body.context.surface.failures[0]).toMatchObject({ pose: 'neutral', limit: expect.any(Number) });
      expect(mocks.attachMedia).not.toHaveBeenCalled();

      await run.put(smoother(baseBytes));
      expect((await run.measure()).body).toMatchObject({ status: 'accepted', maps: { normal: 'none' } });
      expect(mocks.attachMedia).not.toHaveBeenCalled();
      expect((await run.deliver({ qualityChecks: { ...qualityChecks, surface: passed } })).status).toBe(400);
      const delivered = await run.deliver({ qualityChecks, likenessIteration: { stop: 'plateau', iterationCount: 3, visualChecksPassed: true, reason: 'No candidate was both closer and clean.' } });
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
      const { quality } = delivered.body.avatar.build.castReferenceBuild;
      expect(quality).toMatchObject({ surface: { status: 'accepted', geometryChanged: true }, startedFrom: 'selected' });
      expect(quality.blockedBy).toContain('likeness');
      expect(quality.gates.find(gate => gate.id === 'surface')).toMatchObject({ status: 'passed', source: 'portos-measured' });
    });

    it('measures a refinement against the original, tells the agent the selected model is damaged, and leaves every version alone', async () => {
      const parent = await damagedParent();
      const parentBytes = await avatarBytes(parent.avatar.id);
      const before = await listHumanoidAvatars({ castIngredientId: 'cast-example' });
      const run = await start(parent.body);
      expect(run.manifest.surfaceBaseline).toMatchObject({ role: 'clean-original', file: 'clean.glb', sha256: sha(baseBytes), avatarId: baseAvatarId });
      expect(await readFile(join(run.directory, 'clean.glb'))).toEqual(baseBytes);
      expect(await readFile(join(run.directory, 'base.glb'))).toEqual(parentBytes);
      expect(run.manifest.refinement.surface).toMatchObject({ status: 'rejected', failures: expect.arrayContaining([expect.objectContaining({ check: 'foldChangeDegrees' })]) });
      // Carrying the earlier damage along adds none to the previous model, and is still refused.
      await run.put(smoother(parentBytes));
      expect((await run.deliver()).body.code).toBe('CAST_METAHUMAN_SURFACE_REJECTED');
      await run.put(baseBytes);
      expect((await run.deliver()).body.error).toMatch(/same geometry and materials/);
      await writeFile(join(run.directory, 'clean.glb'), parentBytes);
      expect((await run.measure()).status).toBe(409);
      await writeFile(join(run.directory, 'clean.glb'), baseBytes);

      await run.put(smoother(baseBytes));
      const delivered = await run.deliver({ qualityChecks: { startedFrom: 'clean-baseline' } });
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
      expect(delivered.body.avatar.build.castReferenceBuild).toMatchObject({ baseAvatarId: parent.avatar.id,
        quality: { baseline: { role: 'clean-original', avatarId: baseAvatarId }, startedFrom: 'clean-baseline', surface: { status: 'accepted' } } });
      expect(await avatarBytes(baseAvatarId)).toEqual(baseBytes);
      expect(await avatarBytes(parent.avatar.id)).toEqual(parentBytes);
      const after = await listHumanoidAvatars({ castIngredientId: 'cast-example' });
      expect(after.filter(row => row.id !== delivered.body.avatar.id)).toEqual(before);
      // The earlier version can still be chosen as the start of another refinement.
      expect((await start(parent.body)).manifest.base.avatarId).toBe(parent.avatar.id);
    });

    it('does not pass a refinement whose original is gone, and still refuses new damage', async () => {
      const parent = await damagedParent();
      await rm(join(PATHS.data, 'humanoid-avatars', baseAvatarId), { recursive: true });
      const run = await start(parent.body);
      expect(run.manifest.surfaceBaseline).toMatchObject({ role: 'previous-model', file: 'base.glb', reason: expect.stringMatching(/could not be staged/) });
      expect(run.manifest.refinement.surface).toBeUndefined();
      const parentBytes = await avatarBytes(parent.avatar.id);
      await run.put(crumpled(parentBytes));
      expect((await run.deliver()).body.error).toMatch(/against the previous model/);
      await run.put(smoother(parentBytes));
      const delivered = await run.deliver();
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
      const { quality } = delivered.body.avatar.build.castReferenceBuild;
      expect(quality).toMatchObject({ surface: { status: 'not-evaluated', reason: 'missing-baseline' } });
      expect(quality.blockedBy).toContain('surface');
    });

    it('delivers a changed topology as not evaluated, never as passed', async () => {
      const run = await start({ baseAvatarId });
      const { doc, bin } = parseGlb(smoother(baseBytes));
      const [head] = doc.meshes.find(mesh => mesh.name === 'Head').primitives;
      doc.accessors[head.indices].count -= 3;
      await run.put(serializeGlb(doc, bin));
      const delivered = await run.deliver();
      expect(delivered.status, JSON.stringify(delivered.body)).toBe(200);
      const { quality } = delivered.body.avatar.build.castReferenceBuild;
      expect(quality).toMatchObject({ status: 'incomplete', surface: { status: 'not-evaluated', reason: 'changed-topology' } });
      expect(quality.blockedBy).toEqual(expect.arrayContaining(['surface', 'animation-controls', 'blink']));
    });

    it('measures a run that was queued before the baseline was pinned, and only while its task runs', async () => {
      const run = await start({ baseAvatarId });
      const { surfaceBaseline: _pinned, ...earlier } = run.manifest;
      const text = JSON.stringify(earlier);
      await writeFile(join(run.directory, 'manifest.json'), text);
      const task = queuedTasks.get(run.queued.body.taskId);
      queuedTasks.set(task.id, { ...task, metadata: { ...task.metadata, castMetaHumanBuildManifestSha256: sha(text) } });
      await run.put(smoother(baseBytes));
      expect((await run.measure()).body).toMatchObject({ status: 'accepted', baseline: { role: 'selected-base' } });
      expect((await request(app).get(`${buildUrl('cast-example')}/${run.queued.body.runId}/surface`)).status).toBe(403);
      queuedTasks.set(task.id, { ...queuedTasks.get(task.id), status: 'completed' });
      expect((await run.measure()).status).toBe(409);
    });
  });

  it('does not queue from non-operator requests, invalid input, or an unusable front/base/provider', async () => {
    expect((await request(app).post(buildUrl('cast-example')).send({ baseAvatarId })).status).toBe(403);
    expect((await post(buildUrl('cast-example'), { baseAvatarId: '../other' })).status).toBe(400);
    expect((await post(buildUrl('cast-example'), { baseAvatarId, sourcePath: '/tmp/invalid.glb' })).status).toBe(400);
    mocks.media.mockResolvedValueOnce([]);
    expect((await post(buildUrl('cast-example'), { baseAvatarId })).status).toBe(409);
    mocks.provider.mockResolvedValueOnce({ id: 'api', type: 'api' });
    expect((await post(buildUrl('cast-example'), { baseAvatarId, provider: 'api' })).status).toBe(409);
    mocks.running.mockReturnValueOnce(false);
    expect((await post(buildUrl('cast-example'), { baseAvatarId })).status).toBe(409);
    expect(mocks.addTask).not.toHaveBeenCalled();
  });

  it('refuses path escapes or missing inputs and discards duplicate task staging', async () => {
    const before = await readdir(runsDir).catch(() => []);
    const outputOutside = join(PATHS.data, 'elsewhere.png');
    await writeFile(outputOutside, png);
    const link = join(PATHS.images, 'outside.png');
    await symlink(outputOutside, link);
    mocks.media.mockResolvedValueOnce([...refs, img('outside.png')]);
    expect((await post(buildUrl('cast-example'), { baseAvatarId })).status).toBe(422);
    expect(mocks.addTask).not.toHaveBeenCalled();
    mocks.addTask.mockResolvedValueOnce({ id: 'task-active', status: 'in_progress', duplicate: true });
    const conflict = await post(buildUrl('cast-example'), { baseAvatarId });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('CAST_METAHUMAN_BUILD_ACTIVE');
    expect(conflict.body.context).toEqual({ taskId: 'task-active', status: 'in_progress' });
    expect(await readdir(runsDir)).toEqual(before);
  });

  it('reports the active Cast MetaHuman build for pending, in_progress, or blocked tasks and enforces host control', async () => {
    const activeUrl = `${buildUrl('cast-example')}/active`;
    const getActive = (id = 'cast-example') => request(app).get(`${buildUrl(id)}/active`).set('Authorization', 'Bearer example-session');

    // Host control is enforced on the GET route.
    expect((await request(app).get(activeUrl)).status).toBe(403);

    // Idle when no tasks exist.
    const idle = await getActive();
    expect(idle.status).toBe(200);
    expect(idle.body).toBeNull();

    // Queue a real build and check pending, in_progress, blocked, and completed transitions.
    const queued = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    expect(queued.status).toBe(202);
    const { taskId, runId } = queued.body;
    const task = queuedTasks.get(taskId);

    for (const status of ['pending', 'in_progress', 'blocked']) {
      queuedTasks.set(taskId, { ...task, status });
      const res = await getActive('cast-example');
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ taskId, runId, status });
    }

    // Another Cast does not see this run.
    const other = await getActive('other-cast');
    expect(other.status).toBe(200);
    expect(other.body).toBeNull();

    // Completed task is no longer active.
    queuedTasks.set(taskId, { ...task, status: 'completed' });
    const done = await getActive('cast-example');
    expect(done.status).toBe(200);
    expect(done.body).toBeNull();
  });

  it('reserves server admission before staging so GET /active reports pending and concurrent POSTs fail 409 without staging', async () => {
    const getActive = (id = 'cast-example') => request(app).get(`${buildUrl(id)}/active`).set('Authorization', 'Bearer example-session');
    const enteredAddTask = Promise.withResolvers();
    const releaseAddTask = Promise.withResolvers();
    mocks.addTask.mockImplementationOnce(async input => {
      enteredAddTask.resolve(input);
      await releaseAddTask.promise;
      const task = buildQueuedTask(input, 'user');
      queuedTasks.set(task.id, { ...task, status: 'pending' });
      return task;
    });

    const firstRequest = Promise.resolve(post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex', direction: 'First request' }));
    const firstInput = await enteredAddTask.promise;
    const firstRunId = firstInput.metadata.castMetaHumanBuildRunId;
    const dirsAfterFirst = await readdir(runsDir);

    // Reservation acquisition emits a scoped staging invalidation for this Cast.
    expect(mocks.emitToOperators).toHaveBeenCalledWith('catalog:metahuman-build-changed', {
      ingredientId: 'cast-example',
      runId: firstRunId,
      phase: 'staging',
    });

    // Before addTask persists the CoS task, GET /active reports explicit staging without a prospective taskId.
    const duringStaging = await getActive('cast-example');
    expect(duringStaging.status).toBe(200);
    expect(duringStaging.body).toEqual({
      taskId: null,
      runId: firstRunId,
      status: 'staging',
    });

    // A concurrent POST for the same Cast is immediately rejected 409 (staging) without creating a second staging dir.
    const emitCountBeforeConcurrent = mocks.emitToOperators.mock.calls.length;
    const concurrent = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex', direction: 'Second racing request' });
    expect(concurrent.status).toBe(409);
    expect(concurrent.body.code).toBe('CAST_METAHUMAN_BUILD_ACTIVE');
    expect(concurrent.body.context).toEqual({
      taskId: null,
      runId: firstRunId,
      status: 'staging',
    });
    expect(await readdir(runsDir)).toEqual(dirsAfterFirst);
    expect(mocks.addTask).toHaveBeenCalledTimes(1);
    expect(mocks.emitToOperators).toHaveBeenCalledTimes(emitCountBeforeConcurrent);

    // Release the first request and confirm it transitions to queued and emits phase: 'queued'.
    releaseAddTask.resolve();
    const firstResponse = await firstRequest;
    expect(firstResponse.status, JSON.stringify(firstResponse.body)).toBe(202);
    expect(firstResponse.body.taskId).toBe(firstInput.id);
    expect(mocks.emitToOperators).toHaveBeenCalledWith('catalog:metahuman-build-changed', {
      ingredientId: 'cast-example',
      runId: firstRunId,
      phase: 'queued',
    });
    expect((await getActive('cast-example')).body).toEqual({
      taskId: firstInput.id,
      runId: firstRunId,
      status: 'pending',
    });

    // If staging fails before addTask, the reservation is released and emits phase: 'released' so viewers reconcile and retries succeed.
    queuedTasks.clear();
    mocks.emitToOperators.mockClear();
    mocks.media.mockResolvedValueOnce([
      ...refs.filter(row => row.mediaKey !== 'front.png'),
      img('missing-front.png', { view: { slot: 'front' } }),
    ]);
    const failedStaging = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    expect(failedStaging.status).toBe(422);
    expect((await getActive('cast-example')).body).toBeNull();
    const stagingEvents = mocks.emitToOperators.mock.calls.filter(([event]) => event === 'catalog:metahuman-build-changed');
    expect(stagingEvents).toEqual([
      ['catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: expect.any(String), phase: 'staging' }],
      ['catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: stagingEvents[0][1].runId, phase: 'released' }],
    ]);

    // If addTask itself throws, the reservation is also released with phase: 'released' and retries succeed.
    mocks.emitToOperators.mockClear();
    mocks.addTask.mockRejectedValueOnce(new Error('Transient queue error'));
    const failed = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    expect(failed.status).toBe(500);
    expect((await getActive('cast-example')).body).toBeNull();
    const addTaskFailureEvents = mocks.emitToOperators.mock.calls.filter(([event]) => event === 'catalog:metahuman-build-changed');
    expect(addTaskFailureEvents).toEqual([
      ['catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: expect.any(String), phase: 'staging' }],
      ['catalog:metahuman-build-changed', { ingredientId: 'cast-example', runId: addTaskFailureEvents[0][1].runId, phase: 'released' }],
    ]);
    const retried = await post(buildUrl('cast-example'), { baseAvatarId, provider: 'codex' });
    expect(retried.status, JSON.stringify(retried.body)).toBe(202);
  });
});
