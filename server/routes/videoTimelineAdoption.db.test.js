import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { cleanupTempDataRoots, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { checkHealth, ensureSchema, query, close } from '../lib/db.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const fixture = vi.hoisted(() => ({ fail: false }));
vi.mock('../lib/paths.js', async original => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('timeline-adopt-db-') });
});
vi.mock('../lib/fileUtils.js', async original => {
  const { makePathsProxy, lazyTempDataRoot } = await import('../lib/mockPathsDataRoot.js');
  return makePathsProxy(await original(), { dataRoot: () => lazyTempDataRoot('timeline-adopt-db-') });
});
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false, createPgFileFacade: options => actual.createPgFileFacade({ ...options, isFile: () => false }) };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
vi.mock('../services/creativeDirector/local.js', async original => ({ ...await original(), listProjects: async () => [] }));
vi.mock('../services/videoGen/history.js', async original => ({ ...await original(), readHistorySnapshot: async () => [] }));
vi.mock('../services/writersRoom/db.js', async original => {
  const actual = await original();
  return { ...actual, persistWorkTx: async (...args) => {
    const result = await actual.persistWorkTx(...args);
    if (fixture.fail) throw Error('injected DB rollback');
    return result;
  } };
});
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Timeline adoption', health.connected, health.error);
if (ready) await ensureSchema();
const { PATHS } = await import('../lib/paths.js');
const { previewTimelineAdoption, adoptTimelineAsFilm } = await import('../services/videoTimeline/filmAdoption.js');
const { getWorkForSync } = await import('../services/writersRoom/sync.js');
const { getProject } = await import('../services/videoTimeline/local.js');
const ownerIds = [];
afterAll(async () => {
  if (ready) {
    await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [ownerIds]);
    await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [ownerIds]);
  }
  cleanupTempDataRoots();
  await close();
});

it.skipIf(!ready)('rolls back a failed owner insert, then reuses identical published draft on retry and exposes only local Film metadata', async () => {
  const id = randomUUID();
  const project = { id, name: 'Fictional cut', schemaVersion: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', segments: [], clips: [], overlays: [], audio: { clipVolume: 1, tracks: [] } };
  const path = join(PATHS.data, 'video-projects.json');
  const bytes = JSON.stringify([project]);
  await mkdir(PATHS.data, { recursive: true });
  await writeFile(path, bytes);
  const preview = await previewTimelineAdoption(id);
  ownerIds.push(preview.filmId);
  fixture.fail = true;
  await expect(adoptTimelineAsFilm(id, preview.revision)).rejects.toThrow('injected DB rollback');
  fixture.fail = false;
  expect(await readFile(path, 'utf8')).toBe(bytes);
  expect((await query('SELECT id FROM writers_room_works WHERE id = $1', [preview.filmId])).rowCount).toBe(0);
  const adopted = await adoptTimelineAsFilm(id, preview.revision);
  expect(adopted).toEqual({ filmId: preview.filmId, projectId: id });
  const row = (await query('SELECT data FROM writers_room_works WHERE id = $1', [preview.filmId])).rows[0];
  expect(row.data.timelineImport).toEqual({ projectId: id });
  expect(await getWorkForSync(preview.filmId)).toBeNull();
  expect((await getProject(id)).source).toMatchObject({ workId: preview.filmId, adoptedTimeline: true, independent: true });
  expect(await adoptTimelineAsFilm(id, preview.revision)).toEqual(adopted);
  expect((await query('SELECT id FROM writers_room_draft_versions WHERE work_id = $1', [preview.filmId])).rowCount).toBe(1);
});

it.skipIf(!ready)('rejects a case-equivalent existing database owner without creating its canonical duplicate', async () => {
  const id = randomUUID();
  const project = { id, name: 'Fictional cut', schemaVersion: 2, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z', segments: [], clips: [], overlays: [], audio: { clipVolume: 1, tracks: [] } };
  const path = join(PATHS.data, 'video-projects.json');
  await writeFile(path, JSON.stringify([project]));
  const preview = await previewTimelineAdoption(id);
  const alias = preview.filmId.toUpperCase();
  ownerIds.push(alias, preview.filmId);
  const { writeWork } = await import('../services/writersRoom/db.js');
  await writeWork({ id: alias, title: 'Conflicting owner', kind: 'screenplay', status: 'drafting', drafts: [] });
  await expect(previewTimelineAdoption(id)).rejects.toMatchObject({ code: 'FILM_ADOPTION_CONFLICT' });
  await expect(adoptTimelineAsFilm(id, preview.revision)).rejects.toMatchObject({ code: 'FILM_ADOPTION_CONFLICT' });
  expect((await query('SELECT id FROM writers_room_works WHERE id = $1', [preview.filmId])).rowCount).toBe(0);
  expect((await getProject(id)).source).toBeUndefined();
});
