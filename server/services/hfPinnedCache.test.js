import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { repairPinnedHfCache, verifyPinnedHfCache } from './hfPinnedCache.js';

vi.mock('./hfToken.js', () => ({ getHfToken: async () => 'fixture-token' }));

const repo = 'example/pinned';
const revision = 'a'.repeat(40);
const rows = [
  { type: 'file', path: 'model.bin', size: 3 },
  { type: 'file', path: 'encoder/config.json', size: 2 },
  { type: 'file', path: 'empty.txt', size: 0 },
];

describe('pinned Hugging Face cache', () => {
  let root;
  let snapshot;
  let fetchHub;

  beforeEach(async () => {
    root = await fs.mkdtemp(join(tmpdir(), 'portos-pinned-cache-'));
    vi.stubEnv('HF_HUB_CACHE', root);
    snapshot = join(root, 'models--example--pinned', 'snapshots', revision);
    await fs.mkdir(join(snapshot, 'encoder'), { recursive: true });
    await fs.writeFile(join(snapshot, 'model.bin'), 'abc');
    fetchHub = vi.fn(async () => Response.json(rows));
    vi.stubGlobal('fetch', fetchHub);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await fs.rm(root, { recursive: true, force: true });
  });

  it('counts absent and wrong-size files, then verifies the repaired snapshot offline', async () => {
    await fs.writeFile(join(snapshot, 'encoder', 'config.json'), '{');
    expect(await verifyPinnedHfCache(repo, { revision })).toMatchObject({
      status: 'partial', cached: false, sizeBytes: 3, missingFileCount: 2,
    });
    expect(fetchHub).toHaveBeenCalledWith(
      new URL(`https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`),
      expect.objectContaining({ redirect: 'error', headers: { Authorization: 'Bearer fixture-token' } }),
    );
    fetchHub.mockRejectedValue(new Error('offline'));
    expect(await repairPinnedHfCache(repo, { revision })).toMatchObject({
      status: 'partial', deleted: ['encoder/config.json'],
    });
    await fs.writeFile(join(snapshot, 'encoder', 'config.json'), '{}');
    await fs.writeFile(join(snapshot, 'empty.txt'), '');
    expect(await verifyPinnedHfCache(repo, { revision })).toMatchObject({
      status: 'ok', cached: true, sizeBytes: 5, missingFileCount: 0,
    });
    expect(fetchHub).toHaveBeenCalledTimes(1);
  });

  it('checks only the declared files of a scoped model at the exact revision', async () => {
    expect(await verifyPinnedHfCache(repo, { revision, only: ['model.bin'] })).toMatchObject({ cached: true });
    expect(await verifyPinnedHfCache(repo, { revision: 'b'.repeat(40) })).toMatchObject({ status: 'missing', cached: false });
  });

  it('includes additional pages and refuses to trust a listing that crosses the Hub boundary', async () => {
    fetchHub.mockResolvedValueOnce(Response.json(rows.slice(0, 1), {
      headers: { Link: '<https://example.com/private>; rel="next"' },
    }));
    expect(await verifyPinnedHfCache(repo, { revision })).toMatchObject({ status: 'unverified', cached: false });
    expect(fetchHub).toHaveBeenCalledTimes(1);
    fetchHub.mockResolvedValueOnce(Response.json(rows.slice(0, 1), {
      headers: { Link: '<?recursive=true&cursor=next>; rel="next"' },
    })).mockResolvedValueOnce(Response.json(rows.slice(1)));
    expect(await verifyPinnedHfCache(repo, { revision })).toMatchObject({ status: 'partial', missingFileCount: 2 });
    expect(fetchHub).toHaveBeenCalledTimes(3);
  });
});
