// test-memo: never — crash-recovery phases depend on external disposable fixtures and SIGKILL orchestration.
/** Kills a disposable Music Video import at its PostgreSQL publication boundary. */
import { existsSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { makePathsProxy, mockNoPeers, mockNoPeerSync } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';

const phase = process.env.PORTOS_BUNDLE_CRASH_PHASE, root = process.env.PORTOS_BUNDLE_CRASH_ROOT, title = process.env.PORTOS_BUNDLE_CRASH_TITLE;
const boundary = process.env.PORTOS_BUNDLE_CRASH_BOUNDARY || 'before-commit';
const variant = process.env.PORTOS_BUNDLE_CRASH_VARIANT || 'code';
if (phase && (!root || !basename(root).startsWith('portos-music-video-crash-') || !/^Fictional music video crash [a-f0-9-]{36}$/.test(title || '')
  || !['kill', 'retry'].includes(phase) || !['before-commit', 'after-commit'].includes(boundary) || !['code', 'document'].includes(variant) || !existsSync(join(root, '.portos-bundle-crash-fixture')) || process.env.PGDATABASE !== 'portos_test')) {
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
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false, createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});
vi.mock('../services/musicVideo/projects/projectsDB.js', async original => {
  const actual = await original();
  return { ...actual, createImportedMusicVideoRecord: async (...args) => {
    const value = await actual.createImportedMusicVideoRecord(...args);
    if (fixture.kill) fixture.inserted = true;
    if (fixture.kill && process.env.PORTOS_BUNDLE_CRASH_BOUNDARY !== 'after-commit') {
      writeFileSync(join(process.env.PORTOS_BUNDLE_CRASH_ROOT, 'reached-publication'), 'project inserted inside transaction');
      process.kill(process.pid, 'SIGKILL');
    }
    return value;
  } };
});
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'fictional-music-video-crash-install', UNKNOWN_INSTANCE_ID: 'unknown' }));
const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('Music Video crash recovery', health.connected, health.error);
if (ready && phase) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const projects = await import('../services/musicVideo/projects/projectsDB.js');
const { mutateVideoHistory, readHistorySnapshot } = await import('../services/videoGen/history.js');
const { getCollection, musicVideoCollectionId } = await import('../services/mediaCollections.js');
const { default: routes } = await import('./musicVideo/index.js');
afterAll(async () => { await close(); });

it.skipIf(!ready || !phase)('recovers a Music Video import after an actual worker kill', async () => {
  const app = express(); app.use(express.json()); app.use('/api/music-video', routes); app.use(errorMiddleware);
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/music-video`;
  const video = Buffer.from('fictional music video crash media');
  try {
    if (phase === 'kill') {
      fixture.root = join(root, 'source');
      const project = await projects.createProject({ name: title });
      await mkdir(PATHS.videos, { recursive: true }); await writeFile(join(PATHS.videos, 'source.mp4'), video);
      await mutateVideoHistory(rows => [...rows, { id: 'crash-source', filename: 'source.mp4', createdAt: '2026-01-01T00:00:00.000Z', musicVideoProjectId: project.id }], { stampOrigin: false });
      let composition = { mode: 'code', codeVideo: { sections: [{ id: 's1', source: 'function render(ctx) { ctx.fillRect(0, 0, 1, 1); }' }] } };
      if (variant === 'document') {
        const active = `music-video/${project.id}/composition/doc-active`, draft = `music-video/${project.id}/composition/doc-draft`;
        for (const directory of [active, draft]) {
          const path = join(PATHS.data, ...directory.split('/')); await mkdir(path, { recursive: true });
          await writeFile(join(path, 'index.html'), `<script>globalThis.mustStayInert = '${directory.split('/').at(-1)}'</script>`);
          await writeFile(join(path, 'manifest.json'), JSON.stringify({ version: 1, basis: 'fictional', sections: [], baseDocumentDirectory: active }));
        }
        const pointer = directory => ({ directory, entry: 'index.html', source: { kind: 'generated', name: null }, revisionNotes: [] });
        composition = { mode: 'document', document: pointer(active), documentDraft: pointer(draft) };
      }
      await projects.mutateProjectRecord(project.id, current => ({ project: { ...current, status: 'ready', renderHistoryId: 'crash-source', composition } }));
      const exported = await fetch(`${base}/${project.id}/bundle-stream`); expect(exported.status, await exported.clone().text()).toBe(200);
      await writeFile(join(root, 'fixture.zip'), Buffer.from(await exported.arrayBuffer()));
      await writeFile(join(root, 'source-id'), project.id); fixture.kill = true;
    }
    fixture.root = join(root, 'destination');
    const zip = await readFile(join(root, 'fixture.zip'));
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'music-video.zip'); return fetch(`${base}/import-bundle`, { method: 'POST', body: form }); };
    if (phase === 'kill') { await upload(); throw new Error('Expected the worker to be killed'); }
    expect(await readFile(join(root, 'reached-publication'), 'utf8')).toBe(boundary === 'after-commit' ? 'project transaction committed' : 'project inserted inside transaction');
    const rows = (await query("SELECT id FROM music_video_projects WHERE data->>'name' = $1", [title])).rows;
    expect(rows).toHaveLength(boundary === 'after-commit' ? 2 : 1);
    expect(rows).toContainEqual({ id: await readFile(join(root, 'source-id'), 'utf8') });
    const history = await readHistorySnapshot(); expect(history).toHaveLength(1);
    expect(await readFile(join(PATHS.videos, history[0].filename))).toEqual(video);
    if (variant === 'document') {
      const [id] = await readdir(join(PATHS.data, 'music-video'));
      const directory = join(PATHS.data, 'music-video', id, 'composition');
      const versions = await readdir(directory); expect(versions).toHaveLength(2);
      const contents = await Promise.all(versions.map(version => readFile(join(directory, version, 'index.html'), 'utf8')));
      expect(contents.sort()).toEqual(["<script>globalThis.mustStayInert = 'doc-active'</script>", "<script>globalThis.mustStayInert = 'doc-draft'</script>"]);
    }
    const response = await upload(), result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(201);
    expect(result.project.id).toBe(history[0].musicVideo.projectId);
    expect(result.project.importedCodeInert).toBe(true);
    if (boundary === 'after-commit') expect(result.report.reusedImport).toBe(true);
    if (variant === 'document') {
      expect(await readFile(join(PATHS.data, ...result.project.composition.document.directory.split('/'), 'index.html'), 'utf8')).toContain('doc-active');
      expect(await readFile(join(PATHS.data, ...result.project.composition.documentDraft.directory.split('/'), 'index.html'), 'utf8')).toContain('doc-draft');
      expect((await fetch(`${base}/${result.project.id}/composition/document/playback`)).status).toBe(200);
      expect(await (await fetch(`${base}/${result.project.id}/composition/document/playback`)).json()).toEqual({ native: false, reason: 'imported-source-inert' });
    }
    const collection = await getCollection(musicVideoCollectionId(result.project.id));
    expect(collection.items).toHaveLength(1);
    expect((await (await upload()).json()).project.id).toBe(result.project.id);
    expect(await getCollection(musicVideoCollectionId(result.project.id))).toEqual(collection);
    expect(await readHistorySnapshot()).toHaveLength(1);
  } finally { await closeLoopbackServer(server); }
}, 30000);
