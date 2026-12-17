import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { installPinnedOmlx, omlxExecutable, omlxRelease, readInstalledOmlxVersion, removeOmlxReleases, OMLX_VERSION } from './omlxManagedRuntime.js';

const stream = vi.hoisted(() => ({ impl: null }));
vi.mock('../lib/downloadPreflight.js', async (original) => ({
  ...await original(),
  streamResumableDownload: (options) => (stream.impl ?? (async () => {}))(options),
}));

const roots = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'portos-omlx-test-'));
  roots.push(root);
  const oldCli = omlxExecutable('0.8.4', root);
  await mkdir(dirname(oldCli), { recursive: true });
  await writeFile(oldCli, 'old bundle', { mode: 0o700 });
  await writeFile(join(root, 'active-version'), '0.8.4');
  const state = ['state/settings.json', 'state/models/test/weights.safetensors', 'state/paged-cache/restore.bin'];
  for (const relative of state) {
    const path = join(root, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, relative);
  }
  const release = await omlxRelease({ platform: 'darwin', arch: 'arm64', macVersion: '26.4' });
  const exec = vi.fn(async (bin, args) => {
    if (bin === '/usr/bin/ditto') {
      const newCli = join(args[1], 'Contents', 'MacOS', 'omlx-cli');
      await mkdir(dirname(newCli), { recursive: true });
      await writeFile(newCli, 'new bundle');
      await chmod(newCli, 0o700);
    }
    return { stdout: OMLX_VERSION };
  });
  return {
    root, oldCli, state, release, exec, checkHealth: vi.fn(async () => {}),
    download: vi.fn(async () => {}), fit: vi.fn(async () => ({ sufficient: true })),
  };
}

describe('pinned oMLX bundle', () => {
  it('selects the official asset for supported Apple Silicon macOS versions', async () => {
    const host = { platform: 'darwin', arch: 'arm64' };
    await expect(omlxRelease({ ...host, macVersion: '15.7' })).resolves.toMatchObject({
      file: 'oMLX-0.8.5-macos15-sequoia.dmg',
      sha256: 'ff087eba871e4394dab2427b296c080e93c139c83cb438e8c7d861193b339e5b',
    });
    await expect(omlxRelease({ ...host, macVersion: '27' })).resolves.toMatchObject({
      file: 'oMLX-0.8.5-macos26-27.dmg',
      sha256: 'fde2a188deaf4d80ba17a3c1d40723a05db0f90b07a33ddaa030c58d1bd49e39',
    });
    await expect(omlxRelease({ ...host, arch: 'x64', macVersion: '26.4' })).resolves.toBeNull();
    await expect(omlxRelease({ ...host, macVersion: '14.9' })).resolves.toBeNull();
  });

  it('treats an incomplete marker or missing CLI as uninstalled unless strict mode is requested', async () => {
    const f = await fixture();
    await rm(f.oldCli);
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBeNull();
    await expect(readInstalledOmlxVersion(f.root, { strict: true })).rejects.toThrow('managed oMLX installation is incomplete');
    await writeFile(join(f.root, 'active-version'), 'invalid\n');
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBeNull();
    await expect(readInstalledOmlxVersion(f.root, { strict: true })).rejects.toThrow('managed oMLX installation is incomplete');
  });

  it('reinstalls when the active marker points to a missing CLI', async () => {
    const f = await fixture();
    await rm(f.oldCli);
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBeNull();
    await expect(installPinnedOmlx(f)).resolves.toBe(OMLX_VERSION);
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBe(OMLX_VERSION);
    expect(f.download).toHaveBeenCalledOnce();
  });

  it('stages and proves a new bundle before activation without touching persistent state', async () => {
    const f = await fixture();
    f.checkHealth.mockImplementation(async () => expect(await readInstalledOmlxVersion(f.root)).toBe('0.8.4'));
    await expect(installPinnedOmlx(f)).resolves.toBe(OMLX_VERSION);
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBe(OMLX_VERSION);
    expect(f.download).toHaveBeenCalledWith(expect.objectContaining({ sha256: f.release.sha256 }));
    expect(f.exec.mock.calls.map(([bin]) => bin)).toEqual([
      '/usr/bin/hdiutil', '/usr/bin/ditto', '/usr/bin/codesign', expect.stringContaining('/omlx-cli'), '/usr/bin/hdiutil',
    ]);
    await expect(readFile(f.oldCli, 'utf8')).resolves.toBe('old bundle');
    for (const relative of f.state) await expect(readFile(join(f.root, relative), 'utf8')).resolves.toBe(relative);
  });

  it('removes current and previous managed bundles while preserving all runtime state', async () => {
    const f = await fixture();
    await installPinnedOmlx(f);
    const activeCli = omlxExecutable(OMLX_VERSION, f.root);
    await rm(activeCli); // Uninstall also handles a partially removed bundle.

    await removeOmlxReleases(f.root);
    await expect(readFile(join(f.root, 'active-version'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(f.oldCli)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(dirname(activeCli))).rejects.toMatchObject({ code: 'ENOENT' });
    for (const relative of f.state) await expect(readFile(join(f.root, relative), 'utf8')).resolves.toBe(relative);
    await expect(removeOmlxReleases(f.root)).resolves.toBeUndefined();
  });

  it('recovers a crash-stranded target without replacing the active version or state early', async () => {
    const f = await fixture();
    const orphan = omlxExecutable(OMLX_VERSION, f.root);
    await mkdir(dirname(orphan), { recursive: true });
    await writeFile(orphan, 'stranded bundle', { mode: 0o700 });
    f.checkHealth.mockImplementation(async () => {
      expect(await readInstalledOmlxVersion(f.root)).toBe('0.8.4');
      expect(await readFile(orphan, 'utf8')).toBe('stranded bundle');
    });
    await expect(installPinnedOmlx(f)).resolves.toBe(OMLX_VERSION);
    await expect(readFile(orphan, 'utf8')).resolves.toBe('new bundle');
    await expect(readFile(f.oldCli, 'utf8')).resolves.toBe('old bundle');
    for (const relative of f.state) await expect(readFile(join(f.root, relative), 'utf8')).resolves.toBe(relative);
  });

  it('keeps the previous bundle selected if the new HTTP health check fails', async () => {
    const f = await fixture();
    f.checkHealth.mockRejectedValue(new Error('HTTP 500'));
    await expect(installPinnedOmlx(f)).rejects.toThrow('HTTP 500');
    await expect(readInstalledOmlxVersion(f.root)).resolves.toBe('0.8.4');
    await expect(readFile(omlxExecutable(OMLX_VERSION, f.root), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    expect(f.exec).toHaveBeenLastCalledWith('/usr/bin/hdiutil', expect.arrayContaining(['detach']), expect.anything());
  });
});

describe('oMLX release download watchdog', () => {
  it('aborts a stalled download with a 504 and leaves the old install active', async () => {
    const { root, release, exec, checkHealth, fit } = await fixture();
    stream.impl = async ({ signal, idleStallTimeoutMs, onIdleStall }) => {
      expect(idleStallTimeoutMs).toBe(60_000);
      onIdleStall();
      // Mimic the stream pipeline surfacing a generic AbortError instead of the reason.
      throw Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR', aborted: signal.aborted });
    };
    try {
      await expect(installPinnedOmlx({ root, release, exec, fit, checkHealth })).rejects.toMatchObject({
        status: 504, code: 'OMLX_DOWNLOAD_STALLED',
      });
      await expect(readInstalledOmlxVersion(root)).resolves.toBe('0.8.4');
    } finally {
      stream.impl = null;
    }
  });
});
