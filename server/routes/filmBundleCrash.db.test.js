// test-memo: never — crash-recovery phases depend on external disposable fixtures and SIGKILL orchestration.
/** A disposable worker dies after history/files publish and before the work commit. */
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const phase = process.env.PORTOS_BUNDLE_CRASH_PHASE;
const root = process.env.PORTOS_BUNDLE_CRASH_ROOT;
const title = process.env.PORTOS_BUNDLE_CRASH_TITLE;
const boundary = process.env.PORTOS_BUNDLE_CRASH_BOUNDARY || 'before-commit';
if (phase && (!root || !basename(root).startsWith('portos-film-crash-') || !/^Fictional film crash [a-f0-9-]{36}$/.test(title || '')
  || !['kill', 'retry'].includes(phase) || !['before-commit', 'after-commit'].includes(boundary) || !existsSync(join(root, '.portos-bundle-crash-fixture')) || process.env.PGDATABASE !== 'portos_test')) {
  throw new Error('Crash fixture requires its disposable marker and portos_test');
}
const fixture = vi.hoisted(() => ({ root: '', importPg: false, kill: false, inserted: false }));
vi.mock('../lib/db.js', async original => {
  const actual = await original();
  return { ...actual, withTransaction: async (...args) => {
    const result = await actual.withTransaction(...args);
    if (fixture.kill && fixture.inserted && process.env.PORTOS_BUNDLE_CRASH_BOUNDARY === 'after-commit') {
      writeFileSync(join(process.env.PORTOS_BUNDLE_CRASH_ROOT, 'reached-publication'), 'work transaction committed');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});
const proxy = actual => {
  const wrapped = makePathsProxy(actual, { dataRoot: () => fixture.root });
  return { ...wrapped, PATHS: new Proxy({}, { get: (_target, key) => wrapped.PATHS[key] }) };
};
vi.mock('../lib/paths.js', async original => proxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'fictional-film-crash-install', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../lib/pgFileFacade.js', async original => ({ ...await original(), isFileBackend: () => !fixture.importPg }));
vi.mock('../services/writersRoom/db.js', async original => {
  const actual = await original();
  return { ...actual, persistWorkTx: async (...args) => {
    const result = await actual.persistWorkTx(...args);
    if (fixture.kill) fixture.inserted = true;
    if (fixture.kill && boundary === 'before-commit') {
      writeFileSync(join(root, 'reached-publication'), 'work inserted inside transaction');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});

const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Film crash recovery', health.connected, health.error);
if (ready && phase) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const { createWork, ensureWorkMediaCollection } = await import('../services/writersRoom/local.js');
const { addItem, getCollection } = await import('../services/mediaCollections.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { default: routes } = await import('./writersRoom.js');

afterAll(async () => {
  if (ready && phase === 'retry') {
    const works = (await query('SELECT id FROM writers_room_works WHERE title = $1', [title])).rows.map(row => row.id);
    await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [works]);
    await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [works]);
    await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'work' AND ref_id = ANY($1)", [works]);
  }
  await close();
});

it.skipIf(!ready || !phase)('recovers Film collection history after the publishing process is killed', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/writers-room', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/writers-room`;
  const sourceVideo = Buffer.from('fictional crash-recovery video');
  try {
    if (phase === 'kill') {
      fixture.root = join(root, 'source');
      await mkdir(PATHS.videos, { recursive: true });
      await writeFile(join(PATHS.videos, 'source.mp4'), sourceVideo);
      await mutateVideoHistory(rows => [...rows, { id: 'fictional-source', filename: 'source.mp4', prompt: 'Fictional clip', createdAt: '2026-01-01T00:00:00.000Z' }], { stampOrigin: false });
      const work = await createWork({ title, kind: 'screenplay' });
      const collection = await ensureWorkMediaCollection(work.id);
      await addItem(collection.id, { kind: 'video', ref: 'fictional-source' });
      const exported = await fetch(`${base}/works/${work.id}/film-bundle-stream`);
      expect(exported.status).toBe(200);
      await writeFile(join(root, 'fixture.zip'), Buffer.from(await exported.arrayBuffer()));
    }
    fixture.root = join(root, 'destination');
    await mkdir(PATHS.data, { recursive: true });
    fixture.importPg = true;
    if (phase === 'kill') {
      await mutateVideoHistory(rows => [...rows, { id: 'fictional-source', filename: 'unrelated.mp4', prompt: 'Existing', createdAt: '2026-02-01T00:00:00.000Z' }], { stampOrigin: false });
      fixture.kill = true;
    }
    const zip = await readFile(join(root, 'fixture.zip'));
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'film.zip'); return fetch(`${base}/works/import-film-bundle`, { method: 'POST', body: form }); };
    if (phase === 'kill') { await upload(); throw new Error('Expected the test worker to be killed'); }
    expect(phase).toBe('retry');
    expect(await readFile(join(root, 'reached-publication'), 'utf8')).toBe(boundary === 'after-commit'
      ? 'work transaction committed' : 'work inserted inside transaction');
    const committed = (await query('SELECT id FROM writers_room_works WHERE title = $1', [title])).rows;
    expect(committed).toHaveLength(boundary === 'after-commit' ? 1 : 0);
    const partial = await readHistorySnapshot();
    expect(partial).toHaveLength(2);
    expect(partial.find(row => row.id === 'fictional-source')).toMatchObject({ filename: 'unrelated.mp4', prompt: 'Existing' });
    const restoredVideo = partial.find(row => row.id !== 'fictional-source');
    expect(await readFile(join(PATHS.videos, restoredVideo.filename))).toEqual(sourceVideo);
    const response = await upload();
    const imported = await response.json();
    expect(response.status, JSON.stringify(imported)).toBe(201);
    if (boundary === 'after-commit') {
      expect(imported.work.id).toBe(committed[0].id);
      expect(imported.report.reusedImport).toBe(true);
    }
    const collection = await getCollection(imported.work.mediaCollectionId);
    expect(collection.items).toEqual([expect.objectContaining({ kind: 'video', ref: restoredVideo.id })]);
    expect((await (await upload()).json()).work.id).toBe(imported.work.id);
    expect(await readHistorySnapshot()).toHaveLength(2);
    expect((await query('SELECT id FROM writers_room_works WHERE title = $1', [title])).rows).toEqual([{ id: imported.work.id }]);
  } finally { await closeLoopbackServer(server); }
}, 30000);
