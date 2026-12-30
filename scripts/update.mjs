#!/usr/bin/env node
// Self-update the checkout: pull, reconcile dependencies, migrate, build and restart.
import { spawn } from 'node:child_process';
import { accessSync, appendFileSync, closeSync, constants, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { dependencyHash, npmConfigHash, readDependencyHashes, writeDependencyHashes } from './lib/dependencyReceipts.js';
import { dependencyWorkspaces, hasLinkedDependencies, inspectWorkspaceDependencies } from './lib/workspaceDependencies.js';
import { PM2_BIN, PM2_PRIVACY_KEYS } from './lib/pm2Resolve.js';
import { clearDependencyReconcilePending, pendingReconcilePath } from './lib/dependencyReconcile.js';
import { restorePreviousNodePin } from './lib/nodePinRestore.js';
import { prepareWindowsSafeSpawn, resolveWindowsExecutable } from '../server/lib/aiToolkit/internal/windowsSafeSpawn.js';

const root = join(import.meta.dirname, '..');
const windows = process.platform === 'win32';
const updateId = process.env.PORTOS_DEFERRED_UPDATE_ID;
const peerId = process.env.PORTOS_PEER_UPDATE_OPERATION_ID;
const peerTarget = process.env.PORTOS_PEER_UPDATE_TARGET_SHA;
const peerExpected = process.env.PORTOS_PEER_UPDATE_EXPECTED_SHA;
const localHead = updateId && !peerId ? process.env.PORTOS_UPDATE_LOCAL_HEAD : undefined;
const releaseTag = updateId && !peerId ? process.env.PORTOS_UPDATE_RELEASE_TAG : undefined;
const targetCommit = updateId && !peerId ? process.env.PORTOS_UPDATE_TARGET_COMMIT : undefined;
// Only a Node.js update sends this: what to put back if it fails before its install finishes.
const nodeRestore = updateId && !peerId ? process.env.PORTOS_UPDATE_NODE_RESTORE : undefined;
// A supervisor older than the settle flag asks for every manual update to stop first; keep honoring it.
const stopFirst = process.env.PORTOS_UPDATE_STOP_FIRST === '1' || process.env.PORTOS_UPDATE_INTERRUPT === '1';
const settleAfterStop = stopFirst || (!peerId && process.env.PORTOS_UPDATE_SETTLE_STOPPED === '1');
// PM2 would hand these on to the restarted server, and from there to its next update.
if (peerId || updateId) {
  for (const key of ['PORTOS_UPDATE_LOCAL_HEAD', 'PORTOS_UPDATE_RELEASE_TAG', 'PORTOS_UPDATE_TARGET_COMMIT', 'PORTOS_UPDATE_SETTLE_STOPPED', 'PORTOS_UPDATE_NODE_RESTORE']) delete process.env[key];
}
const applyPm2Privacy = !peerId && Boolean(updateId) && process.env.PORTOS_UPDATE_APPLY_PM2_PRIVACY === '1';
if (peerId || updateId) delete process.env.PORTOS_UPDATE_APPLY_PM2_PRIVACY;
const workspaces = dependencyWorkspaces(root);
const coreApps = ['portos-server', 'portos-cos', 'portos-autofixer'];
const retiredApps = ['portos-ui', 'portos-autofixer-ui'];
const browserApp = 'portos-browser';
const dataDir = join(root, 'data');
const updateLog = join(dataDir, 'update.log');
const marker = join(dataDir, 'update-complete.json');
const pendingReconcile = pendingReconcilePath(dataDir);
const vite = join(root, 'client/node_modules/vite/bin/vite.js');
const pm2Local = [process.execPath, PM2_BIN];
const pm2Start = ['start', 'ecosystem.config.cjs', '--only', coreApps.join(',')];
const PM2_PRIVACY_UNVERIFIED = 2;
const signals = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 };
let stopped = false;
// Once true, the native addons match the pulled code and the current Node.
let installed = false;
let signalCode = 0;
let recovering = false;
let restartBlockedByRebase = false;
let logFd;
let entered = false;
let clientStage = null;
// performance.now() readings of the stopped window; null means it has not happened.
let stoppedAt = null;
let startedAt = null;
let answeredAt = null;

process.stdout.on('error', error => { if (error.code !== 'EPIPE') process.exitCode = 1; });
function log(message = '') { if (!process.stdout.destroyed) process.stdout.write(message + '\n'); }
function step(name, status, message) { log(`STEP:${name}:${status}:${message}`); }
function fail(code = 1) { throw Object.assign(new Error('Update command failed'), { updateExitCode: code }); }
function reportStoppedWindow() {
  const sinceStop = at => `${((at - stoppedAt) / 1000).toFixed(1)} s`;
  let line = 'ℹ️  This update did not stop PortOS.';
  if (stoppedAt !== null && startedAt === null) line = '⏱️  Stopped window: PortOS was stopped and has not been started again';
  else if (stoppedAt !== null) {
    const answered = answeredAt === null ? 'but it has not answered' : `${sinceStop(answeredAt)} until it answered`;
    line = `⏱️  Stopped window: ${sinceStop(startedAt)} until PortOS was started again, ${answered}`;
  }
  log(line);
  appendFileSync(logFd, line + '\n');
}
function checkSignal() { if (signalCode && !recovering) fail(signalCode); }

function run(command, args, { cwd = root, output = 'log', checkSignalAfter = true, env = process.env } = {}) {
  if (checkSignalAfter) checkSignal();
  const resolved = resolveWindowsExecutable(command, windows) || command;
  const launch = prepareWindowsSafeSpawn(resolved, args, windows);
  const stdio = output === 'inherit' ? 'inherit'
    : output === 'capture' ? ['ignore', 'pipe', 'pipe']
      : ['ignore', logFd ?? 'ignore', logFd ?? 'ignore'];
  return new Promise(resolve => {
    const child = spawn(launch.command, launch.args, { cwd, stdio, windowsHide: true, env });
    let stdout = '';
    let stderr = '';
    let error;
    child.stdout?.setEncoding('utf8').on('data', value => { stdout += value; });
    child.stderr?.setEncoding('utf8').on('data', value => { stderr += value; });
    child.on('error', failure => { error = failure; });
    child.on('close', (code, signal) => {
      if (error && logFd !== undefined) {
        try { appendFileSync(logFd, `${command}: ${error.message}\n`); } catch { /* preserve the spawn error */ }
      }
      resolve({ code: code ?? signals[signal] ?? 1, stdout: stdout.trimEnd(), stderr: stderr.trimEnd() });
    });
  }).then(result => {
    if (checkSignalAfter) checkSignal();
    return result;
  });
}
const node = (file, ...args) => run(process.execPath, [file, ...args]);
const git = (...args) => run('git', args);
const capture = (command, args, options) => run(command, args, { ...options, output: 'capture' });
const required = async command => { const { code } = await command; if (code) fail(code); };

function executable(command) {
  if (windows) return Boolean(resolveWindowsExecutable(command, true));
  return (process.env.PATH || '').split(delimiter).some(dir => {
    try { accessSync(join(dir || '.', command), constants.X_OK); return true; } catch { return false; }
  });
}

function pm2RecoveryCommand() {
  if (existsSync(pm2Local[1])) return pm2Local;
  if (executable('pm2')) return ['pm2'];
  return null;
}
const pm2 = (...args) => run(pm2Local[0], [...pm2Local.slice(1), ...args]);

async function startCoreApps([command, ...prefix] = pm2Local) {
  const { code } = await run(command, [...prefix, ...pm2Start]);
  if (!code) startedAt ??= performance.now();
  return code;
}

async function serverAnswers() {
  const healthy = !(await node('scripts/verify-server-health.js')).code;
  if (healthy) answeredAt ??= performance.now();
  return healthy;
}

async function recover(code) {
  if (!stopped) return;
  stopped = false;
  // Before anything that can give up on the restart, so a manual start or a reboot gets the old Node too.
  if (nodeRestore && !installed) restorePreviousNodePin(nodeRestore, { root, log });
  if (restartBlockedByRebase) {
    step('restart', 'error', 'Restore the checkout before restarting PortOS');
    return;
  }
  const recoveryCommand = pm2RecoveryCommand();
  if (!recoveryCommand) {
    step('restart', 'error', 'Update failed and PortOS is DOWN');
    log('❌ PM2 is unavailable. Recover with: npm start');
    return;
  }
  const [command, ...prefix] = recoveryCommand;
  log(`⚠️  Update is exiting (status ${code}) with PortOS's apps deleted — restarting them so the install isn't left headless.`);
  step('restart', 'running', "Update failed — restarting PortOS so it isn't left down...");
  if (!(await startCoreApps(recoveryCommand)) && await serverAnswers()) {
    await run(command, [...prefix, 'save']);
    step('restart', 'warning', 'Update failed, but PortOS was restarted');
    log('✅ PortOS is answering /api/system/health again after the failed update.');
  } else {
    step('restart', 'error', 'Update failed and PortOS is DOWN');
    log('❌ PortOS is not answering /api/system/health.');
    log(`    Recover with: ${[command, ...prefix, ...pm2Start].join(' ')}`);
  }
}

async function deleteCoreApps() {
  // Deleting the whole ecosystem also kills the Chrome/CDP session.
  for (const app of [...coreApps, ...retiredApps]) await pm2('delete', app, '--silent');
}

/** The apps PM2 knows, or null when it cannot say. */
async function registeredApps() {
  const { code, stdout } = await capture(pm2Local[0], [...pm2Local.slice(1), 'jlist']);
  if (code) return null;
  try {
    const apps = JSON.parse(stdout);
    return Array.isArray(apps) ? apps : null;
  } catch { return null; }
}

// PM2 starts the apps with this process's PATH. An update that cron, launchd or another program
// starts can have a short one, and PortOS could then no longer find the AI CLIs its agents need.
async function keepServerPath() {
  const server = (await registeredApps())?.find(app => app?.name === 'portos-server');
  const running = server?.pm2_env?.PATH ?? server?.pm2_env?.env?.PATH;
  if (typeof running !== 'string') return;
  const kept = running.split(delimiter).filter(dir => isAbsolute(dir) && existsSync(dir));
  process.env.PATH = [...new Set([...(process.env.PATH || '').split(delimiter), ...kept])].join(delimiter);
}

async function startMissingBrowser() {
  // Preserve even a deliberately stopped browser. Bootstrap only if PM2
  // positively confirms that it has no browser registration.
  const apps = await registeredApps();
  if (apps && !apps.some(app => app?.name === browserApp)) {
    await pm2('start', 'ecosystem.config.cjs', '--only', browserApp);
  }
}

async function stopApps() {
  if (stopped) return;
  await keepServerPath();
  step('pm2-stop', 'running', 'Stopping PortOS apps...');
  // Arm before the first delete. Await its settlement before restarting so a
  // late delete cannot remove a process that the recovery just brought back.
  stopped = true;
  stoppedAt = performance.now();
  await deleteCoreApps();
  step('pm2-stop', 'done', 'Apps stopped');
  log();
  // Only a manual hold can leave abandoned reservations, and they can be judged only once nothing is running.
  if (settleAfterStop) await required(supervisor(['--stopped', updateId || '']));
}

async function syncSubmodules() {
  return (await git('submodule', 'sync', '--recursive')).code
    || (await git('submodule', 'update', '--init', '--recursive')).code;
}

async function repairStaleSubmodules() {
  const { stdout } = await capture('git', ['submodule', 'status', '--recursive']);
  if (!/^[+U-]/m.test(stdout)) return;
  log("🔧 Repairing submodules that are not at the parent checkout's pinned commits...");
  if (await syncSubmodules()) {
    step('git-pull', 'failed', 'Pinned submodule checkout could not be synchronized');
    fail();
  }
}

async function preflight(target) {
  const has = async path => !(await capture('git', ['cat-file', '-e', `${target}:${path}`])).code;
  if (!target || !await has('scripts/checkNodeVersion.js')) return;
  const paths = ['scripts/checkNodeVersion.js'];
  for (const optional of ['package.json', 'scripts/lib']) if (await has(optional)) paths.push(optional);
  const scratch = mkdtempSync(join(tmpdir(), 'portos-node-gate-'));
  const archive = join(scratch, 'gate.tar');
  try {
    if ((await git('archive', `--output=${archive}`, target, ...paths)).code
      || (await run(windows ? 'tar.exe' : 'tar', ['-xf', archive, '-C', scratch])).code) return;
    const out = await capture(process.execPath, ['scripts/checkNodeVersion.js'], { cwd: scratch });
    if (!out.code) return;
    log([out.stdout, out.stderr].filter(Boolean).join('\n'));
    log('❌ Update stopped: upgrade Node.js, then re-run the update. The checkout was left unchanged.');
    step('runtime-preflight', 'failed', 'Unsupported Node.js runtime for the target revision; checkout unchanged');
    fail();
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

async function pullRebasePaths() {
  const { code, stdout } = await capture('git', ['rev-parse', '--path-format=absolute',
    '--git-path', 'REBASE_HEAD', '--git-path', 'rebase-merge', '--git-path', 'rebase-apply']);
  if (code) {
    step('git-pull', 'failed', 'Unable to locate Git rebase state');
    fail(code);
  }
  const paths = stdout.split(/\r?\n/);
  if (paths.some(path => existsSync(path))) {
    restartBlockedByRebase = true;
    step('git-pull', 'failed', 'An existing rebase or patch application must be resolved before updating');
    fail();
  }
  return paths;
}

const contains = async (descendant, ancestor) => !(await capture('git', ['merge-base', '--is-ancestor', ancestor, descendant])).code;

/**
 * The rebase target that installs exactly `commit`, a commit on `upstream`: 'HEAD' when the checkout
 * already has it, null when getting there would rewrite published commits. A fork can hold commits it
 * published itself, so `commit` is a target only when everything HEAD shares with `upstream` is in it.
 */
async function rebaseTargetFor(commit, upstream) {
  if (await contains('HEAD', commit)) return 'HEAD';
  const { stdout: published } = await capture('git', ['merge-base', 'HEAD', upstream]);
  return published && await contains(upstream, commit) && await contains(commit, published) ? commit : null;
}

/**
 * Fetch, then decide which commit a release update installs. Origin's own tag is authoritative: a local
 * tag can be stale or come from another remote.
 * @returns {Promise<{target: string|null, message: string}>} a null target follows origin/main
 */
async function fetchRelease() {
  const ref = `refs/tags/${releaseTag}`;
  const { code, stdout } = await capture('git', ['ls-remote', '--exit-code', 'origin', ref, `${ref}^{}`]);
  // Status 2 is origin's answer that it has no such tag. Any other failure answers nothing, and following
  // origin/main then would install commits this release was never checked for.
  if ((code && code !== 2) || (await git('fetch')).code) {
    step('git-pull', 'failed', `Could not read ${releaseTag} from origin`);
    fail();
  }
  const refs = new Map(stdout.split(/\r?\n/).map(line => line.split('\t').reverse()));
  // An annotated tag lists its commit under the peeled `^{}` name.
  const commit = refs.get(`${ref}^{}`) ?? refs.get(ref);
  if (!commit) return { target: null, message: `Followed origin/main: origin does not carry ${releaseTag}` };
  const target = await rebaseTargetFor(commit, '@{upstream}');
  if (target === 'HEAD') return { target, message: `Checkout already includes ${releaseTag}` };
  if (target) return { target, message: `Installed ${releaseTag}` };
  return { target: null, message: `Followed origin/main: its history has diverged from ${releaseTag}` };
}

/**
 * An automatic main-channel update installs the commit CI passed. Unlike a release it never falls back to
 * origin/main: when the commit cannot be confirmed or reached, the checkout does not move to the tip.
 * @returns {Promise<{target: string, message: string}>}
 */
async function fetchPinnedCommit() {
  const short = targetCommit.slice(0, 10);
  // A repair run names the checked-out commit, which can be local work that origin never saw.
  if (await contains('HEAD', targetCommit)) return { target: 'HEAD', message: `Checkout already includes ${short}` };
  const upstream = 'refs/remotes/origin/main';
  if ((await git('fetch', 'origin')).code || !await contains(upstream, targetCommit)) {
    step('git-pull', 'failed', `Could not confirm ${short} on origin/main`);
    fail();
  }
  const target = await rebaseTargetFor(targetCommit, upstream);
  if (target) return { target, message: `Installed ${short}, the newest commit CI passed` };
  return { target: 'HEAD', message: `Kept the current checkout: its history has diverged from ${short}` };
}

async function pull() {
  const label = releaseTag || targetCommit?.slice(0, 10) || 'latest changes';
  step('git-pull', 'running', localHead ? 'Verifying the existing local revision...' : `Pulling ${label}...`);
  const rebasePaths = peerTarget ? [] : await pullRebasePaths();
  const origin = (await capture('git', ['remote', 'get-url', 'origin'])).stdout;
  if (origin) {
    const safe = `🌐 Pulling from origin: ${origin.replace(/:\/\/[^@/]+@/, '://***@')}`;
    log(safe);
    appendFileSync(logFd, safe + '\n');
  }
  // Best effort, before git takes the next index/submodule lock.
  await node('-e', "import('./server/lib/gitStaleLock.js').then(m => m.clearStaleGitLocksIn('.git')).catch(() => {})");
  const branch = (await capture('git', ['symbolic-ref', '-q', '--short', 'HEAD'])).stdout;
  if (localHead && (!/^[a-f0-9]{40}$/.test(localHead) || branch !== 'main'
    || (await capture('git', ['rev-parse', 'HEAD'])).stdout !== localHead)) {
    step('git-pull', 'failed', 'The local revision changed before reconciliation');
    fail();
  }
  if (targetCommit !== undefined && !/^[0-9a-f]{40}$/.test(targetCommit)) {
    step('git-pull', 'failed', 'Invalid update commit');
    fail();
  }
  await repairStaleSubmodules();
  if ((await git('diff', '--quiet')).code || (await git('diff', '--cached', '--quiet')).code
    || (await capture('git', ['ls-files', '--others', '--exclude-standard'])).stdout) {
    log('❌ Refusing update: checkout has uncommitted changes; commit or restore them first');
    step('git-pull', 'failed', 'Checkout is dirty; no stash was created');
    fail();
  }
  const head = async () => (await capture('git', ['rev-parse', 'HEAD'])).stdout;
  if (peerTarget && (!/^[a-f0-9]{40}$/.test(peerTarget) || !/^[a-f0-9]{40}$/.test(peerExpected || '')
    || branch !== 'main' || await head() !== peerExpected)) {
    step('git-pull', 'failed', 'Peer update evidence changed');
    fail();
  }
  if (localHead) {
    await preflight(localHead);
    step('git-pull', 'done', 'Using the checked-out revision without pulling');
    return null;
  }
  if (branch !== 'main') {
    log(`⚠️  On branch '${branch || 'detached HEAD'}' — switching to main for update`);
    await required(git('checkout', 'main'));
  }
  await repairStaleSubmodules();
  let pinned = null;
  if (releaseTag) pinned = await fetchRelease();
  else if (targetCommit) pinned = await fetchPinnedCommit();
  if (pinned) appendFileSync(logFd, `${pinned.message}\n`);
  else if (!peerTarget) await git('fetch');
  await preflight(peerTarget || pinned?.target
    || (await capture('git', ['rev-parse', '-q', '--verify', '@{upstream}^{commit}'])).stdout);
  const previous = await head();
  if (peerTarget) await required(git('merge', '--ff-only', peerTarget));
  else {
    // Inspect Git's result and finish any rollback before handling a signal.
    // A clean checkout fast-forwards; committed local work is replayed.
    const { code } = await run('git', pinned?.target ? ['rebase', pinned.target] : ['pull', '--rebase'], { checkSignalAfter: false });
    if (code) {
      let message = 'Pull failed; see the update log';
      if (rebasePaths.some(path => existsSync(path))) {
        restartBlockedByRebase = true;
        const abort = await run('git', ['rebase', '--abort'], { checkSignalAfter: false });
        if (abort.code) {
          log(`❌ git rebase --abort failed (status ${abort.code}); see the update log`);
          message = 'Pull conflicted; rebase abort failed';
        } else {
          restartBlockedByRebase = false;
          message = 'Pull conflicted; rebase aborted and checkout restored';
        }
      }
      step('git-pull', 'failed', message);
      fail(code);
    }
    checkSignal();
  }
  step('git-pull', 'done', pinned?.message ?? 'Latest changes pulled');
  return previous;
}

async function checkPulledNode(previous) {
  step('runtime-preflight', 'running', 'Checking Node.js against the updated requirements...');
  if (existsSync(join(root, 'scripts', 'checkNodeVersion.js'))) {
    const out = await capture(process.execPath, ['scripts/checkNodeVersion.js']);
    if (out.code) {
      log([out.stdout, out.stderr].filter(Boolean).join('\n'));
      if (previous && !(await git('cat-file', '-e', `${previous}^{commit}`)).code) {
        if (!(await git('reset', '--hard', previous)).code && !await syncSubmodules()) {
          log('❌ Update stopped: upgrade Node.js, then re-run the update. The checkout was rolled back to the pre-pull revision.');
          step('runtime-preflight', 'failed', 'Unsupported Node.js runtime; checkout rolled back');
        } else {
          log(`❌ Could not roll back to ${previous}. Restore it and its pinned submodules before restarting PortOS.`);
          step('runtime-preflight', 'failed', 'Unsupported Node.js runtime; checkout rollback failed');
        }
      } else {
        log('❌ Update stopped: no pre-pull commit was recorded to roll back to.');
        step('runtime-preflight', 'failed', 'Unsupported Node.js runtime; update stopped');
      }
      fail();
    }
  }
  step('runtime-preflight', 'done', 'Node.js runtime supported');
}

// Lockfiles recorded by ensureLatest() when a fast-forward moved locks but
// left previous === HEAD, so `git diff` cannot see them (#17511, #17606).
function pendingReconcileLockfiles() {
  try {
    const { lockfiles } = JSON.parse(readFileSync(pendingReconcile, 'utf8'));
    if (Array.isArray(lockfiles) && lockfiles.every(path => typeof path === 'string' && path.length)) return lockfiles;
    return null;
  } catch (error) {
    return error.code === 'ENOENT' ? [] : null;
  }
}

/**
 * Decide, without changing anything, which workspaces keep their installed dependencies.
 * @returns {Promise<Array<{cwd: string, label: string, reuse: boolean, reason?: string}>>} a reason asks for a clean install
 */
async function planInstalls(previous) {
  const diff = previous && await capture('git', ['diff', '--name-only', '--no-renames', '-z', previous, 'HEAD']);
  const pending = pendingReconcileLockfiles();
  const known = diff?.code === 0;
  const changed = new Set(known ? diff.stdout.split('\0').filter(Boolean) : []);
  // A fast-forward reconcile can leave an empty diff (previous === HEAD).
  for (const lockfile of pending ?? []) changed.add(lockfile.replaceAll('\\', '/'));
  const forced = new Set((process.env.PORTOS_FORCE_CLEAN_WORKSPACES || '').split(',').filter(Boolean));
  const hashes = readDependencyHashes(root);
  return workspaces.map(workspace => {
    const { dir: cwd, label } = workspace;
    const inputs = ['package.json', 'package-lock.json', '.npmrc']
      .filter(file => changed.has(`${label}/${file}`));
    const hash = dependencyHash(cwd);
    const config = npmConfigHash(cwd);
    const recordedConfig = hashes.npmrc[label];
    const configChanged = recordedConfig !== undefined && recordedConfig !== config;
    const receiptMatches = hash !== null && hashes[label] === hash && (recordedConfig ?? null) === config;
    let reason;
    if (pending === null) reason = 'pending dependency repair could not be read';
    else if (inputs.length) reason = `${inputs.join(' and ')} changed`;
    else if (forced.has(label)) reason = 'clean reinstall forced';
    else if (configChanged || (hashes[label] != null && hashes[label] !== hash)) reason = 'dependency receipt changed';
    else if (receiptMatches) {
      const { issues } = inspectWorkspaceDependencies(workspace);
      if (!issues.length && (label !== 'client' || existsSync(vite))) return { cwd, label, reuse: true };
      reason = 'installed dependency tree could not be verified';
    } else if (!known) reason = 'dependency baseline unknown';
    return { cwd, label, reuse: false, reason };
  });
}

async function install(plan) {
  step('npm-install', 'running', 'Checking workspace dependencies...');
  for (const { cwd, label, reuse, reason } of plan) {
    if (reuse) {
      log(`✅ Reusing verified deps (${label})`);
      continue;
    }
    const clean = () => rmSync(join(cwd, 'node_modules'), { recursive: true, force: true });
    if (reason) {
      log(`🧹 ${label} ${reason} in this update — clean reinstall (wiping node_modules)`);
      clean();
    }
    log(`📦 Installing deps (${label})...`);
    const npmInstall = () => run('npm', ['install', '--no-save'], { cwd });
    if ((await npmInstall()).code) {
      log(`⚠️  npm install failed for ${label} — cleaning node_modules and retrying...`);
      clean();
      if ((await npmInstall()).code) {
        log(`❌ npm install failed for ${label} after retry`);
        fail();
      }
    }
  }
  log('🔧 Rebuilding trusted native dependencies...');
  await required(node('scripts/trusted-rebuilds.js', 'server'));
  if (!existsSync(vite)) {
    log('❌ Critical dependency missing: client/node_modules/vite. Try npm run install:all.');
    fail();
  }
  // Preserve pending repair evidence until the install receipts are in place.
  writeDependencyHashes(root);
  clearDependencyReconcilePending(dataDir);
  const installed = plan.filter(({ reuse }) => !reuse).length;
  step('npm-install', 'done', installed ? `Dependencies installed in ${installed} of ${workspaces.length} workspaces` : 'Verified existing workspace dependencies');
}

// Runs while PortOS is still online, before any install: these scripts must not need node_modules.
async function prepareHost() {
  step('setup', 'running', 'Running setup...');
  await required(node('scripts/setup-browser.js'));
  await node('scripts/setup-ghostty.js');
  step('setup', 'done', 'Setup complete');
  step('network-setup', 'running', 'Checking Tailscale, MagicDNS, and HTTPS...');
  await required(node('scripts/setup-cert.js'));
  const summary = await capture(process.execPath, ['scripts/setup-guide.js', '--summary']);
  if (summary.stderr) appendFileSync(logFd, summary.stderr + '\n');
  step('network-setup', 'done', summary.stdout.replace(/\r?\n/g, ' ') || 'Network setup checked');
  step('ffmpeg', 'running', 'Checking ffmpeg...');
  const ffmpegPresent = executable('ffmpeg');
  if (windows || !ffmpegPresent) await node('scripts/ensure-ffmpeg.js', '--non-interactive');
  step('ffmpeg', 'done', executable('ffmpeg') ? (!windows && !ffmpegPresent ? 'ffmpeg installed' : 'ffmpeg present')
    : 'ffmpeg unavailable (media/video features degraded)');
  const python = join(homedir(), '.portos', 'venv-muscriptor', 'bin', 'python3');
  let hasMuscriptor = false;
  if (process.platform === 'darwin' && process.arch === 'arm64') {
    try { accessSync(python, constants.X_OK); hasMuscriptor = true; } catch { /* the runtime is opt-in */ }
  }
  if (hasMuscriptor && (await run(python, ['scripts/ml/transcribe_muscriptor.py', '--check-runtime'])).code) {
    step('muscriptor', 'running', 'Refreshing the MuScriptor MIDI runtime...');
    const pip = await run(python, ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--require-hashes', '--no-deps', '--only-binary', ':all:',
      '-r', 'scripts/ml/requirements/requirements-muscriptor-mlx.lock.txt']);
    const refreshed = !pip.code && !(await run(python, ['scripts/ml/transcribe_muscriptor.py', '--check-runtime'])).code;
    step('muscriptor', 'done', refreshed ? 'MuScriptor MIDI runtime refreshed' : 'MuScriptor refresh failed (see update log for the repair command)');
  }
  step('slash-do', 'running', 'Installing/updating slash-do commands...');
  await node('scripts/install-slashdo.js');
  step('slash-do', 'done', 'slash-do commands installed/updated');
}

async function buildClient() {
  step('build', 'running', 'Building client...');
  clientStage = mkdtempSync(join(root, 'client', '.dist-stage-'));
  if ((await node('scripts/publish-client-build.js', '--build-only', clientStage)).code) {
    step('build', 'error', stopped ? 'Client build failed' : 'Client build failed; PortOS keeps running the previous version');
    fail();
  }
  step('build', 'done', 'Client built');
}

// The served client changes only while the server is stopped, so no new page talks to the old server.
async function publishClient() {
  step('publish', 'running', 'Publishing client...');
  await required(node('scripts/publish-client-build.js', '--publish-only', clientStage));
  step('publish', 'done', 'Client published');
}

async function migrateData() {
  step('data-setup', 'running', 'Preparing data and database...');
  for (const script of ['setup-data.js', 'setup-db.js']) await required(node(`scripts/${script}`));
  step('data-setup', 'done', 'Data and database ready');
  step('migrations', 'running', 'Running data migrations...');
  if (existsSync(join(root, 'scripts/run-migrations.js'))) await required(node('scripts/run-migrations.js'));
  step('migrations', 'done', 'Migrations complete');
}

async function repairDaemonPrivacy() {
  step('pm2-privacy', 'running', 'Applying PM2 privacy settings and restarting the daemon...');
  const { getDaemonPrivacyEnv } = await import('../server/services/pm2.js');
  const before = await getDaemonPrivacyEnv();
  if (!before) return 'Could not read the running PM2 daemon privacy settings before restart.';
  const expected = Object.fromEntries(PM2_PRIVACY_KEYS.map(key => [key, before[key] ?? process.env[key] ?? 'true']));
  const { code } = await run(process.execPath, [PM2_BIN, 'update'], { env: { ...process.env, ...expected } });
  const after = await getDaemonPrivacyEnv();
  if (code || !after || PM2_PRIVACY_KEYS.some(key => !Object.hasOwn(after, key) || after[key] !== expected[key])) {
    return 'Could not verify both PM2 daemon privacy settings after restart.';
  }
  step('pm2-privacy', 'done', 'Verified both PM2 daemon privacy settings.');
  return null;
}

async function restart() {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const version = typeof pkg.version === 'string' && pkg.version.trim();
  if (!version) { log('❌ Failed to determine package version from package.json'); fail(); }
  const privacyError = applyPm2Privacy ? await repairDaemonPrivacy() : null;
  if (!privacyError) {
    const temporary = marker + '.tmp';
    writeFileSync(temporary, JSON.stringify({ version, completedAt: new Date().toISOString() }));
    renameSync(temporary, marker);
  }
  step('restart', 'running', 'Starting PortOS...');
  try {
    // `pm2 update` brings back the apps stopApps() deleted. Without it they are still gone, and
    // deleting them again only keeps PortOS offline longer.
    let resurrected = applyPm2Privacy;
    if (!applyPm2Privacy && !(await node('scripts/pm2-daemon-refresh.js')).code) {
      await pm2('update');
      resurrected = true;
    }
    if (resurrected) await deleteCoreApps();
    const code = await startCoreApps();
    if (code) fail(windows ? code : 1);
    await startMissingBrowser();
  } catch (error) {
    rmSync(marker, { force: true });
    throw error;
  }
  stopped = false;
  await pm2('save');
  step('restart', 'done', 'PortOS started');

  step('verify', 'running', 'Verifying PortOS came back...');
  if (await serverAnswers()) {
    step('verify', 'done', 'PortOS is answering /api/system/health');
    return privacyResult(privacyError);
  }
  log('⚠️  PortOS did not answer /api/system/health after the restart — re-running pm2 start');
  await startCoreApps();
  if (await serverAnswers()) {
    step('verify', 'done', 'PortOS recovered after a second pm2 start');
    log('✅ PortOS recovered after a second pm2 start');
    return privacyResult(privacyError);
  }
  step('verify', 'warning', 'PortOS is not answering /api/system/health');
  log('❌ PortOS is STILL not answering /api/system/health.');
  log(`    Recover with: ${[...pm2Local, ...pm2Start].join(' ')}`);
  return 1;
}

function privacyResult(error) {
  if (!error) return 0;
  step('pm2-privacy', 'error', error);
  return PM2_PRIVACY_UNVERIFIED;
}

const supervisor = (args, options) => run(process.execPath, ['scripts/deferred-update.mjs', ...args], { output: 'inherit', ...options });

async function main() {
  if (!peerId && !updateId) return (await supervisor(process.argv.slice(2))).code;
  if (peerId) await required(supervisor(['--peer-enter', peerId]));
  else {
    // If a signal arrives while admission is publishing our PID, first learn
    // whether it committed. A committed admission always needs a terminal row.
    checkSignal();
    await required(supervisor(['--enter', updateId, String(process.pid)], { checkSignalAfter: false }));
    entered = true;
    checkSignal();
  }
  mkdirSync(dataDir, { recursive: true });
  logFd = openSync(updateLog, 'w');
  log('===================================\n  PortOS Update\n===================================\n');
  // Do not let npm repair a CoS worktree whose dependencies are symlinked to a
  // live checkout, even when no manifest changed and no clean install is due.
  if (workspaces.some(({ dir }) => hasLinkedDependencies(dir))) {
    log('❌ Refusing update: node_modules is linked to another checkout.');
    fail();
  }
  if (stopFirst) {
    // Reject known rebase state before stopping a healthy install. Keep the
    // pull-time check too: the checkout can change during shutdown.
    if (!peerTarget) await pullRebasePaths();
    await stopApps();
  }
  const previous = await pull();
  step('submodules', 'running', 'Synchronizing and updating submodules...');
  const submoduleStatus = await syncSubmodules();
  if (submoduleStatus) fail(submoduleStatus);
  step('submodules', 'done', 'Submodules updated');
  await checkPulledNode(previous);
  // Do everything that needs neither stopped apps nor new packages first: a failure here leaves the
  // running server and its client as they are.
  const { stdout: targetCommit } = await capture('git', ['rev-parse', 'HEAD']);
  const plan = await planInstalls(previous);
  const buildEarly = plan.every(({ reuse }) => reuse);
  await prepareHost();
  if (buildEarly) await buildClient();
  if ((await capture('git', ['rev-parse', 'HEAD'])).stdout !== targetCommit) {
    step('pm2-stop', 'error', 'The checkout changed while the update was prepared; start the update again');
    fail();
  }
  await stopApps();
  await install(plan);
  installed = true;
  await migrateData();
  if (!buildEarly) await buildClient();
  await publishClient();
  const outcome = await restart();
  await node('scripts/open-ui-in-browser.js');
  const message = !outcome ? '✅ Update Complete!' : outcome === PM2_PRIVACY_UNVERIFIED
    ? '⚠️  PortOS is back, but PM2 privacy repair could not be verified.'
    : '⚠️  Update applied, but PortOS is DOWN';
  log(`===================================\n  ${message}\n===================================\n`);
  const reports = [['scripts/print-access-url.js']];
  if (!outcome) reports.push(['scripts/setup-guide.js', '--updated-build', targetCommit]);
  for (const args of reports) {
    const { stdout } = await capture(process.execPath, args);
    if (stdout) log(stdout + '\n');
  }
  return outcome;
}

for (const [signal, code] of Object.entries(signals)) process.on(signal, () => { signalCode ||= code; });
let result = 1;
try {
  result = await main();
} catch (error) {
  result = error.updateExitCode || 1;
  if (!error.updateExitCode) log(`❌ Update stopped: ${error.message}`);
} finally {
  recovering = true;
  result = signalCode || result;
  try { if (stopped) await recover(result || 1); }
  catch (error) { log(`❌ PortOS restart attempt failed: ${error.message}`); }
  if (entered) {
    const terminal = await supervisor(['--terminal', updateId, String(process.pid), String(result)]).catch(() => ({ code: 1 }));
    if (terminal.code && !result) result = terminal.code;
  }
  // The outcome is settled: neither a locked stage folder nor a full disk may change the exit status.
  try {
    if (clientStage) rmSync(clientStage, { recursive: true, force: true });
    if (logFd !== undefined) reportStoppedWindow();
  } catch (error) { log(`⚠️  Update cleanup is incomplete: ${error.message}`); }
  if (logFd !== undefined) closeSync(logFd);
}
process.exitCode = result;
