/**
 * A pulled media asset whose bytes are a playlist or manifest is discarded:
 * ffmpeg 4.4/5.1 open such a file by content whatever its extension and read
 * the local media it names into a later probe, thumbnail or render.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { makePathsProxy } from '../../lib/mockPathsDataRoot.js';

let tempRoot = mkdtempSync(join(tmpdir(), 'portos-peer-manifest-boot-'));
const bootRoot = tempRoot;

const sidecarReads = [];
vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  const readJSONFile = (path, ...rest) => {
    if (String(path).endsWith('.metadata.json')) sidecarReads.push(String(path));
    return actual.readJSONFile(path, ...rest);
  };
  return makePathsProxy({ ...actual, readJSONFile }, { dataRoot: () => tempRoot });
});
vi.mock('../../lib/databaseMaintenanceJournal.js', async (importOriginal) => ({
  ...(await importOriginal()),
  assertDatabaseAdmission: () => {},
}));
vi.mock('../instances.js', () => ({
  getPeers: vi.fn(async () => [{ instanceId: 'peer-a', name: 'peer-a', address: '192.0.2.10', port: 5555 }]),
}));
vi.mock('../../lib/peer/peerHttpClient.js', async (importOriginal) => ({ ...(await importOriginal()), peerFetch: vi.fn() }));
vi.mock('../tracks/index.js', () => ({ getTrack: vi.fn(), trackAudioFilename: vi.fn() }));

const { peerFetch } = await import('../../lib/peer/peerHttpClient.js');
const { assetWriteQueue, inflightPulls, pullMissingAssetsFromPeer } = await import('./peerSyncAssets.js');
const { buildCollectionAssetManifest, stampImageManifestEntries } = await import('./peerSyncManifests.js');
const { sidecarGenParamsHash } = await import('../../lib/assetHash.js');
// Registers the sidecar checksum writer, as server boot does.
await import('../imageGen/localGallery.js');

const served = (bytes) => ({
  ok: true,
  headers: { has: (name) => name === 'content-length', get: () => String(bytes.length) },
  arrayBuffer: async () => bytes,
});
const pull = (filename, bytes) => pullMissingAssetsFromPeer('peer-a', [
  { filename, kind: 'music', sha256: createHash('sha256').update(bytes).digest('hex') },
]);

describe('peer asset pull content check', () => {
  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-peer-manifest-'));
    assetWriteQueue.clear();
    inflightPulls.clear();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });
  afterAll(() => rmSync(bootRoot, { recursive: true, force: true }));

  it('discards a music asset whose bytes are an HLS playlist', async () => {
    const playlist = Buffer.from('#EXTM3U\n#EXTINF:2.0,\n../private/song.m4a\n#EXT-X-ENDLIST\n');
    vi.mocked(peerFetch).mockReset().mockResolvedValue(served(playlist));

    await pull('pulled.mp3', playlist);

    expect(peerFetch).toHaveBeenCalled();
    expect(existsSync(join(tempRoot, 'music', 'pulled.mp3'))).toBe(false);
  });

  it('still lands ordinary audio bytes', async () => {
    const audio = Buffer.from('example-peer-audio');
    vi.mocked(peerFetch).mockReset().mockResolvedValue(served(audio));

    await pull('pulled.mp3', audio);

    expect(existsSync(join(tempRoot, 'music', 'pulled.mp3'))).toBe(true);
  });
});

describe('image manifest answers for unchanged files', () => {
  const STAMP = '2026-01-02T03:04:05.000Z';
  const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const collection = (...refs) => ({ items: refs.map((ref) => ({ kind: 'image', ref })) });
  const imagePath = (name) => join(tempRoot, 'images', `${name}.png`);
  const sidecarPath = (name) => join(tempRoot, 'images', `${name}.metadata.json`);
  const sidecarText = (name, prompt) => {
    const { mtimeMs, size } = statSync(imagePath(name));
    const sha256 = { value: digest(readFileSync(imagePath(name))), mtimeMs, size };
    return JSON.stringify({ prompt, createdAt: STAMP, sha256 });
  };
  const add = (name, prompt) => {
    writeFileSync(imagePath(name), `bytes-${name}`);
    if (prompt) writeFileSync(sidecarPath(name), sidecarText(name, prompt));
  };

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'portos-peer-manifest-'));
    mkdirSync(join(tempRoot, 'images'));
    sidecarReads.length = 0;
  });
  afterEach(() => rmSync(tempRoot, { recursive: true, force: true }));

  it('opens each details file once and answers the same from memory', async () => {
    add('one', 'a fox');
    add('two', 'a cat');

    const cold = await buildCollectionAssetManifest(collection('one.png', 'two.png'));
    const warm = await buildCollectionAssetManifest(collection('one.png', 'two.png'));
    const other = await buildCollectionAssetManifest(collection('one.png'));

    expect(cold[0]).toEqual({
      filename: 'one.png', kind: 'image', sha256: digest('bytes-one'),
      sidecarSha256: sidecarGenParamsHash({ prompt: 'a fox', createdAt: STAMP }),
    });
    expect(warm).toEqual(cold);
    expect(other).toEqual([cold[0]]);
    expect(await stampImageManifestEntries(warm)).toEqual(cold.map((entry) => ({ ...entry, createdAt: STAMP })));
    expect([...sidecarReads].sort()).toEqual([sidecarPath('one'), sidecarPath('two')]);
  });

  it('sees a same-length details edit and a replaced picture', async () => {
    add('edit', 'a fox');
    const [first] = await buildCollectionAssetManifest(collection('edit.png'));
    const { atime, mtime } = statSync(sidecarPath('edit'));
    writeFileSync(sidecarPath('edit'), sidecarText('edit', 'a cat'));
    utimesSync(sidecarPath('edit'), atime, mtime);

    const [edited] = await buildCollectionAssetManifest(collection('edit.png'));
    expect(edited.sidecarSha256).not.toBe(first.sidecarSha256);

    writeFileSync(imagePath('edit'), 'a replacement picture');
    const [replaced] = await buildCollectionAssetManifest(collection('edit.png'));
    expect(replaced.sha256).toBe(digest('a replacement picture'));
  });

  it('uses a details file that appears after the first pass', async () => {
    add('late');
    const [first] = await buildCollectionAssetManifest(collection('late.png'));
    expect(first.sidecarSha256).toBeUndefined();

    writeFileSync(sidecarPath('late'), sidecarText('late', 'a fox'));
    const [second] = await buildCollectionAssetManifest(collection('late.png'));
    expect(second.sidecarSha256).toBe(sidecarGenParamsHash({ prompt: 'a fox', createdAt: STAMP }));
  });

  it('keeps the answer after writing the checksum into the details file', async () => {
    writeFileSync(imagePath('fresh'), 'bytes-fresh');
    writeFileSync(sidecarPath('fresh'), JSON.stringify({ prompt: 'a fox' }));

    const cold = await buildCollectionAssetManifest(collection('fresh.png'));
    expect(JSON.parse(readFileSync(sidecarPath('fresh'), 'utf8')).sha256.value).toBe(cold[0].sha256);
    sidecarReads.length = 0;

    expect(await buildCollectionAssetManifest(collection('fresh.png'))).toEqual(cold);
    expect(sidecarReads).toEqual([]);
  });
});
