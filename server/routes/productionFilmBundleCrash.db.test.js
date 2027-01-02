// test-memo: never — crash-recovery phases depend on external disposable fixtures and SIGKILL orchestration.
/** Kills a disposable Production Film import worker inside its database transaction. */
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const phase = process.env.PORTOS_BUNDLE_CRASH_PHASE, root = process.env.PORTOS_BUNDLE_CRASH_ROOT, title = process.env.PORTOS_BUNDLE_CRASH_TITLE;
const boundary = process.env.PORTOS_BUNDLE_CRASH_BOUNDARY || 'before-commit';
if (phase && (!root || !basename(root).startsWith('portos-production-crash-') || !/^Fictional production crash [a-f0-9-]{36}$/.test(title || '')
  || !['kill', 'retry'].includes(phase) || !['before-commit', 'after-commit'].includes(boundary) || !existsSync(join(root, '.portos-bundle-crash-fixture')) || process.env.PGDATABASE !== 'portos_test')) {
  throw new Error('Crash fixture requires its disposable marker and portos_test');
}
const fixture = vi.hoisted(() => ({ root: '', kill: false, inserted: false }));
vi.mock('../lib/db.js', async original => {
  const actual = await original();
  return { ...actual, withTransaction: async (...args) => {
    const result = await actual.withTransaction(...args);
    if (fixture.kill && fixture.inserted && process.env.PORTOS_BUNDLE_CRASH_BOUNDARY === 'after-commit') {
      writeFileSync(join(process.env.PORTOS_BUNDLE_CRASH_ROOT, 'reached-publication'), 'project transaction committed');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});
vi.mock('../lib/paths.js', async original => {
  const actual = await original(), wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...actual, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'fictional-production-crash-install', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/codeAnimation/projectStore.js', async original => {
  const actual = await original();
  return { ...actual, createImportedFilmRecord: async (...args) => {
    const result = await actual.createImportedFilmRecord(...args);
    if (fixture.kill) fixture.inserted = true;
    if (fixture.kill && boundary === 'before-commit') {
      writeFileSync(join(root, 'reached-publication'), 'project inserted inside transaction');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});
const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Production Film crash recovery', health.connected, health.error);
if (ready && phase) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const { createFilmProject } = await import('../services/codeAnimation/films.js');
const { mutateFilmProject } = await import('../services/codeAnimation/projectStore.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { default: routes } = await import('./codeAnimationFilms.js');

afterAll(async () => {
  if (ready && phase === 'retry') await query('DELETE FROM code_animation_projects WHERE title = $1', [title]);
  await close();
});

it.skipIf(!ready || !phase)('recovers a Production Film import after an actual worker kill', async () => {
  const app = express(); app.use(express.json()); app.use('/api/code-animation/films', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/code-animation/films`;
  const video = Buffer.from('fictional production crash media');
  try {
    if (phase === 'kill') {
      fixture.root = join(root, 'source');
      const project = await createFilmProject({ title, timeline: { durationSec: 6, fps: 24 } });
      const src = join(PATHS.data, 'code-animation', 'films', project.id, 'src');
      await mkdir(src, { recursive: true }); await mkdir(PATHS.videos, { recursive: true });
      await writeFile(join(src, 'film.py'), "raise RuntimeError('inert')\n");
      await writeFile(join(PATHS.videos, 'source.mp4'), video);
      await mutateVideoHistory(rows => [...rows, { id: 'crash-source', filename: 'source.mp4', createdAt: '2026-01-01T00:00:00.000Z', codeAnimation: { projectId: project.id, kind: 'film' } }], { stampOrigin: false });
      await mutateFilmProject(project.id, () => ({ acceptedOutput: { videoId: 'crash-source', filename: 'source.mp4', thumbnail: null } }));
      const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status).toBe(200);
      await writeFile(join(root, 'fixture.zip'), Buffer.from(await exported.arrayBuffer()));
      await writeFile(join(root, 'source-id'), project.id);
      fixture.kill = true;
    }
    fixture.root = join(root, 'destination');
    const zip = await readFile(join(root, 'fixture.zip'));
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'film.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    if (phase === 'kill') { await upload(); throw new Error('Expected the worker to be killed'); }
    expect(await readFile(join(root, 'reached-publication'), 'utf8')).toBe(boundary === 'after-commit'
      ? 'project transaction committed' : 'project inserted inside transaction');
    const projects = (await query('SELECT id FROM code_animation_projects WHERE title = $1', [title])).rows;
    expect(projects).toHaveLength(boundary === 'after-commit' ? 2 : 1);
    expect(projects).toContainEqual({ id: await readFile(join(root, 'source-id'), 'utf8') });
    const history = await readHistorySnapshot(); expect(history).toHaveLength(1);
    expect(await readFile(join(PATHS.videos, history[0].filename))).toEqual(video);
    const response = await upload(), imported = await response.json();
    expect(response.status, JSON.stringify(imported)).toBe(201);
    expect(imported.project.id).toBe(history[0].codeAnimation.projectId);
    if (boundary === 'after-commit') { expect(projects).toContainEqual({ id: imported.project.id }); expect(imported.report.reusedImport).toBe(true); }
    expect(imported.project.film.importedCodeInert).toBe(true);
    expect((await (await upload()).json()).project.id).toBe(imported.project.id);
    expect(await readHistorySnapshot()).toHaveLength(1);
    expect((await query('SELECT id FROM code_animation_projects WHERE title = $1', [title])).rows).toHaveLength(2);
  } finally { await closeLoopbackServer(server); }
}, 30000);
