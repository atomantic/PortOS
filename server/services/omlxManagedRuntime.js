/** Installs the verified upstream oMLX bundle without resolving Python dependencies. */
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import { execFile, spawn } from '../lib/childProcess.js';
import { atomicWrite } from '../lib/fileCore.js';
import { PATHS } from '../lib/paths.js';
import { ServerError } from '../lib/errorHandler.js';
import { assessDownloadPreflight, assertDownloadFits, streamResumableDownload } from '../lib/downloadPreflight.js';

export const OMLX_VERSION = '0.8.5';
const RELEASES = Object.freeze({
  15: { file: 'oMLX-0.8.5-macos15-sequoia.dmg', sha256: 'ff087eba871e4394dab2427b296c080e93c139c83cb438e8c7d861193b339e5b', bytes: 382871749 },
  26: { file: 'oMLX-0.8.5-macos26-27.dmg', sha256: 'fde2a188deaf4d80ba17a3c1d40723a05db0f90b07a33ddaa030c58d1bd49e39', bytes: 396337312 },
});
const ROOT_URL = `https://github.com/jundot/omlx/releases/download/v${OMLX_VERSION}`;
const VERSION = /^\d+\.\d+\.\d+$/;

const cleanEnv = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', LC_ALL: 'C' };
const run = promisify(execFile);
let macProductVersion;
export async function omlxRelease({ platform = process.platform, arch = process.arch, macVersion } = {}) {
  if (platform !== 'darwin' || arch !== 'arm64') return null;
  macProductVersion ??= macVersion == null
    ? run('/usr/bin/sw_vers', ['-productVersion'], { timeout: 1500, env: cleanEnv }).then(({ stdout }) => stdout.trim()).catch(() => '') : null;
  const major = Number((macVersion ?? await macProductVersion).split('.')[0]);
  return RELEASES[major === 27 ? 26 : major] ?? null;
}

export const OMLX_UNSUPPORTED_REASON = 'Managed oMLX requires Apple Silicon and macOS 15, 26, or 27.';
export const supportsOmlx = async (host) => Boolean(await omlxRelease(host));

export const omlxRoot = () => join(PATHS.data, 'cache', 'runtimes', 'omlx');
export const omlxData = (root = omlxRoot()) => join(root, 'state');
const activeFile = (root) => join(root, 'active-version');
const releaseDirectory = (root, version) => join(root, `runtime-${version}`);
const bundleName = 'oMLX.app';
const cli = (bundle) => join(bundle, 'Contents', 'MacOS', 'omlx-cli');
export const omlxExecutable = (version, root = omlxRoot()) => cli(join(releaseDirectory(root, version), bundleName));
const readable = (path) => access(path, constants.X_OK).then(() => true, () => false);

export async function readInstalledOmlxVersion(root = omlxRoot(), { strict = false } = {}) {
  const version = (await readFile(activeFile(root), 'utf8').catch((err) => {
    if (err.code !== 'ENOENT') throw err;
    return '';
  })).trim();
  if (!version) return null;
  if (!VERSION.test(version) || !await readable(omlxExecutable(version, root))) {
    if (strict) throw new Error('The managed oMLX installation is incomplete.');
    return null;
  }
  return version;
}

export async function listOmlxReleaseDirectories(root = omlxRoot()) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith('runtime-') && VERSION.test(entry.name.slice('runtime-'.length)))
    .map((entry) => join(root, entry.name));
}

export async function removeOmlxReleases(root = omlxRoot()) {
  // Upgrades leave previous bundles here. Models, settings and SSD cache live in state/.
  for (const directory of await listOmlxReleaseDirectories(root)) {
    await rm(directory, { recursive: true, force: true });
  }
  await rm(activeFile(root), { force: true });
}

async function downloadBundle({ url, archive, sha256, signal }) {
  const idle = new AbortController();
  try {
    return await streamResumableDownload({
      url, destPath: archive, expectedSha256: sha256, idleStallTimeoutMs: 60_000,
      signal: AbortSignal.any([AbortSignal.timeout(20 * 60_000), idle.signal, ...(signal ? [signal] : [])]),
      onIdleStall: () => idle.abort(new ServerError(
        'The oMLX release download stalled for one minute. Retry Install or Update to resume.',
        { status: 504, code: 'OMLX_DOWNLOAD_STALLED' },
      )),
    });
  } catch (err) {
    // The stream pipeline can reject with a generic AbortError instead of the signal's reason.
    if (idle.signal.aborted) throw idle.signal.reason;
    throw err;
  }
}

const probePort = () => new Promise((resolve, reject) => {
  // Bind an ephemeral port for OS selection; the probe checks the health
  // payload's PID, so a process racing to the port is not credited.
  const server = createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    server.close((error) => error ? reject(error) : resolve(port));
  });
});

export async function probeOmlxBundle(executable, scratch, { signal } = {}) {
  signal?.throwIfAborted();
  const state = join(scratch, 'probe-state');
  const models = join(state, 'models');
  await mkdir(models, { recursive: true, mode: 0o700 });
  const port = await probePort();
  signal?.throwIfAborted();
  const child = spawn(executable, ['serve', '--host', '127.0.0.1', '--port', String(port),
    '--base-path', state, '--model-dir', models], {
    env: { ...cleanEnv, HOME: state, PYTHONNOUSERSITE: '1', HF_HUB_OFFLINE: '1' },
    stdio: 'ignore',
  });
  let exited = false;
  const done = new Promise((resolve) => {
    child.once('error', () => { exited = true; resolve(); });
    child.once('close', () => { exited = true; resolve(); });
  });
  try {
    const deadline = performance.now() + 30_000;
    while (!exited && performance.now() < deadline) {
      signal?.throwIfAborted();
      const health = await fetch(`http://127.0.0.1:${port}/health`, {
        redirect: 'error', signal: AbortSignal.timeout(1000),
      }).then((response) => response.ok ? response.json() : null).catch(() => null);
      if (health?.status === 'healthy' && health.pid === child.pid) return;
      await sleep(250, undefined, { signal });
    }
    throw new Error('The bundled oMLX HTTP health check failed. The prior installation was kept.');
  } finally {
    if (!exited) child.kill('SIGTERM');
    await Promise.race([done, sleep(5000, undefined, { ref: false })]);
    if (!exited) child.kill('SIGKILL');
    await done;
  }
}

export async function installPinnedOmlx({
  root = omlxRoot(), release, signal, onProgress = () => {},
  exec = run, download = downloadBundle, fit = assessDownloadPreflight, checkHealth = probeOmlxBundle,
} = {}) {
  if (!release || !Object.values(RELEASES).includes(release)) throw new TypeError('Unknown oMLX release asset');
  const old = await readInstalledOmlxVersion(root);
  if (old === OMLX_VERSION) return old;
  await mkdir(root, { recursive: true, mode: 0o700 });
  const archive = join(root, release.file);
  // A full DMG and its expanded application can coexist during this install.
  assertDownloadFits(await fit({ destPath: archive, expectedBytes: release.bytes * 6 }));
  const stage = await mkdtemp(join(root, '.install-'));
  const mount = join(stage, 'mount');
  let mounted = false;
  let published = false;
  let stashed = false;
  const inactive = join(stage, 'inactive-candidate');
  const finalDirectory = releaseDirectory(root, OMLX_VERSION);
  const options = { timeout: 120_000, env: cleanEnv, maxBuffer: 16 * 1024 };
  try {
    signal?.throwIfAborted();
    onProgress(`Downloading and verifying the oMLX ${OMLX_VERSION} bundle.`);
    await download({ url: `${ROOT_URL}/${release.file}`, archive, sha256: release.sha256, signal });
    signal?.throwIfAborted();
    const candidate = join(stage, 'candidate');
    await mkdir(mount);
    await mkdir(candidate);
    await exec('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mount, archive], options);
    mounted = true;
    await exec('/usr/bin/ditto', [join(mount, bundleName), join(candidate, bundleName)], { ...options, signal });
    onProgress('Checking the bundled CLI, without installing or resolving Python packages.');
    const bundle = join(candidate, bundleName);
    await exec('/usr/bin/codesign', ['--verify', '--strict', '--deep',
      '-R=anchor apple generic and identifier "app.omlx" and certificate leaf[subject.OU] = "PSK5Q5T46L"', bundle],
    { ...options, signal });
    const executable = cli(bundle);
    const { stdout } = await exec(executable, ['--version'], {
      ...options, signal, env: { ...cleanEnv, HOME: stage },
    });
    if (stdout.trim() !== OMLX_VERSION) {
      throw new Error('The oMLX bundle did not report its expected version.');
    }
    await checkHealth(executable, stage, { signal });
    signal?.throwIfAborted();
    // A crash can leave the target directory behind before its marker was
    // committed. Move only the inactive version out of the way, and only
    // after its verified replacement is ready. rename does not follow links.
    stashed = await rename(finalDirectory, inactive).then(() => true, (err) => {
      if (err.code !== 'ENOENT') throw err;
      return false;
    });
    // No models, config or cache live inside a version directory.
    await rename(candidate, finalDirectory);
    published = true;
    await atomicWrite(activeFile(root), OMLX_VERSION);
    published = false;
    return OMLX_VERSION;
  } catch (error) {
    if (published) await rm(finalDirectory, { recursive: true, force: true }).catch(() => null);
    if (stashed) await rename(inactive, finalDirectory).catch(() => null);
    throw error;
  } finally {
    if (mounted) {
      try { await exec('/usr/bin/hdiutil', ['detach', mount], { ...options, timeout: 15_000 }); mounted = false; }
      catch { /* A mounted image must not be recursively removed. */ }
    }
    if (!mounted) {
      await rm(stage, { recursive: true, force: true }).catch(() => null);
      // Resumable partials survive failed verification; remove only the
      // fully downloaded archive when the copied bundle was activated.
      if (await readInstalledOmlxVersion(root).catch(() => null) === OMLX_VERSION) {
        await rm(archive, { force: true }).catch(() => null);
      }
    }
  }
}
