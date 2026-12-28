/** Explicit optional install; only pinned package bytes are downloaded or served. No npm scripts or executable extraction. */
import { createHash } from 'node:crypto';
import { execFile } from '../../lib/childProcess.js';
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { PATHS } from '../../lib/paths.js';
import { ServerError } from '../../lib/errorHandler.js';
import { CALLABLE_ASSETS, CALLABLE_VERSION, CALLABLE_BROWSER_VERIFIED } from '../../lib/voice/callableAssets.js';
import { createSingleFlight } from '../../lib/singleFlight.js';

const exec = promisify(execFile);
// Exclusive single-flight serializes installs against removals while coalescing
// concurrent calls of the same operation.
const installFlights = createSingleFlight({ exclusive: true });
const CALLABLE_ROOT_DIR = 'callable-lipsync';
const CALLABLE_VERSION_DIR = 'tiny-0.9.0-ort-1.31.1';
const root = join(PATHS.tools, CALLABLE_ROOT_DIR);
const versionDir = join(root, CALLABLE_VERSION_DIR);
const ARCHIVES = Object.freeze({
  'callable-npm': {
    url: 'https://registry.npmjs.org/callable-lipsync/-/callable-lipsync-0.9.0.tgz',
    bytes: 18573223, sha256: '0192f918022fff4d39bccd069deb526782b5dae884ca0de934cf6ee2696d6f02',
  },
  'ort-npm': {
    url: 'https://registry.npmjs.org/onnxruntime-web/-/onnxruntime-web-1.31.1.tgz',
    bytes: 34586352, sha256: 'bdccdb9fbb9ab537247c0c734e9b1d2b1b338b4f2a09faa58f0dc1cfa27c312c',
  },
});
const sha = data => createHash('sha256').update(data).digest('hex');
const verify = (data, pin) => data.byteLength === pin.bytes && sha(data) === pin.sha256;
const pinFor = name => Object.hasOwn(CALLABLE_ASSETS, name) ? CALLABLE_ASSETS[name] : null;

export async function readVerifiedCallableAsset(dir, name) {
  const pin = pinFor(name);
  if (!pin) throw new ServerError('Unknown Callable asset', { status: 404 });
  const file = join(dir, name);
  const stat = await lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.size !== pin.bytes) throw new ServerError('Callable Tiny needs installation or repair', { status: 404 });
  const data = await readFile(file);
  if (!verify(data, pin)) throw new ServerError('Callable Tiny asset integrity check failed', { status: 503 });
  return data;
}

export async function describeCallableRuntime(dir = versionDir) {
  // No process or network, and no trusting a marker or an unrecognized file.
  let installed = true;
  for (const name of Object.keys(CALLABLE_ASSETS)) {
    if (!await readVerifiedCallableAsset(dir, name).catch(() => false)) { installed = false; break; }
  }
  return { installed, version: CALLABLE_VERSION, bytes: Object.values(CALLABLE_ASSETS).reduce((sum, pin) => sum + pin.bytes, 0) };
}

export async function readCallableAsset(name) {
  if (!pinFor(name)) throw new ServerError('Unknown Callable asset', { status: 404 });
  if (!CALLABLE_BROWSER_VERIFIED) throw new ServerError('Callable Tiny browser isolation verification is pending', { status: 503 });
  return readVerifiedCallableAsset(versionDir, name);
}

export async function callableRuntimeStatus() {
  if (!CALLABLE_BROWSER_VERIFIED) return { available: false, installed: false, version: CALLABLE_VERSION };
  return { available: true, ...await describeCallableRuntime() };
}

async function download(pin, fetchImpl) {
  // Fixed URL, no redirects, no auth, bounded body; verify before any parsing.
  const res = await fetchImpl(pin.url, { redirect: 'error', signal: AbortSignal.timeout(180000) });
  if (!res.ok || !res.body) throw new ServerError('Callable Tiny download failed', { status: 502 });
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > pin.bytes) throw new ServerError('Callable Tiny download exceeds its pinned size', { status: 502 });
    chunks.push(Buffer.from(chunk));
  }
  const data = Buffer.concat(chunks, size);
  if (!verify(data, pin)) throw new ServerError('Callable Tiny download integrity check failed', { status: 502 });
  return data;
}

export async function installCallableAssets({ fetchImpl = fetch, base = root, target = versionDir } = {}) {
  const status = await describeCallableRuntime(target);
  if (status.installed) return status;
  await mkdir(base, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(base, '.install-'));
  const files = join(stage, 'assets');
  try {
    for (const [pkg, pin] of Object.entries(ARCHIVES)) {
      const archive = join(stage, pkg + '.tgz');
      await writeFile(archive, await download(pin, fetchImpl), { mode: 0o600, flag: 'wx' });
      for (const [name, asset] of Object.entries(CALLABLE_ASSETS)) {
        if (asset.package !== pkg) continue;
        // tar emits just this verified member's bytes to stdout: no extraction
        // of archive paths, symlinks, executable permissions, hooks or scripts.
        const { stdout } = await exec('tar', ['-xOzf', archive, 'package/' + name], {
          encoding: 'buffer', env: { PATH: process.env.PATH, ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}) }, maxBuffer: asset.bytes + 1024, timeout: 30000,
        });
        if (!verify(stdout, asset)) throw new ServerError('Callable Tiny member integrity check failed', { status: 502 });
        const path = join(files, name);
        await mkdir(dirname(path), { recursive: true, mode: 0o700 });
        await writeFile(path, stdout, { mode: 0o600, flag: 'wx' });
      }
      await rm(archive);
    }
    for (const [name, asset] of Object.entries(CALLABLE_ASSETS)) {
      if (asset.package !== 'license') continue;
      const data = await readFile(new URL('../../lib/voice/callableNotices/' + name, import.meta.url));
      if (!verify(data, asset)) throw new ServerError('Callable Tiny license integrity check failed');
      await writeFile(join(files, name), data, { mode: 0o600, flag: 'wx' });
    }
    // Keep an invalid old target in staging until the new verified directory
    // can be published. Readers either get verified bytes or a fallback.
    const old = join(stage, 'old');
    const displaced = await rename(target, old).then(() => true).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return false;
    });
    try { await rename(files, target); } catch (error) {
      if (displaced) await rename(old, target);
      throw error;
    }
    return describeCallableRuntime(target);
  } finally { await rm(stage, { recursive: true, force: true }); }
}

export async function installCallableRuntime() {
  if (!CALLABLE_BROWSER_VERIFIED) throw new ServerError('Callable Tiny browser isolation verification is pending', { status: 503 });
  return { available: true, ...await installFlights.run('install', installCallableAssets) };
}

async function lstatOrNull(path) {
  return lstat(path).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

export async function removeCallableAssets({ target = versionDir, allowedRoot = PATHS.tools } = {}) {
  const resolvedRoot = resolve(allowedRoot);
  const expectedParent = resolve(resolvedRoot, CALLABLE_ROOT_DIR);
  const expectedTarget = resolve(expectedParent, CALLABLE_VERSION_DIR);
  const resolvedTarget = resolve(target);
  if (resolvedTarget !== expectedTarget) {
    throw new ServerError('Refusing to remove unexpected Callable runtime directory', { status: 400 });
  }

  const rootStat = await lstatOrNull(resolvedRoot);
  if (!rootStat) return describeCallableRuntime(resolvedTarget);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ServerError('Refusing to remove Callable runtime through symlinked or non-directory tools root', { status: 400 });
  }

  // Walk every ancestor below allowedRoot and the target itself with lstat so
  // symlinked parents, dangling symlinks, or symlink targets fail closed.
  for (const step of [expectedParent, expectedTarget]) {
    const stat = await lstatOrNull(step);
    if (!stat) return describeCallableRuntime(resolvedTarget);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ServerError('Refusing to remove Callable runtime through symlink or non-directory path', { status: 400 });
    }
  }

  let realRoot;
  let realParent;
  let realTarget;
  try {
    [realRoot, realParent, realTarget] = await Promise.all([
      realpath(resolvedRoot),
      realpath(expectedParent),
      realpath(expectedTarget),
    ]);
  } catch (error) {
    if (error.code === 'ENOENT') return describeCallableRuntime(resolvedTarget);
    throw error;
  }

  const expectedRealParent = join(realRoot, CALLABLE_ROOT_DIR);
  const expectedRealTarget = join(expectedRealParent, CALLABLE_VERSION_DIR);
  if (realParent !== expectedRealParent || realTarget !== expectedRealTarget) {
    throw new ServerError('Refusing to remove Callable runtime outside verified tools directory', { status: 400 });
  }

  await rm(realTarget, { recursive: true, force: true });
  return describeCallableRuntime(realTarget);
}

export async function removeCallableRuntime() {
  return installFlights.run('remove', async () => ({
    available: CALLABLE_BROWSER_VERIFIED,
    ...await removeCallableAssets(),
  }));
}
