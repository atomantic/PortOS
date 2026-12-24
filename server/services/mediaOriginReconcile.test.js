/**
 * Two paired machines holding pre-upgrade copies converge on the creator's
 * origin (#14133): by adoption from an owner candidate, and by the earliest
 * holder's file time in the exchanged inventory. Real files under a temp data root.
 */
import { describe, it, expect, vi, beforeEach, afterEach, afterAll, onTestFinished } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { mockPathsDataRoot } from '../lib/mockPathsDataRoot.js';
import { GALLERY_IMAGE_EXTENSIONS } from '../lib/pathSafety.js';

const { makeProxy, cleanup } = mockPathsDataRoot({ prefix: 'portos-origin-reconcile-' });
vi.mock('../lib/fileUtils.js', async () => makeProxy(await vi.importActual('../lib/fileUtils.js')));
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, readdir: vi.fn(fs.readdir) };
});
const SECRET = 's'.repeat(40);
const peers = vi.hoisted(() => ({ list: [] }));
vi.mock('./instances.js', async () => ({
  ...(await vi.importActual('./instances.js')),
  getPeers: vi.fn(async () => peers.list),
}));
vi.mock('./instanceIdentity.js', () => ({ UNKNOWN_INSTANCE_ID: 'unknown', getInstanceId: async () => 'me' }));
vi.mock('./mediaAssetIndex/index.js', () => ({ indexImage: async () => {} }));

const dataSync = await import('./dataSync.js');
const { loadHistory, saveHistory } = await import('./videoGen/history.js');
const { PATHS } = await import('../lib/fileUtils.js');
const { editImageSidecar } = await import('./imageGen/sidecarStore.js');
const { heldImageAdoptsOrigin } = await import('./sharing/sidecarSync.js');
const { reconcileMediaOrigins, recordPeerHoldings, hasUnattributedMedia } = await import('./mediaOriginReconcile.js');
const { mutateVideoHistory } = await import('./videoGen/history.js');
const { authorizeRemoteMediaTombstone } = await import('./mediaTombstoneAuthorization.js');
const { deleteMediaAnywhere } = await import('./mediaRemoteDelete.js');

afterAll(cleanup);

const DAY = 86_400_000;
const T = Date.parse('2026-06-01T00:00:00Z');
const peer = (instanceId, extra = {}) => ({ instanceId, enabled: true, syncSecret: SECRET, ...extra });
const touch = (path, ms) => utimesSync(path, new Date(ms), new Date(ms));
const videoRow = { id: 'v1', filename: 'v1.mp4', createdAt: '2026-05-22T00:00:00Z' };

beforeEach(async () => {
  vi.clearAllMocks();
  mkdirSync(PATHS.videos, { recursive: true });
  rmSync(PATHS.images, { recursive: true, force: true });
  mkdirSync(PATHS.images, { recursive: true });
  for (const name of ['peer-hosted-media.json', 'media-holders.json', 'video-history.json', 'media-delete-queue.json']) rmSync(join(PATHS.data, name), { force: true });
  writeFileSync(join(PATHS.videos, 'v1.mp4'), 'bytes');
  peers.list = [peer('a'), peer('b')];
  await saveHistory([{ ...videoRow }]);
});

afterEach(() => vi.restoreAllMocks());

const originOf = async () => (await loadHistory()).find((r) => r.id === 'v1')?.originInstanceId;

describe('adopting a sender-named origin', () => {
  it('lets a supplier name the origin of an origin-less copy and keeps the checksums equal', async () => {
    await saveHistory([{ ...videoRow, suppliedByInstanceId: 'a' }]);
    await dataSync.applyRemote('videoHistory', { videos: [{ ...videoRow, originInstanceId: 'creator' }] }, { peerId: 'a' });
    expect(await originOf()).toBe('creator');
  });

  it('refuses a sender that is not an owner candidate', async () => {
    await saveHistory([{ ...videoRow, suppliedByInstanceId: 'a' }]);
    await dataSync.applyRemote('videoHistory', { videos: [{ ...videoRow, originInstanceId: 'b' }] }, { peerId: 'b' });
    expect(await originOf()).toBeUndefined();
    await saveHistory([{ ...videoRow }]);
    await dataSync.applyRemote('videoHistory', { videos: [{ ...videoRow, originInstanceId: 'a' }] }, { peerId: 'a' });
    expect(await originOf()).toBeUndefined();
  });

  it('adopts an image origin only from an owner candidate', () => {
    const local = { suppliedByInstanceId: 'a', prompt: 'p' };
    expect(heldImageAdoptsOrigin(local, { instanceId: 'a' }, 'i.png', {})).toBe(true);
    expect(heldImageAdoptsOrigin(local, { instanceId: 'b' }, 'i.png', {})).toBe(false);
    expect(heldImageAdoptsOrigin({ prompt: 'p' }, { instanceId: 'a' }, 'i.png', {})).toBe(false);
    expect(heldImageAdoptsOrigin({ ...local, originInstanceId: 'x' }, { instanceId: 'a' }, 'i.png', {})).toBe(false);
    expect(heldImageAdoptsOrigin({ prompt: 'p' }, { instanceId: 'a' }, 'i.png', { 'image:i.png': { peerId: 'a' } })).toBe(true);
  });
});

describe('earliest holder of a pre-upgrade video', () => {
  it('serves file times in the hosted inventory', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T);
    expect((await dataSync.getHostedMediaInventory('videoHistory')).mtimes).toEqual({ 'v1.mp4': T });
  });

  const report = (id, ms) => recordPeerHoldings(id, 'video', 'videoHistory', { mtimes: ms === undefined ? {} : { 'v1.mp4': ms }, checked: ['v1.mp4'] });

  it('stamps this machine when its file predates every holder, once all peers reported', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T);
    await report('a', T + DAY);
    expect(await reconcileMediaOrigins('video')).toBe(0); // b has not reported
    await report('b', T + 2 * DAY);
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('me');
  });

  it('adopts a peer that wrote its bytes first, but not one that may not delete media here', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T + DAY);
    await report('a', T);
    await report('b', undefined);
    peers.list = [peer('a', { mediaDeleteAllowed: false }), peer('b')];
    expect(await reconcileMediaOrigins('video')).toBe(0);
    peers.list = [peer('a'), peer('b')];
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('a');
  });

  it('treats a report that never examined the file as unreported', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T);
    await report('a', T + DAY);
    await recordPeerHoldings('b', 'video', 'mediaCollections', { mtimes: {}, checked: ['other.mp4'] });
    expect(await reconcileMediaOrigins('video')).toBe(0);
    await report('b', undefined);
    expect(await reconcileMediaOrigins('video')).toBe(1); // b examined it and does not hold it: only a holds a later copy
    expect(await originOf()).toBe('me');
  });

  it('stops counting a peer as a holder once it reports it no longer holds the file', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T + 2 * DAY);
    await report('a', T);
    await report('b', T + DAY);
    const { notePeerHolding } = await import('./mediaHolders.js');
    await notePeerHolding('a', 'video', 'v1.mp4', false);
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('b'); // a's earlier copy is gone, so b is the earliest holder
  });

  it('waits for a fresh report once a peer says it holds a file its last report called absent', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T + 2 * DAY);
    await report('a', T);
    await report('b', undefined);
    const { notePeerHolding } = await import('./mediaHolders.js');
    await notePeerHolding('b', 'video', 'v1.mp4', true);
    expect(await reconcileMediaOrigins('video')).toBe(0); // b's copy has no file time yet
    await report('b', T + DAY);
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('a');
  });

  it('lets a newer scope that no longer lists the file override an older one that did', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T + 2 * DAY);
    await report('a', T);
    await report('b', T + DAY);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await recordPeerHoldings('a', 'video', 'mediaCollections', { mtimes: {}, checked: ['v1.mp4'] });
    // a's newest report says it holds nothing, so b (T+DAY) is the earliest holder against this machine.
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('b');
  });

  it('claims nothing on a tie, and never touches a copy that records a supplier', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T);
    await report('a', T);
    await report('b', undefined);
    expect(await reconcileMediaOrigins('video')).toBe(0);
    await report('a', T + DAY);
    await saveHistory([{ ...videoRow, suppliedByInstanceId: 'b' }]);
    expect(await reconcileMediaOrigins('video')).toBe(0);
    expect(await originOf()).toBeUndefined();
  });
});

// Migration 450 claimed a copy pulled before origins existed on an install whose peers were all removed (#15664).
describe('correcting a local claim on a late copy', () => {
  const report = (id, ms) => recordPeerHoldings(id, 'video', 'videoHistory', { mtimes: ms === undefined ? {} : { 'v1.mp4': ms }, checked: ['v1.mp4'] });
  const claimed = (extra = {}) => saveHistory([{ ...videoRow, originInstanceId: 'me', ...extra }]);
  const created = Date.parse(videoRow.createdAt);

  it('refreshes only a known local board image on reimport, preserving foreign and unknown origins', async () => {
    const { localizeImageUrl } = await import('./moodBoard/localize.js');
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    vi.setSystemTime(T);
    const source = `data:image/png;base64,${Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 0]).toString('base64')}`;
    const url = await localizeImageUrl(source);
    const filename = url.split('/').pop();
    const sidecar = filename.replace(/\.png$/, '.metadata.json');
    onTestFinished(() => { for (const name of [filename, sidecar]) rmSync(join(PATHS.images, name), { force: true }); });
    touch(join(PATHS.images, filename), T);
    await editImageSidecar(filename, (m) => { m.prompt = 'retained description'; return true; });
    vi.setSystemTime(T + 2 * DAY);
    expect(await localizeImageUrl(source)).toBe(url);
    touch(join(PATHS.images, filename), T + 2 * DAY);
    await recordPeerHoldings('a', 'image', 'imageLibrary', { mtimes: { [filename]: T + DAY }, checked: [filename] });
    await recordPeerHoldings('b', 'image', 'imageLibrary', { mtimes: {}, checked: [filename] });
    expect(await reconcileMediaOrigins('image')).toBe(0);
    expect(JSON.parse(await readFile(join(PATHS.images, sidecar), 'utf8'))).toMatchObject({
      originInstanceId: 'me', prompt: 'retained description', createdAt: new Date(T + 2 * DAY).toISOString(),
    });
    // A legacy copy's missing origin must stay available for paired reconciliation.
    await editImageSidecar(filename, (m) => { delete m.originInstanceId; return true; });
    vi.setSystemTime(T + 3 * DAY);
    await localizeImageUrl(source);
    const unknown = JSON.parse(await readFile(join(PATHS.images, sidecar), 'utf8'));
    expect(unknown).not.toHaveProperty('originInstanceId');
    expect(unknown).toMatchObject({ prompt: 'retained description', createdAt: new Date(T + 2 * DAY).toISOString() });
    // A shared copy imported again still belongs to its recorded creator.
    await editImageSidecar(filename, (m) => { m.originInstanceId = 'a'; return true; });
    vi.setSystemTime(T + 3 * DAY);
    await localizeImageUrl(source);
    expect(JSON.parse(await readFile(join(PATHS.images, sidecar), 'utf8'))).toMatchObject({
      originInstanceId: 'a', prompt: 'retained description', createdAt: new Date(T + 2 * DAY).toISOString(),
    });
  });

  it('hands the copy to the proven creator, so its deletes are accepted and a delete here goes to it', async () => {
    await claimed();
    touch(join(PATHS.videos, 'v1.mp4'), created + DAY); // pulled a day after it was made
    await report('a', created);
    expect(await reconcileMediaOrigins('video')).toBe(0); // b has not reported: no proof, the claim stands
    expect(await originOf()).toBe('me');
    await report('b', undefined);
    expect(await reconcileMediaOrigins('video')).toBe(1);
    expect(await originOf()).toBe('a');

    // A later local edit keeps the corrected origin.
    await mutateVideoHistory((rows) => rows.map((r) => ({ ...r, prompt: 'edited' })));
    expect(await loadHistory()).toEqual([expect.objectContaining({ prompt: 'edited', originInstanceId: 'a' })]);

    const tombstone = { key: 'v1', deletedAt: new Date().toISOString() };
    const localRow = (await loadHistory())[0];
    expect(authorizeRemoteMediaTombstone({ peer: peer('a'), tombstone, localRow, hostedIndex: {}, via: 'snapshot' })).toEqual({ allowed: true, reason: null });

    peers.list = [peer('a', { id: 'rec-a', status: 'offline' }), peer('b')];
    expect(await deleteMediaAnywhere('video', 'v1')).toMatchObject({ status: 'pending', pendingDelete: { peerId: 'rec-a' } });
  });

  it('keeps a claim on a file written with its record, and an origin naming another machine', async () => {
    await claimed();
    touch(join(PATHS.videos, 'v1.mp4'), created + 60_000);
    await report('a', created - DAY);
    await report('b', undefined);
    expect(await reconcileMediaOrigins('video')).toBe(0);
    expect(await originOf()).toBe('me');

    await claimed({ originInstanceId: 'b' });
    touch(join(PATHS.videos, 'v1.mp4'), created + DAY);
    expect(await reconcileMediaOrigins('video')).toBe(0);
    expect(await originOf()).toBe('b');
  });

  it('keeps a late claim the proof confirms as this machine\'s', async () => {
    await claimed();
    touch(join(PATHS.videos, 'v1.mp4'), created + DAY); // e.g. a render that ran past the skew
    await report('a', created + 2 * DAY);
    await report('b', undefined);
    expect(await reconcileMediaOrigins('video')).toBe(0);
    expect(await originOf()).toBe('me');
  });

  it('re-attributes a claimed gallery image with no creation time', async () => {
    onTestFinished(() => { for (const name of ['c1.png', 'c1.metadata.json']) rmSync(join(PATHS.images, name), { force: true }); });
    writeFileSync(join(PATHS.images, 'c1.png'), 'png');
    writeFileSync(join(PATHS.images, 'c1.metadata.json'), JSON.stringify({ prompt: 'p', originInstanceId: 'me' }));
    touch(join(PATHS.images, 'c1.png'), T + DAY);
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    const asks = (peerId) => hasUnattributedMedia('image', { peerId });
    expect(await asks('a')).toBe(true); // asks a for its library inventory
    await recordPeerHoldings('a', 'image', 'imageLibrary', { mtimes: { 'c1.png': T }, checked: ['c1.png'] });
    expect(await asks('a')).toBe(false); // a local claim alone re-asks a peer daily, not every cycle
    expect(await asks('b')).toBe(true); // b has not answered (offline, or its request failed)
    vi.advanceTimersByTime(11 * 60_000);
    writeFileSync(join(PATHS.images, 'c2.png'), 'png');
    onTestFinished(() => rmSync(join(PATHS.images, 'c2.png'), { force: true }));
    expect(await asks('a')).toBe(true); // newly origin-less media is not held back by that
    rmSync(join(PATHS.images, 'c2.png'));
    vi.useRealTimers();
    await recordPeerHoldings('b', 'image', 'imageLibrary', { mtimes: {}, checked: ['c1.png'] });
    expect(await reconcileMediaOrigins('image')).toBe(1);
    expect(JSON.parse(await readFile(join(PATHS.images, 'c1.metadata.json'), 'utf8')).originInstanceId).toBe('a');
  });
});

describe('earliest holder of a pre-upgrade collection image', () => {
  it('stamps the image sidecar, leaving a supplied image alone', async () => {
    writeFileSync(join(PATHS.images, 'i1.png'), 'png');
    writeFileSync(join(PATHS.images, 'i1.metadata.json'), JSON.stringify({ prompt: 'p' }));
    touch(join(PATHS.images, 'i1.png'), T);
    await recordPeerHoldings('a', 'image', 'mediaCollections', { mtimes: { 'i1.png': T + DAY }, checked: ['i1.png'] });
    await recordPeerHoldings('b', 'image', 'mediaCollections', { mtimes: { 'i1.png': T + 2 * DAY }, checked: ['i1.png'] });
    expect(await reconcileMediaOrigins('image')).toBe(1);
    expect(JSON.parse(await readFile(join(PATHS.images, 'i1.metadata.json'), 'utf8')).originInstanceId).toBe('me');
    await editImageSidecar('i1.png', (m) => { delete m.originInstanceId; m.suppliedByInstanceId = 'a'; return true; });
    expect(await reconcileMediaOrigins('image')).toBe(0);
  });

  it('lists gallery images and the extensions the library checked', async () => {
    for (const filename of ['cover.JPG', 'still.webp', 'art.png', 'notes.txt']) {
      const path = join(PATHS.images, filename);
      writeFileSync(path, 'bytes');
      touch(path, T);
    }
    mkdirSync(join(PATHS.images, 'directory.jpg'));

    const filenames = ['art.png', 'cover.JPG', 'still.webp'];
    expect(await dataSync.getImageLibraryInventory()).toMatchObject({
      filenames, checked: filenames, complete: true, extensions: GALLERY_IMAGE_EXTENSIONS,
      mtimes: { 'art.png': T, 'cover.JPG': T, 'still.webp': T },
    });
  });

  it('uses saved collection evidence for a JPEG omitted by a newer legacy PNG library report', async () => {
    const filename = 'cover.JPG';
    const sidecar = join(PATHS.images, 'cover.metadata.json');
    writeFileSync(join(PATHS.images, filename), 'bytes');
    writeFileSync(sidecar, JSON.stringify({ prompt: 'p' }));
    touch(join(PATHS.images, filename), T + DAY);
    const at = new Date().toISOString();
    const collection = { at, mtimes: { [filename]: T }, checked: [filename] };
    const runtime = (peerId, payload) => dataSync.applyRemote('mediaCollections', {
      version: 1, complete: true, filenames: [], checked: [], mtimes: {}, ...payload,
    }, { peerId, inventory: true, inventoryKind: 'image', inventoryScope: 'library' });
    // A persisted pre-upgrade library report has no extensions field.
    writeFileSync(join(PATHS.data, 'media-holders.json'), JSON.stringify({
      reports: { a: { image: {
        mediaCollections: collection,
        imageLibrary: { at: new Date(Date.parse(at) + 1).toISOString(), mtimes: {}, checked: [], complete: true },
      } } },
    }));
    const origin = async () => JSON.parse(await readFile(sidecar, 'utf8')).originInstanceId;
    await runtime('b', {});
    expect(await origin()).toBeUndefined();
    await runtime('b', { extensions: [''] });
    expect(await origin()).toBeUndefined();
    await runtime('b', { extensions: ['.jpg'] });
    expect(await origin()).toBe('a');
  });

  it('settles a gallery image no collection references from the library inventory', async () => {
    writeFileSync(join(PATHS.images, 'lib1.png'), 'png');
    writeFileSync(join(PATHS.images, 'lib1.metadata.json'), JSON.stringify({ prompt: 'p' }));
    touch(join(PATHS.images, 'lib1.png'), T);
    expect((await dataSync.getImageLibraryInventory()).mtimes).toEqual({ 'lib1.png': T });
    await recordPeerHoldings('a', 'image', 'imageLibrary', { mtimes: { 'lib1.png': T + DAY }, checked: ['lib1.png'] });
    expect(await reconcileMediaOrigins('image')).toBe(0); // b has not reported
    await recordPeerHoldings('b', 'image', 'imageLibrary', { mtimes: { 'lib1.png': T }, checked: ['lib1.png'] });
    expect(await reconcileMediaOrigins('image')).toBe(0); // tie
    await recordPeerHoldings('b', 'image', 'imageLibrary', { mtimes: {}, checked: [], complete: true }); // b lists its whole library and lacks the image
    expect(await reconcileMediaOrigins('image')).toBe(1);
    expect(JSON.parse(await readFile(join(PATHS.images, 'lib1.metadata.json'), 'utf8')).originInstanceId).toBe('me');
  });
});

describe('origin scan reuse', () => {
  const filename = 'cached.png';
  const sidecar = 'cached.metadata.json';
  const report = (peerId) => recordPeerHoldings(peerId, 'image', 'imageLibrary', {
    mtimes: { [filename]: T + DAY }, checked: [filename],
  });
  const galleryScans = () => vi.mocked(readdir).mock.calls.filter(([path]) => path === PATHS.images).length;

  it('shares one scan of unclaimed images across concurrent checks and reconciliation, then invalidates on stamp', async () => {
    writeFileSync(join(PATHS.images, filename), 'png');
    writeFileSync(join(PATHS.images, sidecar), JSON.stringify({ prompt: 'p' }));
    touch(join(PATHS.images, filename), T);
    expect(await Promise.all([hasUnattributedMedia('image'), hasUnattributedMedia('image')])).toEqual([true, true]);
    await report('a');
    expect(await reconcileMediaOrigins('image')).toBe(0);
    expect(galleryScans()).toBe(1);
    await report('b');
    expect(await reconcileMediaOrigins('image')).toBe(1);
    expect(galleryScans()).toBe(1);
    expect(await hasUnattributedMedia('image')).toBe(false);
    expect(galleryScans()).toBe(2);
  });

  it('refreshes a fresh empty scan on a directory change and periodically rechecks in-place edits', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => vi.useRealTimers());
    expect(await hasUnattributedMedia('image')).toBe(false);
    writeFileSync(join(PATHS.images, filename), 'png');
    touch(PATHS.images, T);
    expect(await hasUnattributedMedia('image')).toBe(true);
    expect(galleryScans()).toBe(2);
    writeFileSync(join(PATHS.images, sidecar), JSON.stringify({ originInstanceId: 'a' }));
    touch(PATHS.images, T);
    expect(await hasUnattributedMedia('image')).toBe(true);
    vi.advanceTimersByTime(11 * 60_000);
    expect(await hasUnattributedMedia('image')).toBe(false);
    expect(galleryScans()).toBe(3);
  });

  it('skips settled attribution for repeated inventory and checks again when an unstamped file appears', async () => {
    const { getPeers } = await import('./instances.js');
    const inventory = (peerId) => dataSync.applyRemote('mediaCollections', {
      version: 1, filenames: [filename], checked: [filename], mtimes: { [filename]: T + DAY },
    }, { peerId, inventory: true, inventoryKind: 'image', inventoryScope: 'library' });
    await inventory('a');
    await inventory('b');
    vi.mocked(getPeers).mockClear();
    await inventory('b');
    expect(getPeers).toHaveBeenCalledTimes(1); // Inventory admission alone.
    expect(galleryScans()).toBe(1);

    writeFileSync(join(PATHS.images, filename), 'png');
    writeFileSync(join(PATHS.images, sidecar), JSON.stringify({ prompt: 'p' }));
    touch(join(PATHS.images, filename), T);
    touch(PATHS.images, T);
    await inventory('b');
    expect(JSON.parse(await readFile(join(PATHS.images, sidecar), 'utf8')).originInstanceId).toBe('me');
    expect(galleryScans()).toBe(2);
  });

  it('refreshes video candidates when history changes while the video directory is unchanged', async () => {
    touch(join(PATHS.videos, 'v1.mp4'), T);
    await saveHistory([{ ...videoRow, originInstanceId: 'a' }]);
    expect(await hasUnattributedMedia('video')).toBe(false);
    await saveHistory([{ ...videoRow }]);
    expect(await hasUnattributedMedia('video')).toBe(true);
  });
});
