vi.mock('../instanceIdentity.js', () => ({ ensureInstanceId: vi.fn(async () => 'example-owner'), getInstanceId: vi.fn(async () => 'example-owner') }));
/**
 * Postgres-backed round-trip for the Creative Director DB store.
 *
 * Like catalogDB.db.test.js, this needs a live PostgreSQL with the schema applied.
 * If no DB is reachable (CI, fresh checkout), it SKIPS cleanly rather than
 * failing red. When a DB IS reachable it exercises the full project lifecycle
 * (create → treatment → scene patch → run append/update → delete) and a
 * concurrent-write race (the reason the DB backend uses SELECT … FOR UPDATE),
 * tearing its rows back out so the suite is repeatable.
 *
 * mediaCollections.createCollection is mocked so createProject doesn't need the
 * full media stack — we only care about the project row here.
 */

import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';

vi.mock('../mediaCollections.js', () => ({
  createCollection: vi.fn(async () => ({ id: 'col-test' })),
}));

const syncCounter = vi.hoisted(() => ({ baseHash: 0 }));
vi.mock('../../lib/conflictJournal.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    maybeJournalBeforeOverwrite: vi.fn(async () => {}),
    setSyncBaseHash: vi.fn(async () => { syncCounter.baseHash += 1; }),
    flushBaseHashes: vi.fn(async () => {}),
  };
});

let dbReady = false;
let skipReason = '';
{
  const health = await checkHealth().catch((e) => ({ connected: false, error: e?.message }));
  if (!health.connected) {
    skipReason = `Postgres not reachable (${health.error || 'no connection'})`;
  } else {
    await ensureSchema().catch(() => {});
    const _recheck = await checkHealth().catch(() => ({}));
    // hasSchema is the memory-schema flag; ensureSchema also creates our table.
    // Probe the table directly so we don't couple to the memory schema state.
    const probe = await query(
      `SELECT EXISTS(SELECT 1 FROM information_schema.tables WHERE table_name = 'creative_director_projects') AS ok`,
    ).catch(() => ({ rows: [{ ok: false }] }));
    if (probe.rows?.[0]?.ok) dbReady = true;
    else skipReason = 'creative_director_projects table not present';
  }
}

const runDb = requireDbOrSkip('services/creativeDirector/projectsDB.db.test', dbReady, skipReason);

const CREATE_INPUT = {
  name: 'DB round-trip', aspectRatio: '1:1', quality: 'draft', modelId: 'm', targetDurationSeconds: 9,
};
const TREATMENT = {
  logline: 'A ball bounces.', synopsis: 'It bounces a lot.',
  scenes: [{ sceneId: 'scene-1', order: 0, intent: 'bounce', prompt: 'a bouncing ball', durationSeconds: 3 }],
};

describe.skipIf(!runDb)('projectsDB round-trip', () => {
  const created = [];
  let db;
  // Import AFTER the skip gate so a no-DB run never touches the pool.
  beforeAll(async () => { db = await import('./projectsDB.js'); });

  afterAll(async () => {
    for (const id of created) {
      await query(`DELETE FROM creative_director_projects WHERE id = $1`, [id]).catch(() => {});
    }
    await close();
  });

  it('pages live projects in SQL with the same order and total as the full list', async () => {
    for (const name of ['Page one', 'Page two', 'Page three']) {
      created.push((await db.createProject({ ...CREATE_INPUT, name })).id);
    }
    const full = await db.listProjects();
    const page = await db.listProjectPage({ limit: 2, offset: 1 });
    expect(page).toMatchObject({ total: full.length, limit: 2, offset: 1 });
    expect(page.items.map((p) => p.id)).toEqual(full.slice(1, 3).map((p) => p.id));
    expect((await db.listProjectPage({ limit: 2, offset: full.length + 5 })).items).toEqual([]);
  });

  it('persists owner review mutations and reloads duplicate actions without another change', async () => {
    const p = await db.createProject({ ...CREATE_INPUT, workspace: 'video', targetDurationSeconds: 60 });
    created.push(p.id);
    const next = await db.mutateVideoProject(p.id, current => ({ project: { ...current,
      videoReview: { feedback: [{ stage: 'script-shot-plan', action: 'feedback', rating: 'up', revision: 'example-revision' }] },
    }, result: true }));
    expect(next.result).toBe(true);
    expect((await db.getProject(p.id)).videoReview.feedback[0].rating).toBe('up');
    const duplicate = await db.mutateVideoProject(p.id, current => ({ project: current, result: false, skipPersist: true }));
    expect(duplicate.result).toBe(false);
    expect(duplicate.project.videoOwnerInstanceId).toBe('example-owner');
  });

  it('persists Video draft preferences and prevents removing the workspace barrier', async () => {
    const p = await db.createProject({
      name: 'Example short', workspace: 'video', modelId: '', aspectRatio: '16:9',
      quality: 'draft', targetDurationSeconds: 60,
    });
    created.push(p.id);
    expect(p.videoDraft.checkpoints).toEqual(['script-shot-plan', 'references', 'rough-cut', 'final-cut']);
    const videoDraft = {
      ...p.videoDraft, durationRange: { min: 60, max: 180 },
      sources: [{ kind: 'universe', id: 'example-universe', revision: 'r1' }],
      audio: { providerId: 'example-audio', model: 'example-model' },
    };
    await db.updateProject(p.id, { userStory: 'Example brief', videoDraft });
    expect(await db.getProject(p.id)).toMatchObject({
      id: p.id, workspace: 'video', status: 'draft', userStory: 'Example brief', videoDraft,
    });
    await expect(db.updateProject(p.id, { workspace: undefined })).rejects.toThrow('workspace cannot be changed');
  });

  it('round-trips and clears cognitive effort through create and patch', async () => {
    const pin = { providerId: 'example-agent', model: 'example-model', effort: 'high' };
    const p = await db.createProject({ ...CREATE_INPUT, modelOverrides: { plan: pin } });
    created.push(p.id);
    expect((await db.getProject(p.id)).modelOverrides.plan).toEqual(pin);
    await db.updateProject(p.id, { modelOverrides: { plan: { ...pin, effort: null } } });
    expect((await db.getProject(p.id)).modelOverrides.plan).toEqual({ providerId: pin.providerId, model: pin.model });
    await db.updateProject(p.id, { modelOverrides: {} });
    expect((await db.getProject(p.id)).modelOverrides).toEqual({});
  });

  it('creates, reads back, and lists a project (lossless shape)', async () => {
    const p = await db.createProject(CREATE_INPUT);
    created.push(p.id);
    expect(p.id).toMatch(/^cd-/);
    expect(p.status).toBe('draft');
    expect(p.collectionId).toBe('col-test');

    const fetched = await db.getProject(p.id);
    expect(fetched).toEqual(p);

    const list = await db.listProjects();
    expect(list.some((x) => x.id === p.id)).toBe(true);
  });

  // A legacy/partial write can leave the JSONB without an `id` while the PK
  // column still has one. Reads used to hand that record out id-less, and the
  // Creative Director grid then rendered a card keyed on `undefined` that
  // linked to /creative-director/undefined/overview (start/pause/delete all
  // acting on `undefined`). Reads must backfill from the authoritative column.
  it('backfills a missing JSONB id from the primary-key column', async () => {
    const id = 'cd-legacy-no-json-id';
    created.push(id);
    // Deliberately write `data` WITHOUT an id to reproduce the bad row.
    await query(
      `INSERT INTO creative_director_projects (id, status, data, created_at, updated_at, deleted)
       VALUES ($1, 'draft', $2::jsonb, now(), now(), FALSE)`,
      [id, JSON.stringify({ name: 'Legacy row', status: 'draft' })],
    );

    const fetched = await db.getProject(id);
    expect(fetched.id).toBe(id);
    expect(fetched.name).toBe('Legacy row'); // the spread must not drop fields

    const all = await db.listProjects();
    expect(all.find((p) => p.name === 'Legacy row')?.id).toBe(id);
  });

  it('rejects persistence when the project id is missing', async () => {
    await expect(db.persist(query, { name: 'Missing id' })).rejects.toMatchObject({ code: 'PROJECT_ID_MISSING' });
  });

  it('same-updatedAt re-push does not persist or rewrite the base hash', async () => {
    const remote = {
      id: 'cd-same-timestamp', name: 'Same', status: 'draft', runs: [],
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      deleted: false, deletedAt: null,
    };
    created.push(remote.id);
    await db.mergeProjectsFromSync([remote]);
    const before = await query(`SELECT xmin::text AS version FROM creative_director_projects WHERE id = $1`, [remote.id]);
    syncCounter.baseHash = 0;

    expect(await db.mergeProjectsFromSync([remote])).toEqual({ applied: false, count: 0 });
    const after = await query(`SELECT xmin::text AS version FROM creative_director_projects WHERE id = $1`, [remote.id]);
    expect(after.rows[0].version).toBe(before.rows[0].version);
    expect(syncCounter.baseHash).toBe(0);
  });

  // #4148 — the batch-by-id read the Creative Commission detail page uses so it
  // doesn't list every project on the install.
  it('batch-fetches by id, skipping unknown ids and tombstoned projects', async () => {
    const a = await db.createProject(CREATE_INPUT);
    const b = await db.createProject(CREATE_INPUT);
    const gone = await db.createProject(CREATE_INPUT);
    created.push(a.id, b.id, gone.id);
    await db.deleteProject(gone.id);

    const batch = await db.getProjectsByIds([a.id, 'cd-does-not-exist', gone.id, b.id]);
    expect(batch.map((p) => p.id).sort()).toEqual([a.id, b.id].sort());

    expect(await db.getProjectsByIds([])).toEqual([]);
    // includeDeleted opts the tombstone back in (the sync/GC read shape).
    const withDeleted = await db.getProjectsByIds([gone.id], { includeDeleted: true });
    expect(withDeleted.map((p) => p.id)).toEqual([gone.id]);

    await db.updateProject(a.id, { status: 'paused', failureReason: 'Needs a model' });
    const statuses = await db.getProjectStatusesByIds([a.id, 'cd-does-not-exist', gone.id, b.id]);
    // The store orders by (created_at, id), so same-millisecond creates follow the random ids.
    const inStoreOrder = [a, b].sort((x, y) => x.createdAt.localeCompare(y.createdAt) || x.id.localeCompare(y.id));
    expect(statuses).toEqual(inStoreOrder.map(({ id }) => (id === a.id
      ? { id, status: 'paused', failureReason: 'Needs a model' }
      : { id, status: 'draft', failureReason: null })));
    expect(await db.getProjectStatusesByIds([])).toEqual([]);
  });

  it('applies a treatment and patches a scene', async () => {
    const p = await db.createProject(CREATE_INPUT);
    created.push(p.id);
    const withTreatment = await db.setTreatment(p.id, TREATMENT);
    expect(withTreatment.status).toBe('rendering');
    expect(withTreatment.treatment.scenes[0].status).toBe('pending');

    const updatedScene = await db.updateScene(p.id, 'scene-1', { status: 'rendering', renderedJobId: 'job-1' });
    expect(updatedScene).toMatchObject({ status: 'rendering', renderedJobId: 'job-1' });
    const reread = await db.getProject(p.id);
    expect(reread.treatment.scenes[0].renderedJobId).toBe('job-1');
  });

  it('appends and updates runs; unknown runId returns null', async () => {
    const p = await db.createProject(CREATE_INPUT);
    created.push(p.id);
    const run = await db.recordRun(p.id, { kind: 'treatment', status: 'running' });
    expect(run.runId).toBeTruthy();

    const done = await db.updateRun(p.id, run.runId, { status: 'completed' });
    expect(done.status).toBe('completed');

    const missing = await db.updateRun(p.id, 'no-such-run', { status: 'completed' });
    expect(missing).toBeNull();
  });

  it('deletes a project (and 404s on a missing one)', async () => {
    const p = await db.createProject(CREATE_INPUT);
    const res = await db.deleteProject(p.id);
    expect(res).toEqual({ ok: true });
    expect(await db.getProject(p.id)).toBeNull();
    await expect(db.updateProject(p.id, { name: 'Zombie' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(db.deleteProject(p.id)).rejects.toThrow(/not found/);
  });

  it('serializes concurrent run appends to the same project (no lost update)', async () => {
    const p = await db.createProject(CREATE_INPUT);
    created.push(p.id);
    // Fire 10 concurrent recordRun calls. With SELECT … FOR UPDATE each one
    // sees the prior append, so all 10 survive; a naive read-modify-write would
    // lose most of them.
    await Promise.all(Array.from({ length: 10 }, (_, i) =>
      db.recordRun(p.id, { runId: `r${i}`, kind: 'evaluate', status: 'running' })));
    const reread = await db.getProject(p.id);
    expect(reread.runs).toHaveLength(10);
    expect(new Set(reread.runs.map((r) => r.runId)).size).toBe(10);
  });

  it('projects SQL summaries matching summarizeCreativeDirectorProject and sorts pages by updated', async () => {
    const { summarizeCreativeDirectorProject } = await import('../../lib/creative/creativeDirectorProjectSummary.js');
    const idA = 'cd-summary-parity-a';
    const idB = 'cd-summary-parity-b';
    const idC = 'cd-summary-parity-c';
    created.push(idA, idB, idC);

    const rawA = {
      id: idA,
      name: 'Video Summary Parity',
      status: 'stitching',
      workspace: 'video',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
      aspectRatio: '16:9',
      quality: 'high',
      modelId: 'wan-2.1',
      targetDurationSeconds: 45,
      startingImageFile: 'start.png',
      finalVideoId: null,
      failureReason: null,
      commissionId: 'comm-1',
      renderBackend: { video: { mode: 'grok', modelId: 'grok-v1' } },
      musicBed: { filename: 'bed.wav', durationSec: 32.5, engine: 'musicgen' },
      treatment: {
        logline: 'Heavy logline',
        scenes: [
          { sceneId: 's1', order: 0, status: 'accepted', renderedJobId: 'job-s1' },
          { sceneId: 's2', order: 2, status: 'pending', renderedJobId: '  job-s2  ' },
          'non-object-legacy-entry',
        ],
      },
      plan: { steps: [{ stepId: 'p1', toolName: 'media_enqueueVideoJob', status: 'done', result: { jobId: 'job-plan' } }] },
      runs: [{ runId: 'r1', status: 'completed' }],
      videoDraft: { composition: { snapToBeats: true }, sources: [] },
      videoComposition: { accepted: null, running: { jobId: 'comp-1' } },
      videoRoughCut: { filename: 'rough.mp4' },
      directive: { goal: 'Secret' },
      userStory: 'Long story',
      styleSpec: 'Long style',
      cast: [{ ingredientId: 'c1', name: 'Hero' }],
    };
    const rawB = {
      id: idB,
      name: 'Plan Image Parity',
      status: 'complete',
      createdAt: '2026-09-01T01:00:00.000Z',
      updatedAt: '2026-09-05T00:00:00.000Z',
      aspectRatio: '1:1',
      quality: 'standard',
      modelId: 'local-1',
      targetDurationSeconds: 15,
      plan: {
        steps: [
          { stepId: 'i1', toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: 'img-1' } },
          { stepId: 'i2', toolName: 'media_enqueueImageJob', status: 'done', result: { jobId: 'img-2' } },
        ],
      },
    };
    const rawC = {
      id: idC,
      name: 'Edge Case Parity',
      status: 'draft',
      createdAt: '2026-09-01T02:00:00.000Z',
      updatedAt: '2026-09-02T00:00:00.000Z',
      renderBackend: { video: { mode: '   ' } },
      musicBed: { filename: '  ', durationSec: 10 },
      videoFinalCut: { filename: '   ' },
      videoDraft: { composition: null },
      videoComposition: { accepted: false, running: null },
    };
    await query(
      `INSERT INTO creative_director_projects (id, status, data, created_at, updated_at, deleted)
       VALUES ($1, $2, $3::jsonb, $4, $5, FALSE), ($6, $7, $8::jsonb, $9, $10, FALSE), ($11, $12, $13::jsonb, $14, $15, FALSE)`,
      [
        idA, rawA.status, JSON.stringify(rawA), rawA.createdAt, rawA.updatedAt,
        idB, rawB.status, JSON.stringify(rawB), rawB.createdAt, rawB.updatedAt,
        idC, rawC.status, JSON.stringify(rawC), rawC.createdAt, rawC.updatedAt,
      ],
    );

    const byIds = await db.getProjectSummariesByIds([idA, idB, idC]);
    expect(byIds.find((p) => p.id === idA)).toEqual(summarizeCreativeDirectorProject(rawA));
    expect(byIds.find((p) => p.id === idB)).toEqual(summarizeCreativeDirectorProject(rawB));
    expect(byIds.find((p) => p.id === idC)).toEqual(summarizeCreativeDirectorProject(rawC));

    const allSummaries = await db.listProjectSummaries();
    expect(allSummaries.find((p) => p.id === idA)).toEqual(summarizeCreativeDirectorProject(rawA));

    const page = await db.listProjectPage({ limit: 50, offset: 0, summary: true, sort: 'updated' });
    const idxA = page.items.findIndex((p) => p.id === idA);
    const idxB = page.items.findIndex((p) => p.id === idB);
    expect(idxB).toBeGreaterThanOrEqual(0);
    expect(idxA).toBeGreaterThan(idxB);
    expect(page.items[idxA]).toEqual(summarizeCreativeDirectorProject(rawA));
  });

  it('filters complete and archived projects in SQL before ordering/pagination when statusFilter=in-progress', async () => {
    const doneIds = Array.from({ length: 10 }, (_, i) => `cd-inprog-done-${i}`);
    const archivedId = 'cd-inprog-archived';
    const renderingId = 'cd-inprog-rendering';
    const pausedId = 'cd-inprog-paused';
    const nullStatusId = 'cd-inprog-null-status';
    created.push(...doneIds, archivedId, renderingId, pausedId, nullStatusId);

    const rows = [
      ...doneIds.map((id, i) => ({
        id,
        status: 'complete',
        data: { id, name: `Done ${i}`, status: 'complete', updatedAt: `2029-12-20T${String(20 - i).padStart(2, '0')}:00:00.000Z` },
        updatedAt: `2029-12-20T${String(20 - i).padStart(2, '0')}:00:00.000Z`,
      })),
      {
        id: archivedId,
        status: 'archived',
        data: { id: archivedId, name: 'Archived', status: 'archived', updatedAt: '2029-12-21T00:00:00.000Z' },
        updatedAt: '2029-12-21T00:00:00.000Z',
      },
      {
        id: renderingId,
        status: 'rendering',
        data: { id: renderingId, name: 'Older Rendering', status: 'rendering', updatedAt: '2029-12-10T12:00:00.000Z' },
        updatedAt: '2029-12-10T12:00:00.000Z',
      },
      {
        id: pausedId,
        status: 'paused',
        data: { id: pausedId, name: 'Older Paused', status: 'paused', updatedAt: '2029-12-10T11:00:00.000Z' },
        updatedAt: '2029-12-10T11:00:00.000Z',
      },
      {
        id: nullStatusId,
        status: 'draft',
        data: { id: nullStatusId, name: 'Legacy No Status', updatedAt: '2029-12-10T10:00:00.000Z' },
        updatedAt: '2029-12-10T10:00:00.000Z',
      },
    ];

    for (const row of rows) {
      await query(
        `INSERT INTO creative_director_projects (id, status, data, created_at, updated_at, deleted)
         VALUES ($1, $2, $3::jsonb, $4, $4, FALSE)`,
        [row.id, row.status, JSON.stringify(row.data), row.updatedAt],
      );
    }

    const page = await db.listProjectPage({
      limit: 10,
      offset: 0,
      summary: true,
      sort: 'updated',
      statusFilter: 'in-progress',
    });
    const ids = page.items.map((p) => p.id);
    expect(ids.slice(0, 3)).toEqual([renderingId, pausedId, nullStatusId]);
    for (const excludedId of [...doneIds, archivedId]) {
      expect(ids).not.toContain(excludedId);
    }
    const allInProgress = await db.listProjectSummaries({ statusFilter: 'in-progress' });
    expect(page.total).toBe(allInProgress.length);
  });
});
