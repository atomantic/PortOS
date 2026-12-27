vi.mock('../instanceIdentity.js', () => ({ ensureInstanceId: vi.fn(async () => 'example-owner'), getInstanceId: vi.fn(async () => 'example-owner') }));
/**
 * Creative Director file-backend federation merge (#1564) — soft-delete,
 * LWW merge, tombstone prune, and the conflict-journal + base-hash wiring.
 *
 * Mirrors authors/file.test.js: runs against a tmpdir in the normal (non-DB)
 * suite, so it covers the project-specific sync side effects (`setSyncBaseHash`
 * seeding on insert, `maybeJournalBeforeOverwrite` archiving the losing local
 * version on a true 3-way divergence, soft-delete tombstone, prune eviction)
 * without touching real `data/` or needing Postgres. The Postgres backend shares
 * the same `mergeProjectRecord` decision, so its round-trip in projectsDB.db.test.js
 * doesn't need to re-pin these.
 */

import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'cd-projects-file-test-'));
const writeCounter = vi.hoisted(() => ({ project: 0, baseHash: 0 }));

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT },
    atomicWrite: async (path, data) => {
      if (typeof path === 'string' && path.endsWith('creative-director-projects.json')) writeCounter.project += 1;
      if (typeof path === 'string' && path.endsWith('sync_base_hashes.json')) writeCounter.baseHash += 1;
      return actual.atomicWrite(path, data);
    },
  };
});
// createProject would otherwise spin up the full media stack; we only test the
// federation paths here, none of which create a collection.
vi.mock('../mediaCollections.js', () => ({
  createCollection: vi.fn(async () => ({ id: 'col-test' })),
}));

vi.mock('../universeBuilder/crud.js', () => ({ getUniverse: vi.fn(async () => ({ id: 'example-universe', updatedAt: '2026-09-01T00:00:00.000Z' })) }));
import { getUniverse } from '../universeBuilder/crud.js';
const { getVideoSourceStatus } = await import('./videoSources.js');
const file = await import('./projectsFile.js');
const cj = await import('../../lib/conflictJournal.js');

function reset() {
  rmSync(join(TEST_DATA_ROOT, 'creative-director-projects.json'), { force: true });
  rmSync(join(TEST_DATA_ROOT, 'sharing'), { recursive: true, force: true });
  rmSync(join(TEST_DATA_ROOT, 'conflict-journal'), { recursive: true, force: true });
  cj.__resetBaseHashCacheForTests();
  writeCounter.project = 0;
  writeCounter.baseHash = 0;
}
beforeEach(reset);
afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

const project = (id, extra = {}) => ({
  id,
  name: `P-${id}`,
  status: 'draft',
  createdAt: '2026-06-23T00:00:00.000Z',
  updatedAt: '2026-06-23T00:00:00.000Z',
  styleSpec: '',
  treatment: null,
  runs: [],
  deleted: false,
  deletedAt: null,
  ...extra,
});
const journalEntries = () => cj.conflictJournalStore().loadAll();

const videoTreatment = () => ({
  logline: 'A journey through an imaginary garden.',
  synopsis: 'A visitor follows a trail and returns home.',
  script: 'The visitor enters. Leaves rustle. The visitor returns home.',
  scenes: Array.from({ length: 12 }, (_, order) => ({
    sceneId: `scene-${order}`, order, intent: 'Follow the trail',
    prompt: 'An imaginary garden path', durationSeconds: 10,
  })),
});
const createVideo = () => file.createProject({
  name: 'Example short', workspace: 'video', modelId: '', aspectRatio: '16:9', quality: 'draft',
  targetDurationSeconds: 120, videoDraft: {
    durationRange: { min: 60, max: 180 },
    sources: [{ kind: 'universe', id: 'example-universe', revision: 'revision-1' }],
  },
});

describe('Video treatment artifacts', () => {
  it('rejects backend-incompatible drafts and edits before replacing a saved artifact', async () => {
    const p = await createVideo();
    await file.updateProject(p.id, { renderBackend: { video: { mode: 'reactor' } } });
    await file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 });
    const saved = await file.getProject(p.id);
    const tooShort = videoTreatment();
    tooShort.scenes[0].durationSeconds = 5;
    const tooLong = videoTreatment();
    tooLong.scenes[0].prompt = 'x'.repeat(801);
    const withNegativePrompt = videoTreatment();
    withNegativePrompt.scenes[0].negativePrompt = 'fog, crowds';
    const missingPrior = videoTreatment();
    missingPrior.scenes[0].useContinuationFromPrior = true;
    await expect(file.setTreatment(p.id, tooShort)).rejects.toThrow('incompatible duration');
    await expect(file.setTreatment(p.id, tooLong)).rejects.toThrow('maximum 800 characters');
    await expect(file.setTreatment(p.id, withNegativePrompt)).rejects.toMatchObject({
      code: 'VIDEO_BACKEND_INPUT_UNSUPPORTED', message: expect.stringMatching(/negative prompt \(Reactor\.inc takes none/),
    });
    await expect(file.setTreatment(p.id, missingPrior)).rejects.toThrow('without a prior shot');
    await expect(file.updateScene(p.id, 'scene-0', { prompt: 'x'.repeat(801) })).rejects.toThrow('maximum 800 characters');
    expect(await file.getProject(p.id)).toEqual(saved);
    await file.updateProject(p.id, { renderBackend: { video: { mode: 'grok' } } });
    const rounded = videoTreatment();
    rounded.scenes = Array.from({ length: 15 }, (_, order) => ({ ...rounded.scenes[0], sceneId: `scene-${order}`, order, durationSeconds: 8 }));
    await expect(file.setTreatment(p.id, { ...rounded, productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 })).rejects.toThrow('choose 6, 10 or 15 seconds');
    await file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 });
    expect((await file.getProject(p.id)).treatment.artifact.targetDurationSeconds).toBe(120);
  });

  it('persists a timed two-minute script and stable identities across revised drafts and reloads', async () => {
    const p = await createVideo();
    const treatment = videoTreatment();
    // Input order need not be playback order; IDs remain the cross-artifact key.
    treatment.scenes.reverse();
    await file.setTreatment(p.id, { ...treatment, artifact: { scriptId: 'forged', revision: 99 } });
    const saved = await file.getProject(p.id);
    expect(saved.status).toBe('draft');
    expect(saved.treatment.script).toBe(treatment.script);
    expect(saved.treatment.artifact).toMatchObject({
      scriptId: `script-${p.id}`, revision: 1, targetDurationSeconds: 120, stale: false,
      references: [{ kind: 'universe', id: 'example-universe', revision: 'revision-1', referenceId: 'universe:example-universe', sourceRevision: expect.any(String) }],
    });
    expect(saved.treatment.artifact.shots).toEqual(Array.from({ length: 12 }, (_, i) => ({
      shotId: `shot-scene-${i}`, sceneId: `scene-${i}`, startSeconds: i * 10, endSeconds: (i + 1) * 10, durationSeconds: 10,
    })));
    await file.setTreatment(p.id, { ...treatment, script: 'The visitor takes a different path.' });
    const revised = (await file.getProject(p.id)).treatment;
    expect(revised.artifact).toEqual({ ...saved.treatment.artifact, revision: 2 });
    expect(revised.script).toBe('The visitor takes a different path.');
    const { history: ignoredHistory, ...original } = saved.treatment;
    expect(revised.history).toEqual([original]);
    await file.updateScene(p.id, 'scene-0', { prompt: 'A different path through a moonlit garden' });
    const edited = (await file.getProject(p.id)).treatment;
    expect(edited.artifact.revision).toBe(3);
    expect(edited.history.map(value => value.artifact.revision)).toEqual([1, 2]);
    expect(edited.history[1].script).toBe(revised.script);
    expect(edited.history[1].scenes).toEqual(revised.scenes);
    expect(edited.history.every(value => !('history' in value))).toBe(true);
    await file.updateScene(p.id, 'scene-0', { status: 'accepted' });
    expect((await file.getProject(p.id)).treatment.history).toEqual(edited.history);
    const reference = revised.artifact.references[0];
    expect((await getVideoSourceStatus(await file.getProject(p.id))).artifact[0].revisionChanged).toBe(false);
    getUniverse.mockResolvedValueOnce({ id: 'example-universe', updatedAt: '2026-09-02T00:00:00.000Z' });
    expect((await getVideoSourceStatus(await file.getProject(p.id))).artifact[0].revisionChanged).toBe(true);
    expect((await file.getProject(p.id)).treatment.artifact.references[0]).toEqual(reference);
    getUniverse.mockResolvedValueOnce({ id: 'example-universe' });
    expect((await getVideoSourceStatus(await file.getProject(p.id))).artifact[0].revisionChanged).toBeNull();
  });

  it('rejects ambiguous scene identities, ordering and a mismatched duration without replacing the saved artifact', async () => {
    const p = await createVideo();
    await file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 });
    const saved = await file.getProject(p.id);
    const duplicateId = videoTreatment();
    duplicateId.scenes[1].sceneId = duplicateId.scenes[0].sceneId;
    const duplicateOrder = videoTreatment();
    duplicateOrder.scenes[1].order = 0;
    const wrongDuration = videoTreatment();
    wrongDuration.scenes[0].durationSeconds = 9;
    const writesBefore = writeCounter.project;
    await expect(file.setTreatment(p.id, { ...videoTreatment(), script: undefined })).rejects.toThrow('require a production script');
    await expect(file.setTreatment(p.id, duplicateId)).rejects.toThrow('unique sceneId');
    await expect(file.setTreatment(p.id, duplicateOrder)).rejects.toThrow('unique sceneId');
    await expect(file.setTreatment(p.id, wrongDuration)).rejects.toThrow('exact target of 120s');
    expect(writeCounter.project).toBe(writesBefore);
    expect(await file.getProject(p.id)).toEqual(saved);
    await file.updateProject(p.id, { videoDraft: { ...p.videoDraft, sources: [...p.videoDraft.sources, ...p.videoDraft.sources] } });
    await expect(file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 })).rejects.toThrow('unique kind and id');
    expect((await file.getProject(p.id)).treatment).toEqual({ ...saved.treatment, artifact: { ...saved.treatment.artifact, stale: true }, scenes: saved.treatment.scenes.map(scene => ({ ...scene, workRevision: (scene.workRevision || 0) + 1 })) });
  });

  it('versions creative shot changes and marks changed draft context stale until a new compilation', async () => {
    const p = await createVideo();
    await file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 });
    await file.updateScene(p.id, 'scene-0', { status: 'rendering' });
    expect((await file.getProject(p.id)).treatment.artifact.revision).toBe(1);
    await file.updateScene(p.id, 'scene-0', { prompt: 'An imaginary garden at dusk' });
    expect((await file.getProject(p.id)).treatment.artifact.revision).toBe(2);
    await file.updateProject(p.id, { name: 'A new title' });
    expect((await file.getProject(p.id)).treatment.artifact.stale).toBe(false);
    const videoDraft = { ...p.videoDraft, sources: [{ kind: 'universe', id: 'example-universe', revision: 'revision-2' }] };
    await file.updateProject(p.id, { videoDraft });
    const stale = (await file.getProject(p.id)).treatment.artifact;
    expect(stale).toMatchObject({ stale: true, revision: 2, references: [{ revision: 'revision-1' }] });
    await file.setTreatment(p.id, { ...videoTreatment(), productionRevision: (await file.getProject(p.id)).videoWorkRevision || 0 });
    expect((await file.getProject(p.id)).treatment.artifact).toMatchObject({ stale: false, revision: 3, references: [{ revision: 'revision-2' }] });
  });
});

describe('projectsFile federation merge', () => {
  it('bounds Video targets on create and range edits and preserves them across reload', async () => {
    const p = await file.createProject({ name: 'Example short', workspace: 'video', modelId: '', aspectRatio: '16:9', quality: 'draft', targetDurationSeconds: 240, videoDraft: { durationRange: { min: 60, max: 180 } } });
    expect(p.targetDurationSeconds).toBe(180);
    await file.updateProject(p.id, { targetDurationSeconds: 120 });
    await file.updateProject(p.id, { name: 'Revised short', videoDraft: { ...p.videoDraft, durationRange: { min: 60, max: 150 } } });
    expect((await file.getProject(p.id)).targetDurationSeconds).toBe(120);
    await file.updateProject(p.id, { videoDraft: { ...p.videoDraft, durationRange: { min: 130, max: 150 } } });
    expect((await file.getProject(p.id)).targetDurationSeconds).toBe(130);
    const legacy = await file.createProject({ name: 'Legacy project', modelId: '', aspectRatio: '16:9', quality: 'draft', targetDurationSeconds: 240 });
    expect((await file.getProject(legacy.id)).targetDurationSeconds).toBe(240);
  });

  it('keeps the saved plan and completed results when a replan removes a required producer', async () => {
    const p = await file.createProject({ name: 'Example production', modelId: 'example', aspectRatio: '16:9', quality: 'draft', targetDurationSeconds: 60 });
    const producer = { stepId: 'source', toolName: 'pipeline_createSeries' };
    const consumer = { stepId: 'consumer', toolName: 'pipeline_generateStage', dependsOn: ['source'] };
    await file.setPlan(p.id, { steps: [producer, consumer] });
    await file.updatePlanStep(p.id, 'source', { status: 'done', result: { id: 'example-series' } });
    const saved = await file.getProject(p.id);
    const writesBefore = writeCounter.project;
    await expect(file.setPlan(p.id, { steps: [consumer] })).rejects.toThrow('Unknown dependency: source');
    expect(writeCounter.project).toBe(writesBefore);
    expect(await file.getProject(p.id)).toEqual(saved);
    const revised = await file.setPlan(p.id, { steps: [consumer, producer] });
    expect(revised.plan.replanRounds).toBe(1);
    expect(revised.plan.steps[1]).toMatchObject({ status: 'done', result: { id: 'example-series' } });
  });

  it('persists Video draft preferences and prevents removing the workspace barrier', async () => {
    const p = await file.createProject({
      name: 'Example short', workspace: 'video', modelId: '', aspectRatio: '16:9',
      quality: 'draft', targetDurationSeconds: 60,
    });
    expect(p.videoDraft.checkpoints).toEqual(['script-shot-plan', 'references', 'rough-cut', 'final-cut']);
    const videoDraft = {
      ...p.videoDraft, durationRange: { min: 60, max: 180 },
      sources: [{ kind: 'universe', id: 'example-universe', revision: 'r1' }],
      audio: { providerId: 'example-audio', model: 'example-model' },
    };
    await file.updateProject(p.id, { userStory: 'Example brief', videoDraft });
    expect(await file.getProject(p.id)).toMatchObject({
      id: p.id, workspace: 'video', status: 'draft', userStory: 'Example brief', videoDraft,
    });
    await expect(file.updateProject(p.id, { workspace: undefined })).rejects.toThrow('workspace cannot be changed');
  });

  it('round-trips and clears cognitive effort through create and patch', async () => {
    const pin = { providerId: 'example-agent', model: 'example-model', effort: 'high' };
    const p = await file.createProject({ name: 'Example', modelId: 'example', aspectRatio: '1:1', quality: 'draft', targetDurationSeconds: 9, modelOverrides: { plan: pin } });

    expect((await file.getProject(p.id)).modelOverrides.plan).toEqual(pin);
    await file.updateProject(p.id, { modelOverrides: { plan: { ...pin, effort: null } } });
    expect((await file.getProject(p.id)).modelOverrides.plan).toEqual({ providerId: pin.providerId, model: pin.model });
    await file.updateProject(p.id, { modelOverrides: {} });
    expect((await file.getProject(p.id)).modelOverrides).toEqual({});
  });

  it('inserts a remote project and seeds its base hash', async () => {
    const res = await file.mergeProjectsFromSync([project('cd-1')]);
    expect(res).toEqual({ applied: true, count: 1 });
    expect(await file.getProject('cd-1')).toMatchObject({ id: 'cd-1' });
    expect(await cj.getSyncBaseHash('creativeDirectorProject', 'cd-1')).toBeTruthy();
  });

  it('journals the losing local version on a true 3-way divergence (both diverged from base)', async () => {
    // Persist a local record, then pin the synced base hash to a THIRD, different
    // version — so both the stored local and the incoming remote differ from base
    // (the 3-way-divergence precondition the journal detects). Mirrors the authors
    // file-backend journaling test.
    const local = project('cd-1', { styleSpec: 'local-edit', updatedAt: '2026-06-23T00:30:00.000Z' });
    await file.mergeProjectsFromSync([local]); // inserts local + seeds base = local's hash
    const base = project('cd-1', { styleSpec: 'common-ancestor', updatedAt: '2026-06-23T00:00:00.000Z' });
    await cj.setSyncBaseHash('creativeDirectorProject', 'cd-1', cj.contentHashForRecord('creativeDirectorProject', base));

    const remoteWinner = project('cd-1', { styleSpec: 'remote-edit', updatedAt: '2026-06-23T01:00:00.000Z' });
    const res = await file.mergeProjectsFromSync([remoteWinner], { source: { via: 'peer-push', peerId: 'peer-A' } });
    expect(res.applied).toBe(true);
    expect((await file.getProject('cd-1')).styleSpec).toBe('remote-edit');

    const entry = (await journalEntries()).find((e) => e.recordKind === 'creativeDirectorProject' && e.recordId === 'cd-1');
    expect(entry).toBeTruthy();
    expect(entry.source.peerId).toBe('peer-A');
    expect(entry.localSnapshot.styleSpec).toBe('local-edit');
    expect(entry.remoteSnapshot.styleSpec).toBe('remote-edit');
  });

  it('older remote loses — local preserved, no write', async () => {
    await file.mergeProjectsFromSync([project('cd-1', { updatedAt: '2026-06-23T02:00:00.000Z', styleSpec: 'keep' })]);
    const res = await file.mergeProjectsFromSync([project('cd-1', { updatedAt: '2026-06-23T01:00:00.000Z', styleSpec: 'stale' })]);
    expect(res).toEqual({ applied: false, count: 0 });
    expect((await file.getProject('cd-1')).styleSpec).toBe('keep');
  });

  it('same-updatedAt re-push is a no-op without project or base-hash writes', async () => {
    const remote = project('cd-1');
    await file.mergeProjectsFromSync([remote]);
    writeCounter.project = 0;
    writeCounter.baseHash = 0;

    expect(await file.mergeProjectsFromSync([remote])).toEqual({ applied: false, count: 0 });
    expect(writeCounter).toEqual({ project: 0, baseHash: 0 });
  });

  it('soft-delete tombstones the project (excluded from live reads, present with includeDeleted)', async () => {
    await file.mergeProjectsFromSync([project('cd-1')]);
    await file.deleteProject('cd-1');
    expect(await file.getProject('cd-1')).toBeNull();
    expect(await file.getProject('cd-1', { includeDeleted: true })).toMatchObject({ id: 'cd-1', deleted: true });
    expect(await file.listProjectIds()).toEqual([]);
    expect(await file.listProjectIds({ includeDeleted: true })).toEqual(['cd-1']);
  });

  it('a newer remote tombstone overwrites a live local project', async () => {
    await file.mergeProjectsFromSync([project('cd-1', { updatedAt: '2026-06-23T00:00:00.000Z' })]);
    await file.mergeProjectsFromSync([project('cd-1', { updatedAt: '2026-06-23T05:00:00.000Z', deleted: true, deletedAt: '2026-06-23T05:00:00.000Z' })]);
    expect(await file.getProject('cd-1')).toBeNull();
    expect(await file.getProject('cd-1', { includeDeleted: true })).toMatchObject({ deleted: true });
  });

  it('rejects user-facing mutators on a tombstoned project (no resurrect-then-push)', async () => {
    await file.mergeProjectsFromSync([project('cd-1')]);
    await file.deleteProject('cd-1');
    await expect(file.updateProject('cd-1', { styleSpec: 'zombie' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(file.setTreatment('cd-1', { logline: 'x', synopsis: 'y', scenes: [] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Still gone (the rejected writes left no trace).
    expect(await file.getProject('cd-1', { includeDeleted: true })).toMatchObject({ deleted: true, styleSpec: '' });
  });

  it('pruneTombstonedProjects hard-removes old tombstones and evicts the base hash', async () => {
    await file.mergeProjectsFromSync([project('cd-1', { updatedAt: '2026-06-23T00:00:00.000Z', deleted: true, deletedAt: '2026-06-23T00:00:00.000Z' })]);
    const res = await file.pruneTombstonedProjects(Date.parse('2030-01-01T00:00:00.000Z'));
    expect(res.pruned).toBe(1);
    expect(await file.getProject('cd-1', { includeDeleted: true })).toBeNull();
    expect(await cj.getSyncBaseHash('creativeDirectorProject', 'cd-1')).toBeNull();
  });
});

describe('createProject collection', () => {
  it('files into a supplied job collection instead of creating one', async () => {
    const { createCollection } = await import('../mediaCollections.js');
    vi.mocked(createCollection).mockClear();
    const p = await file.createProject({ name: 'Daily Video — 2026-11-21', aspectRatio: '16:9', quality: 'draft', modelId: '', targetDurationSeconds: 10, collectionId: 'cdc-job' });
    expect(p.collectionId).toBe('cdc-job');
    expect(createCollection).not.toHaveBeenCalled();
  });
});

describe('listProjectNames', () => {
  it('lists live projects as id and name only, leaving out tombstones', async () => {
    await file.mergeProjectsFromSync([project('cd-live'), project('cd-gone', { deleted: true, deletedAt: '2026-06-24T00:00:00.000Z' })]);
    expect(await file.listProjectNames()).toEqual([{ id: 'cd-live', name: 'P-cd-live' }]);
  });
});

describe('getProjectStatusesByIds', () => {
  it('returns only id, status, and failureReason for matching live projects', async () => {
    await file.mergeProjectsFromSync([
      project('cd-1', { status: 'paused', failureReason: 'Needs a model', styleSpec: 'x'.repeat(2000) }),
      project('cd-2', { status: 'complete' }),
      project('cd-gone', { status: 'failed', failureReason: 'Canceled', deleted: true, deletedAt: '2026-06-24T00:00:00.000Z' }),
    ]);

    expect(await file.getProjectStatusesByIds(['cd-1', 'cd-1', 'cd-2', 'cd-gone', 'cd-missing'])).toEqual([
      { id: 'cd-1', status: 'paused', failureReason: 'Needs a model' },
      { id: 'cd-2', status: 'complete', failureReason: null },
    ]);
    expect(await file.getProjectStatusesByIds([])).toEqual([]);
    expect(await file.getProjectStatusesByIds(['cd-gone'], { includeDeleted: true })).toEqual([
      { id: 'cd-gone', status: 'failed', failureReason: 'Canceled' },
    ]);
  });
});

describe('listProjectPage statusFilter=in-progress', () => {
  it('filters out complete and archived projects before ordering and slicing so newer completed projects never hide older active ones', async () => {
    const completed = Array.from({ length: 10 }, (_, i) => project(`cd-done-${i}`, {
      status: 'complete',
      updatedAt: `2026-07-10T${String(20 - i).padStart(2, '0')}:00:00.000Z`,
    }));
    const archived = project('cd-archived', {
      status: 'archived',
      updatedAt: '2026-07-11T00:00:00.000Z',
    });
    const rendering = project('cd-rendering', {
      status: 'rendering',
      updatedAt: '2026-07-01T12:00:00.000Z',
    });
    const paused = project('cd-paused', {
      status: 'paused',
      updatedAt: '2026-07-01T10:00:00.000Z',
    });
    const noStatus = project('cd-legacy-no-status', {
      status: undefined,
      updatedAt: '2026-07-01T08:00:00.000Z',
    });
    delete noStatus.status;

    await file.mergeProjectsFromSync([...completed, archived, rendering, paused, noStatus]);

    const page = await file.listProjectPage({
      limit: 10,
      offset: 0,
      summary: true,
      sort: 'updated',
      statusFilter: 'in-progress',
    });
    expect(page.total).toBe(3);
    expect(page.items.map((p) => p.id)).toEqual(['cd-rendering', 'cd-paused', 'cd-legacy-no-status']);

    const summaries = await file.listProjectSummaries({ statusFilter: 'in-progress' });
    expect(summaries.map((p) => p.id)).toEqual(['cd-rendering', 'cd-paused', 'cd-legacy-no-status']);
  });
});
