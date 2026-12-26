import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  installMpfb2Runtime,
  MPFB2_CC0_ASSET_PACKS,
  MPFB2_LICENSE_LABEL,
  MPFB2_VERSION,
  mpfb2Paths,
  probeMpfb2Readiness,
  safeZipTargetPath,
} from './mpfb2Runtime.js';

const tempDirs = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'portos-mpfb2-runtime-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('mpfb2Runtime', () => {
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

  it('installs MPFB2 addon and CC0 packs on demand and tolerates optional pack failure', async () => {
    const dir = await makeTempDir();
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('shoes01')) {
        return { ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) };
      }
      return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([80, 75, 5, 6]).buffer };
    });

    const extractZipImpl = vi.fn(async (_zipPath, destDir, opts) => {
      await mkdir(destDir, { recursive: true });
      if (opts?.stripPrefix) {
        await writeFile(join(destDir, '__init__.py'), '# mpfb\n');
        return 12;
      }
      await writeFile(join(destDir, 'sample.mhclo'), 'mhclo');
      return 5;
    });

    const res = await installMpfb2Runtime({
      mpfb2Dir: dir,
      includeStarterPacks: true,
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
    expect(res.manifest.packs).toHaveLength(MPFB2_CC0_ASSET_PACKS.length);
    const shoes = res.manifest.packs.find((p) => p.id === 'shoes01');
    expect(shoes.installed).toBe(false);
    expect(shoes.error).toContain('503');

    const savedManifest = JSON.parse(await readFile(mpfb2Paths(dir).manifestPath, 'utf8'));
    expect(savedManifest.mpfb2Version).toBe(MPFB2_VERSION);
  });
});
