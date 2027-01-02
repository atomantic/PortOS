/**
 * Installs Docker when a contained run needs it and none is here, and removes it again.
 *
 * macOS gets Homebrew's `colima` and `docker`: no licence terms to accept, no window and no administrator password.
 * Linux gets the distribution's package where root or passwordless sudo lets it finish alone. Windows is left out
 * because contained runs do not support it yet.
 *
 * Removal follows the install record (`lib/dockerInstallRecord.js`), so a Docker someone else installed is never
 * touched, and it keeps the engine while anything besides PortOS's contained runs uses it.
 */

import { rm } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
import { bufferedSpawn } from '../lib/bufferedSpawn.js';
import {
  PORTOS_COLIMA_PROFILE, dockerInstallRecordFile, findHomebrewCommand, portosColimaStartArgs, readDockerInstallRecord, withToolPath,
} from '../lib/dockerInstallRecord.js';
import { createFeatureRuntimeDriver } from '../lib/featureRuntimeDriver.js';
import { atomicWrite } from '../lib/fileUtils.js';
import { findCommandOnPath, softwareInstallerEnv } from '../lib/processEnv.js';
import { createSoftwareJobRunner } from '../lib/softwareJobLog.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { resolveDockerEngine } from './dockerEngine.js';
import { emitToOperators } from './socketIo.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { acquireSoftwareJob } from './softwareJobLock.js';

const DOCKER_SOFTWARE_EVENT = 'software:docker';
const PROBE_TIMEOUT_MS = 15_000;
const STEP_TIMEOUT_MS = 30 * 60_000;
// What contained runs leave in the engine: pinned Node images and volumes with this prefix.
const CONTAINED_VOLUME_PREFIX = 'portos-contained-';
const CONTAINED_IMAGE = 'node';

const LINUX_MANAGERS = [
  { manager: 'apt-get', name: 'docker.io', prepare: ['update'], install: ['install', '-y'], remove: ['remove', '-y'] },
  { manager: 'dnf', name: 'moby-engine', install: ['install', '-y'], remove: ['remove', '-y'] },
  { manager: 'pacman', name: 'docker', install: ['-S', '--noconfirm'], remove: ['-R', '--noconfirm'] },
];

export const dockerInstallJobs = createSoftwareJobRunner({
  reserve: () => acquireSoftwareJob('docker', { label: 'A Docker install', usesHomebrew: process.platform === 'darwin' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

const stream = (cmd, args, onProgress, env) => runStreamingCommand(cmd, args, (message) => onProgress({ event: 'progress', message }), {
  timeoutMs: STEP_TIMEOUT_MS, env: { ...env, HOMEBREW_NO_INSTALL_CLEANUP: '1' }, inheritEnv: false, processGroup: true, waitForCloseOnTimeout: true,
});

/** `[]` as root, `['sudo', '-n']` with passwordless sudo, or null. */
async function rootPrefix(env) {
  if (process.getuid?.() === 0) return [];
  const sudo = findCommandOnPath('sudo', { env })
    && (await bufferedSpawn('sudo', ['-n', 'true'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env })).success === true;
  return sudo ? ['sudo', '-n'] : null;
}

/** How PortOS would install Docker here, or `{ blockedReason }`. */
async function installPlan({ platform = process.platform, env = softwareInstallerEnv() } = {}) {
  if (env.DOCKER_HOST) return { blockedReason: 'DOCKER_HOST points PortOS at another Docker engine, so PortOS did not install one.' };
  if (platform === 'darwin') {
    const brew = findHomebrewCommand('brew', { env });
    return brew ? { manager: 'brew', brew }
      : { blockedReason: 'PortOS installs Docker with Homebrew, which is not installed. Install Homebrew from https://brew.sh first.' };
  }
  if (platform !== 'linux') return { blockedReason: 'PortOS cannot install Docker on this platform.' };
  const linux = LINUX_MANAGERS.find(({ manager }) => findCommandOnPath(manager, { env }));
  if (!linux) return { blockedReason: 'No supported package manager (apt-get, dnf or pacman) was found to install Docker.' };
  const root = await rootPrefix(env);
  return root ? { ...linux, root } : { blockedReason: 'PortOS cannot install Docker because installing packages here needs a sudo password.' };
}

/** `{ canInstall, blockedReason }` for Settings > Software. */
export async function getDockerInstallStatus() {
  const { blockedReason = null } = await installPlan();
  return { canInstall: !blockedReason, blockedReason };
}

const installPackages = (plan, missing, onProgress, env) => (plan.manager === 'brew'
  ? [[plan.brew, ['install', ...missing]]]
  : [
    ...(plan.prepare ? [[plan.manager, plan.prepare]] : []),
    [plan.manager, [...plan.install, ...missing]],
    ['systemctl', ['enable', '--now', 'docker']],
    ...(plan.root.length ? [['usermod', ['-aG', 'docker', userInfo().username]]] : []),
  ].map(([cmd, args]) => { const [bin, ...rest] = [...plan.root, cmd, ...args]; return [bin, rest]; })
).reduce(async (previous, [cmd, args]) => {
  const last = await previous;
  return last.success ? stream(cmd, args, onProgress, env) : last;
}, { success: true });

/** The packages PortOS would add: each one that is not here yet. Colima brings `lima`, which Homebrew leaves behind. */
const missingPackages = (plan, env) => (plan.manager === 'brew'
  ? [['colima', 'colima'], ['docker', 'docker'], ['lima', 'limactl']].filter(([, command]) => !findHomebrewCommand(command, { env })).map(([name]) => name)
  : [plan.name]);

/** Install the missing packages, record them, then start the engine. */
export async function installDocker({ onProgress = () => {}, home = homedir(), env = softwareInstallerEnv(), resolveEngine = resolveDockerEngine } = {}) {
  const plan = await installPlan({ env });
  if (plan.blockedReason) return { success: false, error: plan.blockedReason };
  onProgress({ event: 'progress', message: 'Installing Docker…' });
  const missing = missingPackages(plan, env);
  const installed = missing.length ? await installPackages(plan, missing, onProgress, env) : { success: true };
  const left = plan.manager === 'brew' ? missingPackages(plan, env) : installed.success ? [] : missing;
  const earlier = readDockerInstallRecord(home)?.packages ?? [];
  // Recorded even after a failure, so a later removal finds what this run added.
  const added = [...new Set([...earlier, ...missing.filter((name) => !left.includes(name))])];
  if (added.length || plan.manager === 'brew') await atomicWrite(dockerInstallRecordFile(home), { manager: plan.manager, packages: added });
  if (!installed.success) return { success: false, error: `Docker could not be installed: ${installed.error}` };

  if (plan.manager === 'brew') {
    const colima = findHomebrewCommand('colima', { env });
    if (!colima) return { success: false, error: 'Homebrew finished, but Colima is still missing.' };
    onProgress({ event: 'progress', message: 'Starting Docker for the first time. This downloads its virtual machine.' });
    const started = await stream(colima, portosColimaStartArgs({ home }), onProgress, withToolPath(colima, env));
    if (!started.success) return { success: false, error: `Docker was installed but did not start: ${started.error}` };
  }
  const engine = await resolveEngine();
  if (engine.ready) return { success: true, version: engine.engine?.serverVersion ?? null };
  return plan.root?.length
    ? { success: false, error: 'Docker is installed. Restart this computer so PortOS may use it.' }
    : { success: false, error: `Docker was installed but is not ready: ${engine.message}` };
}

/** Names of the Colima virtual machines here, or null when Colima does not answer. */
async function colimaProfiles(colima, env) {
  const listed = await bufferedSpawn(colima, ['list', '--json'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env: withToolPath(colima, env) });
  return listed.success ? listed.stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line).name) : null;
}

/** Why the engine PortOS installed has to stay, or null when only contained runs used it. */
async function otherDockerUse({ record, env, home }) {
  let docker = { bin: 'docker', args: [], env };
  if (record.manager === 'brew') {
    const colima = findHomebrewCommand('colima', { env });
    if (!colima) return null;
    const colimaEnv = withToolPath(colima, env);
    const names = await colimaProfiles(colima, env);
    if (!names) return 'PortOS could not list its virtual machines';
    if (names.some((name) => name !== PORTOS_COLIMA_PROFILE)) return 'another Colima virtual machine uses it';
    if (!names.length) return null;
    const started = await bufferedSpawn(colima, portosColimaStartArgs({ home }), { timeoutMs: STEP_TIMEOUT_MS, shell: false, env: colimaEnv });
    if (!started.success) return 'PortOS could not start it to check what else uses it';
    docker = { bin: findHomebrewCommand('docker', { env }) ?? 'docker', args: ['--context', `colima-${PORTOS_COLIMA_PROFILE}`], env: colimaEnv };
  }
  const list = async (args) => {
    const result = await bufferedSpawn(docker.bin, [...docker.args, ...args], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env: docker.env });
    return result.success ? result.stdout.split('\n').map((line) => line.trim()).filter(Boolean) : null;
  };
  const [containers, volumes, images] = await Promise.all([
    list(['ps', '--all', '--quiet']), list(['volume', 'ls', '--quiet']), list(['image', 'ls', '--format', '{{.Repository}}']),
  ]);
  if (!containers || !volumes || !images) return 'PortOS could not check what else uses it';
  const other = containers.length || volumes.some((name) => !name.startsWith(CONTAINED_VOLUME_PREFIX)) || images.some((name) => name !== CONTAINED_IMAGE);
  return other ? 'it holds containers, volumes or images that did not come from contained runs' : null;
}

/** Remove the Docker PortOS installed, unless something else uses it. */
export async function uninstallDocker({ onProgress = () => {}, home = homedir(), env = softwareInstallerEnv() } = {}) {
  const record = readDockerInstallRecord(home);
  if (!record) return { success: true, note: 'was not installed by PortOS' };
  const kept = await otherDockerUse({ record, env, home });
  if (kept) return { success: true, note: `was kept: ${kept}` };
  onProgress({ event: 'progress', message: 'Removing Docker…' });
  const steps = [];
  if (record.manager === 'brew') {
    const colima = findHomebrewCommand('colima', { env });
    const brew = findHomebrewCommand('brew', { env });
    // A first start that failed leaves no virtual machine to delete.
    if (colima && (await colimaProfiles(colima, env))?.length) steps.push([colima, ['delete', PORTOS_COLIMA_PROFILE, '--force', '--data'], withToolPath(colima, env)]);
    if (record.packages.length) steps.push([brew ?? 'brew', ['uninstall', '--formula', ...record.packages], env]);
  } else if (record.packages.length) {
    const root = await rootPrefix(env);
    if (!root) return { success: false, error: 'PortOS cannot remove Docker because removing packages here needs a sudo password.' };
    const { remove } = LINUX_MANAGERS.find(({ manager }) => manager === record.manager);
    const [bin, ...args] = [...root, record.manager, ...remove, ...record.packages];
    steps.push([bin, args, env]);
  }
  for (const [bin, args, stepEnv] of steps) {
    const result = await stream(bin, args, onProgress, stepEnv);
    if (!result.success) return { success: false, error: `Docker could not be removed: ${result.error}` };
  }
  await rm(dockerInstallRecordFile(home), { force: true });
  return { success: true, note: 'was removed' };
}

// The outcome of the running job, for callers that wait for it.
let outcome = null;

function launch({ goal, onSettled }) {
  const settled = Promise.withResolvers();
  const changed = () => emitToOperators('software:changed', { reason: 'docker' });
  const job = dockerInstallJobs.start({
    kind: goal ? 'docker-install' : 'docker-uninstall',
    current: 'Docker',
    work: (onProgress) => (goal ? installDocker({ onProgress }) : uninstallDocker({ onProgress })),
    completeMessage: ({ note, version }) => `Docker ${note || `installed${version ? ` (${version})` : ''}`}`,
    failureMessage: `Docker ${goal ? 'install' : 'removal'} failed`,
    record: (result) => ({ area: 'software', component: 'docker', after: result?.version || null }),
    emit: (frame) => emitToOperators(DOCKER_SOFTWARE_EVENT, frame),
    onSettled: async (frame, result) => {
      outcome = null;
      settled.resolve(result ?? { success: false, error: frame.message });
      changed();
      await onSettled();
    },
  });
  outcome = { goal, promise: settled.promise };
  changed();
  return job;
}

const needed = async (goal) => (goal
  ? (await resolveDockerEngine()).state === 'docker-missing' && (await getDockerInstallStatus()).canInstall
  : readDockerInstallRecord() !== null);

const driver = createFeatureRuntimeDriver({ label: 'Docker', jobs: dockerInstallJobs, needed, launch });

/** Feature toggle hook: on installs a missing Docker, off removes the one PortOS installed. Never throws. */
export const reconcileDockerInstall = ({ enabled }) => driver.reconcile({ enabled });

/** The Install button in Settings > Software. */
export const startDockerInstall = () => driver.install({});

/** Install Docker, or join the install that is running, and wait for the result. */
export async function ensureDockerInstalled() {
  const { blockedReason } = await getDockerInstallStatus();
  if (blockedReason) return { success: false, error: blockedReason };
  if (!outcome) {
    try {
      startDockerInstall();
    } catch (err) {
      return { success: false, error: `Docker is not installed, and PortOS could not start installing it: ${err.message}` };
    }
  }
  return outcome.goal ? outcome.promise : { success: false, error: 'PortOS is removing Docker. Try again when it is done.' };
}

/** What to say while an install or removal runs, or null. */
export const dockerInstallActivity = () => (outcome ? (outcome.goal ? 'PortOS is installing Docker. This takes a few minutes.' : 'PortOS is removing Docker.') : null);
