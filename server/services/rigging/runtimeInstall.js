/**
 * Install and uninstall the character-rigging runtime from PortOS itself, so nobody copies
 * a command into a terminal. Turning the feature on installs it; turning it off removes it.
 *
 * Install runs the reviewed `scripts/ml/setup-rigging.py` (hash-pinned conda artifacts and
 * wheels) with conda's own base interpreter. When conda is missing on macOS, PortOS first
 * installs Homebrew's Miniforge cask.
 *
 * Safety:
 *  - The latest toggle wins. Each toggle records the desired state; a job that settles while
 *    the state it was working toward is no longer wanted starts the opposite job.
 *  - Ownership is proven, never inferred from the path. Only a prefix with the marker that
 *    `setup-rigging.py` writes (or a legacy env that verifies as the reviewed install, or an
 *    empty directory) is removed, and never through a symlinked parent.
 *  - Install and removal reserve the runtime against rig/retarget admission and wait for
 *    runs already holding it to finish (`inFlight.js#reserveRiggingMaintenance`).
 */
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { rm, rmdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCondaExecutable } from '../../lib/condaEnv.js';
import { findCommandOnPath, softwareInstallerEnv } from '../../lib/processEnv.js';
import { createSoftwareJobRunner } from '../../lib/softwareJobLog.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { recordSoftwareMaintenance } from '../softwareHistory.js';
import { acquireSoftwareJob } from '../softwareJobLock.js';
import { emitToOperatorsOn } from '../socketIo.js';
import { reserveRiggingMaintenance } from './inFlight.js';
import { getRiggingReadiness } from './readiness.js';
import {
  RIGGING_RUNTIME, RIGGING_SETUP_SCRIPT, isRiggingPlatformSupported, riggingOwnedPrefix, riggingOwnershipMarker,
} from './runtime.js';

const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const INSTALL_TIMEOUT_MS = 60 * 60 * 1000;
export const RIGGING_RUNTIME_EVENT = 'software:rigging';

export const riggingRuntimeJobs = createSoftwareJobRunner({
  reserve: () => acquireSoftwareJob('rigging-runtime', { label: 'A rigging runtime job' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

const findBrew = (env) => findCommandOnPath('brew', { env })
  || ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => existsSync(p)) || null;

const findConda = (env) => findCommandOnPath('conda', { env }) || resolveCondaExecutable({ env });

/**
 * How PortOS would install here: `{ canInstall, blockedReason }`. Cheap (file lookups only),
 * so the readiness read can carry it. Injectable for tests.
 */
export function riggingInstallPlan({
  platform = process.platform, arch, env = process.env, conda = findConda(env), brew = findBrew(env),
} = {}) {
  if (!isRiggingPlatformSupported({ platform, arch })) {
    return { canInstall: false, blockedReason: 'Rigging needs macOS on Apple Silicon, or Linux.', needsConda: false };
  }
  if (conda) return { canInstall: true, blockedReason: null, needsConda: false };
  if (platform === 'darwin' && brew) return { canInstall: true, blockedReason: null, needsConda: true };
  return {
    canInstall: false,
    needsConda: true,
    blockedReason: platform === 'darwin'
      ? 'PortOS installs Conda with Homebrew, which is not installed. Install Homebrew from https://brew.sh, then turn rigging on again.'
      : 'PortOS needs Conda to install rigging, and it is not installed. Install Miniforge, then turn rigging on again.',
  };
}

// conda's base interpreter runs the setup script: macOS `python3` may be the Xcode stub.
const condaBasePython = (conda) => join(dirname(dirname(realpathSync(conda))), 'bin', 'python');

const withPathDir = (env, dir) => ({ ...env, PATH: [dir, env.PATH].filter(Boolean).join(delimiter) });

async function run(cmd, args, onProgress, env) {
  return runStreamingCommand(cmd, args, (message) => onProgress({ event: 'progress', message }), {
    cwd: REPO_ROOT, timeoutMs: INSTALL_TIMEOUT_MS, env, inheritEnv: false, processGroup: true, waitForCloseOnTimeout: true,
  });
}

const isSymlink = (p) => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

const directoryIdentity = (p) => {
  const stat = lstatSync(p, { bigint: true });
  return { dev: String(stat.dev), ino: String(stat.ino) };
};

/** Whether the marker names this exact directory (by device and inode), not merely this path. */
function markerMatches(home) {
  const marker = riggingOwnershipMarker(home);
  if (!existsSync(marker) || isSymlink(marker) || !lstatSync(marker).isFile()) return false;
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(marker, 'utf8'));
  } catch {
    return false;
  }
  const actual = directoryIdentity(riggingOwnedPrefix(home));
  return recorded?.dev === actual.dev && recorded?.ino === actual.ino;
}

/** Record that PortOS owns the prefix now at the reserved path. */
const writeOwnershipMarker = (home) => writeFileSync(
  riggingOwnershipMarker(home), `${JSON.stringify(directoryIdentity(riggingOwnedPrefix(home)))}\n`,
);

/**
 * Who owns the reserved prefix: 'absent', 'portos' (a marker bound to this directory, or a
 * legacy env verified as the reviewed install), 'empty' (an unmarked empty directory, safe to
 * rmdir), or 'foreign'. A symlinked `~/.portos`, `envs`, prefix or marker is always foreign,
 * even when the prefix is missing: removal or install could follow it elsewhere.
 */
export function riggingPrefixOwnership({ home = homedir(), readiness = null } = {}) {
  const prefix = riggingOwnedPrefix(home);
  const chain = [join(home, '.portos'), join(home, '.portos', 'envs'), prefix, riggingOwnershipMarker(home)];
  if (chain.some(isSymlink)) return 'foreign';
  if (!existsSync(prefix)) return 'absent';
  if (!lstatSync(prefix).isDirectory()) return 'foreign';
  if (markerMatches(home)) return 'portos';
  // Installed before the marker existed: adopt only the exact reviewed env, importing the pin.
  const python = join(prefix, 'bin', 'python');
  if (readiness?.ready && readiness.interpreter === python
    && readiness.moduleVersion === RIGGING_RUNTIME.moduleVersion) return 'portos';
  return readdirSync(prefix).length === 0 ? 'empty' : 'foreign';
}

/** Mark a verified legacy install (no marker yet) so later removals can prove ownership cheaply. */
function adoptVerifiedInstall(home, readiness) {
  if (!readiness?.ready || markerMatches(home)) return;
  if (riggingPrefixOwnership({ home, readiness }) === 'portos') writeOwnershipMarker(home);
}

const foreignPrefixError = (home) => `${riggingOwnedPrefix(home)} exists, but PortOS did not create it, so PortOS leaves it alone. Move it aside to let PortOS manage the rigging runtime.`;

/** Remove the prefix PortOS owns. Returns `{ removed }` or `{ error }` for anything it does not own. */
async function removeOwnedPrefix(home, readiness) {
  const ownership = riggingPrefixOwnership({ home, readiness });
  if (ownership === 'absent') {
    await rm(riggingOwnershipMarker(home), { force: true });
    return { removed: false };
  }
  if (ownership === 'foreign') return { error: foreignPrefixError(home) };
  if (ownership === 'empty') await rmdir(riggingOwnedPrefix(home));
  else await rm(riggingOwnedPrefix(home), { recursive: true, force: true });
  await rm(riggingOwnershipMarker(home), { force: true });
  return { removed: true };
}

/** Reserve the runtime against new rig runs, then wait for running ones to finish. */
async function withMaintenance(onProgress, work) {
  const reservation = reserveRiggingMaintenance();
  try {
    if (reservation.activeRuns) onProgress({ event: 'progress', message: `Waiting for ${reservation.activeRuns} rigging run(s) to finish…` });
    await reservation.idle;
    return await work();
  } finally {
    reservation.release();
  }
}

export async function installRiggingRuntime({ onProgress = () => {}, lease, home = homedir(), env = process.env } = {}) {
  const before = await getRiggingReadiness({ refresh: true });
  if (before.ready) {
    adoptVerifiedInstall(home, before);
    return { success: true, note: 'is already installed' };
  }
  const baseEnv = softwareInstallerEnv(env);
  const plan = riggingInstallPlan({ env: baseEnv });
  if (!plan.canInstall) return { success: false, error: plan.blockedReason };

  return withMaintenance(onProgress, async () => {
    // A half-provisioned PortOS prefix (an interrupted install) blocks the script; start clean.
    const cleared = await removeOwnedPrefix(home, before);
    if (cleared.error) return { success: false, error: cleared.error };
    if (cleared.removed) onProgress({ event: 'progress', message: 'Removed an incomplete rigging runtime' });

    if (plan.needsConda) {
      lease?.acquireHomebrew();
      onProgress({ event: 'progress', message: 'Installing Conda (Miniforge) with Homebrew…' });
      const brewRun = await run(findBrew(baseEnv), ['install', '--cask', 'miniforge'], onProgress, baseEnv);
      if (!brewRun.success) return { success: false, error: `Conda install failed: ${brewRun.error}` };
    }
    const conda = findConda(baseEnv);
    if (!conda) return { success: false, error: 'Conda is still missing after the install run.' };

    onProgress({ event: 'progress', message: 'Installing the Blender rigging runtime…' });
    const setup = await run(condaBasePython(conda), [RIGGING_SETUP_SCRIPT], onProgress, withPathDir(baseEnv, dirname(conda)));
    const after = await getRiggingReadiness({ refresh: true });
    if (after.ready) return { success: true, version: after.moduleVersion };
    return { success: false, error: setup.success ? after.detail : `Rigging runtime install failed: ${setup.error}` };
  });
}

export async function uninstallRiggingRuntime({ onProgress = () => {}, home = homedir() } = {}) {
  return withMaintenance(onProgress, async () => {
    const before = await getRiggingReadiness({ refresh: true });
    const result = await removeOwnedPrefix(home, before);
    if (result.error) return { success: false, error: result.error };
    if (result.removed) onProgress({ event: 'progress', message: 'Removed the rigging runtime' });
    const after = await getRiggingReadiness({ refresh: true });
    // A runtime still resolving now is a conda env PortOS did not create: leave it alone.
    const note = after.ready ? `was kept: ${after.interpreter} was not installed by PortOS` : (result.removed ? 'removed' : 'was not installed');
    return { success: true, note };
  });
}

// The latest explicit toggle. `null` until one arrives in this process.
let desired = null;
let runtimeHome = null;
/** Test-only seam: forget the toggle and, optionally, point the jobs at a disposable home. */
export const __resetRiggingDesiredState = (home = null) => {
  desired = null;
  runtimeHome = home;
};
const jobHome = () => runtimeHome ?? homedir();

function start({ io, goal }) {
  const install = goal === true;
  const changed = () => emitToOperatorsOn(io, 'software:changed', { reason: 'rigging' });
  const job = riggingRuntimeJobs.start({
    kind: install ? 'rigging-install' : 'rigging-uninstall',
    current: 'Rigging runtime',
    work: install
      ? (onProgress, lease) => installRiggingRuntime({ onProgress, lease, home: jobHome() })
      : (onProgress) => uninstallRiggingRuntime({ onProgress, home: jobHome() }),
    completeMessage: ({ note, version }) => `Rigging runtime ${note || `installed${version ? ` (bpy ${version})` : ''}`}`,
    failureMessage: install ? 'Rigging runtime install failed' : 'Rigging runtime removal failed',
    record: (result) => ({ area: 'software', component: 'rigging-runtime', after: result?.version || null }),
    emit: (frame) => emitToOperatorsOn(io, RIGGING_RUNTIME_EVENT, frame),
    onSettled: async () => {
      changed();
      // The toggle moved while this job ran: drive to the latest state.
      if (desired !== null && desired !== goal) await drive({ io });
    },
  });
  changed();
  return job;
}

async function drive({ io }) {
  try {
    if (desired) {
      const readiness = await getRiggingReadiness({ refresh: true });
      adoptVerifiedInstall(jobHome(), readiness);
      if (!readiness.installable || !riggingInstallPlan().canInstall) return null;
      return start({ io, goal: true });
    }
    // The removal job itself verifies ownership (with a fresh readiness probe) and names a
    // folder it refuses; here only "nothing at the path" skips it.
    const prefix = riggingOwnedPrefix(jobHome());
    if (!existsSync(prefix) && !isSymlink(prefix)) return null;
    return start({ io, goal: false });
  } catch (error) {
    // A busy job settles later and re-drives from its onSettled.
    console.log(`⏭️ Rigging runtime ${desired ? 'install' : 'removal'} not started: ${error.message}`);
    return null;
  }
}

/**
 * Feature toggle hook: on installs a missing runtime, off removes the PortOS-owned one.
 * Never throws (the toggle itself already saved); the card shows the state.
 */
export async function reconcileRiggingRuntime({ io, enabled }) {
  desired = enabled === true;
  if (riggingRuntimeJobs.status().job) return null;
  return drive({ io });
}

/** The card's Install/Retry: accepted only while the feature is on. */
export function startRiggingInstall({ io }) {
  desired = true;
  return start({ io, goal: true });
}
