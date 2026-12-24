/** HTTP → PostgreSQL → immutable managed bytes; synthetic records only. */
import { afterAll, describe, expect, it, vi } from 'vitest';
import express from '../../lib/http/index.js';
import { readFile, readdir, mkdir, symlink, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { lazyTempDataRoot, makePathsProxy, cleanupTempDataRoots } from '../../lib/mockPathsDataRoot.js';
vi.mock('../../lib/paths.js', async importOriginal =>
  makePathsProxy(await importOriginal(), { dataRoot: () => lazyTempDataRoot('code-animation-production-') }));
// Narrow filesystem seam: one-shot faults for the staged-write and cleanup steps; everything else is real.
const fsFaults = vi.hoisted(() => ({ failSecondWrite: false, refuseOwnedRemoval: false, writes: 0 }));
vi.mock('node:fs/promises', async importOriginal => {
  const real = await importOriginal();
  return {
    ...real,
    open: async (path, flags, ...rest) => {
      const handle = await real.open(path, flags, ...rest);
      if (!fsFaults.failSecondWrite || typeof flags !== 'number' || !(flags & real.constants.O_CREAT)) return handle;
      if (++fsFaults.writes < 2) return handle;
      fsFaults.failSecondWrite = false;
      return {
        writeFile: async () => { throw Object.assign(new Error('synthetic ENOSPC'), { code: 'ENOSPC' }); },
        sync: async () => {}, close: () => handle.close(),
      };
    },
    rm: async (path, ...rest) => {
      if (fsFaults.refuseOwnedRemoval && String(path).includes('revisions')) {
        fsFaults.refuseOwnedRemoval = false;
        throw Object.assign(new Error('synthetic EACCES'), { code: 'EACCES' });
      }
      return real.rm(path, ...rest);
    },
  };
});
vi.mock('./events.js', () => ({ emitCodeAnimationChanged: vi.fn(), emitCodeAnimationFilm: vi.fn() }));
const ratedProductions = vi.hoisted(() => ({ good: [], bad: [] }));
vi.mock('../mediaAnnotations.js', () => ({ listRatedRefs: vi.fn(async (_kind, rating) => ratedProductions[rating]) }));
import { checkHealth, ensureSchema, query, close } from '../../lib/db.js';
import { requireDbOrSkip } from '../../lib/dbTestGate.js';
import { request } from '../../lib/testHelper.js';
import { errorMiddleware } from '../../lib/errorHandler.js';
import { createCodeAnimationPackage } from '../../lib/codeAnimation/package.js';
import { PATHS } from '../../lib/paths.js';
import routes from '../../routes/codeAnimation.js';

const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('codeAnimation/db.test', health.connected, health.error);
if (ready) await ensureSchema();
const ids = [];
afterAll(async () => {
  if (ready && ids.length) await query('DELETE FROM code_animation_projects WHERE id = ANY($1::text[])', [ids]);
  await close(); cleanupTempDataRoots('code-animation-production-');
});
const app = express();
app.use(express.json({ limit: '55mb' })); app.use('/animation', routes); app.use(errorMiddleware);
const get = path => request(app).get('/animation' + path);
const post = (path, body) => request(app).post('/animation' + path).send(body);
const patch = (path, body) => request(app).patch('/animation' + path).send(body);
const manifest = {
  title: 'Synthetic film', brief: { concept: 'A cube hops over a cone.', cast: '', onScreenText: '' },
  styleGuide: 'Graphic shapes', renderer: { kind: 'browser', version: 'synthetic-v1', engine: null },
  format: { width: 1280, height: 720, fps: 24, durationSeconds: 10 }, seed: 42,
  entrypoints: [{ role: 'preview', path: 'src/index.html' }], assets: ['assets/example.bin'], shots: [], events: [],
  audio: { kind: 'silence' }, execution: {
    requested: { harness: 'example', connection: null, mode: 'api', model: 'example-model', effort: 'low' }, effective: null,
  },
};
const pkg = (source = '<html>synthetic</html>') => createCodeAnimationPackage(manifest, [
  { path: 'src/index.html', content: source },
  { path: 'assets/example.bin', encoding: 'base64', content: Buffer.from([0, 1, 2, 255]).toString('base64') },
]);
const localSettings = { providerId: 'example-provider', connectionId: 'example-local', mode: 'cli', model: 'example-model', effort: 'high' };
const create = async extra => {
  const response = await post('/projects', { manifest, localSettings, ...extra });
  expect(response.status).toBe(201); ids.push(response.body.id); return response.body;
};
const imported = async (id, value = pkg()) => {
  const response = await post(`/projects/${id}/import`, value);
  expect(response.status).toBe(201); return response.body;
};

describe.skipIf(!ready)('Production persisted public boundary', () => {
  it('persists film rows beside legacy packages and merges overlapping film settings without losing timeline data', async () => {
    const film = await post('/films', { title: 'Standalone film', timeline: { durationSec: 240, fps: 24 } });
    expect(film.status).toBe(201); ids.push(film.body.id);
    const { codeAnimationFilmOwner } = await import('./films.js');
    const owner = await codeAnimationFilmOwner(film.body.id);
    await Promise.all([owner.writeRecord(() => ({ notes: { s010: { text: 'Warm light' } } })),
      patch(`/films/${film.body.id}`, { title: 'Renamed film' })]);
    const reopened = (await get(`/projects/${film.body.id}`)).body;
    expect(reopened).toMatchObject({ kind: 'film', title: 'Renamed film', film: { timeline: { durationSec: 240, fps: 24 }, notes: { s010: { text: 'Warm light' } } } });
    expect((await get('/projects')).body.items).toEqual(expect.arrayContaining([expect.objectContaining({ id: film.body.id, kind: 'film' })]));
    expect((await patch(`/projects/${film.body.id}`, { budgets: { timeSeconds: 10 } })).status).toBe(409);
    const legacy = await create();
    await query("UPDATE code_animation_projects SET data = data - 'kind' WHERE id = $1", [legacy.id]);
    expect((await get(`/projects/${legacy.id}`)).body.kind).toBe('package');
  });
  it('reopens settings and execution provenance, pages history and exports immutable accepted source separately from new candidates', async () => {
    const project = await create({ referenceIntent: { universeId: 'example-universe', moodBoardId: null, notes: 'Warm light' } });
    const limits = { iterations: 3, timeSeconds: 123, tokens: 4321, renderSeconds: 45, diskBytes: 123456 };
    expect((await patch(`/projects/${project.id}`, { budgets: limits })).status).toBe(200);
    const first = await imported(project.id);
    expect(first).toMatchObject({ executed: false, project: { acceptedRevisionId: null, candidateRevisionId: first.revision.id } });
    expect((await post(`/projects/${project.id}/accept`, { revisionId: first.revision.id })).body.acceptedRevisionId).toBe(first.revision.id);
    const second = await imported(project.id, pkg('<html>new</html>'));
    expect((await get(`/projects/${project.id}`)).body).toMatchObject({ budgets: limits, localSettings, acceptedRevisionId: first.revision.id, candidateRevisionId: second.revision.id });
    const history = (await get(`/projects/${project.id}/history?limit=1`)).body;
    expect(history.items).toHaveLength(1); expect(history.nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(history.items[0]).toMatchObject({ status: 'completed', revisionId: second.revision.id, data: { requested: localSettings, effective: null, stageRunIds: {}, budgets: limits, executed: false } });
    expect((await get(`/projects/${project.id}/revisions/${first.revision.id}/package`)).body).toEqual(pkg());
    const brief = (await get(`/projects/${project.id}/brief`)).body;
    expect(brief).toMatchObject({ budgets: limits, manifest: { execution: { requested: null, effective: null } } });
    expect(JSON.stringify(brief)).not.toMatch(/example-provider|example-local|example-universe|relativePath/);
    expect((await get('/projects?limit=1')).body.items[0]).not.toHaveProperty('manifest');
    await query("INSERT INTO code_animation_project_runs (id, project_id, status, data) VALUES ($1, $2, 'staging', $3)", [randomUUID(), project.id, { executed: false }]);
    expect((await get(`/projects/${project.id}/history`)).body.items.some(run => run.status === 'interrupted' && run.data.executed === false)).toBe(true);
  });

  it('summarizes a finished film from its accepted output without loading the film body', async () => {
    const doneId = randomUUID();
    const openId = randomUUID();
    await query(`INSERT INTO code_animation_projects (id, title, data, updated_at) VALUES
      ($1, 'summary-done', '{"kind":"film","acceptedOutput":{"acceptedAt":"2001-01-03T00:00:00.000Z"}}', '2001-01-03T00:00:05Z'),
      ($2, 'summary-open', '{"kind":"film"}', '2001-01-02T00:00:00Z')`, [doneId, openId]);
    ids.push(doneId, openId);
    const { body } = await get('/projects?kind=film&sort=updated&limit=100');
    const done = body.items.find(item => item.id === doneId);
    expect(done).toMatchObject({ finished: true, finishedAt: '2001-01-03T00:00:00.000Z' });
    expect(done).not.toHaveProperty('data');
    expect(body.items.find(item => item.id === openId)).toMatchObject({ finished: false, finishedAt: null });
  });

  it('lists films only, most recently edited first, with the filtered total and no cursor', async () => {
    const filmIds = [randomUUID(), randomUUID()];
    const packageId = randomUUID();
    await query(`INSERT INTO code_animation_projects (id, title, data, created_at, updated_at) VALUES
      ($1, 'recent-old-film', '{"kind":"film"}', '2001-01-01T00:00:00Z', '9100-01-02T00:00:00Z'),
      ($2, 'recent-new-film', '{"kind":"film"}', '2001-01-01T00:00:00Z', '9100-01-04T00:00:00Z'),
      ($3, 'recent-package', '{}', '2001-01-01T00:00:00Z', '9100-01-05T00:00:00Z')`, [...filmIds, packageId]);
    ids.push(...filmIds, packageId);

    const page = await get('/projects?kind=film&sort=updated&limit=1');
    expect(page.status).toBe(200);
    expect(page.body.items.map(item => item.id)).toEqual([filmIds[1]]);
    expect(page.body.items[0]).toMatchObject({ kind: 'film', title: 'recent-new-film' });
    expect(page.body.total).toBeGreaterThanOrEqual(2);
    expect(page.body.nextCursor).toBeNull();
    const filmsOnly = await get('/projects?kind=film&limit=100');
    expect(filmsOnly.body.items.every(item => item.kind === 'film')).toBe(true);
    expect(filmsOnly.body.total).toBe(page.body.total);
    expect((await get(`/projects?sort=updated&cursor=${encodeURIComponent('abc')}`)).status).toBe(400);
  });

  it('lists only the productions rated good or bad, in both orders, with their own total', async () => {
    const [liked, disliked, unrated] = [randomUUID(), randomUUID(), randomUUID()];
    // Dated far in the past so these rows never sort ahead of a later test's newest-first pages.
    await query(`INSERT INTO code_animation_projects (id, title, data, created_at, updated_at) VALUES
      ($1, 'rated-good', '{"kind":"film"}', '1990-01-01T00:00:00Z', '1990-01-01T00:00:00Z'),
      ($2, 'rated-bad', '{}', '1990-01-02T00:00:00Z', '1990-01-02T00:00:00Z'),
      ($3, 'unrated', '{"kind":"film"}', '1990-01-03T00:00:00Z', '1990-01-03T00:00:00Z')`, [liked, disliked, unrated]);
    ids.push(liked, disliked, unrated);
    ratedProductions.good = [liked];
    ratedProductions.bad = [disliked];
    const good = await get('/projects?rating=good&limit=100');
    expect(good.status).toBe(200);
    expect(good.body).toMatchObject({ items: [expect.objectContaining({ id: liked })], total: 1, nextCursor: null });
    expect((await get('/projects?rating=bad&sort=updated&limit=100')).body.items.map(item => item.id)).toEqual([disliked]);
    expect((await get('/projects?rating=bad&kind=film&limit=100')).body).toMatchObject({ items: [], total: 0 });
    ratedProductions.good = [];
    expect((await get('/projects?rating=good&limit=100')).body).toEqual({ items: [], total: 0, nextCursor: null });
    expect((await get('/projects?rating=meh')).status).toBe(400);
  });

  it('keeps keyset page boundaries stable when newer projects and runs arrive between requests', async () => {
    const project = await create();
    const projectIds = [randomUUID(), randomUUID(), randomUUID()];
    const runIds = [randomUUID(), randomUUID(), randomUUID()];
    const tieTimestamp = '9000-01-01T00:00:00.123456Z';
    const olderTimestamp = '9000-01-01T00:00:00.123455Z';
    await query(`INSERT INTO code_animation_projects (id, title, data, created_at)
      VALUES ($1, 'page-a', '{}', $4), ($2, 'page-b', '{}', $4), ($3, 'page-c', '{}', $5)`, [...projectIds, tieTimestamp, olderTimestamp]);
    await query(`INSERT INTO code_animation_project_runs (id, project_id, status, data, created_at)
      VALUES ($1, $4, 'completed', '{}', $5), ($2, $4, 'completed', '{}', $5), ($3, $4, 'completed', '{}', $6)`, [...runIds, project.id, tieTimestamp, olderTimestamp]);
    ids.push(...projectIds);
    const expectedProjects = [projectIds[0], projectIds[1]].sort().reverse().concat(projectIds[2]);
    const expectedRuns = [runIds[0], runIds[1]].sort().reverse().concat(runIds[2]);

    const firstProjects = await get('/projects?limit=1');
    expect(expectedProjects).toContain(firstProjects.body.items[0].id);
    const traversedProjects = [firstProjects.body.items[0].id];
    const legacyProjectPage = await get('/projects?limit=1&cursor=1');
    expect(legacyProjectPage.body.items[0].id).toBe(expectedProjects[1]);
    expect(legacyProjectPage.body.nextCursor).not.toBe('2');
    const keysetCursor = Buffer.from(JSON.stringify(['9000-01-01 00:00:00.123456+00', expectedProjects[0]])).toString('base64url');
    expect((await get(`/projects?limit=1&cursor=${keysetCursor}`)).body.items[0].id).toBe(expectedProjects[1]);
    const invalidDateCursor = Buffer.from(JSON.stringify(['2026-02-31 00:00:00+00', expectedProjects[0]])).toString('base64url');
    const invalidDatePage = await get(`/projects?limit=1&cursor=${invalidDateCursor}`);
    expect(invalidDatePage.status).toBe(400);
    expect(invalidDatePage.body.code).toBe('INVALID_CURSOR');
    const insertedProjectId = randomUUID();
    await query(`INSERT INTO code_animation_projects (id, title, data, created_at) VALUES ($1, 'newer', '{}', '9001-01-01T00:00:00Z')`, [insertedProjectId]);
    ids.push(insertedProjectId);
    let projectCursor = firstProjects.body.nextCursor;
    while (projectCursor) {
      const next = await get(`/projects?limit=1&cursor=${encodeURIComponent(projectCursor)}`);
      traversedProjects.push(...next.body.items.map(item => item.id));
      projectCursor = next.body.nextCursor;
    }
    expect(traversedProjects.filter(id => expectedProjects.includes(id))).toEqual(expectedProjects);

    const firstHistory = await get(`/projects/${project.id}/history?limit=1`);
    expect(expectedRuns).toContain(firstHistory.body.items[0].id);
    const traversedRuns = [firstHistory.body.items[0].id];
    await query(`INSERT INTO code_animation_project_runs (id, project_id, status, data, created_at)
      VALUES ($1, $2, 'completed', '{}', '9001-01-01T00:00:00Z')`, [randomUUID(), project.id]);
    let historyCursor = firstHistory.body.nextCursor;
    while (historyCursor) {
      const next = await get(`/projects/${project.id}/history?limit=1&cursor=${encodeURIComponent(historyCursor)}`);
      traversedRuns.push(...next.body.items.map(item => item.id));
      historyCursor = next.body.nextCursor;
    }
    expect(traversedRuns.filter(id => expectedRuns.includes(id))).toEqual(expectedRuns);
    expect(firstHistory.body.items[0]).not.toHaveProperty('cursorCreatedAt');
  });

  it('gives overlapping imports distinct owned destinations and rejects stale or cross-project acceptance', async () => {
    const project = await create();
    const [a, b] = await Promise.all([imported(project.id), imported(project.id)]);
    expect(a.revision.storage.relativePath).not.toBe(b.revision.storage.relativePath);
    for (const revision of [a.revision, b.revision]) {
      expect(await readFile(join(PATHS.data, revision.storage.relativePath, 'src/index.html'), 'utf8')).toBe('<html>synthetic</html>');
    }
    const current = (await get(`/projects/${project.id}`)).body.candidateRevisionId;
    const stale = current === a.revision.id ? b.revision.id : a.revision.id;
    expect((await post(`/projects/${project.id}/accept`, { revisionId: stale })).status).toBe(409);
    expect((await post(`/projects/${project.id}/accept`, { revisionId: current })).status).toBe(200);
    const other = await create();
    expect((await post(`/projects/${other.id}/accept`, { revisionId: current })).status).toBe(404);
  });

  it('refuses unsafe packages, symlinks and cumulative disk overflow while retaining accepted work', async () => {
    const project = await create();
    const first = await imported(project.id);
    await post(`/projects/${project.id}/accept`, { revisionId: first.revision.id });
    const value = pkg(); value.files[0].path = '../escape.html';
    expect((await post(`/projects/${project.id}/import`, value)).status).toBe(400);
    expect((await patch(`/projects/${project.id}`, { budgets: { ...project.budgets, diskBytes: first.revision.totalBytes - 1 } })).status).toBe(409);
    await patch(`/projects/${project.id}`, { budgets: { ...project.budgets, diskBytes: first.revision.totalBytes } });
    expect((await post(`/projects/${project.id}/import`, pkg())).status).toBe(409);
    expect((await get(`/projects/${project.id}`)).body).toMatchObject({ acceptedRevisionId: first.revision.id, candidateRevisionId: null });
    expect((await get(`/projects/${project.id}/history`)).body.items.some(run => run.status === 'failed')).toBe(true);

    const linked = await create();
    const parent = join(PATHS.data, 'code-animations', 'projects', linked.id);
    const outside = join(PATHS.data, 'synthetic-outside');
    await mkdir(parent); await mkdir(outside);
    await symlink(outside, join(parent, 'revisions'), process.platform === 'win32' ? 'junction' : 'dir');
    expect((await post(`/projects/${linked.id}/import`, pkg())).status).toBe(409);
    expect((await get(`/projects/${linked.id}`)).body.candidateRevisionId).toBeNull();
    const file = join(PATHS.data, first.revision.storage.relativePath, 'src/index.html');
    await rm(file); await writeFile(join(outside, 'example.html'), '<html>outside</html>');
    await symlink(join(outside, 'example.html'), file);
    expect((await get(`/projects/${project.id}/revisions/${first.revision.id}/package`)).status).toBe(409);
    await rm(file); await writeFile(file, '<html>changed</html>');
    expect((await get(`/projects/${project.id}/revisions/${first.revision.id}/package`)).status).toBe(409);
  });

  describe('failed import disk reservations', () => {
    // Same-length sources, so every import reserves the same byte count.
    const variant = char => pkg(`<html>syntheti${char}</html>`);
    const revisionsDir = projectId => join(PATHS.data, 'code-animations', 'projects', projectId, 'revisions');
    const reservations = async projectId => (await query(
      "SELECT status, (data->>'reservedBytes')::int AS reserved FROM code_animation_project_runs WHERE project_id = $1 ORDER BY created_at, id", [projectId])).rows;
    const revisionCount = async projectId =>
      Number((await query('SELECT COUNT(*) AS n FROM code_animation_project_revisions WHERE project_id = $1', [projectId])).rows[0].n);
    const armFaults = faults => Object.assign(fsFaults, { failSecondWrite: false, refuseOwnedRemoval: false, writes: 0 }, faults);
    // Accepted + candidate revisions exist; budget leaves room for exactly one more same-size import.
    const seeded = async () => {
      const project = await create();
      const accepted = await imported(project.id, variant('A'));
      await post(`/projects/${project.id}/accept`, { revisionId: accepted.revision.id });
      const candidate = await imported(project.id, variant('B'));
      const bytes = accepted.revision.totalBytes;
      expect((await patch(`/projects/${project.id}`, { budgets: { ...project.budgets, diskBytes: bytes * 3 } })).status).toBe(200);
      return { project, accepted, candidate, bytes };
    };
    const expectPointers = async ({ project, accepted, candidate }) =>
      expect((await get(`/projects/${project.id}`)).body).toMatchObject({ acceptedRevisionId: accepted.revision.id, candidateRevisionId: candidate.revision.id });

    it('keeps the full reservation when a write failure is followed by a refused cleanup, so retries cannot exceed the budget', async () => {
      const state = await seeded();
      const { project, bytes } = state;
      armFaults({ failSecondWrite: true, refuseOwnedRemoval: true });
      expect((await post(`/projects/${project.id}/import`, variant('C'))).status).toBe(500);
      expect((await reservations(project.id)).at(-1)).toEqual({ status: 'failed', reserved: bytes });
      expect(await revisionCount(project.id)).toBe(2);
      await expectPointers(state);
      const dirsBefore = await readdir(revisionsDir(project.id));
      expect(dirsBefore).toHaveLength(3);
      // The partial first file is still on disk and still owned by the failed run.
      const failed = (await get(`/projects/${project.id}/history`)).body.items.find(run => run.status === 'failed');
      expect((await readdir(join(PATHS.data, failed.data.relativePath, 'assets'))).length + (await readdir(join(PATHS.data, failed.data.relativePath, 'src'))).length).toBeGreaterThan(0);
      for (let attempt = 0; attempt < 3; attempt++) {
        expect((await post(`/projects/${project.id}/import`, variant('D'))).status).toBe(409);
      }
      expect(await readdir(revisionsDir(project.id))).toEqual(dirsBefore);
      expect((await reservations(project.id)).reduce((sum, run) => sum + run.reserved, 0)).toBe(bytes * 3);
    });

    it('releases the reservation after a confirmed cleanup, and when no owned directory was ever created', async () => {
      const state = await seeded();
      const { project, bytes } = state;
      armFaults({ failSecondWrite: true });
      expect((await post(`/projects/${project.id}/import`, variant('C'))).status).toBe(500);
      expect((await reservations(project.id)).at(-1)).toEqual({ status: 'failed', reserved: 0 });
      expect(await readdir(revisionsDir(project.id))).toHaveLength(2);
      await expectPointers(state);
      const retry = await post(`/projects/${project.id}/import`, variant('D'));
      expect(retry.status).toBe(201);
      expect(retry.body.revision.totalBytes).toBe(bytes);

      const linked = await create();
      const outside = join(PATHS.data, 'synthetic-outside-reservation');
      const parent = join(PATHS.data, 'code-animations', 'projects', linked.id);
      await mkdir(parent, { recursive: true }); await mkdir(outside, { recursive: true });
      await symlink(outside, join(parent, 'revisions'), process.platform === 'win32' ? 'junction' : 'dir');
      expect((await post(`/projects/${linked.id}/import`, pkg())).status).toBe(409);
      expect((await reservations(linked.id)).at(-1)).toEqual({ status: 'failed', reserved: 0 });
    });

    it('retains the staged tree and reservation when publication fails, rolls back the revision, and publishes a clean control import', async () => {
      const state = await seeded();
      const { project, bytes } = state;
      const trigger = `code_animation_fail_${project.id.replaceAll('-', '')}`;
      await query(`CREATE OR REPLACE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic publish failure'; END $$`);
      await query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON code_animation_project_revisions
        FOR EACH ROW WHEN (NEW.project_id = '${project.id}') EXECUTE FUNCTION ${trigger}()`);
      try {
        expect((await post(`/projects/${project.id}/import`, variant('C'))).status).toBe(500);
      } finally {
        await query(`DROP TRIGGER IF EXISTS ${trigger} ON code_animation_project_revisions`);
        await query(`DROP FUNCTION IF EXISTS ${trigger}()`);
      }
      expect((await reservations(project.id)).at(-1)).toEqual({ status: 'failed', reserved: bytes });
      expect(await revisionCount(project.id)).toBe(2);
      expect(await readdir(revisionsDir(project.id))).toHaveLength(3);
      await expectPointers(state);
      // The retained tree still counts against the budget until the operator raises it.
      expect((await post(`/projects/${project.id}/import`, variant('D'))).status).toBe(409);
      expect((await patch(`/projects/${project.id}`, { budgets: { ...project.budgets, diskBytes: bytes * 4 } })).status).toBe(200);
      const control = await imported(project.id, variant('D'));
      expect(await revisionCount(project.id)).toBe(3);
      expect((await get(`/projects/${project.id}`)).body).toMatchObject({ acceptedRevisionId: state.accepted.revision.id, candidateRevisionId: control.revision.id });
      expect((await get(`/projects/${project.id}/revisions/${control.revision.id}/package`)).body).toEqual(variant('D'));
    });
  });
});
