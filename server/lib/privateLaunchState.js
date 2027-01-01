/** Local registry identity and read-only private-launch policy admission for PM2 runner processes. */
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import { PATHS } from './paths.js';
import { readJSONFileStrict } from './jsonIo.js';
import { isPlainObject } from './objects.js';

export const APP_REGISTRY_PATH = join(PATHS.data, 'apps.json');
export const PRIVATE_LAUNCH_RUNNER_PATH = join(PATHS.root, 'server', 'scripts', 'privateAppLaunch.js');

/** Reads the committed registry, without seeding, normalizing or mutating it. */
export async function readPrivateLaunchRegistry(path = APP_REGISTRY_PATH) {
  const result = await readJSONFileStrict(path, null, { allowArray: false, logError: false });
  if (!result.ok || !isPlainObject(result.value?.apps)) return null;
  return Object.entries(result.value.apps).flatMap(([id, row]) => isPlainObject(row) ? [{ ...row, id }] : []);
}

export const privateLaunchPolicyMatches = (app, token) => Boolean(app?.privateLaunchPolicy
  && app.privateLaunchPolicy.token === token && !app.privateLaunchPolicy.revoking);


export const PRIVATE_LAUNCH_IDENTITY_FIELDS = Object.freeze([
  'name', 'type', 'repoPath', 'pm2Home', 'pm2ProcessNames', 'lifecycle', 'nativeLaunch',
  'uiPort', 'devUiPort', 'apiPort', 'tlsPort', 'archived',
]);
export function privateLaunchIdentityDiffers(current, next, { complete = false } = {}) {
  return PRIVATE_LAUNCH_IDENTITY_FIELDS.some(key => (complete || Object.hasOwn(next, key))
    && !isDeepStrictEqual(current[key] ?? (key === 'archived' ? false : null), next[key] ?? (key === 'archived' ? false : null)));
}

/** Acquire the short machine-local gate shared by private runtime creation and revocation. */
export async function acquirePrivateLaunchGate(appId, {
  root = join(PATHS.data, 'private-launch-locks'), allowDeadOwnerForRevocation = false, timeoutMs = 8000,
} = {}) {
  const { mkdir, writeFile, link, readFile, unlink } = await import('node:fs/promises');
  const { createHash, randomUUID } = await import('node:crypto');
  const { setTimeout: wait } = await import('node:timers/promises');
  const { isPidPossiblyAlive } = await import('./processLiveness.js');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const path = join(root, createHash('sha256').update(appId).digest('hex') + '.lock');
  const token = randomUUID();
  const stage = path + '.' + token + '.tmp';
  const read = async () => {
    try { return JSON.parse(await readFile(path, 'utf8')); }
    catch { return null; }
  };
  const release = async expected => {
    const row = await read();
    if (row?.token === expected) await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
  };
  await writeFile(stage, JSON.stringify({ pid: process.pid, token }), { flag: 'wx', mode: 0o600 });
  try {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      try {
        await link(stage, path);
        return () => release(token);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const current = await read();
      // Leave a dead owner's gate in place while revoking. No other runner can
      // acquire it until the caller has durably revoked and cleaned up.
      if (allowDeadOwnerForRevocation && Number.isSafeInteger(current?.pid) && current.pid > 0
        && typeof current.token === 'string' && !isPidPossiblyAlive(current.pid)) return () => release(current.token);
      if (Date.now() >= deadline) throw new Error('Private launch admission is busy. Retry after the running or interrupted startup is retired.');
      await wait(100);
    }
  } finally { await unlink(stage).catch(() => {}); }
}
