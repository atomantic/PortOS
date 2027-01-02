// test-memo: never — crash-recovery phases depend on external disposable fixtures and SIGKILL orchestration.
/** Separate test-runner invocations exercise a real process death during publication. */
import { createHash } from 'node:crypto';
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
if (phase && (!root || !basename(root).startsWith('portos-daw-crash-') || !/^Fictional crash bundle [a-f0-9-]{36}$/.test(title || '')
  || !['kill', 'retry'].includes(phase) || !['before-commit', 'after-commit'].includes(boundary) || !existsSync(join(root, '.portos-bundle-crash-fixture')) || process.env.PGDATABASE !== 'portos_test')) {
  throw new Error('Crash fixture requires its disposable marker and portos_test');
}
const fixture = vi.hoisted(() => ({ kill: false, inserted: false }));
vi.mock('../lib/db.js', async original => {
  const actual = await original();
  return { ...actual, withTransaction: async (...args) => {
    const result = await actual.withTransaction(...args);
    if (fixture.kill && fixture.inserted && process.env.PORTOS_BUNDLE_CRASH_BOUNDARY === 'after-commit') {
      writeFileSync(join(process.env.PORTOS_BUNDLE_CRASH_ROOT, 'reached-publication'), 'session transaction committed');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});
const proxy = actual => makePathsProxy(actual, { dataRoot: join(root || '/nonexistent-portos-crash-fixture', 'data') });
vi.mock('../lib/fileUtils.js', async original => proxy(await original()));
vi.mock('../lib/paths.js', async original => proxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'fictional-crash-install', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false,
    createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});
vi.mock('../services/dawSessions/db.js', async original => {
  const actual = await original();
  return { ...actual, createImported: async (...args) => {
    const result = await actual.createImported(...args);
    if (fixture.kill) fixture.inserted = true;
    if (fixture.kill && boundary === 'before-commit') {
      writeFileSync(join(root, 'reached-publication'), 'session inserted inside transaction');
      process.kill(process.pid, 'SIGKILL');
    }
    return result;
  } };
});

const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('DAW crash recovery', health.connected, health.error);
if (ready && phase) await ensureSchema();
const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack } = await import('../services/tracks/index.js');
const { default: routes } = await import('./daw.js');

afterAll(async () => {
  if (ready && phase === 'retry') {
    const records = await query('SELECT id FROM daw_sessions WHERE title = $1 UNION ALL SELECT id FROM tracks WHERE title = $1', [title]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [records.rows.map(row => row.id)]);
    await query('DELETE FROM daw_sessions WHERE title = $1', [title]);
    await query('DELETE FROM tracks WHERE title = $1', [title]);
  }
  await close();
});

it.skipIf(!ready || !phase)('recovers a DAW import after the publishing process is killed', async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  const audio = Buffer.from('fictional crash-recovery audio');
  try {
    if (phase === 'kill') {
      await mkdir(PATHS.music, { recursive: true });
      await writeFile(join(PATHS.music, 'crash-source.wav'), audio);
      const track = await createTrack({ title, audioFilename: 'crash-source.wav' });
      const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title, lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take',
          audioFilename: 'crash-source.wav', sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
      expect(created.status).toBe(201);
      const session = await created.json();
      const exported = await fetch(`${base}/sessions/${session.id}/bundle-stream`);
      expect(exported.status).toBe(200);
      await writeFile(join(root, 'fixture.zip'), Buffer.from(await exported.arrayBuffer()));
      await writeFile(join(root, 'source-session'), session.id);
      await query('DELETE FROM record_audit WHERE record_id = $1', [track.id]);
      await query('DELETE FROM tracks WHERE id = $1', [track.id]);
      fixture.kill = true;
    }
    const zip = await readFile(join(root, 'fixture.zip'));
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'fixture.zip'); return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form }); };
    if (phase === 'kill') {
      await upload();
      throw new Error('Expected the test worker to be killed');
    }
    expect(phase).toBe('retry');
    expect(await readFile(join(root, 'reached-publication'), 'utf8')).toBe(boundary === 'after-commit'
      ? 'session transaction committed' : 'session inserted inside transaction');
    const committedTracks = (await query('SELECT id FROM tracks WHERE title = $1', [title])).rows;
    const committedSessions = (await query('SELECT id FROM daw_sessions WHERE title = $1', [title])).rows;
    expect(committedTracks).toHaveLength(boundary === 'after-commit' ? 1 : 0);
    expect(committedSessions).toHaveLength(boundary === 'after-commit' ? 2 : 1);
    expect(committedSessions).toContainEqual({ id: await readFile(join(root, 'source-session'), 'utf8') });
    const hash = createHash('sha256').update(audio).digest('hex');
    expect(await readFile(join(PATHS.music, `bundle-${hash}.wav`))).toEqual(audio);
    const response = await upload();
    const imported = await response.json();
    expect(response.status, JSON.stringify(imported)).toBe(201);
    if (boundary === 'after-commit') expect(committedSessions).toContainEqual({ id: imported.id });
    expect((await (await upload()).json()).id).toBe(imported.id);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [title])).rows).toHaveLength(1);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [title])).rows).toHaveLength(2);
  } finally { await closeLoopbackServer(server); }
}, 30000);
