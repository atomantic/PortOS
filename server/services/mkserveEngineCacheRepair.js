/** Restore only the generated Apple M5 engine workspace of one pinned mkserve bundle. */
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { atomicWrite } from '../lib/fileCore.js';
import { syncMaintenanceDirectory } from '../lib/maintenanceJournal.js';

// This specific pinned offline-c build.sh is a no-op. mkserve's prepare()
// copies these files from its engine source before normal inference compiles
// kernels. Restore those bytes without invoking mkserve, Python, or the shell.
// The #22399 wheel lock update leaves the pinned engine source and files unchanged.
export const MKSERVE_ENGINE_REPAIR_BUNDLE = 'ae44597e1a6ed137ba19a5d0786a4fd3e3fa0efd';
const ENGINE_SOURCE = 'engines/inkling-2-mini_m5max/offline-c';
const ENGINE_DIGEST = '8beea02a8a038e69c828ae1ed61810da6cc64d139806ae7880776457697721b9';
const ENGINE_WORKSPACE = 'thinkingmachines--Inkling-2-Mini_m5max_offline-c_' + ENGINE_DIGEST.slice(0, 12);
const CORE_FILES = Object.freeze([
  ['TRACK', 2], ['api.py', 14454], ['build.sh', 333], ['mk_draft.py', 31458],
  ['mk_kernels.py', 102796], ['mk_target.py', 32947],
]);
const PINNED_ENGINE = Object.freeze({ sourcePath: ENGINE_SOURCE, workspaceName: ENGINE_WORKSPACE, digest: ENGINE_DIGEST, coreFiles: CORE_FILES });
const conflict = (message, code) => new ServerError(message, { status: 409, code });
const invalid = () => conflict('The pinned mkserve engine source or workspace could not be verified. Use the Runtimes card.', 'MKSERVE_REPAIR_UNVERIFIED');
const alreadyAttempted = () => conflict('A prior repair exists for this mkserve bundle. Check the Runtimes card before retrying.', 'MKSERVE_REPAIR_ALREADY_ATTEMPTED');
const lstatMaybe = file => lstat(file).catch(err => { if (err.code === 'ENOENT') return null; throw err; });

async function assertLocalDirectory(path, dataRoot, canonicalRoot) {
  const suffix = relative(dataRoot, path);
  if (!suffix || suffix.startsWith('..') || !(await lstatMaybe(path))?.isDirectory()
    || await realpath(path) !== join(canonicalRoot, suffix)) throw invalid();
}

async function readCoreFile(path, length) {
  // A pre-open type check also refuses pipes/devices instead of waiting for IO.
  if (!(await lstatMaybe(path))?.isFile()) return null;
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== length) return null;
    const bytes = Buffer.alloc(length + 1);
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return bytesRead === length ? bytes.subarray(0, length) : null;
  } finally { await handle.close(); }
}

async function readEngineBytes(directory, coreFiles) {
  const hash = createHash('sha256');
  const files = [];
  for (const [name, length] of coreFiles) {
    const bytes = await readCoreFile(join(directory, name), length);
    if (!bytes) return null;
    hash.update('engine/' + name + '\0').update(bytes).update('\0');
    files.push([name, bytes]);
  }
  return { files, digest: hash.digest('hex') };
}

export async function restorePinnedMkserveEngineCache({ dataRoot, paths, operationId, signal, authorize }, engine = PINNED_ENGINE) {
  const { sourcePath, workspaceName, digest, coreFiles } = engine;
  const canonicalRoot = await realpath(dataRoot);
  const source = join(paths.source, sourcePath);
  const sourceEngine = join(source, 'engine');
  const workspace = join(paths.build, workspaceName);
  const installedEngine = join(workspace, 'engine');
  const record = join(paths.work, 'portos-mind-engine-repair');
  const staged = join(record, 'staged');
  const original = join(record, 'original');
  const receipt = { operationId, bundle: paths.bundle, version: paths.version, checkpointRevision: paths.revision,
    engineDigest: digest, runtimeVerified: false };
  for (const dir of [paths.work, source, sourceEngine, paths.build, workspace]) {
    await assertLocalDirectory(dir, dataRoot, canonicalRoot);
  }
  // Extra files would change the upstream engine workspace key. The pinned
  // source tree must therefore be exactly the tree this repair reconstructs.
  if ((await readdir(source)).sort().join('/') !== 'engine'
    || (await readdir(sourceEngine)).sort().join('/') !== coreFiles.map(([name]) => name).join('/')) throw invalid();
  const sourceBytes = await readEngineBytes(sourceEngine, coreFiles);
  if (sourceBytes?.digest !== digest) throw invalid();
  if (await lstatMaybe(record)) throw alreadyAttempted();
  const installedDir = await lstatMaybe(installedEngine);
  if (installedDir) await assertLocalDirectory(installedEngine, dataRoot, canonicalRoot);
  if (installedDir && (await readEngineBytes(installedEngine, coreFiles))?.digest === digest) {
    return { ...receipt, state: 'engine-cache-already-matches', changed: false };
  }

  signal?.throwIfAborted();
  await authorize();
  signal?.throwIfAborted();
  // Exclusively claiming a fixed directory limits this to one repair per
  // bundle, even across restarts. A prior interrupted repair needs a person.
  await mkdir(record, { mode: 0o700 }).catch(err => {
    if (err.code === 'EEXIST') throw alreadyAttempted();
    throw err;
  });
  let commitStarted = false;
  try {
    await mkdir(join(staged, 'engine'), { recursive: true, mode: 0o700 });
    for (const [name, bytes] of sourceBytes.files) {
      const handle = await open(join(staged, 'engine', name), 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    }
    if ((await readEngineBytes(join(staged, 'engine'), coreFiles))?.digest !== digest) throw invalid();
    for (const dir of [paths.work, paths.build, workspace, record, staged]) {
      await assertLocalDirectory(dir, dataRoot, canonicalRoot);
    }
    await atomicWrite(join(record, 'receipt.json'), { ...receipt, state: 'prepared' }, { mode: 0o600 });
    for (const dir of [join(staged, 'engine'), staged, record, paths.work]) syncMaintenanceDirectory(dir);
    await authorize();
    signal?.throwIfAborted();
    commitStarted = true;
    await rename(workspace, original);
    syncMaintenanceDirectory(record);
    syncMaintenanceDirectory(paths.build);
    // Keep the original for recovery, even if this rename fails or PortOS dies.
    await rename(staged, workspace);
    if ((await readEngineBytes(join(workspace, 'engine'), coreFiles))?.digest !== digest) throw invalid();
    syncMaintenanceDirectory(paths.build);
    const completed = { ...receipt, state: 'engine-cache-restored', changed: true, originalPreserved: true };
    await atomicWrite(join(record, 'receipt.json'), completed, { mode: 0o600 });
    syncMaintenanceDirectory(record);
    return completed;
  } finally {
    if (!commitStarted) await rm(record, { recursive: true, force: true });
  }
}
