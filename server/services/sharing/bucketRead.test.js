import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readManifest } from './manifest.js';
import { readReferencedRecords } from './importerRecords.js';
import { bucketRecordPath } from './buckets.js';
import { readBucketJson } from './bucketRead.js';

describe('share-bucket JSON readers treat the bucket as untrusted', () => {
  let root;
  let bucket;
  let outside;
  const id = 'ser-aaaa1111';

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-bucket-read-'));
    bucket = join(root, 'bucket');
    outside = join(root, 'outside');
    await mkdir(join(bucket, 'manifests'), { recursive: true });
    await mkdir(join(bucket, 'records', 'series'), { recursive: true });
    await mkdir(outside, { recursive: true });
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it('reads a normal manifest and record', async () => {
    await writeFile(join(bucket, 'manifests', 'm.json'), JSON.stringify({ id: 'm' }));
    expect(await readManifest(bucket, 'm.json')).toEqual({ id: 'm' });
    await writeFile(bucketRecordPath(bucket, 'series', id), JSON.stringify({ id }));
    const { records } = await readReferencedRecords(bucket, { recordIds: [id] });
    expect(records.series).toEqual([{ id }]);
  });

  it('refuses a manifest symlinked outside the bucket', async () => {
    await writeFile(join(outside, 'secret.json'), JSON.stringify({ stolen: true }));
    await symlink(join(outside, 'secret.json'), join(bucket, 'manifests', 'm.json'));
    expect(await readManifest(bucket, 'm.json')).toBeNull();
  });

  it('refuses a record symlinked outside the bucket', async () => {
    await writeFile(join(outside, 'secret.json'), JSON.stringify({ id }));
    await symlink(join(outside, 'secret.json'), bucketRecordPath(bucket, 'series', id));
    const { records, missing } = await readReferencedRecords(bucket, { recordIds: [id] });
    expect(records.series).toEqual([]);
    expect(missing).toContain(id);
  });

  it('rejects traversal manifest filenames', async () => {
    await writeFile(join(bucket, 'escape.json'), JSON.stringify({ id: 'x' }));
    expect(await readManifest(bucket, '../escape.json')).toBeNull();
    expect(await readManifest(bucket, 'sub/../../escape.json')).toBeNull();
  });

  it('refuses oversized JSON', async () => {
    const file = join(bucket, 'records', 'big.json');
    await writeFile(file, JSON.stringify({ pad: 'x'.repeat(200) }));
    expect(await readBucketJson(bucket, file, { maxBytes: 64 })).toBeNull();
    expect(await readBucketJson(bucket, file)).toEqual({ pad: 'x'.repeat(200) });
  });

  it('returns null for missing and malformed files', async () => {
    expect(await readManifest(bucket, 'nope.json')).toBeNull();
    await writeFile(join(bucket, 'manifests', 'bad.json'), '{not json');
    expect(await readManifest(bucket, 'bad.json')).toBeNull();
  });
});
