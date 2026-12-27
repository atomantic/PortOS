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
 * The helper path (`~/.portos/voice/facetime-ax-v4`, and the superseded names) is PortOS's own;
 * BlackHole is removed only when PortOS's marker says PortOS installed it.
 */
import { existsSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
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
export const FACETIME_HELPER_NAME = 'facetime-ax-v4';
// Earlier builds. Nothing runs them; install and uninstall delete any left behind.
const SUPERSEDED_HELPER_NAMES = ['facetime-ax', 'facetime-ax-v2', 'facetime-ax-v3'];
const NATIVE_DIR = join(import.meta.dirname, '../../native/facetime-ax/');
const HELPER_SOURCES = ['identityMatcher.swift', 'main.swift'].map((name) => join(NATIVE_DIR, name));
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
const supersededHelpers = (home) => SUPERSEDED_HELPER_NAMES.map((name) => join(home, name)).filter(isFile);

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

/**
 * A Mac that never set up Voice has no ~/.portos/voice yet; create it before any work whose result PortOS must
 * record there. A linked home is someone else's folder. Returns a refusal, or null when the home is usable.
 */
async function ensureVoiceHome(home) {
  await mkdir(home, { recursive: true });
  return lstatSync(home).isSymbolicLink() ? { success: false, error: `${home} is a link, so PortOS will not keep FaceTime software records there.` } : null;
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
  const unusable = await ensureVoiceHome(home);
  if (unusable) return unusable;
  const output = facetimeHelperFile(home);
  const staged = `${output}.${randomUUID()}.tmp`;
  try {
    onProgress({ event: 'progress', message: 'Compiling the FaceTime helper' });
    const compiled = await stream('/usr/bin/swiftc', ['-O', ...HELPER_SOURCES, '-o', staged], onProgress, { timeoutMs: COMPILE_TIMEOUT_MS });
    if (!compiled.success) return { success: false, error: `The FaceTime helper did not compile: ${compiled.error}` };
    await rename(staged, output);
    for (const old of supersededHelpers(home)) await rm(old, { force: true });
  } finally {
    await rm(staged, { force: true });
  }
  return { success: true, note: `installed. Grant ${FACETIME_HELPER_NAME} Accessibility access in System Settings › Privacy & Security › Accessibility` };
}

/** Each BlackHole device: its Homebrew cask and the system driver bundle its package installs. */
const BLACKHOLE_DEVICES = Object.freeze([
  { cask: 'blackhole-2ch', driver: '/Library/Audio/Plug-Ins/HAL/BlackHole2ch.driver' },
  { cask: 'blackhole-16ch', driver: '/Library/Audio/Plug-Ins/HAL/BlackHole16ch.driver' },
]);
const KNOWN_DRIVERS = new Set(BLACKHOLE_DEVICES.map(({ driver }) => driver));

// AppleScript string expressions over argv: every path is `quoted form of item N of argv`.
const argvItems = (count) => Array.from({ length: count }, (_, i) => `quoted form of item ${i + 1} of argv`);
const installScript = (count) => argvItems(count).map((pkg) => `"/usr/sbin/installer -pkg " & ${pkg} & " -target /"`).join(' & " && " & ');
const removeScript = (count) => `"/bin/rm -rf " & ${argvItems(count).join(' & " " & ')} & " && /bin/launchctl kickstart -k system/com.apple.audio.coreaudiod"`;

/** The drivers PortOS's marker proves it installed: known paths only, never the marker's mere existence. */
export function ownedBlackHoleDrivers(home = voiceHome()) {
  const marker = blackHoleMarkerFile(home);
  if (!isFile(marker)) return [];
  let recorded;
  try {
    recorded = JSON.parse(readFileSync(marker, 'utf8'));
  } catch {
    return [];
  }
  return Array.isArray(recorded?.drivers) ? [...new Set(recorded.drivers.filter((driver) => KNOWN_DRIVERS.has(driver)))] : [];
}

const writeOwnedDrivers = (home, drivers) => {
  if (!drivers.length) return rm(blackHoleMarkerFile(home), { force: true });
  writeFileSync(blackHoleMarkerFile(home), `${JSON.stringify({ drivers, updatedAt: new Date().toISOString() })}\n`);
  return null;
};

/**
 * Install only the BlackHole devices that are missing: download them with the user's Homebrew, install their
 * packages through the macOS admin dialog, and record each device that is present afterwards as PortOS's.
 * A device someone else installed is never touched or claimed.
 */
export async function installCallAudio({
  onProgress = () => {}, home = voiceHome(), env = softwareInstallerEnv(), brew = findBrew(env), exists = existsSync, admin = runAsAdmin,
} = {}) {
  const missing = BLACKHOLE_DEVICES.filter(({ driver }) => !exists(driver));
  if (!missing.length) return { success: true, note: 'is already installed' };
  // The ownership marker must be writable before macOS installs anything PortOS will later remove.
  const unusable = await ensureVoiceHome(home);
  if (unusable) return unusable;
  if (!brew) return { success: false, error: 'PortOS downloads BlackHole with Homebrew, which is not installed. Install Homebrew from https://brew.sh first.' };
  const casks = missing.map(({ cask }) => cask);
  const fetched = await stream(brew, ['fetch', '--cask', ...casks], onProgress, { timeoutMs: DOWNLOAD_TIMEOUT_MS, env });
  if (!fetched.success) return { success: false, error: `Homebrew could not download BlackHole: ${fetched.error}` };
  const packages = [];
  for (const cask of casks) {
    const cache = await bufferedSpawn(brew, ['--cache', '--cask', cask], { timeoutMs: PROBE_TIMEOUT_MS, shell: false, env });
    const pkg = cache.success ? cache.stdout.trim() : '';
    if (!pkg.endsWith('.pkg') || !isFile(pkg)) return { success: false, error: `Homebrew did not leave a ${cask} installer package.` };
    packages.push(pkg);
  }
  const installed = await admin(installScript(packages.length), packages, onProgress);
  // Record every device this run added, even when a later package failed.
  const added = missing.filter(({ driver }) => exists(driver)).map(({ driver }) => driver);
  await writeOwnedDrivers(home, [...new Set([...ownedBlackHoleDrivers(home), ...added])]);
  if (!installed.success) return installed;
  if (added.length < missing.length) return { success: false, error: 'The BlackHole installer finished, but a device is still missing.' };
  return { success: true, note: 'installed. In FaceTime, set output to BlackHole 16ch and microphone to BlackHole 2ch' };
}

/** Remove the helper, and only the BlackHole devices PortOS's marker proves it installed. */
export async function uninstallFaceTimeSoftware({ onProgress = () => {}, home = voiceHome(), admin = runAsAdmin } = {}) {
  const removed = [];
  const helpers = [facetimeHelperFile(home), ...supersededHelpers(home)].filter(isFile);
  for (const helper of helpers) await rm(helper, { force: true });
  if (helpers.length) removed.push('the FaceTime helper');
  const owned = ownedBlackHoleDrivers(home);
  if (owned.length) {
    // BlackHole ships no uninstaller; its documented removal is deleting the driver and restarting Core Audio.
    const result = await admin(removeScript(owned.length), owned, onProgress);
    if (!result.success) return { success: false, error: `BlackHole was kept: ${result.error}` };
    removed.push('BlackHole');
  }
  await rm(blackHoleMarkerFile(home), { force: true });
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
  : isFile(facetimeHelperFile(home())) || supersededHelpers(home()).length > 0 || ownedBlackHoleDrivers(home()).length > 0);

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
