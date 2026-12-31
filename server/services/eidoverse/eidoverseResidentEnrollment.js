/** Onboarding for the one local managed Eidoverse resident, founding its world when there is none yet. */
import { randomBytes } from 'node:crypto';
import { lstat, mkdir, link, readFile, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMutex } from '../../lib/asyncMutex.js';
import { ServerError } from '../../lib/errorHandler.js';
import { atomicWrite, syncDirectory } from '../../lib/fileCore.js';
import { parseEnvContents, PORTOS_ENV_PATH } from '../../lib/portosEnv.js';
import {
  MANAGED_RESIDENT_PATH, MANAGED_RESIDENT_PREFIX, MANAGED_RESIDENT_REGISTRY,
  digestResidentValue, managedResidentAccount, readPrivateResidentRecord, validManagedResident,
} from '../../lib/eidoverse/eidoverseManagedResident.js';
import { EIDOVERSE_PORT, EIDOVERSE_PROCESS_NAME } from '../../lib/eidoverse/eidoversePort.js';
import { getAllApps } from '../apps.js';
import { getAppStatusStrict } from '../pm2.js';
import { findManagedApp, getEidoversePaths } from './eidoverse.js';
import { readEidoverseWorldConfig } from './eidoverseWorldConnection.js';
import { foundManagedWorld } from './eidoverseWorldFounding.js';

const enrollLock = createMutex();
const base = `http://127.0.0.1:${EIDOVERSE_PORT}`;
// `retryable` marks a runtime that may still be starting (right after an update restart).
const refusal = (message, { retryable = false } = {}) => Object.assign(
  new ServerError(message, { status: 409, code: 'EIDOVERSE_RESIDENT_CONNECT_REFUSED' }),
  retryable ? { retryable } : {},
);
const missing = async (path) => readFile(path, 'utf8').catch((error) => {
  if (error.code === 'ENOENT') return '';
  throw error;
});

async function publishNewFile(path, value) {
  // Publish the complete record without replacing somebody else's enrollment.
  const staging = join(dirname(path), `.portos-enroll-${randomBytes(12).toString('hex')}`);
  await mkdir(staging, { mode: 0o700 });
  try {
    const staged = join(staging, 'resident.json');
    await atomicWrite(staged, value, { mode: 0o600 });
    await link(staged, path);
    await syncDirectory(dirname(path), { strict: true });
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function verifyLoopbackRuntime(root) {
  const app = findManagedApp(await getAllApps({ includeArchived: false }));
  if (!app) throw refusal('Connect resident requires an installed, local managed Eidoverse runtime.');
  const proc = await getAppStatusStrict(EIDOVERSE_PROCESS_NAME, app.pm2Home);
  if (proc?.status !== 'online' || !Number.isSafeInteger(proc.pid) || proc.pid <= 0) {
    throw refusal('Start the local managed Eidoverse runtime before connecting the resident.', { retryable: true });
  }
  const read = async (path, headers = {}) => {
    const response = await fetch(base + path, { headers, redirect: 'error', signal: AbortSignal.timeout(3000) });
    if (!response.ok) return null;
    return response.json();
  };
  const version = await read('/version');
  const health = await read('/health', { 'x-portos-resident-root': digestResidentValue(root) });
  if (health?.ok !== true || health.pid !== proc.pid) throw refusal('PortOS could not verify the managed loopback runtime.', { retryable: true });
  if (version?.capabilities?.portosResident !== 1) {
    throw refusal('Update the managed Eidoverse runtime to a version with scoped resident support first.');
  }
  if (health.portosResidentRootMatches !== true) throw refusal('The running Eidoverse uses a different worlds folder. Nothing was enrolled.');
  return app;
}

const present = (path) => lstat(path).then((entry) => entry, (error) => {
  if (error.code === 'ENOENT') return null;
  throw error;
});

/** `current` (a v4 save), `absent` (nothing to convert or keep: PortOS founds it) or `other`. */
export async function selectedWorldSave(worldPath) {
  const dir = await present(worldPath);
  if (!dir) return 'absent';
  if (!dir.isDirectory()) return 'other';
  const [log, legacy, lock] = await Promise.all(['world.jsonl', 'log.jsonl', 'translation.lock'].map((name) => present(join(worldPath, name))));
  if (lock) return 'other';
  if (log) return log.isFile() ? 'current' : 'other';
  return legacy ? 'other' : 'absent';
}

export async function verifyResidentIdentity(world, token) {
  const url = new URL('/portos-resident/identity', base);
  url.searchParams.set('world', world);
  const response = await fetch(url, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
  });
  if (!response.ok) throw refusal('Eidoverse did not confirm the new resident. No roles have been changed. Retry after checking the managed world.');
  const identity = await response.json();
  if (typeof identity?.actor !== 'string' || !/^u-[a-z2-7]{20}(?:[a-z2-7]{4})?$/.test(identity.actor)
    || typeof identity?.name !== 'string' || !identity.name || identity.name.length > 64) {
    throw refusal('Eidoverse did not return a verified resident identity. No roles have been changed.');
  }
  return { actor: identity.actor, name: identity.name };
}

function registryEquals(saved, record) {
  return saved?.v === record.v && saved.world === record.world && saved.id === record.id
    && saved.name === record.name && saved.sha256 === record.sha256;
}

/** Both files are machine-local. The runtime stores only a digest, and an
 * incomplete attempt can resume from the private inactive PortOS record.
 * `foundWorld(account)` is given only when the selected world has no save: it
 * founds the world owned by the resident before the identity is verified. */
export async function provisionManagedResident({
  root, world, name, localPath, verifyIdentity = verifyResidentIdentity, foundWorld = null,
}) {
  const registry = join(root, MANAGED_RESIDENT_REGISTRY);
  let local = readPrivateResidentRecord(localPath);
  const prior = readPrivateResidentRecord(registry);
  if (local?.active === true && !prior) throw refusal('The current enrollment is missing from Eidoverse. Restore or explicitly replace it before reconnecting.');
  if (!local && prior) throw refusal('The runtime already has a managed resident. PortOS will not replace it.');
  if (local && (!validManagedResident(local) || local.world !== world || local.name !== name)) {
    throw refusal('This instance already has a different managed resident. PortOS will not replace it.');
  }
  if (!local) {
    local = { v: 1, world, name, id: randomBytes(16).toString('hex'), token: MANAGED_RESIDENT_PREFIX + randomBytes(32).toString('hex'), active: false };
    if (!validManagedResident(local)) throw refusal('Choose a 1–32 character resident name that starts with a letter and uses only letters, numbers, spaces, hyphens or underscores.');
    await publishNewFile(localPath, local);
  }
  const record = { v: 1, world, name, id: local.id, sha256: digestResidentValue(local.token) };
  if (prior && !registryEquals(prior, record)) throw refusal('Eidoverse has a different resident enrollment. PortOS will not replace it.');
  if (!prior) await publishNewFile(registry, record);
  if (foundWorld) await foundWorld(managedResidentAccount(local.id));
  const identity = await verifyIdentity(world, local.token);
  if (local.active !== true) await atomicWrite(localPath, { ...local, active: true }, { mode: 0o600 });
  return { success: true, world, name: identity.name, actor: identity.actor, roleGranted: false };
}

export const connectEidoverseResident = (world) => enrollLock(async () => {
  try {
    const installEnv = parseEnvContents(await missing(PORTOS_ENV_PATH));
    if (process.env.EIDOVERSE_WS_URL?.trim() || process.env.EIDOVERSE_HTTP_URL?.trim()
      || installEnv.get('EIDOVERSE_WS_URL')?.trim() || installEnv.get('EIDOVERSE_HTTP_URL')?.trim()) {
      throw refusal('Connect resident only supports the default local managed Eidoverse runtime. The configured custom endpoint was left alone.');
    }
    if (process.env.PORTOS_EIDOVERSE_AGENT_TOKEN?.trim() || installEnv.get('PORTOS_EIDOVERSE_AGENT_TOKEN')?.trim()) {
      throw refusal('A resident credential is already configured. PortOS will not replace it.');
    }
    const config = await readEidoverseWorldConfig();
    if (config.world !== world) throw refusal('The selected world changed. Reopen this page before connecting.');
    const root = await realpath(getEidoversePaths().worldData);
    const save = await selectedWorldSave(join(root, world));
    if (save === 'other') throw refusal('The selected world is not a current, available Eidoverse save.');
    const app = await verifyLoopbackRuntime(root);
    // .env.portos is not consulted for authorization; /health attested the
    // effective world's root rather than assuming it from edited launch inputs.
    const foundWorld = save === 'absent'
      ? (account) => foundManagedWorld({ app, world, account }).catch((error) => {
        throw refusal(`PortOS could not found the "${world}" world for its resident: ${error.message}`);
      })
      : null;
    return await provisionManagedResident({ root, world, name: config.cos.id, localPath: MANAGED_RESIDENT_PATH, foundWorld });
  } catch (error) {
    if (error instanceof ServerError) throw error;
    throw refusal('PortOS could not safely enroll the resident. Check that the local managed runtime and selected world are ready, then retry.', { retryable: true });
  }
});

/**
 * Enroll without an operator click once enrollment can succeed. Expected
 * refusals (runtime not ready or outdated, legacy save, custom endpoint,
 * configured token) are a quiet `not-ready`; only a runtime that may still be
 * starting is retried, for at most `waitMs`.
 */
export async function ensureManagedResidentEnrolled({
  waitMs = 30_000, intervalMs = 2000, connect = connectEidoverseResident,
  readConfig = readEidoverseWorldConfig, localPath = MANAGED_RESIDENT_PATH,
} = {}) {
  const { world } = await readConfig();
  let local = null;
  try { local = readPrivateResidentRecord(localPath); }
  catch { return { status: 'not-ready', reason: 'The private resident record could not be read safely.' }; }
  if (validManagedResident(local) && local.active === true && local.world === world) return { status: 'already' };
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await connect(world);
      return { status: 'enrolled' };
    } catch (error) {
      if (error?.code !== 'EIDOVERSE_RESIDENT_CONNECT_REFUSED') throw error;
      if (!error.retryable || Date.now() + intervalMs > deadline) return { status: 'not-ready', reason: error.message };
      await delay(intervalMs);
    }
  }
}
