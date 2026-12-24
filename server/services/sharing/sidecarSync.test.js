import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const indexedSidecars = [];
vi.mock('../mediaAssetIndex/index.js', () => ({
  indexImage: async ({ filename }) => indexedSidecars.push(JSON.parse(await readFile(join(PATHS.images, filename.replace(/\.png$/, '.metadata.json')), 'utf8'))),
}));

// Mock peerFetch for network isolation.
vi.mock('../../lib/peer/peerHttpClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  peerFetch: vi.fn(),
  peerSocketOptions: {},
}));

// Mock instances.js / instanceIdentity.js so backfillMissingSidecars can be
// tested without live peers.
vi.mock('../instances.js', async () => ({
  getPeers: vi.fn(),
}));
vi.mock('../instanceIdentity.js', async () => ({
  UNKNOWN_INSTANCE_ID: 'unknown',
  getInstanceId: vi.fn().mockResolvedValue('test-instance'),
}));

// Mock peerUrl so base URL generation is deterministic in tests.
vi.mock('../../lib/peer/peerUrl.js', async () => ({
  peerBaseUrl: vi.fn((peer) => `http://${peer.instanceId}.test:5555`),
}));

import { PATHS } from '../../lib/fileUtils.js';
import { peerFetch } from '../../lib/peer/peerHttpClient.js';
import { getPeers } from '../instances.js';
import { pullSidecarForImage, backfillMissingSidecars, recordImageSupplier } from './sidecarSync.js';
import { editImageSidecar } from '../imageGen/sidecarStore.js';
import { getOrComputeImageSha256 } from '../../lib/assetHash.js';
import '../imageGen/local.js'; // registers the sidecar-queue sha256 writer

let tmp;
let originalImagesPath;

beforeEach(async () => {
  indexedSidecars.length = 0;
  originalImagesPath = PATHS.images;
  tmp = join(tmpdir(), `portos-sidecar-test-${Date.now()}-${Math.random()}`);
  await mkdir(join(tmp, 'images'), { recursive: true });
  PATHS.images = join(tmp, 'images');
  vi.mocked(peerFetch).mockReset();
  vi.mocked(getPeers).mockReset();
});

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
  PATHS.images = originalImagesPath;
});

const fakePeer = { instanceId: 'peer-x', name: 'Peer X' };
const fakeBase = 'http://peer-x.test:5555';

describe('pullSidecarForImage', () => {
  it('ends a stalled sidecar body without writing it and permits a later pull', async () => {
    const body = JSON.stringify({ prompt: 'a cat' });
    let stream;
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ start(controller) { stream = controller; }, cancel }), {
      headers: { 'Content-Length': String(Buffer.byteLength(body)) },
    });
    vi.mocked(peerFetch).mockResolvedValueOnce(response);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let outcome;
    const pending = pullSidecarForImage(fakePeer, fakeBase, 'retry.png').then(result => { outcome = result; });
    try {
      await vi.waitFor(() => expect(response.body.locked).toBe(true));
      await vi.advanceTimersByTimeAsync(60000);
      expect(outcome).toBe(false);
      expect(cancel).toHaveBeenCalledOnce();
      expect(existsSync(join(PATHS.images, 'retry.metadata.json'))).toBe(false);
      vi.mocked(peerFetch).mockResolvedValue(new Response(body, { headers: { 'Content-Length': String(Buffer.byteLength(body)) } }));
      expect(await pullSidecarForImage(fakePeer, fakeBase, 'retry.png')).toBe(true);
    } finally {
      stream.error(new Error('Synthetic stream cleanup'));
      await pending;
      vi.useRealTimers();
    }
  });

  it('fetches and writes sidecar when peer returns ok', async () => {
    const sidecarBody = JSON.stringify({ prompt: 'a cat', model: 'flux' });
    const buf = Buffer.from(sidecarBody);
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(buf.byteLength) }),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    });

    const result = await pullSidecarForImage(fakePeer, fakeBase, 'test.png');
    expect(result).toBe(true);

    const sidecarPath = join(PATHS.images, 'test.metadata.json');
    expect(existsSync(sidecarPath)).toBe(true);
    const written = JSON.parse(await readFile(sidecarPath, 'utf8'));
    expect(written.prompt).toBe('a cat');
    expect(indexedSidecars).toEqual([written]);
  });

  it('returns false and writes nothing when peer returns !ok (404)', async () => {
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 404 });

    const result = await pullSidecarForImage(fakePeer, fakeBase, 'missing.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'missing.metadata.json'))).toBe(false);
  });

  it('returns false and does not throw when peerFetch rejects', async () => {
    vi.mocked(peerFetch).mockRejectedValue(new Error('network error'));

    const result = await pullSidecarForImage(fakePeer, fakeBase, 'error.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'error.metadata.json'))).toBe(false);
  });

  it('returns false when peer returns an empty body', async () => {
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': '0' }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });

    const result = await pullSidecarForImage(fakePeer, fakeBase, 'empty.png');
    expect(result).toBe(false);
  });

  it('constructs the correct URL including encoded sidecar name + abort signal', async () => {
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 404 });
    await pullSidecarForImage(fakePeer, fakeBase, 'my image.png');
    expect(peerFetch).toHaveBeenCalledWith(
      `${fakeBase}/data/images/${encodeURIComponent('my image.metadata.json')}`,
      expect.objectContaining({ maxBytes: expect.any(Number), signal: expect.any(AbortSignal) }),
      fakePeer
    );
  });

  it('returns false and writes nothing when the body is not valid JSON (HTML error page guard)', async () => {
    const htmlBody = Buffer.from('<!DOCTYPE html><html><body>500 oops</body></html>');
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(htmlBody.byteLength) }),
      arrayBuffer: async () => htmlBody.buffer.slice(htmlBody.byteOffset, htmlBody.byteOffset + htmlBody.byteLength),
    });
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'htmlpage.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'htmlpage.metadata.json'))).toBe(false);
  });

  it('returns false and writes nothing when the JSON body is not an object (scalar/array)', async () => {
    // Valid JSON but a non-object — writing it would corrupt the gallery reader
    // (getOrComputeImageSha256 spreads `sidecar || {}`; a string spreads to char keys).
    for (const body of ['"oops"', '[1,2,3]', '42', 'true', 'null']) {
      vi.mocked(peerFetch).mockReset();
      const buf = Buffer.from(body);
      vi.mocked(peerFetch).mockResolvedValue({
        ok: true,
        headers: new Headers({ 'content-length': String(buf.byteLength) }),
        arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      });
      const result = await pullSidecarForImage(fakePeer, fakeBase, 'scalar.png');
      expect(result).toBe(false);
    }
    expect(existsSync(join(PATHS.images, 'scalar.metadata.json'))).toBe(false);
  });

  const streamingRes = (contentLength, ...chunks) => {
    let i = 0;
    const response = new Response(new ReadableStream({
      pull(controller) {
        if (i < chunks.length) controller.enqueue(chunks[i++]);
        else controller.close();
      },
    }), { headers: { 'content-length': String(contentLength) } });
    response.arrayBuffer = async () => { throw new Error('should stream via getReader, not arrayBuffer'); };
    return response;
  };

  it('streams the body via getReader (native-fetch path) and writes a valid sidecar', async () => {
    const body = Buffer.from(JSON.stringify({ prompt: 'streamed' }));
    vi.mocked(peerFetch).mockResolvedValue(streamingRes(body.byteLength, new Uint8Array(body)));
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'streamed.png');
    expect(result).toBe(true);
    const written = JSON.parse(await readFile(join(PATHS.images, 'streamed.metadata.json'), 'utf8'));
    expect(written.prompt).toBe('streamed');
  });

  it('aborts the stream and writes nothing when the body exceeds the cap despite a small Content-Length (lying peer)', async () => {
    // Content-Length LIES (100 bytes, passes the cap check) but the streamed
    // body is 300KB (> 256KB cap). The streaming reader must abort, not buffer.
    const oversized = new Uint8Array(300 * 1024);
    vi.mocked(peerFetch).mockResolvedValue(streamingRes(100, oversized));
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'liar.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'liar.metadata.json'))).toBe(false);
  });

  it('returns false and writes nothing when the peer sidecar is cache-only (sha256 block, no prompt)', async () => {
    // A cache-only sidecar has no prompt to recover and could clobber a
    // prompt-bearing local one — must not be written.
    const cacheOnly = Buffer.from(JSON.stringify({ sha256: { value: 'a'.repeat(64), mtimeMs: 1, size: 2 } }));
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(cacheOnly.byteLength) }),
      arrayBuffer: async () => cacheOnly.buffer.slice(cacheOnly.byteOffset, cacheOnly.byteOffset + cacheOnly.byteLength),
    });
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'cacheonly.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'cacheonly.metadata.json'))).toBe(false);
  });

  it('rejects path-traversal filenames before any fetch or FS op', async () => {
    vi.mocked(peerFetch).mockResolvedValue({ ok: true, arrayBuffer: async () => Buffer.from('{}').buffer });
    const result = await pullSidecarForImage(fakePeer, fakeBase, '../../etc/passwd.png');
    expect(result).toBe(false);
    // Never even hit the network for a traversal name.
    expect(peerFetch).not.toHaveBeenCalled();
  });

  it('rejects an over-cap content-length before buffering', async () => {
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(10 * 1024 * 1024) }), // 10MB >> 256KB cap
      arrayBuffer: async () => { throw new Error('should not buffer an over-cap body'); },
    });
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'huge.png');
    expect(result).toBe(false);
    expect(existsSync(join(PATHS.images, 'huge.metadata.json'))).toBe(false);
  });

  it('refuses when the content-length header is missing (cannot bound the body)', async () => {
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({}),
      arrayBuffer: async () => Buffer.from('{}').buffer,
    });
    const result = await pullSidecarForImage(fakePeer, fakeBase, 'noheader.png');
    expect(result).toBe(false);
  });
});

describe("pullSidecarForImage and this machine's own fields", () => {
  const respond = (body) => {
    const buf = Buffer.from(JSON.stringify(body));
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(buf.byteLength) }),
      arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
    });
  };
  const sidecarPath = () => join(PATHS.images, 'img.metadata.json');
  const written = async () => JSON.parse(await readFile(sidecarPath(), 'utf8'));
  const forged = { hidden: true, pendingDelete: { peerId: 'p', queuedAt: '2026-01-01T00:00:00.000Z' }, suppliedByInstanceId: 'forged' };

  it("takes a new image's origin from the peer, records the peer as supplier, and none of the peer's own fields", async () => {
    respond({ prompt: 'a fox', originInstanceId: 'origin-o', ...forged });
    expect(await pullSidecarForImage(fakePeer, fakeBase, 'img.png')).toBe(true);
    expect(await written()).toEqual({ prompt: 'a fox', originInstanceId: 'origin-o', suppliedByInstanceId: 'peer-x' });
  });

  it("never changes a held image's origin or this machine's fields", async () => {
    const local = { prompt: 'old', hidden: true, pendingDelete: { peerId: 'q', queuedAt: '2026-02-01T00:00:00.000Z' } };
    await writeFile(sidecarPath(), JSON.stringify(local));
    respond({ prompt: 'new', originInstanceId: 'claimant', hidden: false, suppliedByInstanceId: 'forged' });
    expect(await pullSidecarForImage(fakePeer, fakeBase, 'img.png')).toBe(true);
    // Origin-less here stays origin-less: no peer can claim the image and then delete it.
    expect(await written()).toEqual({ prompt: 'new', hidden: true, pendingDelete: local.pendingDelete });
  });
});

describe('recordImageSupplier', () => {
  const sidecarFile = () => join(PATHS.images, 'pulled.metadata.json');
  const read = async () => JSON.parse(await readFile(sidecarFile(), 'utf8'));

  it('records the supplier of a pulled image with no sidecar, alongside a concurrent edit', async () => {
    await writeFile(join(PATHS.images, 'pulled.png'), 'bytes');
    // Both go through the per-file edit queue, so neither drops the other.
    const [recorded] = await Promise.all([
      recordImageSupplier('pulled.png', 'peer-x'),
      editImageSidecar('pulled.png', (metadata) => { metadata.hidden = true; return true; }),
    ]);
    expect(recorded).toBe(true);
    expect(await read()).toEqual({ suppliedByInstanceId: 'peer-x', hidden: true });
    expect(await recordImageSupplier('pulled.png', 'peer-y')).toBe(false);
    expect((await read()).suppliedByInstanceId).toBe('peer-x');
  });

  it("never names a supplier for an image held here whose sidecar survived its bytes", async () => {
    await writeFile(join(PATHS.images, 'pulled.png'), 'bytes');
    await writeFile(sidecarFile(), JSON.stringify({ prompt: 'mine', originInstanceId: 'test-instance' }));
    expect(await recordImageSupplier('pulled.png', 'peer-x')).toBe(false);
    expect(await read()).toEqual({ prompt: 'mine', originInstanceId: 'test-instance' });
  });
});

describe('recordImageSupplier racing the image hash cache write', () => {
  it('keeps both the sha256 cache and the supplier', async () => {
    const imagePath = join(PATHS.images, 'raced.png');
    await writeFile(imagePath, 'bytes');
    await writeFile(join(PATHS.images, 'raced.metadata.json'), JSON.stringify({ hidden: true }));
    // The hash call reads the sidecar before hashing; the supplier record lands
    // while it hashes. Only the shared edit queue lets the later cache write
    // see the supplier instead of overwriting it with its stale read.
    const hashing = getOrComputeImageSha256(imagePath);
    const recorded = await recordImageSupplier('raced.png', 'peer-x');
    const { hash } = await hashing;
    expect(recorded).toBe(true);
    const onDisk = JSON.parse(await readFile(join(PATHS.images, 'raced.metadata.json'), 'utf8'));
    expect(onDisk).toMatchObject({ hidden: true, suppliedByInstanceId: 'peer-x', sha256: { value: hash } });
  });
});

describe('backfillMissingSidecars', () => {
  it('attempts only images without sidecars and skips already-present ones', async () => {
    // Create two images: one with a real gen-params sidecar already, one bare.
    await writeFile(join(PATHS.images, 'with-sidecar.png'), Buffer.from('img1'));
    await writeFile(
      join(PATHS.images, 'with-sidecar.metadata.json'),
      Buffer.from(JSON.stringify({ prompt: 'already has a prompt' })),
    );
    await writeFile(join(PATHS.images, 'bare.png'), Buffer.from('img2'));

    const sidecarBuf = Buffer.from(JSON.stringify({ prompt: 'recovered' }));
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(sidecarBuf.byteLength) }),
      arrayBuffer: async () => sidecarBuf.buffer.slice(
        sidecarBuf.byteOffset, sidecarBuf.byteOffset + sidecarBuf.byteLength
      ),
    });

    const result = await backfillMissingSidecars({
      filenames: ['with-sidecar.png', 'bare.png'],
    });

    // Only the bare image was attempted.
    expect(result.attempted).toBe(1);
    expect(result.recovered).toBe(1);
    // The sidecar that was already present was NOT re-fetched.
    expect(peerFetch).toHaveBeenCalledTimes(1);
    // The recovered sidecar is now on disk.
    expect(existsSync(join(PATHS.images, 'bare.metadata.json'))).toBe(true);
  });

  it('returns { attempted: 0, recovered: 0 } when all sidecars already have gen-params', async () => {
    await writeFile(join(PATHS.images, 'all.png'), Buffer.from('img'));
    await writeFile(
      join(PATHS.images, 'all.metadata.json'),
      Buffer.from(JSON.stringify({ prompt: 'p', model: 'flux' })),
    );
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);

    const result = await backfillMissingSidecars({ filenames: ['all.png'] });
    expect(result.attempted).toBe(0);
    expect(result.recovered).toBe(0);
    expect(peerFetch).not.toHaveBeenCalled();
  });

  it('treats a cache-only sidecar (just sha256, no prompt) as missing and attempts a pull', async () => {
    // getOrComputeImageSha256 writes this exact shape for every image it hashes
    // during sync — it has NO prompt, so "Pull missing prompts" must still try.
    await writeFile(join(PATHS.images, 'cacheonly.png'), Buffer.from('img'));
    await writeFile(
      join(PATHS.images, 'cacheonly.metadata.json'),
      Buffer.from(JSON.stringify({ sha256: { value: 'a'.repeat(64), mtimeMs: 1, size: 3 } })),
    );
    const recoveredBuf = Buffer.from(JSON.stringify({ prompt: 'recovered prompt' }));
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);
    vi.mocked(peerFetch).mockResolvedValue({
      ok: true,
      headers: new Headers({ 'content-length': String(recoveredBuf.byteLength) }),
      arrayBuffer: async () => recoveredBuf.buffer.slice(
        recoveredBuf.byteOffset, recoveredBuf.byteOffset + recoveredBuf.byteLength,
      ),
    });

    const result = await backfillMissingSidecars({ filenames: ['cacheonly.png'] });
    expect(result.attempted).toBe(1);
    expect(result.recovered).toBe(1);
    expect(peerFetch).toHaveBeenCalledTimes(1);
    // The cache-only sidecar was overwritten with the real prompt metadata.
    const written = JSON.parse(await readFile(join(PATHS.images, 'cacheonly.metadata.json'), 'utf8'));
    expect(written.prompt).toBe('recovered prompt');
  });

  it('returns { attempted: 1, recovered: 0 } when no peer has the sidecar', async () => {
    await writeFile(join(PATHS.images, 'bare2.png'), Buffer.from('img'));
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);
    vi.mocked(peerFetch).mockResolvedValue({ ok: false, status: 404 });

    const result = await backfillMissingSidecars({ filenames: ['bare2.png'] });
    expect(result.attempted).toBe(1);
    expect(result.recovered).toBe(0);
  });

  it('skips offline peers', async () => {
    await writeFile(join(PATHS.images, 'bare3.png'), Buffer.from('img'));
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-offline', name: 'Offline', status: 'offline' },
    ]);

    const result = await backfillMissingSidecars({ filenames: ['bare3.png'] });
    expect(result.attempted).toBe(1);
    expect(result.recovered).toBe(0);
    expect(peerFetch).not.toHaveBeenCalled();
  });

  it('skips peers the user turned off (enabled:false or syncEnabled:false)', async () => {
    await writeFile(join(PATHS.images, 'bare-off.png'), Buffer.from('img'));
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-disabled', name: 'Disabled', status: 'online', enabled: false },
      { instanceId: 'peer-nosync', name: 'NoSync', status: 'online', syncEnabled: false },
    ]);

    const result = await backfillMissingSidecars({ filenames: ['bare-off.png'] });
    expect(result.attempted).toBe(1);
    expect(result.recovered).toBe(0);
    // Neither opted-out peer is contacted.
    expect(peerFetch).not.toHaveBeenCalled();
  });

  it('skips filenames whose image bytes are not on disk (no orphan sidecar, no fetch)', async () => {
    // Image file intentionally NOT written — only a stale filename is passed.
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);
    const result = await backfillMissingSidecars({ filenames: ['ghost.png'] });
    expect(result.attempted).toBe(0);
    expect(result.recovered).toBe(0);
    expect(peerFetch).not.toHaveBeenCalled();
    // No orphan sidecar was written for the absent image.
    expect(existsSync(join(PATHS.images, 'ghost.metadata.json'))).toBe(false);
  });

  it('handles non-array filenames gracefully (returns zeros)', async () => {
    vi.mocked(getPeers).mockResolvedValue([]);
    const result = await backfillMissingSidecars({ filenames: null });
    expect(result.attempted).toBe(0);
    expect(result.recovered).toBe(0);
  });

  it('skips path-traversal filenames (never attempts them)', async () => {
    vi.mocked(getPeers).mockResolvedValue([
      { instanceId: 'peer-a', name: 'Peer A', status: 'online' },
    ]);
    const result = await backfillMissingSidecars({
      filenames: ['../../etc/passwd.png', 'sub/dir/asset.png'],
    });
    expect(result.attempted).toBe(0);
    expect(result.recovered).toBe(0);
    expect(peerFetch).not.toHaveBeenCalled();
  });
});
