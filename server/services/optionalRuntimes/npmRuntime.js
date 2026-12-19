// Publishes a locked, script-free npm runtime only when an enabled feature calls for it.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bufferedSpawn, prepareCliSpawn } from '../../lib/bufferedSpawn.js';
import { ServerError } from '../../lib/http/serverError.js';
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
};
// The SDK stub is source data here. It becomes executable only in the
// staged project with its own lock and node_modules, not in this checkout.
const SDK_ENTRY = 'sdk.mjs';
const SDK_FILES = ['package.json', 'package-lock.json', SDK_ENTRY, '.npmrc'];
const flight = createSingleFlight();
const require = createRequire(import.meta.url);
const RUNTIME_SOURCE = fileURLToPath(new URL('../../runtimes/', import.meta.url));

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

const unavailable = type => new ServerError(
  `Could not prepare the ${RUNTIMES[type].label} runtime. Check npm and access to registry.npmjs.org, then retry.`,
  { status: 503, code: 'OPTIONAL_RUNTIME_UNAVAILABLE' },
);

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
    const result = await bufferedSpawn(command, args, { cwd: staged, env, timeoutMs: 120_000, processGroup: true, shell: false });
    if (!result.success) throw unavailable(type);
    await writeFile(join(staged, '.ready'), digest, { mode: 0o600 });
    // Concurrent PortOS processes may both finish fetching. Keep the already complete winner.
    await rename(staged, dest).catch(async error => {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code) || !await ready(dest, digest)) throw error;
    });
  } finally {
    await rm(staged, { recursive: true, force: true });
  }
}

export async function loadOptionalNpmRuntime(type) {
  if (!Object.hasOwn(RUNTIMES, type)) throw new Error('Unknown optional npm runtime.');
  return flight.run(type, async () => {
    try {
      const files = await Promise.all(SDK_FILES.map(name => readFile(pathWithin(RUNTIME_SOURCE, type, name === SDK_ENTRY ? `${name}.template` : name))));
      validateOptionalRuntimeLock(JSON.parse(files[1]));
      const digest = createHash('sha256').update(JSON.stringify(files.map(file => file.toString('utf8')))).digest('hex');
      const parent = join(PATHS.tools, RUNTIMES[type].group);
      const dest = join(parent, `${type}-${digest}`);
      if (!await ready(dest, digest)) await provision(type, parent, dest, digest, files);
      return require(join(dest, SDK_ENTRY));
    } catch {
      throw unavailable(type);
    }
  });
}
