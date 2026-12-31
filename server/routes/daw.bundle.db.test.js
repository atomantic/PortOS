import { randomUUID } from 'node:crypto';
import { createWriteStream, openAsBlob } from 'node:fs';
import { mkdir, open, readFile, readdir, unlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterAll, expect, it, vi } from 'vitest';
import { chromium } from 'playwright-core';
import sharp from 'sharp';
import { resolveTestChrome } from '../../scripts/lib/testChrome.js';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { encodeMidiFile, parseMidiFile } from '../lib/midiFile.js';
import { createZip } from '../lib/zipWriter.js';
import { readZipArchive } from '../lib/zipArchive.js';

const fixture = vi.hoisted(() => ({ failSession: false, failBounce: false, jobs: [] }));
const space = vi.hoisted(() => ({ calls: 0, exhaustAfter: Infinity }));
// Admission (the first statfs of an upload) sees real space; later calls see a full disk once armed.
vi.mock('node:fs/promises', async original => {
  const actual = await original();
  return { ...actual, statfs: async (...args) => (space.calls++ >= space.exhaustAfter ? { bavail: 0, bsize: 4096 } : actual.statfs(...args)) };
});
const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-bundle-db-' });
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../lib/paths.js', async original => makeProxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', () => mockNoPeerSync());
vi.mock('../services/instanceIdentity.js', () => ({ getInstanceId: async () => 'daw-bundle-test', UNKNOWN_INSTANCE_ID: 'unknown' }));
vi.mock('../services/mediaJobQueue/index.js', () => ({
  enqueueJob: async job => { fixture.jobs.push(job); return { jobId: 'fictional-job' }; },
  cancelJob: async () => ({}), getJob: () => null, attachSseClient: () => false,
}));
vi.mock('../lib/pgFileFacade.js', async original => {
  const actual = await original();
  return { ...actual, isFileBackend: () => false,
    createRecordStoreBackendSelector: options => actual.createRecordStoreBackendSelector({ ...options, isTestMode: () => false }) };
});
vi.mock('../services/dawSessions/db.js', async original => {
  const actual = await original();
  return { ...actual, createImported: async (...args) => {
    const result = await actual.createImported(...args);
    if (fixture.failSession) throw new Error('injected failure after session insert');
    return result;
  }, update: async (...args) => {
    const result = await actual.update(...args);
    if (fixture.failBounce) throw new Error('injected failure after bounce history update');
    return result;
  } };
});

const { checkHealth, close, ensureSchema, query } = await import('../lib/db.js');
const health = await checkHealth().catch(error => ({ connected: false, error: error.message }));
const ready = requireDbOrSkip('DAW bundle transaction API', health.connected, health.error);
if (ready) await ensureSchema();
const title = `Fictional DAW transaction ${randomUUID()}`;
const largeTitle = `Fictional large DAW ${randomUUID()}`;
const bounceTitle = `Fictional DAW bounce ${randomUUID()}`;
const linkedTitle = `Fictional linked DAW ${randomUUID()}`;
const legacyTitle = `Fictional legacy DAW ${randomUUID()}`;
const againTitle = `Fictional reimported DAW ${randomUUID()}`;
const trustTitle = `Fictional trusted DAW ${randomUUID()}`;
const { PATHS } = await import('../lib/fileUtils.js');
const { dawBounceJobSchema } = await import('../lib/daw/dawValidation.js');
const { createTrack, buildRenderAppend, mutateTrackRenders } = await import('../services/tracks/index.js');
const { getTrack } = await import('../services/tracks/index.js');
const { createArtist } = await import('../services/artists/index.js');
const { createAlbum, getAlbum, updateAlbum } = await import('../services/albums/index.js');
const { bounceDaw } = await import('../services/dawSessions/bounce.js');
const { findFfmpeg, findFfmpegWithLimiterLatency } = await import('../lib/ffmpeg/discovery.js');
const { runFfmpegProcess } = await import('../lib/ffmpeg/process.js');
const { probeVideoDuration } = await import('../lib/ffmpeg/probe.js');
const { default: routes } = await import('./daw.js');
const { authGate, hostControlRouteGate } = await import('../services/authGate.js');

afterAll(async () => {
  if (ready) {
    const titles = [title, largeTitle, bounceTitle, linkedTitle, legacyTitle, againTitle, trustTitle];
    const records = await query('SELECT id FROM daw_sessions WHERE title = ANY($1) UNION ALL SELECT id FROM tracks WHERE title = ANY($1)', [titles]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [records.rows.map(row => row.id)]);
    await query('DELETE FROM daw_sessions WHERE title = ANY($1)', [titles]);
    await query('DELETE FROM tracks WHERE title = ANY($1)', [titles]);
    const dependencies = await query('SELECT id FROM albums WHERE title = ANY($1) UNION ALL SELECT id FROM artists WHERE name = ANY($1)', [[linkedTitle, againTitle]]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [dependencies.rows.map(row => row.id)]);
    await query('DELETE FROM albums WHERE title = ANY($1)', [[linkedTitle, againTitle]]);
    await query('DELETE FROM artists WHERE name = $1', [linkedTitle]);
    await close();
  }
  cleanup();
});

it.skipIf(!ready)('initializes a legacy project once in PostgreSQL and preserves later edits', async () => {
  const beforeJobs = fixture.jobs.length;
  const ffmpeg = await findFfmpeg();
  expect(ffmpeg).toBeTruthy();
  const audioFilename = `old-${randomUUID()}.wav`;
  await mkdir(PATHS.music, { recursive: true });
  expect((await runFfmpegProcess({ bin: ffmpeg, args: ['-f', 'lavfi', '-i',
    'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, audioFilename)] })).ok).toBe(true);
  const track = await createTrack({ title: legacyTitle });
  await mutateTrackRenders(track.id, (current) => buildRenderAppend(current, {
    audioFilename, engine: 'tonejs', source: 'code-render', durationSec: 1,
    codeProvenance: { language: 'tonejs', source: '// fictional legacy score' },
  }));
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  const send = (path, method, body) => fetch(base + path, {
    method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    const responses = await Promise.all(Array.from({ length: 4 }, () => send('/projects/open-track', 'POST', { trackId: track.id })));
    expect(responses.map(res => res.status)).toEqual([200, 200, 200, 200]);
    const projects = await Promise.all(responses.map(res => res.json()));
    expect(new Set(projects.map(({ id }) => id)).size).toBe(1);
    const path = `/sessions/${projects[0].id}`;
    expect((await send(path, 'PATCH', { bpm: 92 })).status).toBe(200);
    const reopened = await send('/projects/open-track', 'POST', { trackId: track.id });
    expect(await reopened.json()).toMatchObject({ id: projects[0].id, bpm: 92, trackId: track.id });
    const rows = await query('SELECT id FROM daw_sessions WHERE title = $1', [legacyTitle]);
    expect(rows.rows).toEqual([{ id: projects[0].id }]);
    expect(fixture.jobs).toHaveLength(beforeJobs);
  } finally {
    await closeLoopbackServer(server);
  }
});

it.skipIf(!ready)('imports a deleted bundle again, reusing the tracks its first import restored', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const filename = `again-${randomUUID()}.wav`;
  await writeFile(join(PATHS.music, filename), `fictional audio ${filename}`);
  const album = await createAlbum({ title: againTitle });
  const track = await createTrack({ title: againTitle, albumId: album.id, audioFilename: filename });
  await updateAlbum(album.id, { trackIds: [track.id] });
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  const send = (path, method, body) => fetch(base + path, {
    method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body),
  });
  try {
    const created = await send('/sessions', 'POST', { title: againTitle,
      lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take', audioFilename: filename, sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] });
    const source = await created.json();
    expect(created.status, JSON.stringify(source)).toBe(201);
    expect((await send(`/sessions/${source.id}`, 'PATCH', { trackId: track.id })).status).toBe(200);
    const exported = await send(`/sessions/${source.id}/bundle`, 'GET');
    const zip = Buffer.from(await exported.arrayBuffer());
    expect(exported.status, zip.toString('utf8', 0, 500)).toBe(200);
    // Act as an installation that has neither the track nor its album yet.
    await query('DELETE FROM albums WHERE id = $1', [album.id]);
    await query('DELETE FROM tracks WHERE id = $1', [track.id]);
    const upload = async () => {
      const form = new FormData();
      form.append('file', new Blob([zip]), 'again.zip');
      const response = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
      const json = await response.json();
      expect(response.status, JSON.stringify(json)).toBe(201);
      return json;
    };
    const first = await upload();
    expect(first.trackId).not.toBe(track.id);
    expect((await send(`/sessions/${first.id}`, 'PATCH', { bpm: 97 })).status).toBe(200);
    expect(await upload()).toMatchObject({ id: first.id, bpm: 97, revision: 2 });

    expect((await send(`/sessions/${first.id}`, 'DELETE')).status).toBe(200);
    const [again, concurrent] = await Promise.all([upload(), upload()]);
    expect(concurrent).toEqual(again);
    expect(again).toMatchObject({ id: first.id, trackId: first.trackId, revision: 3, bpm: source.bpm });
    expect(again.lanes[0].clips[0].sourceTrackId).toBe(first.trackId);
    expect((await query("SELECT id FROM tracks WHERE title = $1 AND data->>'albumId' = $2", [againTitle, album.id])).rows)
      .toEqual([{ id: first.trackId }]);

    // Still remembered after a second delete.
    expect((await send(`/sessions/${first.id}`, 'DELETE')).status).toBe(200);
    expect(await upload()).toMatchObject({ id: first.id, trackId: first.trackId, revision: 4 });
  } finally {
    await closeLoopbackServer(server);
  }
});

it.skipIf(!ready)('runs imported source only after the explicit trust action, and each new import starts inert', async () => {
  const app = express();
  app.use((req, _res, next) => { if (req.headers['x-test-remote']) Object.defineProperty(req.socket, 'remoteAddress', { value: '192.0.2.10', configurable: true }); next(); });
  app.use(authGate, hostControlRouteGate, express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  const send = (path, method, body, headers = {}) => fetch(base + path, {
    method, headers: { 'content-type': 'application/json', connection: 'close', ...headers }, body: JSON.stringify(body),
  });
  const read = async id => (await fetch(`${base}/sessions/${id}`)).json();
  const importCopy = async id => {
    const exported = await fetch(`${base}/sessions/${id}/bundle`);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()], { type: 'application/zip' }), 'daw.zip');
    const imported = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    expect(imported.status).toBe(201);
    return imported.json();
  };
  const acknowledged = { acknowledgeLocalExecution: true };
  try {
    const authored = await (await send('/sessions', 'POST', { title: trustTitle, lanes: [{ id: 'lane', name: 'Lead', kind: 'synth', clips: [], synthSource: 'export default 1;' }] })).json();
    const imported = await importCopy(authored.id);
    const trustPath = `/sessions/${imported.id}/trust-imported-source`;
    expect(imported.importedCodeInert).toBe(true);
    expect((await send(`/sessions/${imported.id}`, 'PATCH', { importedCodeInert: false })).status).toBe(400);
    expect((await send(trustPath, 'POST', {})).status).toBe(400);
    expect((await send(trustPath, 'POST', acknowledged, { 'x-test-remote': '1' })).status).toBe(403);
    expect(await read(imported.id)).toEqual(imported);
    // A project authored here has nothing to trust, and is left as it was.
    expect((await send(`/sessions/${authored.id}/trust-imported-source`, 'POST', acknowledged)).status).toBe(409);
    expect(await read(authored.id)).toEqual(authored);

    const trusted = await (await send(trustPath, 'POST', acknowledged)).json();
    expect(trusted).toMatchObject({ importedCodeInert: false, bundleImport: imported.bundleImport, lanes: imported.lanes });
    expect(await read(imported.id)).toEqual(trusted);
    expect((await send(trustPath, 'POST', acknowledged)).status).toBe(409);
    // An unchanged re-export is the same archive, which import answers with the existing project.
    expect((await send(`/sessions/${imported.id}`, 'PATCH', { bpm: 96 })).status).toBe(200);
    const copy = await importCopy(imported.id);
    expect(copy.id).not.toBe(imported.id);
    expect(copy.importedCodeInert).toBe(true);
  } finally {
    await closeLoopbackServer(server);
  }
});

it.skipIf(!ready)('retains matching artist and album links and refuses a conflicting album', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const filename = `linked-${randomUUID()}.wav`;
  await writeFile(join(PATHS.music, filename), 'fictional audio');
  const artist = await createArtist({ name: linkedTitle });
  const album = await createAlbum({ title: linkedTitle, artistId: artist.id });
  const track = await createTrack({ title: linkedTitle, artistId: artist.id, albumId: album.id, audioFilename: filename });
  await updateAlbum(album.id, { trackIds: [track.id] });
  const before = await getAlbum(album.id);
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: linkedTitle,
      lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take', audioFilename: filename, sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
    const source = await created.json();
    expect(created.status).toBe(201);
    const exported = await fetch(`${base}/sessions/${source.id}/bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const upload = bytes => { const form = new FormData(); form.append('file', new Blob([bytes]), 'linked.zip'); return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form }); };
    const imported = await upload(zip);
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    expect(result.lanes[0].clips[0].sourceTrackId).toBe(track.id);
    expect((await (await upload(zip)).json()).id).toBe(result.id);
    expect(await getAlbum(album.id)).toEqual(before);
    const entries = readZipArchive(zip);
    const manifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').read().toString());
    manifest.albums[0].title = 'Conflicting album';
    const conflict = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(conflict)).status).toBe(409);
    expect(await getAlbum(album.id)).toEqual(before);
    const missingTrackId = `track-${randomUUID()}`;
    manifest.albums[0] = before;
    manifest.tracks[0].id = missingTrackId;
    manifest.session.lanes[0].clips[0].sourceTrackId = missingTrackId;
    const missingAlbumTrack = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(missingAlbumTrack)).status).toBe(422);
    expect(await getAlbum(album.id)).toEqual(before);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [linkedTitle])).rows).toEqual([{ id: track.id }]);
    manifest.albums = [];
    manifest.tracks[0].albumId = '';
    const artistOnly = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    const recreated = await upload(artistOnly);
    const recreatedSession = await recreated.json();
    expect(recreated.status, JSON.stringify(recreatedSession)).toBe(201);
    const restoredTrackId = recreatedSession.lanes[0].clips[0].sourceTrackId;
    const restored = await query("SELECT data->>'artistId' AS artist_id FROM tracks WHERE id = $1", [restoredTrackId]);
    expect(restored.rows).toEqual([{ artist_id: artist.id }]);
    const missingArtistId = `artist-${randomUUID()}`;
    manifest.artists[0].id = missingArtistId;
    manifest.tracks[0].id = `track-${randomUUID()}`;
    manifest.tracks[0].artistId = missingArtistId;
    manifest.session.lanes[0].clips[0].sourceTrackId = manifest.tracks[0].id;
    const missingArtist = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    fixture.failSession = true;
    expect((await upload(missingArtist)).status).toBe(500);
    expect((await query('SELECT id FROM artists WHERE id = $1', [missingArtistId])).rows).toEqual([]);
    fixture.failSession = false;
    const newArtistResponse = await upload(missingArtist);
    const newArtistSession = await newArtistResponse.json();
    expect(newArtistResponse.status, JSON.stringify(newArtistSession)).toBe(201);
    expect((await query('SELECT data FROM artists WHERE id = $1', [missingArtistId])).rows).toEqual([{ data: manifest.artists[0] }]);
    const newTrack = await query("SELECT data->>'artistId' AS artist_id FROM tracks WHERE id = $1", [newArtistSession.lanes[0].clips[0].sourceTrackId]);
    expect(newTrack.rows).toEqual([{ artist_id: missingArtistId }]);
    expect((await (await upload(missingArtist)).json()).id).toBe(newArtistSession.id);
    const tombstoneId = `artist-${randomUUID()}`;
    const tombstone = { ...manifest.artists[0], id: tombstoneId, deleted: true, deletedAt: '2026-01-01T00:00:00.000Z' };
    await query('INSERT INTO artists (id, name, data, deleted, deleted_at) VALUES ($1, $2, $3::jsonb, true, $4)',
      [tombstoneId, tombstone.name, JSON.stringify(tombstone), tombstone.deletedAt]);
    manifest.artists[0].id = tombstoneId;
    manifest.tracks[0].artistId = tombstoneId;
    const tombstoneBundle = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(tombstoneBundle)).status).toBe(409);
    expect((await query('SELECT data FROM artists WHERE id = $1', [tombstoneId])).rows).toEqual([{ data: tombstone }]);
    const newAlbumId = `album-${randomUUID()}`;
    const sourceTrackId = `track-${randomUUID()}`;
    manifest.artists[0].id = missingArtistId;
    manifest.tracks[0].id = sourceTrackId;
    manifest.tracks[0].artistId = missingArtistId;
    manifest.tracks[0].albumId = newAlbumId;
    manifest.session.lanes[0].clips[0].sourceTrackId = sourceTrackId;
    manifest.albums = [{ ...before, id: newAlbumId, artistId: missingArtistId, trackIds: [sourceTrackId] }];
    const newAlbumBundle = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    fixture.failSession = true;
    expect((await upload(newAlbumBundle)).status).toBe(500);
    expect((await query('SELECT id FROM albums WHERE id = $1', [newAlbumId])).rows).toEqual([]);
    fixture.failSession = false;
    const albumResponse = await upload(newAlbumBundle);
    const albumSession = await albumResponse.json();
    expect(albumResponse.status, JSON.stringify(albumSession)).toBe(201);
    const albumTrackId = albumSession.lanes[0].clips[0].sourceTrackId;
    expect(await getAlbum(newAlbumId)).toEqual({ ...manifest.albums[0], trackIds: [albumTrackId] });
    expect((await query("SELECT data->>'albumId' AS album_id FROM tracks WHERE id = $1", [albumTrackId])).rows).toEqual([{ album_id: newAlbumId }]);
    expect((await (await upload(newAlbumBundle)).json()).id).toBe(albumSession.id);
    const reexported = await fetch(`${base}/sessions/${albumSession.id}/bundle`);
    expect(reexported.status).toBe(200);
    expect((await upload(Buffer.from(await reexported.arrayBuffer()))).status).toBe(201);
    manifest.albums[0].id = `album-${randomUUID()}`;
    manifest.tracks[0].albumId = manifest.albums[0].id;
    manifest.albums[0].trackIds.push(`track-${randomUUID()}`);
    const incompleteAlbum = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(incompleteAlbum)).status).toBe(422);
    expect((await query('SELECT id FROM albums WHERE id = $1', [manifest.albums[0].id])).rows).toEqual([]);
  } finally { fixture.failSession = false; await closeLoopbackServer(server); }
});

it.skipIf(!ready)('round trips a linked album and its tracks outside the session on a clean target', async () => {
  await mkdir(PATHS.music, { recursive: true });
  await mkdir(PATHS.images, { recursive: true });
  const images = [`portrait-${randomUUID()}.png`, `cover-${randomUUID()}.png`];
  const imageBytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  await Promise.all(images.map(file => writeFile(join(PATHS.images, file), imageBytes)));
  const sidecar = images[0].replace('.png', '.metadata.json');
  const provenance = '{"model":"fictional","prompt":"a fictional portrait"}';
  await writeFile(join(PATHS.images, sidecar), provenance);
  const files = [`album-a-${randomUUID()}.wav`, `album-b-${randomUUID()}.wav`];
  await Promise.all(files.map((file, index) => writeFile(join(PATHS.music, file), `fictional album track ${index}`)));
  const artist = await createArtist({ name: linkedTitle, portraitImageUrl: `/data/images/${images[0]}` });
  const album = await createAlbum({ title: linkedTitle, artistId: artist.id, coverImageUrl: `/data/images/${images[1]}` });
  const tracks = [];
  for (const file of files) tracks.push(await createTrack({ title: linkedTitle, artistId: artist.id, albumId: album.id, audioFilename: file }));
  await updateAlbum(album.id, { trackIds: tracks.map(track => track.id) });
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const response = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: linkedTitle,
      lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take', audioFilename: files[0], sourceTrackId: tracks[0].id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
    const session = await response.json();
    expect(response.status).toBe(201);
    const exported = await fetch(`${base}/sessions/${session.id}/bundle-stream`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [[...tracks.map(track => track.id), album.id, artist.id]]);
    await query('DELETE FROM tracks WHERE id = ANY($1)', [tracks.map(track => track.id)]);
    await query('DELETE FROM albums WHERE id = $1', [album.id]);
    await query('DELETE FROM artists WHERE id = $1', [artist.id]);
    await Promise.all(images.map(file => unlink(join(PATHS.images, file))));
    await unlink(join(PATHS.images, sidecar));
    const upload = () => { const form = new FormData(); form.append('file', new Blob([zip]), 'album.zip'); return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form }); };
    await writeFile(join(PATHS.images, images[0]), 'unrelated image');
    expect((await upload()).status).toBe(409);
    expect(await readFile(join(PATHS.images, images[0]), 'utf8')).toBe('unrelated image');
    expect((await query('SELECT id FROM artists WHERE id = $1', [artist.id])).rows).toEqual([]);
    await unlink(join(PATHS.images, images[0]));
    fixture.failSession = true;
    expect((await upload()).status).toBe(500);
    expect((await query('SELECT id FROM artists WHERE id = $1', [artist.id])).rows).toEqual([]);
    expect((await query('SELECT id FROM albums WHERE id = $1', [album.id])).rows).toEqual([]);
    expect((await query("SELECT id FROM tracks WHERE data->>'albumId' = $1", [album.id])).rows).toEqual([]);
    fixture.failSession = false;
    const imported = await upload();
    const restored = await imported.json();
    expect(imported.status, JSON.stringify(restored)).toBe(201);
    const restoredAlbum = await getAlbum(album.id);
    expect(restoredAlbum).toMatchObject({ artistId: artist.id, coverImageUrl: `/data/images/${images[1]}` });
    const restoredArtist = (await query('SELECT data FROM artists WHERE id = $1', [artist.id])).rows[0].data;
    expect(restoredArtist.portraitImageUrl).toBe(`/data/images/${images[0]}`);
    for (const file of images) {
      const bytes = await readFile(join(PATHS.images, file));
      expect(bytes).toEqual(imageBytes);
      expect((await sharp(bytes).metadata())).toMatchObject({ width: 1, height: 1 });
    }
    expect(restored.bundleImport.sourcePortability).toMatchObject({ status: 'limited', limitations: expect.arrayContaining([expect.objectContaining({ code: 'unattributed_bounces' })]) });
    expect(restored.bundleImport.artworkProvenance).toEqual([{ filename: images[0], provenance: [{ filename: sidecar, json: provenance }] }]);
    expect(await readFile(join(PATHS.images, sidecar)).then(() => true, error => error.code === 'ENOENT' ? false : Promise.reject(error))).toBe(false);
    expect(restoredAlbum.trackIds).toHaveLength(2);
    expect(restored.lanes[0].clips[0].sourceTrackId).toBe(restoredAlbum.trackIds[0]);
    for (const [index, id] of restoredAlbum.trackIds.entries()) {
      const track = await getTrack(id);
      expect(track).toMatchObject({ artistId: artist.id, albumId: album.id });
      expect(await readFile(join(PATHS.music, track.audioFilename), 'utf8')).toBe(`fictional album track ${index}`);
    }
    expect((await (await upload()).json()).id).toBe(restored.id);
    const reexport = await fetch(`${base}/sessions/${restored.id}/bundle`);
    expect(reexport.status).toBe(200);
    const entries = readZipArchive(Buffer.from(await reexport.arrayBuffer()));
    const roundTripManifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').read().toString());
    expect(roundTripManifest.assets.find(asset => asset.area === 'images' && asset.filename === images[0]).provenance)
      .toEqual([{ filename: sidecar, json: provenance }]);
  } finally { fixture.failSession = false; await closeLoopbackServer(server); }
});

it.skipIf(!ready)('commits a new bounce and its output track together and bundles their media', async () => {
  const bin = await findFfmpegWithLimiterLatency();
  if (!bin) return;
  await mkdir(PATHS.music, { recursive: true });
  const sourceName = `bounce-source-${randomUUID()}.wav`;
  expect((await runFfmpegProcess({ bin, args: ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=1', join(PATHS.music, sourceName)] })).ok).toBe(true);
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: bounceTitle, lanes: [{ id: 'tone', name: 'Tone', kind: 'audio', clips: [{
        id: 'clip', label: 'Tone', audioFilename: sourceName, startSec: 0, durationSec: 1, outSec: 1,
      }] }] }) });
    expect(created.status).toBe(201);
    const session = await created.json();
    const queued = await fetch(`${base}/sessions/${session.id}/bounce`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ format: 'wav', scope: 'stems', createTrackTitle: bounceTitle }) });
    expect(queued.status).toBe(202);
    const { jobId } = await queued.json();
    const params = fixture.jobs.at(-1).params;
    fixture.failBounce = true;
    await expect(bounceDaw({ jobId, ...params })).rejects.toThrow('injected failure after bounce history update');
    expect((await query('SELECT id FROM tracks WHERE title = $1', [bounceTitle])).rows).toEqual([]);
    expect((await (await fetch(`${base}/sessions/${session.id}`)).json()).bounces).toEqual([]);
    fixture.failBounce = false;
    const bounced = await bounceDaw({ jobId, ...params });
    const saved = await (await fetch(`${base}/sessions/${session.id}`)).json();
    expect(saved.bounces).toEqual([expect.objectContaining({ id: jobId, trackId: bounced.trackId, audioFilename: bounced.audioFilename })]);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [bounceTitle])).rows).toEqual([{ id: bounced.trackId }]);
    const exported = await fetch(`${base}/sessions/${session.id}/bundle-stream`);
    expect(exported.status).toBe(200);
    const zip = await exported.arrayBuffer();
    await query("DELETE FROM record_audit WHERE table_name = 'tracks' AND record_id = $1", [bounced.trackId]);
    await query('DELETE FROM tracks WHERE id = $1', [bounced.trackId]);
    const form = new FormData();
    form.append('file', new Blob([zip]), 'bounce.zip');
    const imported = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    const restored = await imported.json();
    expect(imported.status, JSON.stringify(restored)).toBe(201);
    expect(restored.bounces[0]).toMatchObject({ id: jobId, renderId: bounced.renderId });
    expect(restored.bounces[0].trackId).not.toBe(bounced.trackId);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [bounceTitle])).rows).toEqual([{ id: restored.bounces[0].trackId }]);
    expect(await probeVideoDuration(join(PATHS.music, restored.bounces[0].audioFilename))).toBeCloseTo(1, 2);
    expect(await probeVideoDuration(join(PATHS.music, restored.bounces[0].stems[0].audioFilename))).toBeCloseTo(1, 2);
  } finally {
    fixture.failBounce = false;
    await closeLoopbackServer(server);
  }
}, 30000);

it.skipIf(!ready)('streams a large ZIP64 DAW import and resumes after an injected failure', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const file = await open(join(PATHS.music, 'large-source.wav'), 'wx');
  const fixtureMiB = Math.max(65, Math.min(Number(process.env.PORTOS_BUNDLE_TEST_MIB) || 65, 5120));
  try { await file.truncate(fixtureMiB * 1024 * 1024); } finally { await file.close(); }
  const midi = encodeMidiFile({ tracks: [{ name: 'Fictional keys' }], notes: [{ midi: 64, startSec: 0, durationSec: 0.5 }] });
  await writeFile(join(PATHS.music, 'large-part.mid'), midi);
  const track = await createTrack({ title: largeTitle, audioFilename: 'large-source.wav' });
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use('/data', express.static(PATHS.data));
  app.get('/fixture/:id', (req, res) => res.type('html').send(`<a id="download" href="/api/daw/sessions/${req.params.id}/bundle-stream" download="portos-daw.zip">Export bundle</a><input id="bundle" type="file">`));
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}`;
  let browser;
  try {
    const sourceResponse = await fetch(`${base}/api/daw/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: largeTitle, lanes: [{ id: 'lane', name: 'Fixture', kind: 'audio', clips: [{ id: 'clip', label: 'Fixture',
        audioFilename: 'large-source.wav', sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] },
      { id: 'midi', name: 'Keys', kind: 'midi', midiFilename: 'large-part.mid' }] }) });
    expect(sourceResponse.status).toBe(201);
    const source = await sourceResponse.json();
    const zip = join(PATHS.data, 'large-daw.zip');
    const chrome = process.env.PORTOS_BUNDLE_TEST_NO_BROWSER === '1' ? null : resolveTestChrome();
    let page;
    if (chrome) {
      browser = await chromium.launch({ executablePath: chrome, headless: true, chromiumSandbox: true });
      page = await browser.newPage({ acceptDownloads: true });
      await page.goto(`${base}/fixture/${source.id}`);
      const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
      await download.saveAs(zip);
      await page.locator('#bundle').setInputFiles(zip);
    } else {
      const exported = await fetch(`${base}/api/daw/sessions/${source.id}/bundle-stream`);
      expect(exported.status).toBe(200);
      await pipeline(Readable.fromWeb(exported.body), createWriteStream(zip));
    }
    await query('DELETE FROM tracks WHERE id = $1', [track.id]);
    const upload = async () => {
      if (page) {
        const result = await page.evaluate(async () => {
          const form = new FormData();
          form.append('file', document.querySelector('#bundle').files[0]);
          const response = await fetch('/api/daw/sessions/import-bundle', { method: 'POST', body: form });
          return { status: response.status, body: await response.json() };
        });
        return { status: result.status, json: async () => result.body };
      }
      const form = new FormData();
      form.append('file', await openAsBlob(zip, { type: 'application/zip' }), 'daw.zip');
      return fetch(`${base}/api/daw/sessions/import-bundle`, { method: 'POST', body: form });
    };
    space.calls = 0; space.exhaustAfter = 1;
    const full = await upload();
    space.exhaustAfter = Infinity;
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ code: 'BUNDLE_NO_SPACE', error: expect.stringContaining('stage DAW') });
    fixture.failSession = true;
    expect((await upload()).status).toBe(500);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [largeTitle])).rows).toEqual([]);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [largeTitle])).rows).toEqual([{ id: source.id }]);
    fixture.failSession = false;
    const imported = await upload();
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    const audio = result.lanes[0].clips[0].audioFilename;
    const opened = await fetch(`${base}/data/music/${audio}`, { headers: { range: 'bytes=0-31' } });
    expect(opened.status).toBe(206);
    expect(Buffer.from(await opened.arrayBuffer())).toEqual(Buffer.alloc(32));
    const restoredMidi = await readFile(join(PATHS.music, result.lanes[1].midiFilename));
    expect(restoredMidi).toEqual(Buffer.from(midi));
    expect(parseMidiFile(restoredMidi).notes).toEqual(expect.arrayContaining([expect.objectContaining({ midi: 64 })]));
    const retry = await upload();
    expect(retry.status).toBe(201);
    expect((await retry.json()).id).toBe(result.id);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [largeTitle])).rows).toHaveLength(1);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [largeTitle])).rows).toHaveLength(2);
  } finally {
    fixture.failSession = false;
    await browser?.close();
    await closeLoopbackServer(server);
  }
}, 180000);

it.skipIf(!ready)('removes a cancelled DAW multipart upload', async () => {
  const suffix = randomUUID().replaceAll('-', '');
  const app = express();
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const boundary = `fixture${suffix}`;
  const request = httpRequest(`http://127.0.0.1:${server.address().port}/api/daw/sessions/import-bundle`, {
    method: 'POST', headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  });
  request.on('error', () => {});
  try {
    request.write(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.${suffix}"\r\nContent-Type: application/zip\r\n\r\n`);
    request.write(Buffer.alloc(1024 * 1024));
    let found = [];
    for (let i = 0; i < 100 && !found.length; i++) {
      found = (await readdir(tmpdir())).filter(name => name.startsWith('upload-') && name.endsWith(`.${suffix}`));
      if (!found.length) await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(found).toHaveLength(1);
    request.destroy();
    for (let i = 0; i < 100 && found.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      found = (await readdir(tmpdir())).filter(name => name.startsWith('upload-') && name.endsWith(`.${suffix}`));
    }
    expect(found).toEqual([]);
  } finally { request.destroy(); await closeLoopbackServer(server); }
});

it.skipIf(!ready)('rolls back tracks and session together and imports on retry', async () => {
  expect((await query('SELECT current_database() AS name')).rows[0].name).toBe('portos_test');
  await mkdir(PATHS.music, { recursive: true });
  await writeFile(join(PATHS.music, 'fictional.wav'), 'fictional audio');
  const track = await createTrack({ title, audioFilename: 'fictional.wav' });
  const app = express();
  app.use(express.json());
  app.use('/api/daw', routes);
  app.use(errorMiddleware);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const sourceResponse = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, lanes: [{ id: 'lane', name: 'Fixture', kind: 'audio', clips: [{ id: 'clip', label: 'Fixture',
        audioFilename: 'fictional.wav', sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
    expect(sourceResponse.status).toBe(201);
    const source = await sourceResponse.json();
    const response = await fetch(`${base}/sessions/${source.id}/bundle`);
    expect(response.status).toBe(200);
    const zip = Buffer.from(await response.arrayBuffer());
    await query('DELETE FROM tracks WHERE id = $1', [track.id]);
    const upload = () => {
      const form = new FormData();
      form.append('file', new Blob([zip]), 'daw.zip');
      return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    };
    fixture.failSession = true;
    expect((await upload()).status).toBe(500);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [title])).rows).toEqual([]);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [title])).rows).toEqual([{ id: source.id }]);
    fixture.failSession = false;
    const imported = await upload();
    const result = await imported.json();
    expect(imported.status, JSON.stringify(result)).toBe(201);
    expect(result.importedCodeInert).toBe(true);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [title])).rows).toEqual([{ id: result.lanes[0].clips[0].sourceTrackId }]);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [title])).rows).toHaveLength(2);
    const again = await upload();
    expect(again.status).toBe(201);
    expect((await again.json()).id).toBe(result.id);
    expect((await query('SELECT id FROM tracks WHERE title = $1', [title])).rows).toHaveLength(1);
    expect((await query('SELECT id FROM daw_sessions WHERE title = $1', [title])).rows).toHaveLength(2);
    const updated = await fetch(`${base}/sessions/${result.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bpm: 123 }) });
    expect(updated.status).toBe(200);
    expect((await (await fetch(`${base}/sessions/${result.id}/bundle`)).arrayBuffer()).byteLength).toBeGreaterThan(0);
    const bounce = await fetch(`${base}/sessions/${result.id}/bounce`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(bounce.status).toBe(202);
    expect(dawBounceJobSchema.safeParse(fixture.jobs.at(-1).params).success).toBe(true);
  } finally {
    fixture.failSession = false;
    await closeLoopbackServer(server);
  }
});
