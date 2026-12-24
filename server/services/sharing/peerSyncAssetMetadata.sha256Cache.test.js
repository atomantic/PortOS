import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

vi.mock('../../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, sha256File: vi.fn(actual.sha256File) };
});

const { sha256File } = await import('../../lib/fileUtils.js');
const { sha256FileCached } = await import('./peerSyncAssetMetadata.js');

const sha = (text) => createHash('sha256').update(text).digest('hex');
let dir;
afterEach(async () => {
  vi.mocked(sha256File).mockClear();
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

describe('sha256FileCached', () => {
  it('re-hashes only when size or mtime changes', async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-shacache-'));
    const file = join(dir, 'clip.mp4');
    await writeFile(file, 'first');
    const when = new Date('2026-01-01T00:00:00Z');
    await utimes(file, when, when);

    expect(await sha256FileCached(file)).toBe(sha('first'));
    expect(await sha256FileCached(file)).toBe(sha('first'));
    expect(sha256File).toHaveBeenCalledTimes(1);

    // Same size, new mtime: must invalidate.
    await writeFile(file, 'other');
    const later = new Date('2026-02-01T00:00:00Z');
    await utimes(file, later, later);
    expect(await sha256FileCached(file)).toBe(sha('other'));
    expect(sha256File).toHaveBeenCalledTimes(2);

    // New size: must invalidate.
    await writeFile(file, 'longer content');
    expect(await sha256FileCached(file)).toBe(sha('longer content'));
    expect(sha256File).toHaveBeenCalledTimes(3);
  });
});
