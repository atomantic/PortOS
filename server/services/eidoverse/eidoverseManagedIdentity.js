/**
 * Inspect and reclaim an unbound imported Eidoverse world owner.
 *
 * Uses the runtime's `tools/world.ts managed-identity` verb through the same
 * clean spawn harness as `eidoverseManagedRecovery.js` when the pinned
 * checkout supports it, and falls back to read-only dry-facts inspection of
 * the world directory and v4 log otherwise so PortOS never mints a shadow
 * `local:<name>` identity before the human can reclaim their imported owner.
 */
import { lstat, readFile, readdir, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createMutex } from '../../lib/asyncMutex.js';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { findManagedApp } from './eidoverse.js';
import { holdEidoverseRecovery } from './eidoverseRecoveryFence.js';
import { MANAGED_IDENTITY_COMMIT, withEidoverseUpgradeTarget } from './eidoverseUpgradeTarget.js';
import { eidoverseWorldEvents } from './eidoverseWorldEvents.js';
import { configuredEidoverseDirectories } from './eidoverseWorldUpgradePreflight.js';
import { readEidoverseWorldConfig } from './eidoverseWorldConnection.js';
import { EIDOVERSE_PORT } from '../../lib/eidoverse/eidoversePort.js';
import { getAllApps } from '../apps.js';

const TAG = 'managed-identity-json ';
const SHA256 = /^[a-f0-9]{64}$/;
const MINTED_ID = /^u-[a-z2-7]{20}(?:[a-z2-7]{4})?$/;
const TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 30_000;
const READY_INTERVAL_MS = 500;
const RECONCILE_WAIT_MS = 15_000;
const DIRECTORY_FILES = ['.directory.json', '.v4-directory.json'];
const reclaimLock = createMutex();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const ignoreMissing = (error) => {
  if (error?.code === 'ENOENT') return null;
  throw error;
};

/**
 * Fold an Eidoverse display name the same way `server/directory.ts` does:
 * NFKD strip combining marks on Latin letters, NFKC, lowercase, drop format,
 * separator, punctuation, symbol, and underscore characters.
 */
export function foldEidoverseName(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/(?<=\p{Script=Latin}\p{M}*)\p{M}/gu, '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\p{Z}\p{P}\p{S}_]/gu, '');
}

/**
 * Invoke `tools/world.ts managed-identity <verb> <world>` from a verified
 * checkout using the same isolated environment as `eidoverseManagedRecovery`.
 * Returns `null` when the checkout lacks the verb or emits no valid receipt.
 */
export async function runManagedIdentityCli(target, worldsRoot, verb, world, payload) {
  const scratch = dirname(target.checkout);
  const env = {
    WORLDS_DIR: worldsRoot,
    HOME: scratch,
    TMPDIR: scratch,
    PATH: dirname(target.git),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: join(scratch, 'no-config'),
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    AGENT_TOKENS_PATH: join(scratch, 'no-legacy-agent-tokens.json'),
    BUN_INSTALL_CACHE_DIR: join(scratch, 'bun-cache'),
  };
  const result = await bufferedSpawn(target.bun, [
    '--no-env-file', '--no-install', join(target.checkout, 'tools', 'world.ts'),
    'managed-identity', verb, world,
  ], {
    cwd: scratch,
    env: withSpawnCwdEnv(env, scratch),
    shell: false,
    processGroup: true,
    timeoutMs: TIMEOUT_MS,
    ...(payload ? { stdin: JSON.stringify(payload) } : {}),
  });
  if (result.timedOut || result.aborted) return null;
  const rows = result.stdout.split(/\r?\n/).filter((row) => row.startsWith(TAG));
  if (rows.length !== 1) return null;
  try {
    const receipt = JSON.parse(rows[0].slice(TAG.length));
    if (receipt?.v !== 1 || (result.code !== 0 && result.code !== 1)) return null;
    return { ...receipt, ok: result.success === true, code: result.code };
  } catch {
    return null;
  }
}

async function resolveManagedWorldsRoot(app) {
  if (!app?.repoPath) return null;
  const dirs = await configuredEidoverseDirectories(app, process.env.WORLDS_DIR, 'WORLDS_DIR', 'worlds').catch(() => []);
  if (dirs.length !== 1) return null;
  const root = dirs[0];
  const stat = await lstat(root).catch(ignoreMissing);
  if (!stat?.isDirectory()) return null;
  return realpath(root).catch(() => null);
}

async function readDirectoryEntries(worldsRoot) {
  for (const filename of DIRECTORY_FILES) {
    const raw = await readFile(join(worldsRoot, filename), 'utf8').catch(ignoreMissing);
    if (raw === null) continue;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.ids === 'object' && parsed.ids !== null) return parsed.ids;
    } catch {
      return null;
    }
  }
  return null;
}

function opsOfEntry(entry) {
  if (!entry || entry.kind !== 'change' || !entry.body || typeof entry.body !== 'object') return [];
  if (entry.op === 'batch') return Array.isArray(entry.body.ops) ? entry.body.ops : [];
  return [{ op: entry.op, ...entry.body }];
}

async function inspectV4WorldLog(worldDir) {
  const raw = await readFile(join(worldDir, 'world.jsonl'), 'utf8').catch(ignoreMissing);
  if (raw === null) return null;
  const lines = raw.split('\n').filter(Boolean);
  if (!lines.length) return null;
  let genesis;
  try { genesis = JSON.parse(lines[0]); } catch { return null; }
  if (genesis?.kind !== 'genesis' || genesis.body?.dialect !== 'eidoverse-log' || genesis.body?.v !== 4) return null;

  const roles = new Map();
  const actorsWithRecords = new Set();
  const mark = (id) => { if (typeof id === 'string' && MINTED_ID.test(id)) actorsWithRecords.add(id); };

  for (let i = 1; i < lines.length; i += 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    mark(entry?.actor);
    for (const op of opsOfEntry(entry)) {
      if (op?.id !== '@world' || typeof op.comp !== 'string' || !op.comp.startsWith('roles:')) continue;
      const roleActor = op.comp.slice(6);
      if (op.op === 'set') {
        if (typeof op.value?.role === 'string') roles.set(roleActor, op.value.role);
        else roles.delete(roleActor);
      } else if (op.op === 'delete') {
        roles.delete(roleActor);
      }
    }
  }

  for (const roleActor of roles.keys()) mark(roleActor);

  const modRaw = await readFile(join(worldDir, 'world.mod.jsonl'), 'utf8').catch(ignoreMissing);
  if (modRaw) {
    for (const line of modRaw.split('\n').filter(Boolean)) {
      let mod;
      try { mod = JSON.parse(line); } catch { continue; }
      mark(mod?.actor);
      if (mod?.verb === 'ban' || mod?.verb === 'mute') mark(mod.who);
    }
  }

  const owners = new Set([...roles.entries()].filter(([, role]) => role === 'owner').map(([id]) => id));
  return { owners, actorsWithRecords };
}

async function actorHasRecordInAnyWorld(worldsRoot, actorId) {
  const entries = await readdir(worldsRoot, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const inspected = await inspectV4WorldLog(join(worldsRoot, entry.name)).catch(() => null);
    if (inspected?.actorsWithRecords.has(actorId)) return true;
  }
  return false;
}

/**
 * Read-only dry-facts check matching `operator-repair.ts bind` / `managed-identity`
 * eligibility: returns `{ status: 'unbound', importedName, willRelease, reclaimAvailable: false }`
 * when the world has a unique unbound imported `@world` owner matching `humanName`
 * and `local:<humanName>` wears no identity (or only a recordless fresh identity).
 */
export async function inspectUnboundImportedOwnerOnDisk({ worldsRoot, world, humanName }) {
  const folded = foldEidoverseName(humanName);
  if (!folded || !worldsRoot || !world) return null;
  const [ids, worldLog] = await Promise.all([
    readDirectoryEntries(worldsRoot),
    inspectV4WorldLog(join(worldsRoot, world)),
  ]);
  if (!ids || !worldLog || worldLog.owners.size === 0) return null;

  const account = `local:${humanName}`;
  const matchingImportedOwners = [];
  let wornId = null;

  for (const [id, entry] of Object.entries(ids)) {
    if (!entry || typeof entry !== 'object') continue;
    const subs = Array.isArray(entry.subs) ? entry.subs : [];
    if (subs.includes(account)) wornId = id;
    if (entry.kind === 'imported' && subs.length === 0 && worldLog.owners.has(id)
      && foldEidoverseName(entry.name) === folded) {
      matchingImportedOwners.push({ id, name: entry.name });
    }
  }

  if (matchingImportedOwners.length !== 1) return null;
  const candidate = matchingImportedOwners[0];
  if (wornId) {
    if (wornId === candidate.id) return null;
    if (await actorHasRecordInAnyWorld(worldsRoot, wornId)) return null;
  }
  return {
    status: 'unbound',
    importedName: candidate.name,
    willRelease: Boolean(wornId),
    reclaimAvailable: false,
  };
}

function defaultWithTarget(repoPath, run) {
  if (!MANAGED_IDENTITY_COMMIT) return Promise.resolve({ status: 'unavailable', reason: 'unsupported-contract' });
  return withEidoverseUpgradeTarget(repoPath, run, { expectedCommit: MANAGED_IDENTITY_COMMIT });
}

function reviewCandidateFromReceipt(receipt, fallbackName) {
  if (!receipt?.ok || receipt.status !== 'reviewed') return null;
  const importedName = typeof receipt.imported?.name === 'string' && receipt.imported.name
    ? receipt.imported.name
    : (typeof receipt.importedName === 'string' && receipt.importedName ? receipt.importedName : fallbackName);
  return {
    status: 'unbound',
    importedName,
    willRelease: Boolean(receipt.released),
    reclaimAvailable: true,
  };
}

/**
 * Check the managed runtime for an unbound imported owner matching `humanName`
 * before PortOS's first typed-name join as that human. Prefers the runtime's
 * `managed-identity review` verb when available, falling back to read-only
 * dry-facts inspection otherwise.
 */
export async function inspectImportedOwnerCandidate({ world, humanName }, deps = {}) {
  if (!world || !humanName) return null;
  const {
    findApp = async () => findManagedApp(await getAllApps()),
    resolveWorldsRoot = resolveManagedWorldsRoot,
    withTarget = defaultWithTarget,
    runCli = runManagedIdentityCli,
    inspectDisk = inspectUnboundImportedOwnerOnDisk,
  } = deps;
  const app = await findApp().catch(() => null);
  if (!app) return null;
  const worldsRoot = await resolveWorldsRoot(app).catch(() => null);
  if (!worldsRoot) return null;

  const account = `local:${humanName}`;
  const reviewAttempt = await withTarget(app.repoPath, async (target) => {
    const receipt = await runCli(target, worldsRoot, 'review', world, { account });
    if (!receipt) return { status: 'verb-unavailable' };
    return { status: 'checked', receipt };
  }).catch(() => ({ status: 'unavailable' }));

  if (reviewAttempt?.status === 'checked') {
    return reviewCandidateFromReceipt(reviewAttempt.receipt, humanName);
  }
  return inspectDisk({ worldsRoot, world, humanName });
}

async function waitForRuntimeReady({ timeoutMs = READY_TIMEOUT_MS, intervalMs = READY_INTERVAL_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ready = await fetch(`http://127.0.0.1:${EIDOVERSE_PORT}/version`, {
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    }).then((response) => response.ok, () => false);
    if (ready) return;
    if (Date.now() + intervalMs > deadline) {
      throw new Error('The managed Eidoverse runtime did not come back after reclaiming ownership.');
    }
    await delay(intervalMs);
  }
}

/**
 * Reclaim an unbound imported owner for the configured human name:
 * review via `managed-identity review`, stop the PM2 writer under the recovery
 * fence, apply via `managed-identity apply`, restart the runtime, reconcile
 * the managed resident so `grantAsHuman` grants Owner, and emit world status.
 */
export const reclaimEidoverseWorldOwner = (deps = {}) => reclaimLock(async () => {
  const {
    readConfig = readEidoverseWorldConfig,
    findApp = async () => findManagedApp(await getAllApps()),
    resolveWorldsRoot = resolveManagedWorldsRoot,
    withTarget = defaultWithTarget,
    runCli = runManagedIdentityCli,
    holdFence = holdEidoverseRecovery,
    stopWriter = async (app) => (await import('./eidoverseWorldFounding.js')).stopEidoverseWriter(app),
    restartRuntime = async (app) => (await import('./eidoverseLaunch.js')).restartEidoverseProcess(app),
    waitReady = waitForRuntimeReady,
    reconcile = async (options) => (await import('./eidoverseResidentOwnerGrant.js')).reconcileManagedResident(options),
    emitUpdated = () => eidoverseWorldEvents.emit('updated'),
    waitMs = RECONCILE_WAIT_MS,
  } = deps;

  const config = await readConfig();
  const world = config?.world;
  const humanName = config?.human?.name;
  if (!world || !humanName) {
    return { status: 'refused', reason: 'Configure an Eidoverse world and human name before reclaiming ownership.' };
  }
  const app = await findApp();
  if (!app) {
    return { status: 'unavailable', reason: 'Eidoverse Worlds is not installed as a managed app.' };
  }
  const worldsRoot = await resolveWorldsRoot(app);
  if (!worldsRoot) {
    return { status: 'unavailable', reason: 'The managed Eidoverse worlds directory could not be resolved.' };
  }

  const account = `local:${humanName}`;
  const outcome = await withTarget(app.repoPath, async (target) => {
    const review = await runCli(target, worldsRoot, 'review', world, { account });
    if (!review) {
      return { status: 'unavailable', reason: 'Update Eidoverse Worlds to reclaim imported ownership automatically.' };
    }
    if (!review.ok || review.status !== 'reviewed') {
      return { status: 'refused', reason: review.reason || 'The Eidoverse runtime refused ownership reclaim.' };
    }
    if (review.world !== world || !SHA256.test(review.approval ?? '')) {
      return { status: 'refused', reason: 'The Eidoverse runtime returned an invalid reclaim approval.' };
    }

    const release = await holdFence(worldsRoot);
    let stopped = false;
    let applied = null;
    try {
      stopped = await stopWriter(app).catch(() => false);
      if (!stopped) {
        return { status: 'unavailable', reason: 'Could not confirm the managed Eidoverse runtime stopped. Nothing was changed.' };
      }
      const applyPayload = {
        account,
        ...(review.imported?.id ? { imported: review.imported.id } : {}),
        approved: review.approval,
      };
      applied = await runCli(target, worldsRoot, 'apply', world, applyPayload);
    } finally {
      await release();
      if (stopped) {
        const restarted = await restartRuntime(app).catch(() => ({ success: false }));
        if (restarted?.success !== false) await waitReady();
      }
    }

    if (!applied?.ok || applied.status !== 'applied') {
      return { status: 'refused', reason: applied?.reason || 'The Eidoverse runtime did not apply ownership reclaim.' };
    }
    return {
      status: 'applied',
      importedName: review.imported?.name ?? review.importedName ?? humanName,
      willRelease: Boolean(review.released),
    };
  });

  if (outcome?.status === 'unavailable') {
    return {
      status: 'unavailable',
      reason: outcome.reason === 'unsupported-contract'
        ? 'Update Eidoverse Worlds to reclaim imported ownership automatically.'
        : (outcome.reason || 'Update Eidoverse Worlds to reclaim imported ownership automatically.'),
    };
  }
  if (outcome?.status !== 'applied') {
    return { status: 'refused', reason: outcome?.reason || 'The Eidoverse runtime refused ownership reclaim.' };
  }

  const reconciled = await reconcile({ waitMs });
  emitUpdated();
  console.log(`👑 Reclaimed imported Eidoverse owner "${outcome.importedName}" for world "${world}"`);
  return {
    status: 'reclaimed',
    world,
    importedName: outcome.importedName,
    willRelease: outcome.willRelease,
    grant: reconciled?.grant ?? null,
  };
});
