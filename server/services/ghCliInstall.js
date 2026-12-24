/**
 * GitHub CLI state and one-click install for Settings › Software, so PortOS never asks anyone to run
 * `brew install gh`. Homebrew on macOS, winget on Windows, and the distribution package (apt-get, dnf or
 * pacman) on Linux where root or passwordless sudo lets it finish without a person.
 */
import { bufferedSpawn } from '../lib/bufferedSpawn.js';
import { findCommandOnPath, softwareInstallerEnv } from '../lib/processEnv.js';
import { createSoftwareJobRunner } from '../lib/softwareJobLog.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { emitToOperatorsOn } from './socketIo.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { acquireSoftwareJob } from './softwareJobLock.js';

export const GH_CLI_EVENT = 'software:gh';
const PROBE_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 20 * 60 * 1000;
const WINGET_FLAGS = ['--exact', '--disable-interactivity', '--accept-source-agreements', '--accept-package-agreements'];

// Linux packages in preference order; each manager's full command list.
const LINUX_MANAGERS = [
  { bin: 'apt-get', commands: (sudo) => [[...sudo, 'apt-get', 'update'], [...sudo, 'apt-get', 'install', '-y', 'gh']] },
  { bin: 'dnf', commands: (sudo) => [[...sudo, 'dnf', 'install', '-y', 'gh']] },
  { bin: 'pacman', commands: (sudo) => [[...sudo, 'pacman', '-S', '--noconfirm', 'github-cli']] },
];

export const ghCliJobs = createSoftwareJobRunner({
  reserve: () => acquireSoftwareJob('gh-cli', { label: 'A GitHub CLI install', usesHomebrew: process.platform === 'darwin' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

// The status read right after an install, newer than the cached inventory row it replaces.
let lastInstallProbe = null;
export const getLastGhCliInstallProbe = () => lastInstallProbe;

const has = (name, env) => Boolean(findCommandOnPath(name, { env }));

async function readVersion(env) {
  const result = await bufferedSpawn('gh', ['--version'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env });
  return result.success ? result.stdout?.match(/^gh version (\S+)/)?.[1] ?? null : null;
}

/** `{ commands }` that install gh here, or `{ blockedReason }`. */
export async function ghCliInstallPlan({ platform = process.platform, env = softwareInstallerEnv(), isRoot = process.getuid?.() === 0 } = {}) {
  if (platform === 'darwin') {
    return has('brew', env) ? { commands: [['brew', 'install', 'gh']] }
      : { blockedReason: 'PortOS installs the GitHub CLI with Homebrew, which is not installed. Install Homebrew from https://brew.sh first.' };
  }
  if (platform === 'win32') {
    return has('winget', env) ? { commands: [['winget', 'install', '--id', 'GitHub.cli', ...WINGET_FLAGS]] }
      : { blockedReason: 'PortOS installs the GitHub CLI with winget, which is not installed. Install "App Installer" from the Microsoft Store first.' };
  }
  if (platform !== 'linux') return { blockedReason: 'PortOS cannot install the GitHub CLI on this platform.' };
  const manager = LINUX_MANAGERS.find(({ bin }) => has(bin, env));
  if (!manager) return { blockedReason: 'No supported package manager (apt-get, dnf or pacman) was found to install the GitHub CLI.' };
  if (isRoot) return { commands: manager.commands([]) };
  const canSudo = has('sudo', env)
    && (await bufferedSpawn('sudo', ['-n', 'true'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env })).success === true;
  return canSudo ? { commands: manager.commands(['sudo', '-n']) }
    : { blockedReason: 'PortOS cannot install the GitHub CLI because installing packages here needs a sudo password.' };
}

/** `{ installed, version, canInstall, blockedReason }` for the Software row. */
export async function getGhCliStatus({ env = softwareInstallerEnv() } = {}) {
  if (has('gh', env)) return { installed: true, version: await readVersion(env), canInstall: false, blockedReason: null };
  const plan = await ghCliInstallPlan({ env });
  return { installed: false, version: null, canInstall: Boolean(plan.commands), blockedReason: plan.blockedReason ?? null };
}

/** Run the plan; only finding gh afterwards counts as success. */
export async function installGhCli({ onProgress = () => {}, env = softwareInstallerEnv() } = {}) {
  if (has('gh', env)) return { success: true, version: await readVersion(env), note: 'is already installed' };
  const plan = await ghCliInstallPlan({ env });
  if (!plan.commands) return { success: false, error: plan.blockedReason };
  onProgress({ event: 'progress', message: 'Installing the GitHub CLI…' });
  for (const [cmd, ...args] of plan.commands) {
    const run = await runStreamingCommand(cmd, args, (message) => onProgress({ event: 'progress', message }), {
      timeoutMs: INSTALL_TIMEOUT_MS,
      env: { ...env, HOMEBREW_NO_INSTALL_CLEANUP: '1' },
      inheritEnv: false,
      processGroup: process.platform !== 'win32',
      waitForCloseOnTimeout: true,
    });
    if (!run.success) return { success: false, error: `${cmd} could not install the GitHub CLI: ${run.error}` };
  }
  // winget's MSI adds gh to the machine PATH, which this running server only sees after a restart.
  if (!has('gh', softwareInstallerEnv())) {
    return process.platform === 'win32'
      ? { success: true, note: 'installed. Restart PortOS so it finds gh' }
      : { success: false, error: 'The GitHub CLI is still missing after the install run. The job output says why.' };
  }
  return { success: true, version: await readVersion(softwareInstallerEnv()) };
}

/** Accept an install job; progress and the outcome stream on `software:gh`. */
export function startGhCliInstall({ io }) {
  const changed = () => emitToOperatorsOn(io, 'software:changed', { reason: 'gh' });
  const job = ghCliJobs.start({
    kind: 'gh-install',
    current: 'GitHub CLI',
    work: (onProgress) => installGhCli({ onProgress }),
    completeMessage: ({ note, version }) => `GitHub CLI ${note || `installed${version ? ` (${version})` : ''}`}`,
    failureMessage: 'GitHub CLI install failed',
    record: (result) => ({ area: 'software', component: 'gh', after: result?.version || null }),
    emit: (frame) => emitToOperatorsOn(io, GH_CLI_EVENT, frame),
    onSettled: async () => {
      lastInstallProbe = { status: await getGhCliStatus(), at: Date.now() };
      changed();
    },
  });
  changed();
  return job;
}
