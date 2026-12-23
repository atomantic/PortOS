import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { tmpdir } from 'os';
import { join } from 'path';
import sharp from 'sharp';
import { makePathsProxy, mockNoPeerSync, mockNoPeers, mockTestIdentity } from '../../lib/mockPathsDataRoot.js';
import { sha256Hex, simulateRemoteSender } from './integration.testFixtures.js';

const tempData = mkdtempSync(join(tmpdir(), 'portos-sharing-locations-data-'));

vi.mock('../../lib/fileUtils.js', async () => makePathsProxy(await vi.importActual('../../lib/fileUtils.js'), { dataRoot: tempData }));
vi.mock('../instances.js', () => mockNoPeers());
vi.mock('../instanceIdentity.js', () => mockTestIdentity({ getInstanceId: () => Promise.resolve('test-instance-id') }));
vi.mock('./peerSync.js', () => mockNoPeerSync());

const { findFfmpeg, mediaNamesLocation } = await import('../../lib/ffmpeg.js');
const buckets = await import('./buckets.js');
const importer = await import('./importer.js');
const { checkBucketLocations, replaceBucketLocations } = await import('./bucketLocations.js');

const ffmpeg = await findFfmpeg();
const library = (kind, ref) => join(tempData, kind === 'video' ? 'videos' : 'images', ref);
const photo = (place) => {
  const picture = sharp({ create: { width: 8, height: 8, channels: 3, background: place ? 'blue' : 'red' } }).jpeg();
  return (place ? picture.withExif({ IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '12/1 34/1 56/1' } }) : picture).toBuffer();
};

describe('filming locations in a bucket from an earlier version', () => {
  let folder;
  let bucket;
  const blob = (hash) => join(folder, 'assets', 'blobs', hash);
  const manifestPath = (id) => join(folder, 'manifests', `${id}.json`);
  const manifest = (id) => JSON.parse(readFileSync(manifestPath(id), 'utf8'));

  // What an earlier version left: the library file's own bytes as the blob, and an index key without a suffix.
  const shareAsBefore = (kind, ref, bytes) => {
    const hash = sha256Hex(bytes);
    writeFileSync(library(kind, ref), bytes);
    writeFileSync(blob(hash), bytes);
    const { mtimeMs, size } = statSync(library(kind, ref));
    const index = existsSync(blob('.index.json')) ? JSON.parse(readFileSync(blob('.index.json'), 'utf8')) : {};
    writeFileSync(blob('.index.json'), JSON.stringify({ ...index, [`${library(kind, ref)}:${mtimeMs}:${size}`]: hash }));
    return { kind, ref, hash };
  };
  const writeManifest = (id, assetRefs, senderInstanceId = 'test-instance-id') => writeFileSync(manifestPath(id),
    JSON.stringify({ id, senderInstanceId, kind: 'media', recordIds: [], assetRefs }));

  beforeEach(async () => {
    rmSync(tempData, { recursive: true, force: true });
    for (const name of ['images', 'videos']) mkdirSync(join(tempData, name), { recursive: true });
    folder = mkdtempSync(join(tmpdir(), 'portos-sharing-locations-bucket-'));
    bucket = await buckets.createBucket({ name: 'Old shares', path: folder, mode: 'auto-merge' });
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));
  afterAll(() => rmSync(tempData, { recursive: true, force: true }));

  it('names the located files, and puts clean copies in their place that another install can import', async (context) => {
    if (!ffmpeg) return context.skip();
    const clip = join(tempData, 'clip.mp4');
    execFileSync(ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=0.4:r=10', '-c:v', 'libx264',
      '-metadata', 'location=+12.3456-045.6789/', clip]);
    const video = shareAsBefore('video', 'walk.mp4', readFileSync(clip));
    const located = shareAsBefore('image', 'beach.jpg', await photo(true));
    const clean = shareAsBefore('image', 'plain.jpg', await photo(false));
    writeFileSync(`${blob(located.hash)}.metadata.json`, '{"prompt":"a beach"}');
    writeManifest('first', [video, located, clean]);
    writeManifest('second', [located]);

    expect(await checkBucketLocations(bucket.id)).toEqual({ checked: 3, located: ['walk.mp4', 'beach.jpg'], kept: [], unchecked: [] });
    expect(await replaceBucketLocations(bucket.id)).toEqual({ checked: 3, replaced: ['walk.mp4', 'beach.jpg'], located: [], kept: [], unchecked: [] });

    for (const old of [blob(video.hash), blob(located.hash), `${blob(located.hash)}.metadata.json`]) expect(existsSync(old)).toBe(false);
    const [newVideo, newPhoto, samePhoto] = manifest('first').assetRefs;
    expect(samePhoto).toEqual(clean);
    expect(manifest('second').assetRefs).toEqual([newPhoto]);
    for (const { hash } of [newVideo, newPhoto]) expect(sha256Hex(readFileSync(blob(hash)))).toBe(hash);
    expect(await mediaNamesLocation(blob(newVideo.hash))).toBe(false);
    expect((await sharp(blob(newPhoto.hash)).metadata()).exif).toBeUndefined();
    expect(sha256Hex(readFileSync(library('video', 'walk.mp4')))).toBe(video.hash);
    expect(sha256Hex(readFileSync(library('image', 'beach.jpg')))).toBe(located.hash);
    expect(await checkBucketLocations(bucket.id)).toEqual({ checked: 3, located: [], kept: [], unchecked: [] });

    for (const { kind, ref } of [video, located, clean]) rmSync(library(kind, ref));
    simulateRemoteSender(folder, 'first.json');
    expect(await importer.processManifest(bucket.id, 'first.json')).toMatchObject({ processed: true });
    expect(sha256Hex(readFileSync(library('video', 'walk.mp4')))).toBe(newVideo.hash);
    expect(sha256Hex(readFileSync(library('image', 'beach.jpg')))).toBe(newPhoto.hash);
    expect(JSON.parse(readFileSync(library('image', 'beach.metadata.json'), 'utf8'))).toMatchObject({ prompt: 'a beach' });
  });

  it('keeps a file that a share from another install names, and says so', async () => {
    const located = shareAsBefore('image', 'beach.jpg', await photo(true));
    writeManifest('mine', [located]);
    writeManifest('theirs', [located], 'another-install');
    writeManifest('odd', {}, 'another-install');
    expect(await replaceBucketLocations(bucket.id)).toEqual({ checked: 1, replaced: [], located: [], kept: ['beach.jpg'], unchecked: [] });
    expect(existsSync(blob(located.hash))).toBe(true);
    expect(manifest('theirs').assetRefs).toEqual([located]);
    expect(manifest('mine').assetRefs[0].hash).not.toBe(located.hash);
    expect(await checkBucketLocations(bucket.id)).toMatchObject({ located: [], kept: ['beach.jpg'] });
  });

  it('deletes an old file only when the clean copy in the folder is whole, and answers two clicks at once', async () => {
    const located = shareAsBefore('image', 'beach.jpg', await photo(true));
    writeManifest('mine', [located]);
    await replaceBucketLocations(bucket.id);
    const { hash } = manifest('mine').assetRefs[0];
    writeFileSync(blob(located.hash), await photo(true));
    writeManifest('mine', [located]);
    writeFileSync(blob(hash), 'cut short');
    expect(await replaceBucketLocations(bucket.id)).toMatchObject({ replaced: [], located: ['beach.jpg'] });
    expect(existsSync(blob(located.hash))).toBe(true);
    expect(manifest('mine').assetRefs).toEqual([located]);

    const [first, second] = await Promise.all([replaceBucketLocations(bucket.id), replaceBucketLocations(bucket.id)]);
    expect(first).toMatchObject({ replaced: ['beach.jpg'], located: [], unchecked: [] });
    expect(second).toMatchObject({ replaced: [], located: [], unchecked: [] });
    expect(sha256Hex(readFileSync(blob(hash)))).toBe(hash);
  });

  it('deletes a file that a later share of the same record left behind, also when only an archived share names it', async () => {
    const orphan = shareAsBefore('image', 'orphan.jpg', await photo(true));
    const archived = shareAsBefore('image', 'archived.jpg', await sharp(await photo(true)).keepMetadata().png().toBuffer());
    mkdirSync(join(folder, '.archive', 'manifests'), { recursive: true });
    writeFileSync(join(folder, '.archive', 'manifests', 'old.json'), JSON.stringify({ id: 'old', senderInstanceId: 'test-instance-id', assetRefs: [archived] }));
    expect((await checkBucketLocations(bucket.id)).located.sort()).toEqual(['archived.jpg', 'orphan.jpg']);
    const { replaced } = await replaceBucketLocations(bucket.id);
    expect(replaced.sort()).toEqual(['archived.jpg', 'orphan.jpg']);
    for (const { hash } of [orphan, archived]) expect(existsSync(blob(hash))).toBe(false);

    // The index is out of the folder now; the one on this computer still finds a file that a slow sync brings back.
    expect(existsSync(blob('.index.json'))).toBe(false);
    writeFileSync(blob(orphan.hash), await photo(true));
    expect((await checkBucketLocations(bucket.id)).located).toEqual(['orphan.jpg']);
  });

  it('lists a file it cannot check and leaves it alone', async () => {
    const missing = { kind: 'image', ref: 'missing.jpg', hash: 'a'.repeat(64) };
    const altered = shareAsBefore('image', 'altered.jpg', await photo(true));
    writeFileSync(blob(altered.hash), await photo(false));
    const broken = shareAsBefore('image', 'broken.jpg', Buffer.from('not a picture'));
    writeFileSync(join(folder, 'assets', 'images', 'by-name.jpg'), await photo(true));
    writeManifest('mine', [missing, altered, broken, { kind: 'image', ref: 'by-name.jpg' }]);
    const before = readFileSync(manifestPath('mine'), 'utf8');
    const unchecked = ['by-name.jpg', 'missing.jpg', 'altered.jpg', 'broken.jpg'];
    expect(await checkBucketLocations(bucket.id)).toEqual({ checked: 0, located: [], kept: [], unchecked });
    expect(await replaceBucketLocations(bucket.id)).toEqual({ checked: 0, replaced: [], located: [], kept: [], unchecked });
    expect(readFileSync(manifestPath('mine'), 'utf8')).toBe(before);
    for (const { hash } of [altered, broken]) expect(existsSync(blob(hash))).toBe(true);
  });

  it('changes nothing when a share cannot be read, or when the folder is offline or read-only', async () => {
    const located = shareAsBefore('image', 'beach.jpg', await photo(true));
    writeManifest('mine', [located]);
    const before = readFileSync(manifestPath('mine'), 'utf8');
    const unchanged = () => {
      expect(readFileSync(manifestPath('mine'), 'utf8')).toBe(before);
      expect(existsSync(blob(located.hash))).toBe(true);
    };
    const refused = { code: buckets.ERR_PATH_UNUSABLE };

    writeFileSync(manifestPath('half-synced'), '{"id":');
    await expect(checkBucketLocations(bucket.id)).rejects.toMatchObject({ ...refused, message: expect.stringContaining('half-synced.json') });
    await expect(replaceBucketLocations(bucket.id)).rejects.toMatchObject(refused);
    unchanged();
    rmSync(manifestPath('half-synced'));

    renameSync(folder, `${folder}-away`);
    await expect(checkBucketLocations(bucket.id)).rejects.toMatchObject(refused);
    await expect(replaceBucketLocations(bucket.id)).rejects.toMatchObject(refused);
    mkdirSync(folder); // An empty mount point must not count as a bucket without located files.
    await expect(checkBucketLocations(bucket.id)).rejects.toMatchObject(refused);
    rmSync(folder, { recursive: true });
    renameSync(`${folder}-away`, folder);
    unchanged();

    if (process.platform === 'win32' || process.getuid() === 0) return;
    const blobs = join(folder, 'assets', 'blobs');
    chmodSync(blobs, 0o555);
    try {
      await expect(replaceBucketLocations(bucket.id)).rejects.toMatchObject({ ...refused, message: expect.stringContaining('No old file was deleted') });
    } finally { chmodSync(blobs, 0o755); }
    unchanged();
  });
});
