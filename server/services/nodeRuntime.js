/**
 * The Node.js runtime PortOS runs on: what it is, whether a newer stable or
 * security release exists, and the in-place update through nvm.
 *
 * Node ships security releases often enough that "which Node is PortOS on?"
 * has to be answerable from the UI, and answering it from a terminal is
 * misleading: pm2 resolves `interpreter: 'node'` against the DAEMON's PATH, so
 * the running server can be on a different Node than `node -v` or nvm's
 * default. Everything here reads the running process (`process.version`) and
 * the daemon's own report rather than PATH.
 *
 * An update never mutates a live runtime. It installs the target with nvm,
 * aligns that Node's global pm2 CLI with the version PortOS ships, pins
 * `PORTOS_NODE_INTERPRETER` (lib/nodeInterpreterPin.js), and only then hands
 * off to the ordinary self-update lifecycle (`startPortosSelfUpdate`, mode
 * `refresh`). That lifecycle already owns everything a runtime switch needs:
 * the restart refusals, the update lock, rebuilding native modules on the new
 * Node (launchUpdate puts the pin first on PATH), the daemon reload
 * (pm2-daemon-refresh.js compares the daemon's Node with the pin), and the
 * `pm2 delete` + `pm2 start` that makes pm2 read the new interpreter.
 *
 * The boot script (`pm2 startup`) needs sudo, so it is reported with the exact
 * command to run, never run from here.
 */

import { createSoftwareJobRunner } from '../lib/softwareJobLog.js';
import { recordSoftwareMaintenance } from './softwareHistory.js';
import { emitToOperatorsOn } from './socketIo.js';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { homedir, userInfo } from 'node:os';
// nvm, launchd and systemd paths are POSIX-only; Windows never reaches an update.
import { posix } from 'node:path';
import { ServerError } from '../lib/errorHandler.js';
import { PATHS, atomicWrite } from '../lib/fileUtils.js';
import { runStreamingCommand } from '../lib/streamingSpawn.js';
import { withoutServerSecretsEnv } from '../lib/processEnv.js';
import { shellQuote } from '../lib/shellQuote.js';
import {
  NODE_INTERPRETER_ENV_KEY,
  resolvePinnedNodeInterpreter,
  withNodeBinOnPath,
} from '../lib/nodeInterpreterPin.js';
import { readPortosEnvValue, upsertPortosEnvLine } from '../lib/portosEnv.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';
import { ensureBootEnv, getBootPrivacyStatus } from '../../scripts/lib/pm2BootService.js';
import {
  SUPPORTED_NODE_RANGE,
  compareVersions,
  nodeSecurityBaseline,
  satisfiesVersionRequirement,
} from '../../scripts/checkNodeVersion.js';

const IS_WIN = process.platform === 'win32';
const { dirname, join } = posix;
const VERSION_RE = /^v\d+\.\d+\.\d+$/;
const NODE_INDEX_URL = 'https://nodejs.org/dist/index.json';
const PM2_LATEST_URL = 'https://registry.npmjs.org/pm2/latest';
const FETCH_TIMEOUT_MS = 10_000;
const LATEST_TTL_MS = 6 * 60 * 60 * 1000;
const LATEST_ERROR_TTL_MS = 10 * 60 * 1000;
const NVM_INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const NPM_INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// Homebrew's nvm formula ships nvm.sh outside NVM_DIR, which then holds only
// versions/ and alias/.
const NVM_SCRIPT_CANDIDATES = [
  '/opt/homebrew/opt/nvm/nvm.sh',
  '/usr/local/opt/nvm/nvm.sh',
  '/home/linuxbrew/.linuxbrew/opt/nvm/nvm.sh',
];

/** nvm's directory and loader script, or null when nvm is not installed. */
function resolveNvm({ env = process.env, exists = existsSync, home = homedir() } = {}) {
  const dir = env.NVM_DIR || join(home, '.nvm');
  if (!exists(dir)) return null;
  const script = [join(dir, 'nvm.sh'), ...NVM_SCRIPT_CANDIDATES].find((candidate) => exists(candidate));
  return script ? { dir, script } : null;
}

const nvmNodeBinary = (dir, version) => join(dir, 'versions', 'node', version, 'bin', 'node');

async function listNvmVersions(dir) {
  let entries = [];
  try {
    entries = await readdir(join(dir, 'versions', 'node'));
  } catch {
    return [];
  }
  return entries.filter((name) => VERSION_RE.test(name)).sort((a, b) => compareVersions(b, a));
}

/** nvm's default alias when it names an exact version; `lts/*`-style aliases read as null. */
async function readNvmDefault(dir) {
  let alias = '';
  try {
    alias = (await readFile(join(dir, 'alias', 'default'), 'utf8')).trim();
  } catch {
    return null;
  }
  const version = alias.startsWith('v') ? alias : `v${alias}`;
  return VERSION_RE.test(version) ? version : null;
}

/** Where a node binary came from, for the label next to its version. */
function classifyNodeSource(execPath, nvmDir) {
  const path = String(execPath || '');
  if (nvmDir && path.startsWith(join(nvmDir, 'versions', 'node'))) return 'nvm';
  if (/\/(homebrew|linuxbrew|Cellar)\//.test(path)) return 'homebrew';
  return 'other';
}

/**
 * The update choices for a running version, from nodejs.org's release index.
 *
 * Offers the newest release on the running major line (the security patch),
 * the newest LTS, and the newest release overall, each only when it is newer
 * than what runs and inside PortOS's supported range. `securityUpdate` is true
 * when a release newer than the running one on its own line is flagged as a
 * security release.
 */
function summarizeNodeReleases(releases, runningVersion) {
  const supported = (Array.isArray(releases) ? releases : [])
    .filter((release) => VERSION_RE.test(release?.version || ''))
    .filter((release) => satisfiesVersionRequirement(release.version, SUPPORTED_NODE_RANGE) === true)
    .sort((a, b) => compareVersions(b.version, a.version));
  const major = (version) => Number(version.slice(1).split('.')[0]);
  const runningMajor = major(runningVersion);
  const newer = (release) => compareVersions(release.version, runningVersion) > 0;

  const latestInLine = supported.find((release) => major(release.version) === runningMajor) || null;
  const latestLts = supported.find((release) => release.lts) || null;
  const latestCurrent = supported[0] || null;
  const newerInLine = supported.filter((release) => newer(release) && major(release.version) === runningMajor);
  const latestSecurity = newerInLine.find((release) => release.security === true) || null;
  const securityUpdate = Boolean(latestSecurity);
  const securityVerified = newerInLine.every((release) => typeof release.security === 'boolean');

  const offers = [];
  const offer = (release, label) => {
    if (!release || !newer(release) || offers.some((entry) => entry.version === release.version)) return;
    offers.push({
      version: release.version,
      label,
      lts: release.lts ? String(release.lts) : null,
      date: release.date || null,
    });
  };
  offer(latestInLine, `Latest ${runningMajor}.x`);
  offer(latestLts, 'Latest LTS');
  offer(latestCurrent, 'Latest release');

  const pick = (release) => (release ? { version: release.version, lts: release.lts ? String(release.lts) : null, date: release.date || null } : null);
  return {
    latestInLine: pick(latestInLine),
    latestLts: pick(latestLts),
    latestCurrent: pick(latestCurrent),
    latestSecurity: pick(latestSecurity),
    securityUpdate,
    securityVerified,
    offers,
  };
}

// nodejs.org's index and npm's pm2 dist-tag, cached. `value: null` is the
// not-fetched sentinel; a failure backs off for the short TTL instead of
// poisoning the cache or refetching on every panel load.
const caches = { node: { value: null, fetchedAt: 0 }, pm2: { value: null, fetchedAt: 0 } };

function resetNodeRuntimeCaches() {
  caches.node = { value: null, fetchedAt: 0 };
  caches.pm2 = { value: null, fetchedAt: 0 };
}

async function cachedFetch(key, url, pickValue) {
  const entry = caches[key];
  const age = Date.now() - entry.fetchedAt;
  if (entry.value && age < LATEST_TTL_MS) return entry.value;
  if (!entry.value && entry.fetchedAt && age < LATEST_ERROR_TTL_MS) return null;
  const value = await fetch(url, {
    headers: { 'User-Agent': 'PortOS', Accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }).then((res) => (res.ok ? res.json() : null)).then((body) => (body ? pickValue(body) : null)).catch(() => null);
  caches[key] = { value, fetchedAt: Date.now() };
  return value;
}

const getNodeReleaseIndex = () => cachedFetch('node', NODE_INDEX_URL, (body) => (Array.isArray(body) ? body : null));
const getLatestPm2Version = () => cachedFetch('pm2', PM2_LATEST_URL, (body) => (typeof body?.version === 'string' ? body.version : null));

async function readPackageVersion(packageJsonPath) {
  try {
    const version = JSON.parse(await readFile(packageJsonPath, 'utf8')).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** The pm2 PortOS ships (its pinned server dependency). */
const shippedPm2Version = () => readPackageVersion(join(PATHS.root, 'server', 'node_modules', 'pm2', 'package.json'));

/**
 * npm's global prefix for a node binary. Homebrew runs node from its Cellar
 * keg (`<brew>/Cellar/node/<v>/bin/node`) while globals live under `<brew>`;
 * nvm and official installs keep them beside the binary's own `bin/`.
 */
function nodeGlobalPrefix(nodeBinary) {
  const cellar = nodeBinary.indexOf('/Cellar/');
  return cellar > 0 ? nodeBinary.slice(0, cellar) : dirname(dirname(nodeBinary));
}

/** Distinguish a missing global CLI from an unreadable or unparseable one. */
async function globalPm2Status(nodeBinary, { readText = readFile, isWindows = IS_WIN } = {}) {
  if (!nodeBinary || isWindows) return { version: null, state: 'unsupported' };
  try {
    const version = JSON.parse(await readText(join(nodeGlobalPrefix(nodeBinary), 'lib', 'node_modules', 'pm2', 'package.json'), 'utf8')).version;
    return typeof version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)
      ? { version, state: 'available' }
      : { version: null, state: 'unverified' };
  } catch (error) {
    return { version: null, state: ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unverified' };
  }
}

const NVM_BIN_SEGMENT = /(\/\.nvm\/versions\/node\/)v\d+\.\d+\.\d+(\/bin)/g;
const nvmVersionOf = (binDir) => binDir.match(/\/\.nvm\/versions\/node\/(v\d+\.\d+\.\d+)\/bin$/)?.[1] || null;

/**
 * A launchd agent's nvm Node paths moved to `binDir`'s version, or null when
 * there is nothing PortOS can safely rewrite: the target is not an nvm Node,
 * or the agent names no nvm Node at all (pm2 startup generated it elsewhere).
 */
function rewriteLaunchAgent(contents, binDir) {
  const version = nvmVersionOf(binDir);
  if (!version || typeof contents !== 'string' || !NVM_BIN_SEGMENT.test(contents)) return null;
  NVM_BIN_SEGMENT.lastIndex = 0;
  return contents.replace(NVM_BIN_SEGMENT, `$1${version}$2`);
}

function startupFileFor(system, home, user) {
  return system === 'launchd'
    ? join(home, 'Library', 'LaunchAgents', `pm2.${user}.plist`)
    : `/etc/systemd/system/pm2-${user}.service`;
}

/**
 * Whether the boot-time `pm2 resurrect` still runs from an older Node. A macOS
 * LaunchAgent lives in the user's own Library, so PortOS can repoint its nvm
 * paths itself (`fixable`); anything else gets the sudo command that
 * regenerates it. Null where PortOS can't tell (Windows, no supported init).
 */
async function getStartupStatus({ nodeBinary, platform = process.platform, home = homedir(), user = safeUserName(), readText = readTextOrNull } = {}) {
  const system = platform === 'darwin' ? 'launchd' : platform === 'linux' ? 'systemd' : null;
  if (!system || !nodeBinary || !user) return null;
  const binDir = dirname(nodeBinary);
  const globalBin = join(nodeGlobalPrefix(nodeBinary), 'bin');
  const contents = await readText(startupFileFor(system, home, user));
  const current = contents === null ? null : contents.includes(binDir) || contents.includes(globalBin);
  const sudoEnv = `sudo env PATH=$PATH:${shellQuote(binDir)}`;
  const target = `${system} -u ${shellQuote(user)} --hp ${shellQuote(home)}`;
  // pm2's boot templates drop PortOS's privacy variables; boot-env restores them.
  const command = [
    `${sudoEnv} ${shellQuote(join(globalBin, 'pm2'))} startup ${target}`,
    `${sudoEnv} ${shellQuote(nodeBinary)} ${shellQuote(join(PATHS.root, 'scripts', 'pm2-cli.js'))} boot-env ${target}`,
    ...(system === 'systemd' ? ['sudo systemctl daemon-reload'] : []),
  ].join(' && ');
  return {
    system,
    configured: contents !== null,
    current,
    fixable: system === 'launchd' && current === false && rewriteLaunchAgent(contents, binDir) !== null,
    command,
  };
}

/**
 * Repoint the LaunchAgent at `nodeBinary`'s nvm version. Takes effect at the
 * next login; nothing is restarted.
 * @returns {Promise<{file: string, contents: string}|null>} the agent as it was
 *   before the rewrite, or null when nothing was rewritten
 */
export async function repairStartup(nodeBinary = resolvePinnedNodeInterpreter() || process.execPath) {
  const user = safeUserName();
  const status = await getStartupStatus({ nodeBinary, user });
  if (!status?.fixable) return null;
  const file = startupFileFor(status.system, homedir(), user);
  const previous = await readTextOrNull(file);
  const next = rewriteLaunchAgent(previous, dirname(nodeBinary));
  if (next === null) return null;
  await atomicWrite(file, next);
  return { file, contents: previous };
}

function safeUserName() {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}

function bootPrivacyOptions() {
  return { env: { USER: safeUserName(), HOME: homedir() } };
}

export function repairPm2BootPrivacy() {
  if (!ensureBootEnv([], bootPrivacyOptions()).ok) {
    throw new ServerError('PM2 boot privacy repair failed. Refresh Settings → Software for the manual edit.', {
      status: 409, code: 'STARTUP_NOT_FIXABLE',
    });
  }
  return { fixed: true };
}

async function readTextOrNull(file) {
  try {
    return await readFile(file, 'utf8');
  } catch {
    return null;
  }
}

async function readDaemonIdentity() {
  const { getDaemonIdentity } = await import('./pm2.js');
  return getDaemonIdentity().catch(() => null);
}

/** Everything the Node runtime panel renders. */
export async function getNodeRuntimeStatus() {
  const nvm = IS_WIN ? null : resolveNvm();
  const running = process.version;
  const pinned = resolvePinnedNodeInterpreter();
  const [releases, latestPm2, daemon] = await Promise.all([
    getNodeReleaseIndex(),
    getLatestPm2Version(),
    readDaemonIdentity(),
  ]);
  const summary = releases ? summarizeNodeReleases(releases, running) : null;
  const cliNode = pinned || process.execPath;
  const [shipped, cliStatus] = await Promise.all([shippedPm2Version(), globalPm2Status(cliNode)]);
  const cli = cliStatus.version;

  const blockedReason = IS_WIN
    ? 'Updating Node from PortOS needs nvm, which is not available on Windows. Update Node with your installer, then update PortOS.'
    : !nvm
      ? 'nvm is not installed. Install nvm (https://github.com/nvm-sh/nvm) to update Node from PortOS.'
      : null;

  // Behind, not merely different: a newer pm2 someone installed globally is not
  // worth a restart. The daemon follows the pin; an unpinned install never asked it to move.
  const older = (version) => Boolean(version && shipped && compareVersions(version, shipped) < 0);
  const daemonStale = Boolean(daemon && (
    older(daemon.pm2Version) || (pinned && daemon.nodeVersion && `v${daemon.nodeVersion}` !== running)
  ));

  return {
    node: {
      version: running,
      execPath: process.execPath,
      source: classifyNodeSource(process.execPath, nvm?.dir),
      pinned,
      supportedRange: SUPPORTED_NODE_RANGE,
      inSupportedRange: satisfiesVersionRequirement(running, SUPPORTED_NODE_RANGE) === true,
      securityBaseline: nodeSecurityBaseline(running),
    },
    nvm: nvm ? {
      dir: nvm.dir,
      defaultVersion: await readNvmDefault(nvm.dir),
      installed: await listNvmVersions(nvm.dir),
    } : null,
    releases: summary,
    releasesError: releases ? null : 'Could not reach nodejs.org for the release list.',
    pm2: {
      shipped,
      latest: latestPm2,
      daemon,
      cli,
      cliState: cliStatus.state,
      cliBehind: older(cli),
      daemonStale,
      bootPrivacy: getBootPrivacyStatus([], bootPrivacyOptions()),
    },
    // The command runs that Node's global pm2, so offer it only where one exists.
    startup: cli === null ? null : await getStartupStatus({ nodeBinary: cliNode }),
    canUpdate: blockedReason === null,
    blockedReason,
    ...getNodeRuntimeJobs(),
  };
}

// One runtime job at a time; the self-update lock takes over once it launches.
const jobs = createSoftwareJobRunner({
  recordMaintenance: recordSoftwareMaintenance,
  busyError: () => new ServerError('A Node or pm2 update is already running.', { status: 409, code: 'NODE_RUNTIME_BUSY' }),
});
export const getNodeRuntimeJobs = jobs.status;

/** Refuse unless nothing is running that a restart would kill. */
/**
 * Refuse while PortOS is busy, naming what is running. The owner can proceed anyway
 * (`acknowledgeBusy`): the guard warns, it does not lock the owner out. `action`
 * completes the refusal sentence ("…, so it waits until that finishes").
 */
export async function assertIdleUnlessAcknowledged({ acknowledgeBusy = false, action = 'Switching Node restarts PortOS', ignoreRender } = {}) {
  const [{ getSystemActivity }, { describeActivityBlockers }] = await Promise.all([
    import('./activeProcessing.js'),
    import('../lib/systemIdle.js'),
  ]);
  const processing = await getSystemActivity({ ignoreRender }).catch(() => null);
  if (!processing?.activity) {
    if (acknowledgeBusy) return;
    throw new ServerError('Could not confirm PortOS is idle. Try again in a moment.', { status: 503, code: 'ACTIVITY_UNAVAILABLE' });
  }
  if (processing.activity.idle) return;
  const busy = describeActivityBlockers(processing.activity.blockers);
  if (acknowledgeBusy) {
    console.log(`⏭️ Proceeding while busy (${busy}) at the owner's request`);
    return;
  }
  throw new ServerError(`PortOS is busy (${busy}). ${action}, so it waits until that finishes.`, { status: 409, code: 'SYSTEM_BUSY' });
}

async function assertIdleForRestart({ acknowledgeBusy = false, action } = {}) {
  await assertIdleUnlessAcknowledged({ acknowledgeBusy, action });
  const { checkPortosUpdatePreflight } = await import('./updatePreflight.js');
  // A fork's own main is what it runs; a runtime switch is not the moment to
  // demand a fork sync.
  await checkPortosUpdatePreflight({ acknowledgeFork: true, acknowledgeInterruption: acknowledgeBusy });
}

const childEnvFor = (nodeBinary) => withNodeBinOnPath(withoutServerSecretsEnv(process.env), nodeBinary);

function nvmCommand(nvm, args) {
  // Arguments travel as positional parameters, never interpolated into the script.
  return ['bash', ['-c', 'export NVM_DIR="$1"; . "$2" --no-use; shift 2; nvm "$@"', 'portos-nvm', nvm.dir, nvm.script, ...args]];
}

async function runStep(emit, step, label, command, args, { timeoutMs, env }) {
  emit(step, 'running', label);
  let last = '';
  const run = await runStreamingCommand(command, args, (line) => {
    const text = String(line).trim();
    if (!text || text === last) return;
    last = text;
    emit(step, 'running', text.slice(0, 200));
  }, { timeoutMs, env });
  if (!run.success) {
    throw new ServerError(`${label} failed: ${run.error || 'unknown error'}`, { status: 502, code: 'NODE_RUNTIME_STEP_FAILED' });
  }
  emit(step, 'done', label.replace(/…$/, ''));
}

async function installGlobalPm2(emit, nodeBinary, version) {
  await runStep(emit, 'pm2-cli', `Installing pm2 ${version} for Node ${nodeVersionOf(nodeBinary)}…`,
    join(dirname(nodeBinary), 'npm'), ['install', '-g', `pm2@${version}`],
    { timeoutMs: NPM_INSTALL_TIMEOUT_MS, env: childEnvFor(nodeBinary) });
}

const nodeVersionOf = (nodeBinary) => nodeBinary.match(/(v\d+\.\d+\.\d+)/)?.[1] || 'current';

/**
 * Put back the runtime a restore record names (`scripts/lib/nodePinRestore.js` reads the same one). Runs
 * outside the request lifecycle too, so it logs each failed step and never rejects.
 */
async function rollbackPin({ pinned, saved, exported, launchAgent }) {
  const warn = (what) => (error) => console.warn(`⚠️ Could not restore ${what}: ${error.message}`);
  // A later update may have pinned another Node since; its pin and boot script stay.
  if (readPortosEnvValue(NODE_INTERPRETER_ENV_KEY) !== pinned) return;
  if (exported === null) delete process.env[NODE_INTERPRETER_ENV_KEY];
  else process.env[NODE_INTERPRETER_ENV_KEY] = exported;
  await upsertPortosEnvLine(NODE_INTERPRETER_ENV_KEY, saved ?? '').catch(warn('the previous Node pin'));
  if (launchAgent) await atomicWrite(launchAgent.file, launchAgent.contents).catch(warn('the pm2 LaunchAgent'));
}

/** How a launch ended; for one that was taken over, how the update that replaced it ended. */
async function settledOutcome(completion) {
  let outcome = await completion;
  while (outcome?.superseded) outcome = await outcome.replacement;
  return outcome;
}

/**
 * Pin PortOS to `nodeBinary` and run the restart lifecycle on it. Restores the
 * previous pin when the launch is refused or the launched update fails, so a
 * later plain restart never picks up a runtime whose native modules were not
 * rebuilt. A failure after the update stopped PortOS is not seen here: this
 * process is gone by then, so the update script gets the previous runtime too.
 */
async function pinAndRestart({ io, emit, nodeBinary, acknowledgeBusy = false, applyPm2Privacy = false }) {
  await assertIdleForRestart({ acknowledgeBusy, action: nodeBinary ? undefined : PM2_RESTART_ACTION });
  const previous = readPortosEnvValue(NODE_INTERPRETER_ENV_KEY);
  const previousExported = process.env[NODE_INTERPRETER_ENV_KEY];
  if (nodeBinary) {
    emit('node-pin', 'running', 'Pinning PortOS to the new Node…');
    await upsertPortosEnvLine(NODE_INTERPRETER_ENV_KEY, nodeBinary);
    // pm2 copies the launching shell's env into every app, so a pinned server
    // already has the OLD pin exported, and an exported pin beats .env. Without
    // this the restart resolves the old Node all over again: the script, the
    // daemon check and ecosystem.config.cjs all read the value launchUpdate exports.
    process.env[NODE_INTERPRETER_ENV_KEY] = nodeBinary;
    emit('node-pin', 'done', `PortOS will run ${nodeBinary}`);
  }
  // Best effort: a stale boot script only matters at the next login, and the
  // panel still shows the command when this could not fix it.
  const launchAgent = nodeBinary
    ? await repairStartup(nodeBinary)
      .then((agent) => { if (agent) emit('pm2-startup', 'done', 'Start-on-boot now uses the new Node'); return agent; })
      .catch((error) => { console.warn(`⚠️ Could not update the pm2 LaunchAgent: ${error.message}`); return null; })
    : null;
  const { startPortosSelfUpdate } = await import('./portosSelfUpdate.js');
  let nodePinRestore = nodeBinary ? { pinned: nodeBinary, saved: previous, exported: previousExported ?? null, launchAgent } : null;
  const rollback = async () => { if (nodePinRestore) await rollbackPin(nodePinRestore); };
  const launch = await startPortosSelfUpdate({
    io, acknowledgeFork: true, preflightAlreadyRun: true, mode: 'refresh',
    ...(nodePinRestore ? { nodePinRestore, onNodePinInherited: (record) => { nodePinRestore = record; } } : {}),
    ...(applyPm2Privacy ? { applyPm2Privacy } : {}),
    ...(acknowledgeBusy ? { acknowledgeInterruption: true } : {}),
  }).catch(async (error) => {
    await rollback();
    throw error;
  });
  // A launched update can still fail: the supervisor may refuse or exit before it
  // restarts PortOS. Not awaited, because a successful one outlives this process.
  // An `uncertain` update may still be running on the new pin, so it keeps it.
  if (launch.completion) {
    settledOutcome(launch.completion).then(
      (outcome) => (outcome?.success || outcome?.uncertain ? undefined : rollback()),
      rollback,
    );
  }
}

function launchJob(kind, io, work, { restart = true, record }) {
  const job = jobs.start({
    kind,
    current: record.component,
    work: async (progress) => {
      await work((step, status, message) => progress({ event: 'progress', step, status, message }));
      return { success: true };
    },
    completeMessage: () => restart ? `${record.component} updated. Restart handed off to PortOS.` : `${record.component} updated`,
    failureMessage: `${record.component} update failed`,
    record: (_result, terminal) => ({ ...record, after: terminal.event === 'complete' ? record.after : null }),
    mapFrame: (frame) => ({
      ...frame,
      step: frame.step ?? kind,
      status: frame.status ?? (frame.event === 'complete' ? 'done' : 'error'),
      timestamp: Date.now(),
    }),
    emit: (frame) => emitToOperatorsOn(io, 'portos:update:step', frame),
    onSettled: ({ event, message }) => {
      if (event === 'error') {
        console.error(`❌ Node runtime: ${kind} failed: ${message}`);
        emitToOperatorsOn(io, 'portos:update:error', { message, step: kind });
      }
      runtimeUpdateEvents.emit('changed');
      // A status read on this event sees the job's buffered terminal frame.
      emitToOperatorsOn(io, 'portos:node-runtime:changed', { reason: 'job-finished', kind });
    },
  });
  // `restart: false` tells the Update tab not to wait for a restart.
  return { ...job, restart };
}

/**
 * Install `version` with nvm, make it nvm's default, give it the pm2 CLI
 * PortOS ships, then restart PortOS on it.
 */
export async function startNodeUpdate({ version, io, acknowledgeBusy = false }) {
  if (!VERSION_RE.test(version || '')) {
    throw new ServerError('version must look like v26.12.1', { status: 400, code: 'VALIDATION_ERROR' });
  }
  const status = await getNodeRuntimeStatus();
  if (!status.canUpdate) throw new ServerError(status.blockedReason, { status: 409, code: 'NODE_UPDATE_UNAVAILABLE' });
  if (!status.releases?.offers.some((offer) => offer.version === version)) {
    throw new ServerError(`${version} is not an available update for Node ${status.node.version}.`, { status: 400, code: 'NODE_VERSION_NOT_OFFERED' });
  }
  // Refuse up front so a busy install isn't left with a download it can't use yet.
  await assertIdleForRestart({ acknowledgeBusy });
  const nvm = resolveNvm();
  const nodeBinary = nvmNodeBinary(nvm.dir, version);

  return launchJob('node-update', io, async (emit) => {
    const [cmd, args] = nvmCommand(nvm, ['install', version]);
    await runStep(emit, 'node-install', `Installing Node ${version} with nvm…`, cmd, args,
      { timeoutMs: NVM_INSTALL_TIMEOUT_MS, env: withoutServerSecretsEnv(process.env) });
    if (!existsSync(nodeBinary)) {
      throw new ServerError(`nvm finished but ${nodeBinary} is missing.`, { status: 502, code: 'NODE_RUNTIME_STEP_FAILED' });
    }
    const [aliasCmd, aliasArgs] = nvmCommand(nvm, ['alias', 'default', version]);
    await runStep(emit, 'node-default', `Making ${version} nvm's default…`, aliasCmd, aliasArgs,
      { timeoutMs: 60_000, env: withoutServerSecretsEnv(process.env) });
    if (status.pm2.shipped) await installGlobalPm2(emit, nodeBinary, status.pm2.shipped);
    await pinAndRestart({ io, emit, nodeBinary, acknowledgeBusy });
  }, { record: { component: 'Node.js', before: status.node.version, after: version } });
}

const PM2_RESTART_ACTION = 'Restarting the PM2 daemon restarts every app it manages, including apps outside PortOS';

/** Sync the terminal CLI and daemon, or explicitly fill missing daemon privacy settings. */
export async function startPm2Update({ io, acknowledgeBusy = false, applyPrivacy = false }) {
  const status = await getNodeRuntimeStatus();
  const { shipped, cliBehind, daemonStale, daemon } = status.pm2;
  if (!shipped) throw new ServerError('PortOS\'s own pm2 is missing. Run the PortOS update first.', { status: 409, code: 'PM2_MISSING' });
  if (applyPrivacy && !daemon?.privacy) {
    throw new ServerError('Could not read the running PM2 daemon privacy settings. Refresh and try again.', { status: 409, code: 'PM2_PRIVACY_UNAVAILABLE' });
  }
  const applyPm2Privacy = applyPrivacy && daemon.privacy.missing.length > 0;
  const restart = daemonStale || applyPm2Privacy;
  const cliNode = status.node.pinned || process.execPath;
  if (!cliBehind && !restart) {
    throw new ServerError(`pm2 is already on ${shipped}.`, { status: 409, code: 'PM2_CURRENT' });
  }
  if (restart) await assertIdleForRestart({ acknowledgeBusy, action: PM2_RESTART_ACTION });

  return launchJob('pm2-update', io, async (emit) => {
    if (cliBehind) await installGlobalPm2(emit, cliNode, shipped);
    if (restart) {
      await pinAndRestart({ io, emit, nodeBinary: null, acknowledgeBusy, applyPm2Privacy });
    } else {
      emitToOperatorsOn(io, 'portos:node-runtime:changed', { reason: 'pm2-cli' });
    }
  }, { restart, record: { component: 'pm2', before: status.pm2.cli || status.pm2.daemon?.pm2Version || null, after: shipped } });
}

export const __testing = {
  globalPm2Status,
  getStartupStatus,
  resetNodeRuntimeCaches,
  resolveNvm,
  rewriteLaunchAgent,
  summarizeNodeReleases,
};
