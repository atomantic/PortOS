/**
 * FFmpeg state and one-click install for Settings › Software. The install runs
 * scripts/ensure-ffmpeg.js, the same installer setup and updates use, so the
 * button is offered only where that script can finish without a person.
 */

import { fileURLToPath } from 'node:url';
import { commandExists, linuxFfmpegPlan } from '../../scripts/ensure-ffmpeg.js';
import { bufferedSpawn } from '../lib/bufferedSpawn.js';
import { findFfmpeg, resetFfmpegCache } from '../lib/ffmpeg.js';
import { softwareInstallerEnv } from '../lib/processEnv.js';
import { createSoftwareJobRunner } from '../lib/softwareJobLog.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { emitToOperatorsOn } from './socketIo.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { acquireSoftwareJob } from './softwareJobLock.js';

const INSTALL_SCRIPT = fileURLToPath(new URL('../../scripts/ensure-ffmpeg.js', import.meta.url));
const VERSION_PROBE_TIMEOUT_MS = 10_000;
const INSTALL_TIMEOUT_MS = 30 * 60 * 1000;

export const ffmpegJobs = createSoftwareJobRunner({
  reserve: () => acquireSoftwareJob('ffmpeg', { label: 'An FFmpeg install', usesHomebrew: process.platform === 'darwin' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

// The state an install run last found, so a cached inventory paint can show it
// without probing on every read.
let lastInstallProbe = null;
export const getLastFfmpegInstallProbe = () => lastInstallProbe;

async function readVersion(binaryPath) {
  const result = await bufferedSpawn(binaryPath, ['-version'], { timeoutMs: VERSION_PROBE_TIMEOUT_MS, shell: false });
  return result.success ? result.stdout?.match(/^ffmpeg version (\S+)/)?.[1] ?? null : null;
}

/** Why the installer script cannot install FFmpeg here, or null when it can. */
async function installBlockedReason() {
  const { platform } = process;
  const env = softwareInstallerEnv();
  const has = (name) => commandExists(name, { platform, env });
  if (platform === 'darwin') {
    return has('brew') ? null : 'PortOS installs FFmpeg with Homebrew, which is not installed. Install Homebrew from https://brew.sh first.';
  }
  if (platform === 'win32') {
    return 'PortOS cannot install FFmpeg on Windows. Download it from https://ffmpeg.org/download.html (or run winget install Gyan.FFmpeg), then restart PortOS.';
  }
  if (platform !== 'linux') return 'PortOS cannot install FFmpeg on this platform. Install it manually, then restart PortOS.';

  const isRoot = process.getuid?.() === 0;
  const canSudo = !isRoot && has('sudo')
    && (await bufferedSpawn('sudo', ['-n', 'true'], { timeoutMs: VERSION_PROBE_TIMEOUT_MS, shell: false, env })).success === true;
  const plan = linuxFfmpegPlan({ isRoot, has, nonInteractive: true, canSudoNonInteractive: () => canSudo });
  if (plan.blocked) {
    return has('sudo')
      ? 'PortOS cannot install FFmpeg because sudo needs a password here. Install it from a terminal with your package manager.'
      : 'PortOS cannot install FFmpeg without root or sudo. Install it from a terminal with your package manager.';
  }
  return plan.manager ? null : 'No supported package manager (apt-get, dnf or pacman) was found. Install FFmpeg manually.';
}

/** `{ installed, version, canInstall, blockedReason }` for the Software row. */
export async function getFfmpegStatus() {
  const binaryPath = await findFfmpeg();
  if (binaryPath) return { installed: true, version: await readVersion(binaryPath), canInstall: false, blockedReason: null };
  const blockedReason = await installBlockedReason();
  return { installed: false, version: null, canInstall: blockedReason === null, blockedReason };
}

async function probeAfterReset() {
  // Drops the cached path so media features see a new install without a restart.
  resetFfmpegCache();
  const status = await getFfmpegStatus();
  lastInstallProbe = { status, at: Date.now() };
  return status;
}

/**
 * Run the installer. The script exits 0 whatever happens, so only finding
 * FFmpeg afterwards counts as success.
 */
export async function installFfmpeg({ onProgress = () => {} } = {}) {
  const before = await probeAfterReset();
  if (before.installed) return { success: true, version: before.version, note: 'is already installed' };
  if (!before.canInstall) return { success: false, error: before.blockedReason };

  onProgress({ event: 'progress', message: 'Installing FFmpeg…' });
  const run = await runStreamingCommand(
    process.execPath,
    [INSTALL_SCRIPT, '--non-interactive'],
    (message) => onProgress({ event: 'progress', message }),
    {
      timeoutMs: INSTALL_TIMEOUT_MS,
      env: { ...softwareInstallerEnv(), HOMEBREW_NO_INSTALL_CLEANUP: '1' },
      inheritEnv: false,
      processGroup: process.platform !== 'win32',
      waitForCloseOnTimeout: true,
    },
  );
  const after = await probeAfterReset();
  if (after.installed) return { success: true, version: after.version };
  return { success: false, error: `FFmpeg is still missing after the install run${run.success ? '. The job output says why.' : `: ${run.error}`}` };
}

/** Accept an install job; progress and the outcome stream on `software:ffmpeg`. */
export function startFfmpegInstall({ io }) {
  const changed = () => emitToOperatorsOn(io, 'software:changed', { reason: 'ffmpeg' });
  const job = ffmpegJobs.start({
    kind: 'ffmpeg-install',
    current: 'FFmpeg',
    work: (onProgress) => installFfmpeg({ onProgress }),
    completeMessage: ({ note, version }) => `FFmpeg ${note || `installed${version ? ` (${version})` : ''}`}`,
    failureMessage: 'FFmpeg install failed',
    record: (result) => ({ area: 'software', component: 'ffmpeg', after: result?.version || null }),
    emit: (frame) => emitToOperatorsOn(io, 'software:ffmpeg', frame),
    onSettled: changed,
  });
  changed();
  return job;
}
