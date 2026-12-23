/**
 * Install and uninstall the character-rigging runtime from PortOS itself, so nobody copies
 * a command into a terminal. Turning the feature on installs it; turning it off removes it.
 *
 * Install runs the reviewed `scripts/ml/setup-rigging.py` (hash-pinned conda artifacts and
 * wheels) with conda's own base interpreter. When conda is missing on macOS, PortOS first
 * installs Homebrew's Miniforge cask. Uninstall removes only the private prefix that script
 * creates; a conda env PortOS did not create is never deleted.
 */
import { existsSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCondaExecutable } from '../../lib/condaEnv.js';
import { findCommandOnPath, softwareInstallerEnv } from '../../lib/processEnv.js';
import { createSoftwareJobRunner } from '../../lib/softwareJobLog.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { recordSoftwareMaintenance } from '../softwareHistory.js';
import { acquireSoftwareJob } from '../softwareJobLock.js';
import { emitToOperatorsOn } from '../socketIo.js';
import { hasRiggingInFlight } from './inFlight.js';
import { getRiggingReadiness } from './readiness.js';
import { RIGGING_SETUP_SCRIPT, isRiggingPlatformSupported, riggingOwnedPrefix } from './runtime.js';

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

/** Remove the PortOS-owned prefix. Returns whether one was there. */
async function removeOwnedPrefix(home) {
  const prefix = riggingOwnedPrefix(home);
  if (!existsSync(prefix)) return false;
  await rm(prefix, { recursive: true, force: true });
  return true;
}

export async function installRiggingRuntime({ onProgress = () => {}, lease, home, env = process.env } = {}) {
  const before = await getRiggingReadiness({ refresh: true });
  if (before.ready) return { success: true, note: 'is already installed' };
  const baseEnv = softwareInstallerEnv(env);
  const plan = riggingInstallPlan({ env: baseEnv });
  if (!plan.canInstall) return { success: false, error: plan.blockedReason };

  // A half-provisioned PortOS prefix (an interrupted install) blocks the script; start clean.
  if (await removeOwnedPrefix(home)) onProgress({ event: 'progress', message: 'Removed an incomplete rigging runtime' });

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
}

export async function uninstallRiggingRuntime({ onProgress = () => {}, home } = {}) {
  if (hasRiggingInFlight()) return { success: false, error: 'A rigging run is in progress. Remove the runtime when it finishes.' };
  const removed = await removeOwnedPrefix(home);
  if (removed) onProgress({ event: 'progress', message: 'Removed the rigging runtime' });
  const after = await getRiggingReadiness({ refresh: true });
  // A runtime still resolving now is a conda env PortOS did not create: leave it alone.
  const note = after.ready ? `was kept: ${after.interpreter} was not installed by PortOS` : (removed ? 'removed' : 'was not installed');
  return { success: true, note };
}

function start({ io, kind, current, work, failureMessage }) {
  const changed = () => emitToOperatorsOn(io, 'software:changed', { reason: 'rigging' });
  const job = riggingRuntimeJobs.start({
    kind,
    current,
    work,
    completeMessage: ({ note, version }) => `Rigging runtime ${note || `installed${version ? ` (bpy ${version})` : ''}`}`,
    failureMessage,
    record: (result) => ({ area: 'software', component: 'rigging-runtime', after: result?.version || null }),
    emit: (frame) => emitToOperatorsOn(io, RIGGING_RUNTIME_EVENT, frame),
    onSettled: changed,
  });
  changed();
  return job;
}

/** Accept an install job; progress streams on `software:rigging`. */
export const startRiggingInstall = ({ io }) => start({
  io, kind: 'rigging-install', current: 'Rigging runtime',
  work: (onProgress, lease) => installRiggingRuntime({ onProgress, lease }),
  failureMessage: 'Rigging runtime install failed',
});

/** Accept an uninstall job; progress streams on `software:rigging`. */
export const startRiggingUninstall = ({ io }) => start({
  io, kind: 'rigging-uninstall', current: 'Rigging runtime',
  work: (onProgress) => uninstallRiggingRuntime({ onProgress }),
  failureMessage: 'Rigging runtime removal failed',
});

/**
 * Feature toggle hook: on installs a missing runtime, off removes the PortOS-owned one.
 * Never throws (the toggle itself already saved); a busy or blocked job is logged and
 * the card shows the state.
 */
export async function reconcileRiggingRuntime({ io, enabled }) {
  try {
    if (enabled) {
      const readiness = await getRiggingReadiness({ refresh: true });
      if (!readiness.installable || !riggingInstallPlan().canInstall) return null;
      return startRiggingInstall({ io });
    }
    if (!existsSync(riggingOwnedPrefix())) return null;
    return startRiggingUninstall({ io });
  } catch (error) {
    console.log(`⏭️ Rigging runtime ${enabled ? 'install' : 'removal'} not started: ${error.message}`);
    return null;
  }
}
