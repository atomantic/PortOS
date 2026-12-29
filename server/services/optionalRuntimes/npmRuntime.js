// Publishes a locked, script-free npm runtime only when an enabled feature calls for it.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/http/serverError.js';
import { scrubHomePath } from '../../lib/homePath.js';
import { PATHS } from '../../lib/paths.js';
import { artifactDownloadEnv } from '../../lib/processEnv.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { pathWithin } from '../../../lib/pathWithin.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';

const RUNTIMES = {
  telegram: { label: 'Telegram', group: 'message-bridges' },
  whatsapp: { label: 'WhatsApp', group: 'message-bridges' },
  'signal-snapshot': { label: 'Signal Desktop snapshot', group: 'optional-runtimes' },
  'remote-desktop': { label: 'Remote Desktop viewer', group: 'optional-runtimes' },
  stitch: { label: 'Stitch CLI', group: 'optional-runtimes' },
  'vivix-live': { label: 'Vivix live avatar player', group: 'optional-runtimes' },
};
export const OPTIONAL_RUNTIME_NAMES = Object.freeze(Object.keys(RUNTIMES));
// The SDK stub is source data here. It becomes executable only in the
// staged project with its own lock and node_modules, not in this checkout.
const SDK_ENTRY = 'sdk.mjs';
const SDK_FILES = ['package.json', 'package-lock.json', SDK_ENTRY, '.npmrc'];
const flight = createSingleFlight();
const require = createRequire(import.meta.url);
const RUNTIME_SOURCE = join(import.meta.dirname, '../../runtimes/');

export function validateOptionalRuntimeLock(lock) {
  if (lock?.lockfileVersion !== 3 || !lock.packages?.['']) throw new Error('Invalid optional runtime package lock.');
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path === '') continue;
    if (!path.startsWith('node_modules/') || entry.link || !/^https:\/\/registry\.npmjs\.org\/[^?#]+\.tgz$/.test(entry.resolved)
      || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(entry.integrity)) {
      throw new Error('An optional runtime dependency is not pinned to an npm registry tarball with integrity.');
    }
  }
}

const INSTALL_TIMEOUT_MS = 120_000;
const STDERR_LOG_BYTES = 2048;
const FILESYSTEM_CODES = new Set(['ENOSPC', 'EDQUOT', 'EACCES', 'EPERM', 'EROFS', 'EMFILE', 'ENFILE', 'ENOTDIR', 'EISDIR', 'ENOENT']);
const FILESYSTEM_STDERR = /\b(ENOSPC|EDQUOT|EACCES|EPERM|EROFS)\b/;

/** What to tell the operator for each machine-readable failure cause. */
export const OPTIONAL_RUNTIME_ADVICE = Object.freeze({
  'npm-failed': 'Check npm and access to registry.npmjs.org, then retry.',
  timeout: 'The install took too long. Check your network connection, then retry.',
  'lock-invalid': 'Its bundled package lock failed validation. Update PortOS, then retry.',
  filesystem: 'Check free disk space and write permission for the PortOS data folder, then retry.',
});

const unavailable = (type, cause = 'npm-failed') => new ServerError(
  `Could not prepare the ${RUNTIMES[type].label} runtime. ${OPTIONAL_RUNTIME_ADVICE[cause]}`,
  { status: 503, code: 'OPTIONAL_RUNTIME_UNAVAILABLE', context: { cause } },
);

function classifyFailure(error) {
  if (error instanceof ServerError && error.code === 'OPTIONAL_RUNTIME_UNAVAILABLE') return error.context.cause;
  if (FILESYSTEM_CODES.has(error?.code)) return 'filesystem';
  if (error instanceof SyntaxError || /package lock|not pinned/i.test(error?.message ?? '')) return 'lock-invalid';
  return 'npm-failed';
}

const stderrTail = text => scrubHomePath(String(text ?? '').slice(-STDERR_LOG_BYTES)).replace(/\s*\r?\n\s*/g, ' | ').trim();

async function ready(dir, digest) {
  try {
    const [marker, modules] = await Promise.all([
      readFile(join(dir, '.ready'), 'utf8'), stat(join(dir, 'node_modules')),
    ]);
    return marker === digest && modules.isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function installEnv() {
  return {
    ...artifactDownloadEnv(),
    HOME: homedir(),
    NODE_DISABLE_COMPILE_CACHE: '1',
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
    ...Object.fromEntries(['SystemRoot', 'SystemDrive', 'ComSpec', 'PATHEXT', 'USERPROFILE', 'TMPDIR', 'TEMP', 'TMP']
      .filter(key => process.env[key]).map(key => [key, process.env[key]])),
  };
}

async function locate(type) {
  const files = await Promise.all(SDK_FILES.map(name => readFile(pathWithin(RUNTIME_SOURCE, type, name === SDK_ENTRY ? `${name}.template` : name))));
  validateOptionalRuntimeLock(JSON.parse(files[1]));
  const digest = createHash('sha256').update(JSON.stringify(files.map(file => file.toString('utf8')))).digest('hex');
  const parent = join(PATHS.tools, RUNTIMES[type].group);
  return { files, digest, parent, dest: join(parent, `${type}-${digest}`) };
}

async function provision(type, parent, dest, digest, files) {
  await mkdir(parent, { recursive: true, mode: 0o700 });
  const staged = await mkdtemp(join(parent, '.staging-'));
  try {
    await Promise.all(SDK_FILES.map((name, index) => writeFile(join(staged, name), files[index])));
    const env = withSpawnCwdEnv(installEnv(), staged);
    const argv = [
      'ci', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', '--no-update-notifier',
      '--registry=https://registry.npmjs.org/', '--userconfig=./.npm-user-empty', '--globalconfig=./.npm-global-empty',
    ];
    const { command, args } = prepareCliSpawn('npm', argv, env);
    const result = await bufferedSpawn(command, args, { cwd: staged, env, timeoutMs: INSTALL_TIMEOUT_MS, processGroup: true, shell: false });
    if (!result.success) {
      const cause = result.timedOut ? 'timeout' : FILESYSTEM_STDERR.test(result.stderr ?? '') ? 'filesystem' : 'npm-failed';
      console.error(`❌ Optional ${type} runtime install failed (${cause}): exit=${result.code ?? 'none'} signal=${result.signal ?? 'none'} timedOut=${Boolean(result.timedOut)} stderr=${stderrTail(result.stderr)}`);
      throw Object.assign(unavailable(type, cause), { logged: true });
    }
    await writeFile(join(staged, '.ready'), digest, { mode: 0o600 });
    // Concurrent PortOS processes may both finish fetching. Keep the already complete winner.
    await rename(staged, dest).catch(async error => {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !await ready(dest, digest)) throw error;
    });
    await pruneStaleRuntimes(type, parent, basename(dest));
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

/**
 * Remove superseded `<type>-<digest>` copies and abandoned `.staging-*` installs from this runtime's own
 * group directory. Only real directories matching the exact name shapes qualify (Dirent entries never
 * follow symlinks), and the copy in use is kept. Failures are logged and ignored.
 */
async function pruneStaleRuntimes(type, parent, keep) {
  const copy = new RegExp(`^${type.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-[0-9a-f]{64}$`);
  try {
    const entries = await readdir(parent, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === keep) continue;
      const path = join(parent, entry.name);
      if (!copy.test(entry.name)) {
        if (!entry.name.startsWith('.staging-')) continue;
        const info = await stat(path).catch(() => null);
        if (!info || Date.now() - info.mtimeMs <= INSTALL_TIMEOUT_MS) continue;
      }
      await rm(path, { recursive: true, force: true })
        .then(() => console.log(`🧹 Removed old optional runtime copy ${entry.name}`))
        .catch(error => console.log(`⚠️ Could not remove old optional runtime copy ${entry.name}: ${error.code ?? 'error'}`));
    }
  } catch (error) {
    console.log(`⚠️ Could not scan optional runtimes for old copies: ${error.code ?? 'error'}`);
  }
}

export async function loadOptionalNpmRuntime(type) {
  if (!Object.hasOwn(RUNTIMES, type)) throw new Error('Unknown optional npm runtime.');
  return flight.run(type, async () => {
    try {
      const { digest, parent, dest, files } = await locate(type);
      if (!await ready(dest, digest)) await provision(type, parent, dest, digest, files);
      return require(join(dest, SDK_ENTRY));
    } catch (error) {
      const cause = classifyFailure(error);
      if (!error.logged) console.error(`❌ Optional ${type} runtime unavailable (${cause}): ${scrubHomePath(error?.message ?? String(error))}`);
      throw unavailable(type, cause);
    }
  });
}

/** True when the runtime is already installed, so callers can show install state before a first-use fetch. */
export async function isOptionalNpmRuntimeReady(type) {
  if (!Object.hasOwn(RUNTIMES, type)) return false;
  try {
    const { digest, dest } = await locate(type);
    return await ready(dest, digest);
  } catch {
    return false;
  }
}

/** Read an already-published runtime without entering the installer path, even
 * if its ready marker or modules disappear during a concurrent update. */
export async function loadReadyOptionalNpmRuntime(type) {
  if (!Object.hasOwn(RUNTIMES, type)) return null;
  try {
    const { digest, dest } = await locate(type);
    return await ready(dest, digest) ? require(join(dest, SDK_ENTRY)) : null;
  } catch {
    return null;
  }
}
