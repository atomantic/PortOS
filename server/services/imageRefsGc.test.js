import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fsPromises from 'node:fs/promises';
import { mkdir, writeFile, rm, utimes, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  sweepOrphanRefImages,
  collectReferencedRefBasenames,
  ORPHAN_REF_MAX_AGE_MS,
} from './imageRefsGc.js';

vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal();
  return { ...fs, readFile: vi.fn(fs.readFile), readdir: vi.fn(fs.readdir) };
});

// Pin a clock so age math is deterministic.
const NOW = Date.parse('2026-06-12T00:00:00Z');
const OLD = NOW - ORPHAN_REF_MAX_AGE_MS - 60_000; // just past the grace window
const YOUNG = NOW - 60_000; // 1 min old — inside the window

let root;
let refsDir;
let imagesDir;

// Write a staged-upload file with a controlled mtime.
async function stageRef(name, mtimeMs = OLD) {
  const p = join(refsDir, name);
  await writeFile(p, 'x');
  const secs = mtimeMs / 1000;
  await utimes(p, secs, secs);
}

// Write a gallery sidecar that references the given init/reference basenames.
async function sidecar(jobId, { init = null, refs = [] } = {}) {
  await writeFile(
    join(imagesDir, `${jobId}.metadata.json`),
    JSON.stringify({ id: jobId, initImageFilename: init, referenceImageFilenames: refs }),
  );
}

beforeEach(async () => {
  root = join(tmpdir(), `portos-imagerefsgc-${process.pid}-${Math.floor(NOW)}-${Math.random().toString(36).slice(2)}`);
  refsDir = join(root, 'image-refs');
  imagesDir = join(root, 'images');
  await mkdir(refsDir, { recursive: true });
  await mkdir(imagesDir, { recursive: true });
});

afterEach(async () => {
  vi.resetAllMocks();
  await rm(root, { recursive: true, force: true });
});

describe('collectReferencedRefBasenames', () => {
  it('collects init + reference basenames from every sidecar, deduped', async () => {
    await sidecar('job1', { init: 'init-aaa.png', refs: ['ref-bbb.png', 'ref-ccc.png'] });
    await sidecar('job2', { init: 'init-aaa.png' }); // duplicate init across renders
    const set = await collectReferencedRefBasenames(imagesDir);
    expect([...set].sort()).toEqual(['init-aaa.png', 'ref-bbb.png', 'ref-ccc.png']);
  });

  it('normalizes any path to a basename and tolerates absent/empty fields', async () => {
    await sidecar('job1', { init: '/abs/path/init-ddd.png', refs: [] });
    await sidecar('job2', {}); // both fields null/empty
    const set = await collectReferencedRefBasenames(imagesDir);
    expect([...set]).toEqual(['init-ddd.png']);
  });

  it('returns an empty set when the images dir is missing', async () => {
    const set = await collectReferencedRefBasenames(join(root, 'does-not-exist'));
    expect(set.size).toBe(0);
  });
});

describe('sweepOrphanRefImages', () => {
  // Staged uploads are always named from randomUUID(), so the discriminator
  // is hex+dash only — fixtures use UUID-shaped names to match real files.
  const ORPHAN_A = 'init-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa.png';
  const ORPHAN_B = 'ref-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb.png';
  const KEPT_INIT = 'init-cccccccc-3333-4333-8333-cccccccccccc.png';
  const KEPT_REF = 'ref-dddddddd-4444-4444-8444-dddddddddddd.png';
  const YOUNG_INIT = 'init-eeeeeeee-5555-4555-8555-eeeeeeeeeeee.png';

  it('preserves requested peer inputs and omitted local inputs through repeated sweeps', async () => {
    await stageRef(KEPT_INIT);
    await stageRef(KEPT_REF);
    await stageRef(ORPHAN_A);
    await writeFile(join(imagesDir, 'peer.metadata.json'), JSON.stringify({
      federatedPeerId: 'example-peer',
      requestedInputImages: [{ role: 'initImage', filename: KEPT_INIT }],
    }));
    await writeFile(join(imagesDir, 'local.metadata.json'), JSON.stringify({
      omittedInputImages: [{ role: 'referenceImages', filename: KEPT_REF, reason: 'unsupported-render-path' }],
    }));
    expect(await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir }))
      .toEqual({ deleted: 1, keptReferenced: 2, keptYoung: 0 });
    expect(await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir }))
      .toEqual({ deleted: 0, keptReferenced: 2, keptYoung: 0 });
    expect((await readdir(refsDir)).sort()).toEqual([KEPT_INIT, KEPT_REF].sort());
  });

  it.each([
    ['truncated JSON', '{ not json'],
    ['null', 'null'],
    ['array', '[]'],
    ['scalar', '42'],
    ['invalid legacy references', JSON.stringify({ referenceImageFilenames: 'ref-aaa.png' })],
    ['invalid requested reference', JSON.stringify({ requestedInputImages: [{ filename: 42 }] })],
    ['invalid omitted references', JSON.stringify({ omittedInputImages: {} })],
  ])('does not delete any upload on %s metadata, and retries after repair', async (_label, raw) => {
    await stageRef(ORPHAN_A);
    await stageRef(KEPT_INIT);
    await sidecar('valid', { init: KEPT_INIT });
    const brokenPath = join(imagesDir, 'broken.metadata.json');
    await writeFile(brokenPath, raw);
    await expect(sweepOrphanRefImages({ now: NOW, refsDir, imagesDir })).rejects.toThrow();
    expect((await readdir(refsDir)).sort()).toEqual([ORPHAN_A, KEPT_INIT].sort());
    await writeFile(brokenPath, '{}');
    expect(await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir }))
      .toEqual({ deleted: 1, keptReferenced: 1, keptYoung: 0 });
  });

  it.each(['gallery listing', 'sidecar read', 'sidecar vanished'])('stops on failed %s and succeeds on retry', async (failure) => {
    await stageRef(ORPHAN_A);
    await stageRef(KEPT_INIT);
    await sidecar('valid', { init: KEPT_INIT });
    const method = failure === 'gallery listing' ? 'readdir' : 'readFile';
    const original = (await vi.importActual('node:fs/promises'))[method];
    const target = failure === 'gallery listing' ? imagesDir : join(imagesDir, 'valid.metadata.json');
    const spy = fsPromises[method].mockImplementation((path, ...args) => {
      if (path === target) return Promise.reject(Object.assign(new Error('Fixture read failure'), {
        code: failure === 'sidecar vanished' ? 'ENOENT' : 'EACCES',
      }));
      return original(path, ...args);
    });
    await expect(sweepOrphanRefImages({ now: NOW, refsDir, imagesDir })).rejects.toThrow();
    expect((await readdir(refsDir)).sort()).toEqual([ORPHAN_A, KEPT_INIT].sort());
    spy.mockReset();
    expect(await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir }))
      .toEqual({ deleted: 1, keptReferenced: 1, keptYoung: 0 });
  });

  it('cleans proven orphans when the gallery directory has never been created', async () => {
    await stageRef(ORPHAN_A);
    expect(await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir: join(root, 'absent-gallery') }))
      .toEqual({ deleted: 1, keptReferenced: 0, keptYoung: 0 });
  });

  it('deletes old, unreferenced staged uploads', async () => {
    await stageRef(ORPHAN_A, OLD);
    await stageRef(ORPHAN_B, OLD);
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res.deleted).toBe(2);
    expect(existsSync(join(refsDir, ORPHAN_A))).toBe(false);
    expect(existsSync(join(refsDir, ORPHAN_B))).toBe(false);
  });

  it('keeps a file still referenced by a gallery sidecar, even when old', async () => {
    await stageRef(KEPT_INIT, OLD);
    await sidecar('job1', { init: KEPT_INIT });
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res).toMatchObject({ deleted: 0, keptReferenced: 1 });
    expect(existsSync(join(refsDir, KEPT_INIT))).toBe(true);
  });

  it('keeps a referenced file named only in referenceImageFilenames', async () => {
    await stageRef(KEPT_REF, OLD);
    await sidecar('job1', { refs: [KEPT_REF] });
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res.deleted).toBe(0);
    expect(res.keptReferenced).toBe(1);
  });

  it('spares a young unreferenced file (codex / in-flight backstop)', async () => {
    await stageRef(YOUNG_INIT, YOUNG);
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res).toMatchObject({ deleted: 0, keptYoung: 1 });
    expect(existsSync(join(refsDir, YOUNG_INIT))).toBe(true);
  });

  it('never touches non-staged files (character sheets, others)', async () => {
    await stageRef('universe-14590a09-chr-cb8e-blueprint-aaa.png', OLD);
    await stageRef('sheet-something.png', OLD);
    await stageRef('random.png', OLD);
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res.deleted).toBe(0);
    const remaining = await readdir(refsDir);
    expect(remaining.sort()).toEqual([
      'random.png',
      'sheet-something.png',
      'universe-14590a09-chr-cb8e-blueprint-aaa.png',
    ]);
  });

  it('handles a mixed dir: deletes only old+unreferenced staged uploads', async () => {
    await stageRef(ORPHAN_A, OLD); // delete
    await stageRef(KEPT_REF, OLD); // keep (referenced)
    await stageRef(YOUNG_INIT, YOUNG); // keep (young)
    await stageRef('universe-x-blueprint.png', OLD); // keep (not staged pattern)
    await sidecar('job1', { refs: [KEPT_REF] });
    const res = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(res).toEqual({ deleted: 1, keptReferenced: 1, keptYoung: 1 });
    expect(existsSync(join(refsDir, ORPHAN_A))).toBe(false);
    expect(existsSync(join(refsDir, KEPT_REF))).toBe(true);
    expect(existsSync(join(refsDir, YOUNG_INIT))).toBe(true);
    expect(existsSync(join(refsDir, 'universe-x-blueprint.png'))).toBe(true);
  });

  it('is a no-op when the refs dir is missing or empty', async () => {
    const missing = await sweepOrphanRefImages({ now: NOW, refsDir: join(root, 'nope'), imagesDir });
    expect(missing).toEqual({ deleted: 0, keptReferenced: 0, keptYoung: 0 });
    const empty = await sweepOrphanRefImages({ now: NOW, refsDir, imagesDir });
    expect(empty).toEqual({ deleted: 0, keptReferenced: 0, keptYoung: 0 });
  });
});
