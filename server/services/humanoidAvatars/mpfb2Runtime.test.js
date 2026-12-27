import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installMpfb2Runtime,
  invalidateMpfb2ImportCache,
  isMpfb2InstalledSync,
  MPFB2_ADDON_ARCHIVE,
  MPFB2_CC0_ASSET_PACKS,
  MPFB2_COMMIT_SHA,
  MPFB2_LICENSE_LABEL,
  MPFB2_VERSION,
  mpfb2Paths,
  probeMpfb2Import,
  probeMpfb2Readiness,
  safeZipTargetPath,
} from './mpfb2Runtime.js';

const tempDirs = [];
const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'portos-mpfb2-runtime-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  invalidateMpfb2ImportCache();
  while (tempDirs.length) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('mpfb2Runtime', () => {
  it('pins immutable commit SHA and SHA-256 digests for addon and all CC0 packs', () => {
    expect(MPFB2_ADDON_ARCHIVE.url).toContain(MPFB2_COMMIT_SHA);
    expect(MPFB2_ADDON_ARCHIVE.sha256).toMatch(/^[a-f0-9]{64}$/);
    for (const pack of MPFB2_CC0_ASSET_PACKS) {
      expect(pack.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(pack.license).toBe('CC0-1.0');
    }
  });

  it('validates ZIP entry target paths against traversal', () => {
    const dest = '/tmp/mpfb2-test-dest';
    expect(safeZipTargetPath(dest, 'clothes/shirt/shirt.mhclo')).toBe('/tmp/mpfb2-test-dest/clothes/shirt/shirt.mhclo');
    expect(safeZipTargetPath(dest, 'clothes/')).toBeNull();
    expect(() => safeZipTargetPath(dest, '../escape.txt')).toThrow(/unsafe ZIP entry/i);
    expect(() => safeZipTargetPath(dest, 'sub/../../escape.txt')).toThrow(/unsafe ZIP entry/i);
  });

  it('reports rigging-runtime-unavailable when Blender bpy is not installed', async () => {
    const dir = await makeTempDir();
    const status = await probeMpfb2Readiness({
      mpfb2Dir: dir,
      getRiggingReadinessImpl: async () => ({
        ready: false,
        reason: 'runtime-not-installed',
        version: null,
        python: null,
        detail: 'Blender rigging runtime is not installed.',
      }),
    });

    expect(status.ready).toBe(false);
    expect(status.reason).toBe('rigging-runtime-unavailable');
    expect(status.license).toBe(MPFB2_LICENSE_LABEL);
    expect(status.setupCommand).toBe('POST /api/humanoid-avatars/mpfb2/install');
  });

  it('reports mpfb2-not-installed when Blender is ready but MPFB2 addon is missing', async () => {
    const dir = await makeTempDir();
    const status = await probeMpfb2Readiness({
      mpfb2Dir: dir,
      getRiggingReadinessImpl: async () => ({
        ready: true,
        reason: null,
        version: '5.2.3',
        python: '/fake/rigging/bin/python',
        detail: 'bpy 5.2.3 imports cleanly.',
      }),
    });

    expect(status.ready).toBe(false);
    expect(status.reason).toBe('mpfb2-not-installed');
    expect(status.blender.ready).toBe(true);
    expect(status.addon.installed).toBe(false);
  });

  it('reports mpfb2-assets-missing when addon exists without CC0 manifest/assets', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    await mkdir(join(paths.addonDir, 'mpfb'), { recursive: true });
    await writeFile(paths.addonInit, '# mpfb stub\n');

    const status = await probeMpfb2Readiness({
      mpfb2Dir: dir,
      getRiggingReadinessImpl: async () => ({
        ready: true,
        reason: null,
        version: '5.2.3',
        python: '/fake/rigging/bin/python',
        detail: 'ok',
      }),
    });

    expect(status.ready).toBe(false);
    expect(status.reason).toBe('mpfb2-assets-missing');
    expect(status.addon.installed).toBe(true);
    expect(status.assets.installed).toBe(false);
  });

  it('reports mpfb2-import-failed when python import probe fails', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    await mkdir(join(paths.addonDir, 'mpfb'), { recursive: true });
    await writeFile(paths.addonInit, '# mpfb stub\n');
    await writeFile(paths.manifestPath, JSON.stringify({
      mpfb2Version: MPFB2_VERSION,
      packs: [{ id: 'makehuman_system_assets', installed: true }],
    }));

    const status = await probeMpfb2Readiness({
      mpfb2Dir: dir,
      getRiggingReadinessImpl: async () => ({
        ready: true,
        reason: null,
        version: '5.2.3',
        python: '/fake/rigging/bin/python',
        detail: 'ok',
      }),
      probeImportImpl: async () => ({ ok: false, error: 'ModuleNotFoundError: mpfb' }),
    });

    expect(status.ready).toBe(false);
    expect(status.reason).toBe('mpfb2-import-failed');
    expect(status.detail).toContain('ModuleNotFoundError');
  });

  it('reports ready when Blender, MPFB2 addon, CC0 assets, and import probe succeed', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    await mkdir(join(paths.addonDir, 'mpfb'), { recursive: true });
    await writeFile(paths.addonInit, '# mpfb stub\n');
    await writeFile(paths.manifestPath, JSON.stringify({
      mpfb2Version: MPFB2_VERSION,
      packs: [{ id: 'makehuman_system_assets', installed: true }, { id: 'hair01', installed: true }],
    }));

    const status = await probeMpfb2Readiness({
      mpfb2Dir: dir,
      getRiggingReadinessImpl: async () => ({
        ready: true,
        reason: null,
        version: '5.2.3',
        python: '/fake/rigging/bin/python',
        detail: 'ok',
      }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
    });

    expect(status.ready).toBe(true);
    expect(status.reason).toBeNull();
    expect(status.assets.packs).toEqual(['makehuman_system_assets', 'hair01']);
  });

  it('verifies SHA-256 digests, stages install atomically, and tolerates optional HTTP failure', async () => {
    const dir = await makeTempDir();
    const fakeBytes = Buffer.from('PK\x05\x06verified-archive');
    const fakeDigest = sha256Hex(fakeBytes);
    const testAddon = { ...MPFB2_ADDON_ARCHIVE, sha256: fakeDigest };
    const testPacks = MPFB2_CC0_ASSET_PACKS.map((p) => ({ ...p, sha256: fakeDigest }));

    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('shoes01')) {
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => fakeBytes.buffer.slice(fakeBytes.byteOffset, fakeBytes.byteOffset + fakeBytes.byteLength) };
    });

    const extractZipImpl = vi.fn(async (_zipPath, destDir, opts) => {
      await mkdir(destDir, { recursive: true });
      if (opts?.stripPrefix) {
        await writeFile(join(destDir, '__init__.py'), '# mpfb verified\n');
        return 12;
      }
      await writeFile(join(destDir, 'sample.mhclo'), 'mhclo');
      return 5;
    });

    const res = await installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: true,
      addonArchive: testAddon,
      assetPacks: testPacks,
      fetchImpl,
      extractZipImpl,
      getRiggingReadinessImpl: async () => ({
        ready: true,
        reason: null,
        version: '5.2.3',
        python: '/fake/rigging/bin/python',
        detail: 'ok',
      }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
    });

    expect(res.installed).toBe(true);
    expect(res.status.ready).toBe(true);
    expect(res.manifest.addonSha256).toBe(fakeDigest);
    expect(res.manifest.packs).toHaveLength(MPFB2_CC0_ASSET_PACKS.length);
    const shoes = res.manifest.packs.find((p) => p.id === 'shoes01');
    expect(shoes.installed).toBe(false);
    expect(shoes.error).toContain('503');

    const savedManifest = JSON.parse(await readFile(mpfb2Paths(dir).manifestPath, 'utf8'));
    expect(savedManifest.mpfb2Version).toBe(MPFB2_VERSION);
  });

  it('rejects a wrong SHA-256 digest before extracting or importing anything', async () => {
    const dir = await makeTempDir();
    const tampered = Buffer.from('malicious-payload');
    const extractZipImpl = vi.fn();
    const probeImportImpl = vi.fn();

    await expect(installMpfb2Runtime({
      mpfb2Dir: dir,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => tampered.buffer.slice(tampered.byteOffset, tampered.byteOffset + tampered.byteLength),
      }),
      extractZipImpl,
      probeImportImpl,
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3' }),
    })).rejects.toThrow(/SHA-256 digest mismatch/i);

    expect(extractZipImpl).not.toHaveBeenCalled();
    expect(probeImportImpl).not.toHaveBeenCalled();
    expect(existsSync(mpfb2Paths(dir).manifestPath)).toBe(false);
    expect(existsSync(mpfb2Paths(dir).addonInit)).toBe(false);
  });

  it('preserves a previously verified installation intact when a reinstall fails', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    await mkdir(join(paths.addonDir, 'mpfb'), { recursive: true });
    await mkdir(paths.assetsDataDir, { recursive: true });
    await writeFile(paths.addonInit, '# previous-verified-addon\n');
    await writeFile(paths.manifestPath, JSON.stringify({
      mpfb2Version: MPFB2_VERSION,
      commitSha: MPFB2_COMMIT_SHA,
      packs: [{ id: 'makehuman_system_assets', installed: true }],
    }));

    const goodBytes = Buffer.from('PK\x05\x06good-addon');
    const goodDigest = sha256Hex(goodBytes);

    await expect(installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: false,
      addonArchive: { ...MPFB2_ADDON_ARCHIVE, sha256: goodDigest },
      assetPacks: [{ ...MPFB2_CC0_ASSET_PACKS[0], sha256: goodDigest }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => goodBytes.buffer.slice(goodBytes.byteOffset, goodBytes.byteOffset + goodBytes.byteLength),
      }),
      extractZipImpl: async (_zip, destDir, opts) => {
        await mkdir(destDir, { recursive: true });
        if (opts?.stripPrefix) await writeFile(join(destDir, '__init__.py'), '# broken-reinstall\n');
        return 1;
      },
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3' }),
      probeImportImpl: async () => ({ ok: false, error: 'Simulated staged import failure' }),
    })).rejects.toThrow(/failed import probe/i);

    // Previous verified installation must remain completely intact
    expect(await readFile(paths.addonInit, 'utf8')).toBe('# previous-verified-addon\n');
    const preserved = JSON.parse(await readFile(paths.manifestPath, 'utf8'));
    expect(preserved.mpfb2Version).toBe(MPFB2_VERSION);
  });

  it('rolls back the first moved directory when the second backup rename fails', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    await mkdir(join(paths.addonDir, 'mpfb'), { recursive: true });
    await mkdir(paths.assetsDataDir, { recursive: true });
    await writeFile(paths.addonInit, '# previous-verified-addon\n');
    await writeFile(join(paths.assetsDataDir, 'existing.mhclo'), 'existing-asset');
    await writeFile(paths.manifestPath, JSON.stringify({
      mpfb2Version: MPFB2_VERSION,
      commitSha: MPFB2_COMMIT_SHA,
      packs: [{ id: 'makehuman_system_assets', installed: true }],
    }));

    const goodBytes = Buffer.from('PK\x05\x06good-reinstall');
    const goodDigest = sha256Hex(goodBytes);
    let backupMoves = 0;

    const faultyRename = vi.fn(async (from, to) => {
      if (String(to).includes('.backup-')) {
        backupMoves += 1;
        if (backupMoves === 2) {
          throw new Error('Injected EXDEV on second backup rename');
        }
      }
      return rename(from, to);
    });

    await expect(installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: false,
      addonArchive: { ...MPFB2_ADDON_ARCHIVE, sha256: goodDigest },
      assetPacks: [{ ...MPFB2_CC0_ASSET_PACKS[0], sha256: goodDigest }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => goodBytes.buffer.slice(goodBytes.byteOffset, goodBytes.byteOffset + goodBytes.byteLength),
      }),
      extractZipImpl: async (_zip, destDir, opts) => {
        await mkdir(destDir, { recursive: true });
        if (opts?.stripPrefix) await writeFile(join(destDir, '__init__.py'), '# new-addon\n');
        return 1;
      },
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3' }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
      renameImpl: faultyRename,
    })).rejects.toThrow(/Injected EXDEV on second backup rename/);

    // First backed-up directory (addon) must be restored and all live files intact
    expect(await readFile(paths.addonInit, 'utf8')).toBe('# previous-verified-addon\n');
    expect(await readFile(join(paths.assetsDataDir, 'existing.mhclo'), 'utf8')).toBe('existing-asset');
    expect(JSON.parse(await readFile(paths.manifestPath, 'utf8')).mpfb2Version).toBe(MPFB2_VERSION);
  });

  it('aborts an in-flight install before swap, cleans up staging, leaves live dir untouched, and allows retry', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    const goodBytes = Buffer.from('PK\x05\x06good-install');
    const goodDigest = sha256Hex(goodBytes);

    const abortController = new AbortController();
    let fetchSignal = null;
    const slowFetch = vi.fn((_url, { signal } = {}) => {
      fetchSignal = signal;
      return new Promise((_resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });

    const firstInstall = installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: false,
      addonArchive: { ...MPFB2_ADDON_ARCHIVE, sha256: goodDigest },
      assetPacks: [{ ...MPFB2_CC0_ASSET_PACKS[0], sha256: goodDigest }],
      fetchImpl: slowFetch,
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3' }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
      signal: abortController.signal,
    });

    await vi.waitFor(() => expect(slowFetch).toHaveBeenCalledTimes(1));
    abortController.abort();

    await expect(firstInstall).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchSignal?.aborted).toBe(true);
    expect(isMpfb2InstalledSync({ mpfb2Dir: dir })).toBe(false);
    await vi.waitFor(async () => {
      const remaining = await readdir(dir);
      expect(remaining.filter((name) => name.startsWith('.staging-'))).toHaveLength(0);
    });

    // Retrying after cancel succeeds and installs cleanly.
    const retried = await installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: false,
      addonArchive: { ...MPFB2_ADDON_ARCHIVE, sha256: goodDigest },
      assetPacks: [{ ...MPFB2_CC0_ASSET_PACKS[0], sha256: goodDigest }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => goodBytes.buffer.slice(goodBytes.byteOffset, goodBytes.byteOffset + goodBytes.byteLength),
      }),
      extractZipImpl: async (_zip, destDir, opts) => {
        await mkdir(destDir, { recursive: true });
        if (opts?.stripPrefix) await writeFile(join(destDir, '__init__.py'), '# retried-addon\n');
        return 1;
      },
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3' }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
    });
    expect(retried.installed).toBe(true);
    expect(isMpfb2InstalledSync({ mpfb2Dir: dir })).toBe(true);
    expect(await readFile(paths.addonInit, 'utf8')).toBe('# retried-addon\n');
  });

  it('caches probeMpfb2Import within TTL, deduplicates concurrent calls, and re-probes after expiry or invalidation', async () => {
    const dir = await makeTempDir();
    let clock = 1000;
    const now = () => clock;
    let pendingCb = null;
    const execFileImpl = vi.fn((_python, _args, _opts, cb) => {
      pendingCb = cb;
    });

    const p1 = probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl, now });
    const p2 = probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl, now });
    expect(execFileImpl).toHaveBeenCalledTimes(1);

    pendingCb(null, 'PORTOS_MPFB2_PROBE:{"ok":true,"blender":"5.2.3"}\n');
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual({ ok: true, blender: '5.2.3' });
    expect(r2).toEqual({ ok: true, blender: '5.2.3' });

    // Cached hit within TTL does not spawn again.
    clock += 10_000;
    const r3 = await probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl, now });
    expect(r3).toEqual({ ok: true, blender: '5.2.3' });
    expect(execFileImpl).toHaveBeenCalledTimes(1);

    // Expired TTL triggers a fresh probe.
    clock += 60_000;
    const execFileAfterExpiry = vi.fn((_python, _args, _opts, cb) => {
      cb(null, 'PORTOS_MPFB2_PROBE:{"ok":false,"error":"ImportError: broken"}\n');
    });
    const r4 = await probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl: execFileAfterExpiry, now });
    expect(r4).toEqual({ ok: false, error: 'ImportError: broken' });
    expect(execFileAfterExpiry).toHaveBeenCalledTimes(1);

    // Failed result is also cached within TTL to avoid repeated spawns.
    const r5 = await probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl: execFileAfterExpiry, now });
    expect(r5).toEqual({ ok: false, error: 'ImportError: broken' });
    expect(execFileAfterExpiry).toHaveBeenCalledTimes(1);

    // Explicit invalidation forces a fresh probe immediately.
    invalidateMpfb2ImportCache();
    const execFileAfterInvalidate = vi.fn((_python, _args, _opts, cb) => {
      cb(null, 'PORTOS_MPFB2_PROBE:{"ok":true,"blender":"5.2.4"}\n');
    });
    const r6 = await probeMpfb2Import({ python: '/fake/python', addonDir: dir, execFileImpl: execFileAfterInvalidate, now });
    expect(r6).toEqual({ ok: true, blender: '5.2.4' });
    expect(execFileAfterInvalidate).toHaveBeenCalledTimes(1);
  });

  it('invalidates cached probeMpfb2Import results after installMpfb2Runtime publishes', async () => {
    const dir = await makeTempDir();
    const paths = mpfb2Paths(dir);
    const fakeBytes = Buffer.from('PK\x05\x06verified-archive');
    const fakeDigest = sha256Hex(fakeBytes);

    // Seed a cached failed import probe for the live addonDir before installation.
    const failExec = vi.fn((_python, _args, _opts, cb) => {
      cb(null, 'PORTOS_MPFB2_PROBE:{"ok":false,"error":"ModuleNotFoundError: mpfb"}\n');
    });
    const before = await probeMpfb2Import({ python: '/fake/python', addonDir: paths.addonDir, execFileImpl: failExec });
    expect(before.ok).toBe(false);

    // Run installMpfb2Runtime, which should invalidate the cache upon publishing.
    const res = await installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: false,
      addonArchive: { ...MPFB2_ADDON_ARCHIVE, sha256: fakeDigest },
      assetPacks: [{ ...MPFB2_CC0_ASSET_PACKS[0], sha256: fakeDigest }],
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () => fakeBytes.buffer.slice(fakeBytes.byteOffset, fakeBytes.byteOffset + fakeBytes.byteLength),
      }),
      extractZipImpl: async (_zipPath, destDir, opts) => {
        await mkdir(destDir, { recursive: true });
        if (opts?.stripPrefix) await writeFile(join(destDir, '__init__.py'), '# mpfb\n');
        return 1;
      },
      getRiggingReadinessImpl: async () => ({ ready: true, python: '/fake/python', version: '5.2.3', detail: 'ok' }),
      probeImportImpl: async () => ({ ok: true, blender: '5.2.3' }),
    });
    expect(res.installed).toBe(true);

    // Subsequent probeMpfb2Import must NOT return the stale pre-install failure.
    const okExec = vi.fn((_python, _args, _opts, cb) => {
      cb(null, 'PORTOS_MPFB2_PROBE:{"ok":true,"blender":"5.2.3"}\n');
    });
    const after = await probeMpfb2Import({ python: '/fake/python', addonDir: paths.addonDir, execFileImpl: okExec });
    expect(after).toEqual({ ok: true, blender: '5.2.3' });
    expect(okExec).toHaveBeenCalledTimes(1);
  });
});
