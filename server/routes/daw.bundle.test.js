import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import express from '../lib/http/index.js';
import { startLoopbackServer, closeLoopbackServer } from '../lib/testHelper.js';
import { errorMiddleware } from '../lib/errorHandler.js';
import { mockNoPeers, mockNoPeerSync, mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { createZip } from '../lib/zipWriter.js';
import { readZipArchive } from '../lib/zipArchive.js';
import { encodeMidiFile, parseMidiFile } from '../lib/midiFile.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-daw-bundle-' });
vi.mock('../lib/fileUtils.js', async original => makeProxy(await original()));
vi.mock('../services/instances.js', async original => mockNoPeers(await original()));
vi.mock('../services/sharing/peerSync.js', async original => mockNoPeerSync(await original()));
const { PATHS } = await import('../lib/fileUtils.js');
const { createTrack, deleteTrack, getTrack, updateTrack } = await import('../services/tracks/index.js');
const { createDawSession, getDawSession } = await import('../services/dawSessions/index.js');
const { createArtist, getArtist } = await import('../services/artists/index.js');
const { createAlbum, getAlbum, updateAlbum } = await import('../services/albums/index.js');
const { default: routes } = await import('./daw.js');
const { recordEvents, registerSubscriptionAdapter, __resetSubscriptionAdapter } = await import('../services/sharing/recordEvents.js');
const app = express();
app.use(express.json());
app.use('/api/daw', routes);
app.use(errorMiddleware);
afterAll(cleanup);

it('reuses matching artist and album identities without changing the existing album', async () => {
  await mkdir(PATHS.music, { recursive: true });
  await mkdir(PATHS.images, { recursive: true });
  await writeFile(join(PATHS.music, 'album-fixture.wav'), 'fictional album audio');
  await writeFile(join(PATHS.images, 'album-portrait.png'), 'fictional portrait');
  await writeFile(join(PATHS.images, 'album-cover.png'), 'fictional cover');
  const artist = await createArtist({ name: 'Fictional album artist', portraitImageUrl: '/data/images/album-portrait.png' });
  const album = await createAlbum({ title: 'Fictional album', artistId: artist.id, coverImageUrl: '/data/images/album-cover.png' });
  const track = await createTrack({ title: 'Fictional album track', artistId: artist.id, albumId: album.id, audioFilename: 'album-fixture.wav' });
  await updateAlbum(album.id, { trackIds: [track.id] });
  const before = await getAlbum(album.id);
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Fictional album mix',
      lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take', audioFilename: 'album-fixture.wav',
        sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
    expect(created.status).toBe(201);
    const session = await created.json();
    const exported = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const entries = readZipArchive(zip);
    const manifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').read().toString());
    expect(manifest.albums).toMatchObject([{ id: album.id, artistId: artist.id, trackIds: [track.id] }]);
    const upload = value => {
      const form = new FormData();
      form.append('file', new Blob([value]), 'album.zip');
      return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    };
    const imported = await upload(zip);
    expect(imported.status).toBe(201);
    expect((await imported.json()).lanes[0].clips[0].sourceTrackId).toBe(track.id);
    expect(await getArtist(artist.id)).toEqual(artist);
    expect(await getAlbum(album.id)).toEqual(before);
    await writeFile(join(PATHS.images, 'album-cover.png'), 'unrelated image');
    expect((await upload(zip)).status).toBe(409);
    expect(await readFile(join(PATHS.images, 'album-cover.png'), 'utf8')).toBe('unrelated image');
    expect(await getArtist(artist.id)).toEqual(artist);
    expect(await getAlbum(album.id)).toEqual(before);
    await writeFile(join(PATHS.images, 'album-cover.png'), 'fictional cover');
    const unsafe = structuredClone(manifest);
    unsafe.assets.find(asset => asset.area === 'images').provenance = [{ filename: '../private.metadata.json', json: '{}' }];
    const unsafeZip = createZip([{ name: 'manifest.json', data: JSON.stringify(unsafe) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(unsafeZip)).status).toBe(400);
    expect(await readFile(join(PATHS.images, 'album-cover.png'), 'utf8')).toBe('fictional cover');
    manifest.albums[0].title = 'Conflicting album';
    const conflict = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(conflict)).status).toBe(409);
    expect(await getAlbum(album.id)).toEqual(before);
  } finally { await closeLoopbackServer(server); }
});

it('exports and imports an arrangement, source take and audio through the DAW API', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const audio = Buffer.from('fictional audio bytes');
  await writeFile(join(PATHS.music, 'example.wav'), audio);
  const midi = encodeMidiFile({ tracks: [{ name: 'Fictional keys' }], notes: [{ midi: 60, startSec: 0, durationSec: 0.5 }] });
  await writeFile(join(PATHS.music, 'part.mid'), midi);
  const artist = await createArtist({ name: 'Fictional artist' });
  const track = await createTrack({ title: 'Fictional source', artistId: artist.id, audioFilename: 'example.wav', renders: [{
    id: 'take-one', audioFilename: 'example.wav', source: 'upload', createdAt: '2026-01-01T00:00:00.000Z',
  }] });
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
      title: 'Fictional mix', lanes: [{ id: 'lane', name: 'Lead', kind: 'synth', synthSource: 'export default 42;', clips: [{
        id: 'clip', label: 'Take', audioFilename: 'example.wav', sourceTrackId: track.id, sourceRenderId: 'take-one', startSec: 1, durationSec: 2, outSec: 2,
      }] }, { id: 'midi', name: 'Keys', kind: 'midi', midiFilename: 'part.mid' }],
    }) });
    expect(created.status).toBe(201);
    const session = await created.json();
    const exported = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const entries = readZipArchive(zip);
    const manifest = JSON.parse(entries.find(entry => entry.name === 'manifest.json').read().toString());
    expect(manifest).toMatchObject({ format: 'portos.daw.bundle', version: 6, portability: { status: 'limited', limitations: expect.arrayContaining([expect.objectContaining({ code: 'unattributed_bounces' })]) }, session: { title: 'Fictional mix' }, tracks: [{ id: track.id }], artists: [{ id: artist.id }] });
    const upload = async bytes => {
      const form = new FormData();
      form.append('file', new Blob([bytes], { type: 'application/zip' }), 'daw.zip');
      return fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    };
    const imported = await upload(zip);
    expect(imported.status).toBe(201);
    const result = await imported.json();
    expect(result.id).not.toBe(session.id);
    expect(result.importedCodeInert).toBe(true);
    const removed = await (await upload(zip)).json();
    expect((await fetch(`${base}/sessions/${removed.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await upload(zip)).status).toBe(201);
    const patchFlag = await fetch(`${base}/sessions/${result.id}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ importedCodeInert: false }) });
    expect(patchFlag.status).toBe(400);
    expect((await (await fetch(`${base}/sessions/${result.id}`)).json()).importedCodeInert).toBe(true);
    expect(result.lanes[0]).toMatchObject({ synthSource: 'export default 42;', clips: [{ sourceTrackId: track.id, sourceRenderId: 'take-one', startSec: 1, durationSec: 2 }] });
    expect(await readFile(join(PATHS.music, result.lanes[0].clips[0].audioFilename))).toEqual(audio);
    const importedMidi = await readFile(join(PATHS.music, result.lanes[1].midiFilename));
    expect(importedMidi).toEqual(Buffer.from(midi));
    expect(parseMidiFile(importedMidi).notes).toEqual(expect.arrayContaining([expect.objectContaining({ midi: 60 })]));
    const newId = 'track-00000000-0000-4000-8000-000000000001';
    const other = structuredClone(manifest);
    other.tracks[0].id = newId;
    other.session.lanes[0].clips[0].sourceTrackId = newId;
    const packageWith = value => createZip([{ name: 'manifest.json', data: JSON.stringify(value) }, ...entries.filter(entry => entry.name !== 'manifest.json').map(entry => ({ name: entry.name, data: entry.read() }))]);
    const subscribed = vi.fn();
    const updated = vi.fn();
    const invalidated = vi.fn();
    registerSubscriptionAdapter({ autoSubscribeRecordToAllPeers: subscribed });
    recordEvents.on('updated', updated);
    recordEvents.on('invalidated', invalidated);
    let importedElsewhere;
    try {
      importedElsewhere = await upload(packageWith(other));
      expect(subscribed).not.toHaveBeenCalled();
      expect(updated.mock.calls.some(([event]) => event.recordKind === 'track')).toBe(false);
      expect(invalidated.mock.calls.some(([event]) => event.recordKind === 'track')).toBe(true);
    } finally {
      recordEvents.off('updated', updated);
      recordEvents.off('invalidated', invalidated);
      __resetSubscriptionAdapter();
    }
    expect(importedElsewhere.status).toBe(201);
    const copied = await importedElsewhere.json();
    const copiedTrack = await getTrack(copied.lanes[0].clips[0].sourceTrackId);
    expect(copiedTrack).toMatchObject({ title: track.title, renders: [{ id: 'take-one', source: 'upload' }] });
    expect(copiedTrack.artistId).toBe(artist.id);
    expect(await readFile(join(PATHS.music, copiedTrack.renders[0].audioFilename))).toEqual(audio);
    const withoutReport = structuredClone(manifest); delete withoutReport.portability;
    expect((await upload(packageWith(withoutReport))).status).toBe(400);
    const version4 = structuredClone(manifest);
    version4.version = 4;
    delete version4.portability;
    version4.assets = version4.assets.map(({ area: _area, ...asset }) => asset);
    expect((await upload(packageWith(version4))).status).toBe(201);
    const old = structuredClone(manifest);
    old.version = 1;
    delete old.portability;
    delete old.session.bounces;
    old.session.lanes = old.session.lanes.filter(lane => lane.kind !== 'midi');
    old.assets = old.assets.filter(asset => asset.filename !== 'part.mid').map(({ area: _area, ...asset }) => asset);
    const oldDigests = new Set(old.assets.map(asset => asset.sha256));
    const oldZip = createZip([{ name: 'manifest.json', data: JSON.stringify(old) }, ...entries.filter(entry => entry.name.startsWith('assets/') && oldDigests.has(entry.name.slice(7))).map(entry => ({ name: entry.name, data: entry.read() }))]);
    expect((await upload(oldZip)).status).toBe(201);
    const missingAlbum = structuredClone(other);
    missingAlbum.tracks[0].albumId = 'album-example';
    expect((await upload(packageWith(missingAlbum))).status).toBe(400);
    const unrelated = structuredClone(manifest);
    unrelated.tracks.push({ ...unrelated.tracks[0], id: 'track-00000000-0000-4000-8000-000000000002' });
    expect((await upload(packageWith(unrelated))).status).toBe(400);
    const artistConflict = structuredClone(other);
    artistConflict.artists[0].name = 'Different artist';
    expect((await upload(packageWith(artistConflict))).status).toBe(409);
    const conflict = structuredClone(manifest);
    conflict.tracks[0].title = 'Different track';
    expect((await upload(packageWith(conflict))).status).toBe(409);
    await writeFile(join(PATHS.music, 'example.wav'), Buffer.from('different bytes here'));
    expect((await upload(zip)).status).toBe(409);
    await writeFile(join(PATHS.music, 'example.wav'), audio);
    const badZip = createZip([{ name: 'manifest.json', data: JSON.stringify(manifest) }, ...entries.filter(entry => entry.name !== 'manifest.json').map((entry, index) => ({ name: entry.name, data: index ? entry.read() : 'tampered' }))]);
    expect((await upload(badZip)).status).toBe(400);
    expect((await upload(createZip([{ name: '../escape', data: 'bad' }]))).status).toBe(400);
  } finally { await closeLoopbackServer(server); }
});


it('refuses external artwork with an explicit export error', async () => {
  await mkdir(PATHS.music, { recursive: true });
  await writeFile(join(PATHS.music, 'external-art-fixture.wav'), 'fictional audio');
  const artist = await createArtist({ name: 'Fictional external art', portraitImageUrl: 'https://example.test/portrait.png' });
  const track = await createTrack({ title: 'Fictional external art track', artistId: artist.id, audioFilename: 'external-art-fixture.wav' });
  const server = await startLoopbackServer(app), base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const created = await fetch(`${base}/sessions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: 'Fictional artwork',
      lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [{ id: 'clip', label: 'Take', audioFilename: 'external-art-fixture.wav',
        sourceTrackId: track.id, startSec: 0, durationSec: 1, outSec: 1 }] }] }) });
    const session = await created.json(); expect(created.status).toBe(201);
    for (const path of ['bundle', 'bundle-stream']) {
      const response = await fetch(`${base}/sessions/${session.id}/${path}`);
      expect(response.status).toBe(422); expect(await response.text()).toMatch(/unsupported external dependency/);
    }
  } finally { await closeLoopbackServer(server); }
});

it('round-trips return buses and post-fader sends in a version 7 bundle', async () => {
  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  const send = { room: 0.42 };
  const room = { id: 'room', name: 'Room', effect: { kind: 'reverb', decaySec: 1, predelaySec: 0.05, dampHz: 7000, lowcutHz: 120 } };
  try {
    const created = await fetch(`${base}/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Return fixture', lanes: [{ id: 'lane', name: 'Track', kind: 'audio', sends: send }], returns: [room] }),
    });
    expect(created.status).toBe(201);
    const session = await created.json();
    const exported = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(exported.status).toBe(200);
    const zip = Buffer.from(await exported.arrayBuffer());
    const entries = readZipArchive(zip);
    const manifest = JSON.parse(entries.find((entry) => entry.name === 'manifest.json').read().toString());
    expect(manifest).toMatchObject({ version: 7, session: { lanes: [{ sends: send }], returns: [room] } });
    const form = new FormData();
    form.append('file', new Blob([zip]), 'returns.zip');
    const imported = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    expect(imported.status).toBe(201);
    expect(await imported.json()).toMatchObject({ lanes: [{ sends: send }], returns: [room] });
  } finally {
    await closeLoopbackServer(server);
  }
});

it('exports a project after its bounce take, clip take and source track are deleted', async () => {
  await mkdir(PATHS.music, { recursive: true });
  const names = ['dead-keep.wav', 'dead-clip.wav', 'dead-bounce.wav', 'dead-track.wav'];
  for (const name of names) await writeFile(join(PATHS.music, name), `fictional ${name}`);
  const take = (id, audioFilename) => ({ id, audioFilename, source: 'upload', createdAt: '2026-01-01T00:00:00.000Z' });
  const kept = await createTrack({ title: 'Fictional kept source', audioFilename: names[0],
    renders: [take('take-keep', names[0]), take('take-clip', names[1]), take('take-bounce', names[2])] });
  const gone = await createTrack({ title: 'Fictional deleted source', audioFilename: names[3], renders: [take('take-gone', names[3])] });
  const clip = (id, audioFilename, sourceTrackId, sourceRenderId) => ({ id, label: id, audioFilename, sourceTrackId, sourceRenderId,
    startSec: 0, durationSec: 1, outSec: 1 });
  const bounce = (id, audioFilename, trackId, renderId) => ({ id, audioFilename, trackId, renderId, durationSec: 1, format: 'wav',
    scope: 'mix', range: { startSec: 0, endSec: 1 }, laneIds: ['lane'], createdAt: '2026-01-01T00:00:00.000Z' });
  const session = await createDawSession({ title: 'Fictional history', trackId: gone.id,
    lanes: [{ id: 'lane', name: 'Audio', kind: 'audio', clips: [
      clip('from-take', names[1], kept.id, 'take-clip'), clip('from-track', names[3], gone.id, 'take-gone')] }],
    bounces: [bounce('old-take', names[2], kept.id, 'take-bounce'), bounce('old-track', names[3], gone.id, 'take-gone')] });
  await updateTrack(kept.id, { renders: [take('take-keep', names[0])] });
  await deleteTrack(gone.id);
  const before = await getDawSession(session.id);

  const server = await startLoopbackServer(app);
  const base = `http://127.0.0.1:${server.address().port}/api/daw`;
  try {
    const exported = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(exported.status).toBe(200);
    const form = new FormData();
    form.append('file', new Blob([await exported.arrayBuffer()]), 'history.zip');
    const imported = await fetch(`${base}/sessions/import-bundle`, { method: 'POST', body: form });
    expect(imported.status).toBe(201);
    const result = await imported.json();
    expect(result.trackId).toBeNull();
    const [fromTake, fromTrack] = result.lanes[0].clips;
    expect(fromTake).toMatchObject({ sourceTrackId: kept.id });
    expect(fromTake).not.toHaveProperty('sourceRenderId');
    expect(fromTrack).not.toHaveProperty('sourceTrackId');
    expect(fromTrack).not.toHaveProperty('sourceRenderId');
    expect(await readFile(join(PATHS.music, fromTrack.audioFilename), 'utf8')).toBe(`fictional ${names[3]}`);
    expect(result.bounces[0]).toMatchObject({ trackId: kept.id, format: 'wav' });
    expect(result.bounces[0]).not.toHaveProperty('renderId');
    expect(result.bounces[1]).not.toHaveProperty('trackId');
    expect(await readFile(join(PATHS.music, result.bounces[0].audioFilename), 'utf8')).toBe(`fictional ${names[2]}`);
    expect(await getDawSession(session.id)).toEqual(before);

    await rm(join(PATHS.music, names[2]));
    const refused = await fetch(`${base}/sessions/${session.id}/bundle`);
    expect(refused.status).toBe(409);
    expect(await refused.text()).toContain(names[2]);
  } finally { await closeLoopbackServer(server); }
});
