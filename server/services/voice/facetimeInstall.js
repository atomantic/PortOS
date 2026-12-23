/**
 * Install and remove FaceTime Audio's local software from PortOS itself, so nobody copies a
 * command into a terminal. Turning the feature on compiles the call helper; turning it off
 * removes the helper and, when PortOS installed them, the BlackHole call-audio devices.
 *
 * BlackHole (GPLv3) is never bundled: the user's own Homebrew downloads the reviewed cask,
 * and macOS's own administrator dialog approves the system install. PortOS never sees,
 * stores or types the Mac password. Because that dialog needs the person at the Mac, the
 * call-audio install runs only from its own button, never from a toggle.
 *
 * The helper path (`~/.portos/voice/facetime-ax-v2`) is PortOS's own; BlackHole is removed
 * only when PortOS's marker says PortOS installed it.
 */
import { existsSync, lstatSync, writeFileSync } from 'node:fs';
import { rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { createFeatureRuntimeDriver } from '../../lib/featureRuntimeDriver.js';
import { findCommandOnPath, softwareInstallerEnv } from '../../lib/processEnv.js';
import { createSoftwareJobRunner } from '../../lib/softwareJobLog.js';
import { runStreamingCommand } from '../../lib/streamingSpawn.js';
import { recordSoftwareMaintenance } from '../softwareHistory.js';
import { acquireSoftwareJob } from '../softwareJobLock.js';
import { emitToOperatorsOn } from '../socketIo.js';
import { voiceHome } from './config.js';

export const FACETIME_SOFTWARE_EVENT = 'software:facetime';
export const FACETIME_HELPER_NAME = 'facetime-ax-v2';
const NATIVE_DIR = fileURLToPath(new URL('../../native/facetime-ax/', import.meta.url));
const HELPER_SOURCES = ['identityMatcher.swift', 'main.swift'].map((name) => join(NATIVE_DIR, name));
const BLACKHOLE_CASKS = ['blackhole-2ch', 'blackhole-16ch'];
const BLACKHOLE_DRIVERS = ['BlackHole2ch.driver', 'BlackHole16ch.driver'].map((name) => `/Library/Audio/Plug-Ins/HAL/${name}`);
const COMPILE_TIMEOUT_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
// Long enough to walk to the Mac and approve the macOS password dialog.
const ADMIN_TIMEOUT_MS = 10 * 60 * 1000;
const PROBE_TIMEOUT_MS = 10_000;

export const facetimeSoftwareJobs = createSoftwareJobRunner({
  reserve: (kind) => acquireSoftwareJob('facetime', { label: 'A FaceTime Audio install', usesHomebrew: kind === 'facetime-call-audio-install' }),
  recordMaintenance: (entry) => recordSoftwareMaintenance(entry),
});

export const facetimeHelperFile = (home = voiceHome()) => join(home, FACETIME_HELPER_NAME);
export const blackHoleMarkerFile = (home = voiceHome()) => join(home, '.blackhole.portos-installed');

const findBrew = (env) => findCommandOnPath('brew', { env })
  || ['/opt/homebrew/bin/brew', '/usr/local/bin/brew'].find((p) => existsSync(p)) || null;

const isFile = (p) => {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
};

function stream(cmd, args, onProgress, { timeoutMs, env = softwareInstallerEnv() } = {}) {
  return runStreamingCommand(cmd, args, (message) => onProgress({ event: 'progress', message }), {
    timeoutMs, env, inheritEnv: false, processGroup: true, waitForCloseOnTimeout: true,
  });
}

// `do shell script … with administrator privileges` shows macOS's own password dialog.
// Paths travel as argv and `quoted form of`, never spliced into script text.
const ADMIN_SCRIPT = (shell) => ['-e', 'on run argv', '-e', `do shell script ${shell} with administrator privileges`, '-e', 'end run'];
const ADMIN_CANCELLED = /-128|User canceled/i;

async function runAsAdmin(shell, args, onProgress) {
  onProgress({ event: 'progress', message: 'macOS is asking for your Mac password to approve this.' });
  const result = await stream('/usr/bin/osascript', [...ADMIN_SCRIPT(shell), ...args], onProgress, { timeoutMs: ADMIN_TIMEOUT_MS });
  if (result.success) return { success: true };
  return { success: false, error: ADMIN_CANCELLED.test(String(result.error)) ? 'The macOS password dialog was cancelled.' : result.error };
}

/** Whether the Xcode Command Line Tools (swiftc) are installed. `/usr/bin/swiftc` is a stub without them. */
const hasCommandLineTools = async () => (await bufferedSpawn('/usr/bin/xcode-select', ['-p'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false })).success === true;

/** Compile the helper beside its target and rename it into place, so a failed build never replaces a working one. */
export async function installFaceTimeHelper({ onProgress = () => {}, home = voiceHome(), platform = process.platform, cltReady = hasCommandLineTools } = {}) {
  if (platform !== 'darwin') return { success: false, error: 'FaceTime Audio needs macOS.' };
  if (!await cltReady()) {
    // Apple's own installer dialog: the person clicks Install there.
    await bufferedSpawn('/usr/bin/xcode-select', ['--install'], { timeoutMs: PROBE_TIMEOUT_MS, shell: false });
    return { success: false, code: 'COMMAND_LINE_TOOLS_INSTALLING', error: 'macOS opened the Command Line Tools installer. Finish it, then press Install helper.' };
  }
  const output = facetimeHelperFile(home);
  const staged = `${output}.${randomUUID()}.tmp`;
  try {
    onProgress({ event: 'progress', message: 'Compiling the FaceTime helper' });
    const compiled = await stream('/usr/bin/swiftc', ['-O', ...HELPER_SOURCES, '-o', staged], onProgress, { timeoutMs: COMPILE_TIMEOUT_MS });
    if (!compiled.success) return { success: false, error: `The FaceTime helper did not compile: ${compiled.error}` };
    await rename(staged, output);
  } finally {
    await rm(staged, { force: true });
  }
  return { success: true, note: `installed. Grant ${FACETIME_HELPER_NAME} Accessibility access in System Settings › Privacy & Security › Accessibility` };
}

/** Download BlackHole with the user's Homebrew, then install its packages through the macOS admin dialog. */
export async function installCallAudio({ onProgress = () => {}, home = voiceHome(), env = softwareInstallerEnv(), brew = findBrew(env) } = {}) {
  if (!brew) return { success: false, error: 'PortOS downloads BlackHole with Homebrew, which is not installed. Install Homebrew from https://brew.sh first.' };
  const fetched = await stream(brew, ['fetch', '--cask', ...BLACKHOLE_CASKS], onProgress, { timeoutMs: DOWNLOAD_TIMEOUT_MS, env });
  if (!fetched.success) return { success: false, error: `Homebrew could not download BlackHole: ${fetched.error}` };
  const packages = [];
  for (const cask of BLACKHOLE_CASKS) {
    const cache = await bufferedSpawn(brew, ['--cache', '--cask', cask], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env });
    const pkg = cache.success ? cache.stdout.trim() : '';
    if (!pkg.endsWith('.pkg') || !isFile(pkg)) return { success: false, error: `Homebrew did not leave a ${cask} installer package.` };
    packages.push(pkg);
  }
  const installed = await runAsAdmin(
    '"/usr/sbin/installer -pkg " & quoted form of item 1 of argv & " -target / && /usr/sbin/installer -pkg " & quoted form of item 2 of argv & " -target /"',
    packages, onProgress,
  );
  if (!installed.success) return installed;
  writeFileSync(blackHoleMarkerFile(home), `${JSON.stringify({ casks: BLACKHOLE_CASKS, installedAt: new Date().toISOString() })}\n`);
  return { success: true, note: 'installed. In FaceTime, set output to BlackHole 16ch and microphone to BlackHole 2ch' };
}

/** Remove the helper, and BlackHole only when PortOS's marker says PortOS installed it. */
export async function uninstallFaceTimeSoftware({ onProgress = () => {}, home = voiceHome(), admin = runAsAdmin } = {}) {
  const removed = [];
  if (isFile(facetimeHelperFile(home))) {
    await rm(facetimeHelperFile(home), { force: true });
    removed.push('the FaceTime helper');
  }
  if (isFile(blackHoleMarkerFile(home))) {
    const result = await admin(
      '"/bin/rm -rf " & quoted form of item 1 of argv & " " & quoted form of item 2 of argv & " && /bin/launchctl kickstart -k system/com.apple.audio.coreaudiod"',
      BLACKHOLE_DRIVERS, onProgress,
    );
    if (!result.success) return { success: false, error: `BlackHole was kept: ${result.error}` };
    await rm(blackHoleMarkerFile(home), { force: true });
    removed.push('BlackHole');
  }
  return { success: true, note: removed.length ? `removed ${removed.join(' and ')}` : 'had nothing PortOS installed' };
}

let jobHome = null;
let jobPlatform = null;
const home = () => jobHome ?? voiceHome();

function launch({ io, goal, onSettled, kind = goal ? 'facetime-helper-install' : 'facetime-uninstall' }) {
  const changed = () => emitToOperatorsOn(io, 'software:changed', { reason: 'facetime' });
  const work = {
    'facetime-helper-install': (onProgress) => installFaceTimeHelper({ onProgress, home: home(), platform: jobPlatform ?? process.platform }),
    'facetime-call-audio-install': (onProgress) => installCallAudio({ onProgress, home: home() }),
    'facetime-uninstall': (onProgress) => uninstallFaceTimeSoftware({ onProgress, home: home() }),
  }[kind];
  const subject = kind === 'facetime-call-audio-install' ? 'FaceTime call audio' : 'FaceTime Audio software';
  const job = facetimeSoftwareJobs.start({
    kind,
    current: subject,
    work,
    completeMessage: ({ note }) => `${subject} ${note}`,
    failureMessage: `${subject} ${kind === 'facetime-uninstall' ? 'removal' : 'install'} failed`,
    record: { area: 'software', component: kind === 'facetime-call-audio-install' ? 'blackhole' : 'facetime-helper' },
    emit: (frame) => emitToOperatorsOn(io, FACETIME_SOFTWARE_EVENT, frame),
    onSettled: async () => {
      changed();
      await onSettled();
    },
  });
  changed();
  return job;
}

const needed = async (goal) => (goal
  ? (jobPlatform ?? process.platform) === 'darwin' && !isFile(facetimeHelperFile(home()))
  : isFile(facetimeHelperFile(home())) || isFile(blackHoleMarkerFile(home())));

const driver = createFeatureRuntimeDriver({ label: 'FaceTime Audio software', jobs: facetimeSoftwareJobs, needed, launch });

/** Test-only seam: forget the toggle and point the jobs at a disposable home and platform. */
export const __resetFaceTimeInstallState = ({ home: testHome = null, platform = null } = {}) => {
  driver.reset();
  jobHome = testHome;
  jobPlatform = platform;
};

/** Feature toggle hook: on compiles a missing helper, off removes what PortOS installed. Never throws. */
export const reconcileFaceTimeSoftware = ({ io, enabled }) => driver.reconcile({ io, enabled });

/** The Install helper button (feature on only; the route checks). */
export const startFaceTimeHelperInstall = ({ io }) => driver.install({ io });

/** The Install call audio button: needs the person at the Mac for the password dialog. */
export const startCallAudioInstall = ({ io }) => launch({ io, goal: true, kind: 'facetime-call-audio-install', onSettled: () => driver.resume({ io }) });

/** What the FaceTime section shows: the running and last job. */
export const getFaceTimeSoftwareStatus = () => facetimeSoftwareJobs.status();
