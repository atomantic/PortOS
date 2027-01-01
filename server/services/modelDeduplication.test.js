import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pinPlatform } from '../lib/testHelper.js';
import { HUB_MIN_BYTES, scanModelDuplicates, rectifyModelDuplicates } from './modelDeduplication.js';

const spawnState = vi.hoisted(() => ({ failCp: false, missingCompiler: null, fakeClone: false, extents: null }));
const hashState = vi.hoisted(() => ({ paths: [], after: null }));
vi.mock('../lib/fileCore.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    async sha256File(path, options) {
      hashState.paths.push(path);
      const digest = await actual.sha256File(path, options);
      await hashState.after?.(path);
      return digest;
    },
  };
});
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal();
  const { EventEmitter } = await import('node:events');
  return {
    ...actual,
    spawn(command, args, options) {
      if (spawnState.missingCompiler && command === 'cc') {
        return actual.spawn(spawnState.missingCompiler(), args, options);
      }
      // Stand in for the APFS extent helper (and its compile step) on any host.
      if (spawnState.extents && (command === 'cc' || command.includes('portos-apfs-extent-'))) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { on() {}, write: () => true, end() {} };
        child.kill = () => {};
        process.nextTick(() => {
          if (command !== 'cc') child.stdout.emit('data', `${args.map(spawnState.extents).join('\n')}\n`);
          child.emit('close', 0);
        });
        return child;
      }
      // A plain copy makes any filesystem look clone-capable.
      if (spawnState.fakeClone && (command === 'cp' || command === '/bin/cp')) return actual.spawn(command, args.slice(-2), options);
      if (spawnState.failCp && (command === 'cp' || command === '/bin/cp')) {
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.stdin = { end() {} };
        child.kill = () => {};
        process.nextTick(() => child.emit('close', 1));
        return child;
      }
      return actual.spawn(command, args, options);
    },
  };
});

vi.mock('./lmStudioManager.js', () => ({ getModelsDir: async () => process.env.LM_STUDIO_MODELS_DIR }));

let root;
let roots;
const bytes = Buffer.alloc(10 * 1024 * 1024, 7);
async function weight(dir, name = 'example.safetensors', data = bytes) {
  await fs.mkdir(dir, { recursive: true });
  const path = join(dir, name);
  await fs.writeFile(path, data);
  return path;
}
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'model-dedupe-')));
  roots = { local: [join(root, 'local')], external: [join(root, 'pinokio')] };
  await Promise.all([...roots.local, ...roots.external, join(root, 'hub')].map((dir) => fs.mkdir(dir)));
  vi.stubEnv('HF_HUB_CACHE', join(root, 'hub'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  spawnState.failCp = false;
  spawnState.missingCompiler = null;
  spawnState.fakeClone = false;
  spawnState.extents = null;
  hashState.paths = [];
  hashState.after = null;
  await fs.rm(root, { recursive: true, force: true });
});

it('verifies contents, preserves HF snapshot links and links multiple copies to one source', async () => {
  const blob = await weight(join(roots.local[0], 'blobs'), 'hash');
  const snapshot = join(roots.local[0], 'snapshots', 'revision');
  await fs.mkdir(snapshot, { recursive: true });
  const sourcePath = join(snapshot, 'example.safetensors');
  await fs.symlink(blob, sourcePath);
  const targetPath = await weight(join(roots.external[0], 'first'));
  const secondPath = await weight(join(roots.external[0], 'second'));
  const wrongPath = await weight(join(roots.external[0], 'wrong'), 'example.safetensors', Buffer.alloc(bytes.length, 8));
  const report = await scanModelDuplicates({ roots });
  expect(report.items).toHaveLength(2);
  expect(report.items[0].sizeBytes).toBe(bytes.length);
  expect(report.totalReclaimableBytes).toBe((await fs.stat(targetPath)).blocks * 1024);
  const rename = vi.spyOn(fs, 'rename');
  const result = await rectifyModelDuplicates(report.items, { roots });
  expect(result.reclaimedBytes).toBe(report.totalReclaimableBytes);
  expect(rename).toHaveBeenCalledTimes(2);
  expect((await fs.lstat(sourcePath)).isSymbolicLink()).toBe(true);
  for (const path of [targetPath, secondPath]) {
    expect((await fs.stat(path)).ino).toBe((await fs.stat(blob)).ino);
    expect((await fs.readFile(path)).equals(bytes)).toBe(true);
  }
  expect((await fs.readFile(wrongPath)).equals(Buffer.alloc(bytes.length, 8))).toBe(true);
  const rescanned = await scanModelDuplicates({ roots });
  expect(rescanned.totalReclaimableBytes).toBe(0);
  expect(rescanned.items.every((item) => item.alreadyLinked)).toBe(true);
});

it('rejects mismatches and symlink escapes before replacing any batch entry', async () => {
  const sourcePath = await weight(roots.local[0]);
  const targetPath = await weight(roots.external[0]);
  const original = (await fs.stat(targetPath)).ino;
  const outside = await weight(root, 'outside.safetensors');
  const escapeLink = join(roots.external[0], 'escape.safetensors');
  await fs.symlink(outside, escapeLink);
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }, { sourcePath, targetPath: escapeLink }], { roots })).rejects.toThrow('Unsafe');
  expect((await fs.stat(targetPath)).ino).toBe(original);
  await fs.writeFile(targetPath, Buffer.alloc(bytes.length, 9));
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }], { roots })).rejects.toThrow('contents differ');
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath: outside }], { roots })).rejects.toThrow('outside');
});

it('does not count target aliases and rejects cross-device replacement', async () => {
  const sourcePath = await weight(roots.local[0]);
  const targetPath = await weight(roots.external[0]);
  const alias = join(roots.external[0], 'alias.safetensors');
  await fs.link(targetPath, alias);
  expect((await scanModelDuplicates({ roots })).totalReclaimableBytes).toBe(0);
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }], { roots })).rejects.toThrow('additional hardlinks');
  await fs.unlink(alias);
  const stat = fs.stat.bind(fs);
  vi.spyOn(fs, 'stat').mockImplementation(async (path, ...args) => {
    const info = await stat(path, ...args);
    if (path === targetPath) info.dev += 1n;
    return info;
  });
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }], { roots })).rejects.toThrow('span filesystems');
});

it('cleans a failed rename without replacing the original', async () => {
  const sourcePath = await weight(roots.local[0]);
  const targetPath = await weight(roots.external[0]);
  const original = (await fs.stat(targetPath)).ino;
  vi.spyOn(fs, 'rename').mockRejectedValue(new Error('rename failed'));
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }], { roots })).rejects.toThrow('rename failed');
  expect((await fs.stat(targetPath)).ino).toBe(original);
  expect(await fs.readdir(roots.external[0])).toEqual(['example.safetensors']);
});

const blobName = 'ab'.repeat(32);
const otherName = 'cd'.repeat(32);

async function hubFixture(hub, repo, name, data) {
  const blobs = join(hub, repo, 'blobs');
  await fs.mkdir(blobs, { recursive: true });
  const path = join(blobs, name);
  await fs.writeFile(path, data);
  const snapshot = join(hub, repo, 'snapshots', 'rev');
  await fs.mkdir(snapshot, { recursive: true });
  const link = join(snapshot, 'weights.safetensors');
  await fs.symlink(join('..', '..', 'blobs', name), link);
  return { path, link };
}

it.skipIf(process.platform !== 'darwin')('keeps scanning when the APFS extent compiler is missing', async () => {
  // Use a fresh helper cache and skip any cached binary from earlier scans.
  vi.resetModules();
  const { scanModelDuplicates: scan } = await import('./modelDeduplication.js');
  const access = fs.access.bind(fs);
  vi.spyOn(fs, 'access').mockImplementation((path, ...args) => (
    typeof path === 'string' && path.startsWith(join(tmpdir(), 'portos-apfs-extent-'))
      ? Promise.reject(new Error('No cached extent helper'))
      : access(path, ...args)
  ));
  spawnState.missingCompiler = vi.fn(() => join(root, 'missing-cc'));
  const hub = join(root, 'missing-compiler-hub');
  const blobName = 'd'.repeat(64);
  const data = Buffer.alloc(4096, 4);
  await hubFixture(hub, 'models--example--first', blobName, data);
  await hubFixture(hub, 'models--example--second', blobName, data);

  const report = await scan({ roots: null, hubRoot: hub, minHubBytes: 1024 });
  expect(report.hub.groups).toHaveLength(1);
  if (report.hub.cloneSupported) expect(spawnState.missingCompiler).toHaveBeenCalledOnce();
});

it('keeps the production hub blob threshold at 50 MB', () => {
  expect(HUB_MIN_BYTES).toBe(50 * 1024 * 1024);
});

it('reports and clones identical hub blobs without Pinokio, and leaves snapshots readable', async () => {
  const hub = join(root, 'models-hub');
  const data = Buffer.alloc(128 * 1024, 7);
  const base = await hubFixture(hub, 'models--example--base', blobName, data);
  const distilled = await hubFixture(hub, 'models--example--distilled', blobName, data);
  const sourceInode = (await fs.stat(base.path)).ino;
  const targetInode = (await fs.stat(distilled.path)).ino;
  const report = await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 });
  expect(report.pinokioDetected).toBe(false);
  expect(report.hub.groups).toHaveLength(1);
  expect(report.hub.groups[0].sizeBytes).toBe(data.length);
  expect(report.hub.groups[0].repos).toEqual(['models--example--base', 'models--example--distilled']);
  const linkBefore = await fs.readlink(distilled.link);
  if (!report.hub.cloneSupported) {
    expect(report.hub.totalReclaimableBytes).toBe(0);
    expect(report.hub.groups[0].canClone).toBe(false);
    await expect(rectifyModelDuplicates([
      { sourcePath: base.path, targetPath: distilled.path },
    ], { mode: 'clone', hubRoot: hub, minBytes: 1024 })).rejects.toThrow(/unavailable/i);
    expect((await fs.stat(distilled.path)).ino).toBe(targetInode);
    expect(await fs.readlink(distilled.link)).toBe(linkBefore);
    return;
  }
  expect(report.hub.totalReclaimableBytes).toBeGreaterThan(0);
  const result = await rectifyModelDuplicates(report.hub.groups[0].replacements.map((replacement) => ({
    sourcePath: report.hub.groups[0].sourcePath,
    targetPath: replacement.path,
  })), { mode: 'clone', hubRoot: hub, minBytes: 1024 });
  expect(result.success).toBe(true);
  expect(result.physicalReclaimedBytes === null || result.physicalReclaimedBytes >= 0).toBe(true);
  expect((await fs.stat(base.path)).ino).toBe(sourceInode);
  expect((await fs.stat(base.path)).nlink).toBe(1);
  expect((await fs.stat(distilled.path)).ino).not.toBe(targetInode);
  expect((await fs.readFile(distilled.path)).equals(data)).toBe(true);
  expect((await fs.readFile(base.link)).equals(data)).toBe(true);
  expect((await fs.readFile(distilled.link)).equals(data)).toBe(true);
  expect((await fs.lstat(distilled.link)).isSymbolicLink()).toBe(true);
  expect(await fs.readlink(distilled.link)).toBe(linkBefore);
  if (result.results.every((item) => item.sharedStorage === true)) {
    hashState.paths = [];
    const again = await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 });
    expect(again.hub.totalReclaimableBytes).toBe(0);
    if (process.platform === 'darwin') expect(hashState.paths).toEqual([]);
  } else if (process.platform === 'darwin') {
    expect(result.results[0].sharedStorage).toBe(true);
  }
});

it('does not replace a hub blob whose bytes differ or a repo that is still downloading', async () => {
  const hub = join(root, 'corrupt-hub');
  const data = Buffer.alloc(64 * 1024, 4);
  const base = await hubFixture(hub, 'models--example--base', blobName, data);
  const corrupt = await hubFixture(hub, 'models--example--corrupt', blobName, Buffer.alloc(data.length, 5));
  const report = await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 });
  expect(report.hub.groups).toEqual([]);
  const corruptInode = (await fs.stat(corrupt.path)).ino;
  await expect(rectifyModelDuplicates([
    { sourcePath: base.path, targetPath: corrupt.path },
  ], { mode: 'clone', hubRoot: hub, minBytes: 1024 })).rejects.toThrow(/contents differ/);
  expect((await fs.stat(corrupt.path)).ino).toBe(corruptInode);

  const busyHub = join(root, 'busy-hub');
  const left = await hubFixture(busyHub, 'models--example--left', otherName, data);
  const right = await hubFixture(busyHub, 'models--example--right', otherName, data);
  await fs.writeFile(join(busyHub, 'models--example--right', 'blobs', 'partial.incomplete'), Buffer.alloc(0));
  expect((await scanModelDuplicates({ roots: null, hubRoot: busyHub, minHubBytes: 1024 })).hub.groups).toEqual([]);
  await expect(rectifyModelDuplicates([
    { sourcePath: left.path, targetPath: right.path },
  ], { mode: 'clone', hubRoot: busyHub, minBytes: 1024 })).rejects.toThrow(/download is in progress/);
  expect((await fs.readFile(right.path)).equals(data)).toBe(true);
  await expect(rectifyModelDuplicates([
    { sourcePath: left.path, targetPath: right.link },
  ], { mode: 'clone', hubRoot: busyHub, minBytes: 1024 })).rejects.toThrow(/snapshot/);
});

it('ignores hub blobs under the 50 MB threshold and refuses hardlinks when cloning is unavailable', async () => {
  const hub = join(root, 'small-hub');
  const data = Buffer.alloc(4096, 9);
  await hubFixture(hub, 'models--example--base', blobName, data);
  await hubFixture(hub, 'models--example--distilled', blobName, data);
  const ignored = await scanModelDuplicates({ roots: null, hubRoot: hub });
  expect(ignored.hub.groups).toEqual([]);

  const forced = join(root, 'forced-hub');
  const base = await hubFixture(forced, 'models--example--base', blobName, data);
  const copy = await hubFixture(forced, 'models--example--distilled', blobName, data);
  const inode = (await fs.stat(copy.path)).ino;
  spawnState.failCp = true;
  const report = await scanModelDuplicates({ roots: null, hubRoot: forced, minHubBytes: 1024 });
  expect(report.hub.cloneSupported).toBe(false);
  expect(report.hub.groups).toHaveLength(1);
  expect(report.hub.totalReclaimableBytes).toBe(0);
  expect(report.hub.groups[0].sizeBytes).toBe(data.length);
  await expect(rectifyModelDuplicates([
    { sourcePath: base.path, targetPath: copy.path },
  ], { mode: 'clone', hubRoot: forced, minBytes: 1024 })).rejects.toThrow(/unavailable/i);
  expect((await fs.stat(copy.path)).ino).toBe(inode);
  expect((await fs.stat(base.path)).ino).not.toBe(inode);
});

it.skipIf(process.platform !== 'darwin')('clones through /bin/cp when a cp without -c is first in PATH', async () => {
  const gnuBin = join(root, 'gnu-bin');
  await fs.mkdir(gnuBin);
  await fs.writeFile(join(gnuBin, 'cp'), "#!/bin/sh\necho \"cp: invalid option -- 'c'\" >&2\nexit 1\n", { mode: 0o755 });
  vi.stubEnv('PATH', `${gnuBin}:${process.env.PATH}`);
  const hub = join(root, 'gnu-cp-hub');
  const data = Buffer.alloc(128 * 1024, 9);
  const base = await hubFixture(hub, 'models--example--base', blobName, data);
  const distilled = await hubFixture(hub, 'models--example--distilled', blobName, data);
  const report = (await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 })).hub;
  expect(report.cloneSupported).toBe(true);
  expect(report.groups).toHaveLength(1);
  expect(report.groups[0].canClone).toBe(true);
  const result = await rectifyModelDuplicates([
    { sourcePath: base.path, targetPath: distilled.path },
  ], { mode: 'clone', hubRoot: hub, minBytes: 1024 });
  expect(result.success).toBe(true);
  if (result.results.every((item) => item.sharedStorage === true)) {
    // An already-cloned set is neither listed nor hashed on the next scan.
    hashState.paths = [];
    const again = (await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 })).hub;
    expect(again.groups).toHaveLength(0);
    expect(hashState.paths).toEqual([]);
  }
});

it('scans the hub cache for duplicate blobs when Pinokio is absent', async () => {
  vi.stubEnv('PINOKIO_HOME', join(root, 'absent'));
  const read = vi.spyOn(fs, 'readdir');
  const report = await scanModelDuplicates();
  expect(report.pinokioDetected).toBe(false);
  expect(report.items).toEqual([]);
  expect(report.totalReclaimableBytes).toBe(0);
  expect(report.hub.groups).toEqual([]);
  expect(report.hub.totalReclaimableBytes).toBe(0);
  expect(read.mock.calls.some((call) => String(call[0]).includes('absent'))).toBe(false);
});

it('discovers peer drives, app models and the separate HF cache from configured roots', async () => {
  vi.stubEnv('PINOKIO_HOME', roots.external[0]);
  vi.stubEnv('HF_HUB_CACHE', roots.local[0]);
  vi.stubEnv('LM_STUDIO_MODELS_DIR', join(root, 'absent-lm'));
  await weight(roots.local[0]);
  await weight(join(roots.external[0], 'drive', 'drives', 'peers', 'example-peer', 'mlx_models', 'example-model'));
  await weight(join(roots.external[0], 'api', 'example-app', 'models'));
  await weight(join(roots.external[0], 'cache', 'huggingface', 'hub', 'models--example--model', 'snapshots', 'revision'));
  const report = await scanModelDuplicates();
  expect(report.pinokioDetected).toBe(true);
  expect(report.items).toHaveLength(3);
});

// Windows inode identifiers can exceed Number's exact integer range. Distinct
// files must still reach hash verification and atomic replacement.
it('does not mistake rounded inode identifiers for already-linked files', async () => {
  const sourcePath = await weight(roots.local[0]);
  const targetPath = await weight(roots.external[0]);
  const stat = fs.stat.bind(fs);
  const sourceInode = 2n ** 60n;
  const targetInode = sourceInode + 1n;
  expect(Number(sourceInode)).toBe(Number(targetInode));
  vi.spyOn(fs, 'stat').mockImplementation(async (path, options) => {
    const info = await stat(path, options);
    if (path === sourcePath || path === targetPath) {
      const inode = path === sourcePath ? sourceInode : targetInode;
      info.ino = options?.bigint ? inode : Number(inode);
    }
    return info;
  });
  vi.spyOn(fs, 'rename').mockRejectedValue(new Error('rename failed'));
  await expect(rectifyModelDuplicates([{ sourcePath, targetPath }], { roots })).rejects.toThrow('rename failed');
  expect(await fs.readdir(roots.external[0])).toEqual(['example.safetensors']);
  expect((await fs.readFile(targetPath)).equals(bytes)).toBe(true);
});

// cloneArgs() has no Windows command, so clone support cannot exist there.
const noClones = process.platform === 'win32';
const hubScan = async (hub) => (await scanModelDuplicates({ roots: null, hubRoot: hub, minHubBytes: 1024 })).hub;

it.skipIf(noClones)('hashes only the hub sets whose extents do not already settle the answer', async () => {
  // A fresh module, so an extent helper path cached by an earlier test is not reused.
  vi.resetModules();
  const { scanModelDuplicates: scan } = await import('./modelDeduplication.js');
  // The mocked extent helper is only consulted on darwin.
  const restore = pinPlatform('darwin');
  try {
    const hub = join(root, 'extent-hub');
    const data = Buffer.alloc(4096, 3);
    const add = async (digit) => [
      (await hubFixture(hub, `models--example--a${digit}`, digit.repeat(64), data)).path,
      (await hubFixture(hub, `models--example--b${digit}`, digit.repeat(64), data)).path,
    ];
    const family = await add('1');
    const linked = await add('2');
    await fs.unlink(linked[1]);
    await fs.link(linked[0], linked[1]);
    const mixed = await add('3');
    const unknown = await add('4');
    const partial = await add('5');
    const lines = new Map([
      ...family.map((path) => [path, '4096 11 2']),
      ...linked.map((path) => [path, 'na']),
      [mixed[0], '4096 31 1'], [mixed[1], '4096 32 1'],
      ...unknown.map((path) => [path, 'na']),
      [partial[0], '0 51 2'], [partial[1], 'na'],
    ]);
    spawnState.extents = (path) => lines.get(path);
    spawnState.fakeClone = true;
    const run = async () => (await scan({ roots: null, hubRoot: hub, minHubBytes: 1024 })).hub;

    const report = await run();
    expect(hashState.paths.sort()).toEqual([...mixed, ...unknown, ...partial].sort());
    expect(report.groups.map((group) => group.blobName[0])).toEqual(['3', '4', '5']);
    expect(report.totalReclaimableBytes).toBe(3 * 4096);

    // Without clone support every set is still reported, so every set is read.
    spawnState.fakeClone = false;
    spawnState.failCp = true;
    hashState.paths = [];
    const informational = await run();
    expect(informational.groups.map((group) => group.blobName[0])).toEqual(['1', '2', '3', '4', '5']);
    expect(hashState.paths.sort()).toEqual([...family, linked[1]].sort());
  } finally {
    restore();
  }
});

it('reuses hub digests until a file revision changes', async () => {
  const hub = join(root, 'cache-hub');
  const data = Buffer.alloc(64 * 1024, 6);
  const first = await hubFixture(hub, 'models--example--a', blobName, data);
  const second = await hubFixture(hub, 'models--example--b', blobName, data);
  spawnState.failCp = true;
  const report = await hubScan(hub);
  expect(hashState.paths.sort()).toEqual([first.path, second.path]);
  const rescan = async () => {
    hashState.paths = [];
    return hubScan(hub);
  };
  expect(await rescan()).toEqual(report);
  expect(hashState.paths).toEqual([]);

  await fs.utimes(second.path, new Date(), new Date(Date.now() - 60_000));
  await rescan();
  expect(hashState.paths).toEqual([second.path]);

  // Same bytes under a new inode.
  await fs.writeFile(`${first.path}.next`, data);
  await fs.rename(`${first.path}.next`, first.path);
  await rescan();
  expect(hashState.paths).toEqual([first.path]);

  // Same inode, different contents.
  await fs.writeFile(second.path, Buffer.alloc(data.length, 7));
  expect((await rescan()).groups).toEqual([]);
  expect(hashState.paths).toEqual([second.path]);
});

it('does not remember a digest for a file that changed while being read, or a failed read', async () => {
  const hub = join(root, 'racy-hub');
  const data = Buffer.alloc(64 * 1024, 6);
  await hubFixture(hub, 'models--example--a', blobName, data);
  const second = await hubFixture(hub, 'models--example--b', blobName, data);
  spawnState.failCp = true;
  vi.spyOn(console, 'error').mockImplementation(() => {});

  hashState.after = async (path) => {
    if (path === second.path) throw Object.assign(new Error('read failed'), { code: 'EIO' });
  };
  expect((await hubScan(hub)).error).toBe('Hugging Face blob scan failed');

  hashState.paths = [];
  hashState.after = async (path) => {
    if (path === second.path) await fs.utimes(path, new Date(), new Date(Date.now() - 60_000));
  };
  expect((await hubScan(hub)).groups).toHaveLength(1);
  expect(hashState.paths).toContain(second.path);

  hashState.paths = [];
  hashState.after = null;
  await hubScan(hub);
  expect(hashState.paths).toEqual([second.path]);
  hashState.paths = [];
  await hubScan(hub);
  expect(hashState.paths).toEqual([]);
});

it.for(['clone', 'hardlink'])('%s repair re-reads both files and rejects a target modified after the scan', async (mode, { skip }) => {
  skip(mode === 'clone' && noClones);
  spawnState.fakeClone = true;
  let source;
  let target;
  let options;
  let scan;
  if (mode === 'clone') {
    const hub = join(root, 'stale-hub');
    const data = Buffer.alloc(64 * 1024, 6);
    source = (await hubFixture(hub, 'models--example--a', blobName, data)).path;
    target = (await hubFixture(hub, 'models--example--b', blobName, data)).path;
    options = { mode, hubRoot: hub, minBytes: 1024 };
    scan = () => hubScan(hub);
  } else {
    source = await weight(roots.local[0]);
    target = await weight(roots.external[0]);
    options = { roots };
    scan = () => scanModelDuplicates({ roots });
  }
  await scan();
  hashState.paths = [];
  await scan();
  expect(hashState.paths).toEqual([]);

  const changed = await fs.readFile(target);
  changed[0] ^= 1;
  const { atime, mtime, ino } = await fs.stat(target);
  await fs.writeFile(target, changed);
  await fs.utimes(target, atime, mtime);
  await expect(rectifyModelDuplicates([{ sourcePath: source, targetPath: target }], options)).rejects.toThrow('contents differ');
  expect(hashState.paths).toEqual([source, target]);
  expect((await fs.stat(target)).ino).toBe(ino);
  expect((await fs.readFile(target)).equals(changed)).toBe(true);
});
