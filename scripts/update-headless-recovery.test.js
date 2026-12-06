// test-memo: git-fixture — git only runs in temporary repositories created for this suite.
import { safeFailureReason } from './lib/fidelityDiagnostic.js';
import { writeDependencyHashes } from './lib/dependencyReceipts.js';
import { installUpdateTestSupervisor } from './lib/updateTestSupervisor.js';
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { spawn, execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync, chmodSync, rmSync, symlinkSync, renameSync } from 'fs';
import { join, dirname, delimiter } from 'path';
import { createMaintenanceAdmission } from '../server/lib/maintenanceAdmission.js';
import { fileURLToPath, pathToFileURL } from 'url';
import * as gitProcess from '../server/lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../server/lib/gitTestRepo.js';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const WINDOWS = process.platform === 'win32';
const SHIM = WINDOWS ? 'update.ps1' : 'update.sh';
const ecosystem = JSON.parse(execFileSync(process.execPath, ['-p',
  'JSON.stringify(require(process.argv[1]).apps.map(x => x.name))', join(REPO_ROOT, 'ecosystem.config.cjs'),
], { encoding: 'utf8' }));
const productionApps = ecosystem.filter(name => !['portos-ui', 'portos-browser'].includes(name)).join(',');

// Everything update.sh shells out to between the pm2 delete and the pm2 start.
// Stubbing them lets the success path run end to end offline, which is the only
// way to prove the exit trap does NOT start the apps a second time.
const STUB_SCRIPTS = [
  'setup-data.js', 'setup-db.js', 'setup-browser.js', 'setup-ghostty.js',
  'setup-cert.js', 'setup-guide.js', 'run-migrations.js',
  'verify-server-health.js', 'print-access-url.js', 'open-ui-in-browser.js',
  'ensure-ffmpeg.js', 'install-slashdo.js'
];

const WINDOWS_FIXTURE_CONCURRENCY_CAP = 2;
const MIN_FIXTURE_CONCURRENCY = 2;
const DEFAULT_WORKER_BUDGET = 4;
const SHARED_SETUP_HOOK_TIMEOUT_MS = 180000;
const SHARED_SETUP_DEADLINE_MS = 165000;
const SHARED_SETUP_DRAIN_MS = 10000;

function parsePositiveInt(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 ? value : null;
  return /^[1-9]\d*$/.test(String(value ?? '')) ? Number(value) : null;
}

function resolveFixtureConcurrency({
  platform = process.platform,
  env = process.env,
  configuredMaxWorkers = globalThis.__vitest_worker__?.config?.maxWorkers,
} = {}) {
  // Vitest's worker cap does not limit the Git brokers and updater children
  // inside this worker. Bound internal fan-out to the active test worker budget
  // (retaining Windows' proven cap of 2, #19092 / #21804), with a floor of 2 so
  // 16 I/O-bound updater fixtures still finish inside the 180s setup deadline
  // when pregate lowers Vitest itself to 1 worker under heavy macOS host load.
  if (platform === 'win32') return WINDOWS_FIXTURE_CONCURRENCY_CAP;
  const budgets = [DEFAULT_WORKER_BUDGET];
  const envBudget = parsePositiveInt(env.CI ? env.PORTOS_CI_MAX_WORKERS : env.PORTOS_PREGATE_MAX_WORKERS);
  const configured = parsePositiveInt(configuredMaxWorkers);
  if (envBudget !== null) budgets.push(envBudget);
  if (configured !== null) budgets.push(configured);
  return Math.max(MIN_FIXTURE_CONCURRENCY, Math.min(...budgets));
}

function abortError(message) {
  return Object.assign(new Error(message), { name: 'AbortError' });
}

function fixtureEvidence(message, scratch) {
  const redacted = message.replaceAll(scratch, '<sandbox>').replaceAll(scratch.replaceAll('\\', '/'), '<sandbox>');
  return safeFailureReason(redacted) || '<empty>';
}

async function setupGit(stage, args, { scratch, repo }, { onStage, signal } = {}) {
  onStage?.(`${stage} (git ${args.join(' ')})`);
  const failure = `Updater fixture setup (${stage}, git ${args.join(' ')})`;
  let result;
  try {
    result = await gitProcess.execGit(args, repo, { ignoreExitCode: true, maxBuffer: 64 * 1024, signal });
  } catch (error) {
    if (signal?.aborted && error?.name === 'AbortError') throw error;
    throw new Error(`${failure}: ${fixtureEvidence(error.message, scratch)}`);
  }
  const { exitCode, signal: exitSignal, stdout, stderr } = result;
  if (exitCode !== 0) {
    throw new Error(`${failure}: exitCode=${exitCode}; signal=${exitSignal ?? 'none'}; stdout=${fixtureEvidence(stdout, scratch)}; stderr=${fixtureEvidence(stderr, scratch)}`);
  }
  return stdout.trim();
}

/**
 * A throwaway checkout of update.sh with `npm`, `npx` and `pm2` shimmed, so the
 * assertions below are what the script actually does to PM2 rather than a grep
 * for the guard's source text. The rationale for the guard itself lives with it
 * in update.sh.
 *
 * @param {{origin?: boolean, failAfterDelete?: boolean, npmShim?: string,
 *   forceClean?: boolean, pm2OnPath?: boolean, withoutPathPm2?: boolean, healthy?: boolean}} options
 *   origin:false leaves the checkout with no upstream, so the git-pull step
 *   fails before anything is deleted. failAfterDelete fails the first step AFTER
 *   the pm2 delete that does not also wipe node_modules. npmShim selects whether
 *   `npm` succeeds ('ok') or fails ('fail', triggering cleanup and a retry).
 *   forceClean wipes server node_modules regardless of the diff. pm2OnPath
 *   supplies a fixture PM2 for recovery after that wipe. withoutPathPm2 hides
 *   host PM2 installations. healthy:false makes the health probe fail.
 */
async function makeSandbox({ origin = true, onStage, signal, ...options } = {}) {
  const sandbox = await makeGitSandbox({ origin, prefix: 'portos-update-guard-', onStage, signal });
  try {
    return await populateSandbox(sandbox, options, { onStage, signal });
  } catch (error) {
    // The caller never receives a failed allocation. The sandbox teardown checks
    // that Git has settled before removing it.
    try {
      await destroyGitSandbox(sandbox.scratch);
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Updater fixture setup and cleanup failed');
    }
    throw error;
  }
}

async function populateSandbox(sandbox, {
  failAfterDelete = true, npmShim = 'ok',
  forceClean = false, pm2OnPath = false, withoutPathPm2 = false, healthy = true, stallDelete = false, nodeVersion = null, originAhead = false, peerTarget = false, aheadRefusesInCheckout = false, unknownPrevious = false, withoutDeps = false, pm2StartFailure = false,
  lockfileOnly = false, pendingLockfiles = null, verified = false, configOnly = false,
  privacyDrift = false, omitAfterRestart = false, browserStatus = 'online',
}, setupContext = {}) {
  const { onStage, signal } = setupContext;
  if (signal?.aborted) throw abortError('Updater fixture setup aborted');
  onStage?.('write fixture files');
  const { scratch, repo } = sandbox;
  const bin = join(scratch, 'bin');
  const calls = join(scratch, 'pm2-calls.log');
  const npxCalls = join(scratch, 'npx-calls.log');
  const releaseFile = join(scratch, 'pm2-delete-stalled');
  const optionalCalls = join(scratch, 'optional-calls.log');
  const dependencyCalls = join(scratch, 'dependency-calls.log');
  const daemonEnv = join(scratch, 'pm2-privacy.json');

  mkdirSync(bin, { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  if (!withoutDeps) mkdirSync(join(repo, 'server', 'node_modules', 'pm2', 'bin'), { recursive: true });

  installUpdateTestSupervisor(repo, { traceDir: lockfileOnly ? scratch : null, browserRunning: browserStatus === 'online' });
  for (const file of ['update.sh', 'update.ps1', 'scripts/update.mjs', 'scripts/lib/dependencyReceipts.js', 'scripts/lib/dependencyReconcile.js',
    'scripts/lib/workspaceDependencies.js', 'scripts/lib/pm2Resolve.js', 'server/lib/pm2Privacy.js', 'server/lib/aiToolkit/internal/windowsSafeSpawn.js']) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(join(REPO_ROOT, file), join(repo, file));
  }
  if (!WINDOWS) chmodSync(join(repo, SHIM), 0o755);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'sandbox', version: '0.0.0', type: 'module' }));
  writeFileSync(join(repo, 'ecosystem.config.cjs'), 'module.exports = { apps: [] };\n');
  // Mirror the production ignore rule so update.sh's own runtime log does not
  // turn an otherwise clean synthetic checkout into a dirty one.
  writeFileSync(join(repo, '.gitignore'), 'data/*\nnode_modules/\n');

  // Records every pm2 invocation the script makes, in order. When stallDelete is
  // set the first `delete` call logs and then BLOCKS until the test deletes the
  // release file, so a signal can be delivered while the delete is still running —
  // the window a latch armed after the delete would miss. Only the first: the
  // updater runs several, and a signal that lands after the release but before the
  // next one spawns would leave that one blocked with nobody to release it.
  if (!withoutDeps) {
    writeFileSync(join(repo, 'server', 'node_modules', 'pm2', 'package.json'), JSON.stringify({ name: 'pm2', version: '0.0.0' }));
    writeFileSync(
      join(repo, 'server', 'node_modules', 'pm2', 'bin', 'pm2'),
      `const fs = require('fs');
const args = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(calls)}, args + '\\n');
if (args === 'jlist') {
  const status = ${JSON.stringify(browserStatus)};
  console.log(JSON.stringify(status === 'missing' ? [] : [{ name: 'portos-browser', pm2_env: { status } }]));
}
if (${privacyDrift} && args === 'update') {
  const { PM2_DISABLE_VERSION_CHECK, PM2_DISCRETE_MODE } = process.env;
  fs.writeFileSync(${JSON.stringify(daemonEnv)}, JSON.stringify({
    PM2_DISABLE_VERSION_CHECK: ${omitAfterRestart} ? undefined : PM2_DISABLE_VERSION_CHECK,
    PM2_DISCRETE_MODE,
  }));
}
if (${stallDelete} && args.startsWith('delete portos-server')) {
  const release = ${JSON.stringify(releaseFile)};
  fs.writeFileSync(release, 'stalled');
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (fs.existsSync(release)) Atomics.wait(sleep, 0, 0, 30);
}
if (${pm2StartFailure} && args.startsWith('start') && !fs.existsSync(${JSON.stringify(join(scratch, 'pm2-start-once'))})) {
  fs.writeFileSync(${JSON.stringify(join(scratch, 'pm2-start-once'))}, '');
  process.exitCode = 1;
}
`
    );
  }

  // The REAL runtime gate (the pulled target's own copy), so the preflight
  // exercises the shared requirement rather than a stub with a copied floor.
  mkdirSync(join(repo, 'scripts', 'lib'), { recursive: true });
  copyFileSync(join(REPO_ROOT, 'scripts', 'checkNodeVersion.js'), join(repo, 'scripts', 'checkNodeVersion.js'));
  copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'directInvocation.js'), join(repo, 'scripts', 'lib', 'directInvocation.js'));
  // Make the interpreter report an older runtime to that gate (and only to it).
  let nodeOptions = '';
  if (nodeVersion) {
    const preload = join(scratch, 'fake-node-version.mjs');
    writeFileSync(preload, `Object.defineProperty(process.versions, 'node', { value: ${JSON.stringify(nodeVersion)} });\n`);
    nodeOptions = `--import=${pathToFileURL(preload).href}`;
  }

  writeFileSync(join(repo, 'scripts', 'SLASHDO_VERSION'), '0.0.0\n');
  const record = (value, exitCode) => `import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(dependencyCalls)}, ${JSON.stringify(value + '\n')}); process.exit(${exitCode});\n`;
  writeFileSync(join(repo, 'scripts', 'trusted-rebuilds.js'), record('rebuild server', failAfterDelete ? 1 : 0));
  for (const stub of STUB_SCRIPTS) {
    const optional = ['ensure-ffmpeg.js', 'install-slashdo.js'].includes(stub);
    // Executed by the real Node process, not a simulated updater step.
    writeFileSync(join(repo, 'scripts', stub), optional ?
      `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(optionalCalls)}, ${JSON.stringify(stub + '\n')}); process.exit(1);\n`
      : 'process.exit(0);\n');
  }
  writeFileSync(join(repo, 'scripts', 'setup-guide.js'), `
    if (process.argv[2] === '--updated-build') {
      console.log('Post-health setup hook ' + process.argv[3]);
      process.exit(1); // advisory failure cannot change a healthy update's outcome
    }
  `);
  writeFileSync(join(repo, 'scripts', 'verify-server-health.js'), record('health', healthy ? 0 : 1));
  // Non-zero means "the daemon is already ours", which skips the co-located
  // `pm2 update` restart — the branch a healthy install takes.
  writeFileSync(join(repo, 'scripts', 'pm2-daemon-refresh.js'), 'process.exit(1);\n');
  if (privacyDrift) {
    const pm2Dir = join(repo, 'server', 'node_modules', 'pm2');
    const entry = join(pm2Dir, 'lib', 'Daemon.js');
    mkdirSync(dirname(entry), { recursive: true });
    writeFileSync(entry, '');
    writeFileSync(daemonEnv, JSON.stringify({ PM2_DISCRETE_MODE: 'operator-override' }));
    copyFileSync(join(REPO_ROOT, 'scripts', 'pm2-daemon-refresh.js'), join(repo, 'scripts', 'pm2-daemon-refresh.js'));
    writeFileSync(join(pm2Dir, 'index.js'), `
      const { readFileSync } = require('node:fs');
      const { join } = require('node:path');
      const report = () => ({
        argv: [join(__dirname, 'lib', 'Daemon.js')],
        pm2_version: '0.0.0',
        node_version: process.versions.node,
        env: JSON.parse(readFileSync(${JSON.stringify(daemonEnv)}, 'utf8')),
      });
      module.exports = { report, connect: (done) => done(null), disconnect() {},
        Client: { executeRemote: (method, arg, done) => done(null, report()) } };
    `);
    mkdirSync(join(repo, 'server', 'services'), { recursive: true });
    writeFileSync(join(repo, 'server', 'services', 'pm2.js'), `
      import pm2 from '../node_modules/pm2/index.js';
      export const getDaemonPrivacyEnv = async () => pm2.report().env;
    `);
  }

  // The workspaces safe_install cd's into, and the dependency it sanity-checks.
  for (const ws of ['client', 'server']) {
    mkdirSync(join(repo, ws), { recursive: true });
    writeFileSync(join(repo, ws, 'package.json'), JSON.stringify({ name: ws, version: '0.0.0', type: 'module' }));
  }
  mkdirSync(join(repo, 'client', 'node_modules', 'vite', 'bin'), { recursive: true });
  writeFileSync(join(repo, 'client', 'node_modules', 'vite', 'bin', 'vite.js'), '');

  const packages = {
    client: ['vite'],
    server: ['pg', 'pm2'],
  };
  if (verified) {
    for (const [label, names] of Object.entries(packages)) {
      const dir = join(repo, label);
      const locked = { '': { name: label, version: '0.0.0' } };
      for (const name of names) {
        const path = `node_modules/${name}`;
        locked[path] = { version: '0.0.0' };
        mkdirSync(join(dir, path), { recursive: true });
        writeFileSync(join(dir, path, 'package.json'), JSON.stringify({ name, version: '0.0.0' }));
      }
      writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: locked }));
      writeFileSync(join(dir, '.npmrc'), 'ignore-scripts=true\n');
    }
    writeDependencyHashes(repo);
  }

  // Record the npm subprocess's actual cwd and arguments. Restore wiped trees
  // for verified cases so the real update can continue through build and PM2.
  const npmScript = join(scratch, 'npm-shim.mjs');
  const pm2Fixture = verified ? readFileSync(join(repo, 'server', 'node_modules', 'pm2', 'bin', 'pm2'), 'utf8') : '';
  const npmCode = npmShim === 'fail' ? 1 : 0;
  writeFileSync(npmScript, `
    import { appendFileSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
    import { basename, dirname, join } from 'node:path';
    const args = process.argv.slice(2);
    const dir = process.cwd();
    const name = basename(dir);
    const label = ['client', 'server'].includes(name) ? name : 'root';
    appendFileSync(${JSON.stringify(dependencyCalls)}, label + ' ' + args.join(' ') + ${JSON.stringify('\n')});
    if (${verified && npmCode === 0} && args[0] === 'install') {
      const { packages } = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8'));
      const write = (rel, value) => {
        const path = join(dir, rel);
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, value);
      };
      for (const [path, pkg] of Object.entries(packages)) {
        if (path) write(join(path, 'package.json'), JSON.stringify(pkg));
      }
      if (label === 'client') write('node_modules/vite/bin/vite.js', '');
      if (label === 'server') write('node_modules/pm2/bin/pm2', ${JSON.stringify(pm2Fixture)});
    }
    process.exit(${npmCode});
  `);
  const shim = (name, posixBody, windowsBody) => {
    const path = join(bin, WINDOWS ? `${name}.cmd` : name);
    writeFileSync(path, WINDOWS ? `@echo off\r\n${windowsBody}\r\n` : `#!/bin/sh\n${posixBody}\n`);
    if (!WINDOWS) chmodSync(path, 0o755);
  };
  shim('npm', `exec ${JSON.stringify(process.execPath)} ${JSON.stringify(npmScript)} "$@"`,
    `"${process.execPath}" "${npmScript}" %*\r\nexit /b %errorlevel%`);
  writeFileSync(npxCalls, '');
  shim('npx', `printf '%s\\n' "$*" >> ${JSON.stringify(npxCalls)}\nexit 1`,
    `echo %*>>"${npxCalls}"\r\nexit /b 1`);
  if (withoutPathPm2) {
    // Keep Node reachable when the host put its PM2 shim beside Node.
    shim('node', `exec ${JSON.stringify(process.execPath)} "$@"`, `"${process.execPath}" %*\r\nexit /b %errorlevel%`);
  }
  // The success case is the only one that runs past trusted-rebuilds, so it
  // reaches update.sh's ffmpeg step — which on a machine without ffmpeg would
  // run a real `brew install`, or on Linux CI a passwordless `sudo apt-get
  // install` that mutates the runner. update.sh only probes `command -v`.
  shim('ffmpeg', 'exit 0', 'exit /b 0');
  // A pm2 the recovery can still reach after safe_install wipes the local one.
  if (pm2OnPath) {
    shim('pm2', `printf '%s\\n' "$*" >> ${JSON.stringify(calls)}`,
      `echo %*>>"${calls}"\r\nexit /b 0`);
  }

  // The updater now refuses dirty checkouts instead of stashing them. Commit
  // the synthetic fixture so this test still exercises the headless recovery
  // window rather than the dirty-checkout guard.
  await setupGit('stage fixture', ['add', '.'], sandbox, setupContext);
  await setupGit('commit fixture', ['commit', '-m', 'fixture'], sandbox, setupContext);

  // Leave the upstream one commit ahead of the checkout, so the update has a real
  // pull to perform and a refusal can be shown to have left HEAD where it was.
  let aheadSha = null;
  if (originAhead) {
    if (lockfileOnly) {
      const file = join(repo, 'client', 'package-lock.json');
      const lock = JSON.parse(readFileSync(file, 'utf8'));
      lock.packages['node_modules/vite'].version = '0.0.1';
      writeFileSync(file, JSON.stringify(lock));
    } else if (configOnly) {
      writeFileSync(join(repo, 'client', '.npmrc'), 'ignore-scripts=true\nprefer-offline=true\n');
    } else {
      writeFileSync(join(repo, 'ahead.txt'), 'ahead\n');
    }
    if (aheadRefusesInCheckout) {
      // Passes when the pre-pull archive evaluates it (ahead.txt is not
      // archived) and refuses once the pull has put ahead.txt in the checkout —
      // the post-pull gate catching a revision the pre-check let through.
      writeFileSync(join(repo, 'scripts', 'checkNodeVersion.js'),
        "import { existsSync } from 'fs';\nif (existsSync('ahead.txt')) { console.error('Node.js ^99.0.0 required'); process.exit(1); }\n");
    }
    await setupGit('stage upstream changes', ['add', '-A'], sandbox, setupContext);
    await setupGit('commit upstream changes', ['commit', '-m', 'ahead'], sandbox, setupContext);
    aheadSha = await setupGit('read upstream revision', ['rev-parse', 'HEAD'], sandbox, setupContext);
    await setupGit('push upstream changes', ['push', 'origin', 'main'], sandbox, setupContext);
    await setupGit('restore fixture revision', ['reset', '--hard', 'HEAD~1'], sandbox, setupContext);
  }
  const headSha = await setupGit('read fixture revision', ['rev-parse', 'HEAD'], sandbox, setupContext);
  const flags = [];
  if (!WINDOWS) {
    // A host may have ffmpeg under /usr/bin: avoid invoking the system
    // installer while still exercising the optional helper's real dispatch.
    const preload = join(scratch, 'ffmpeg-fixture.mjs');
    writeFileSync(preload, `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      if (process.argv[1]?.endsWith('update.mjs')) {
        const access = fs.accessSync;
        fs.accessSync = (path, ...args) => {
          if (String(path).endsWith('/ffmpeg')) throw Error('ffmpeg is absent in this fixture');
          return access(path, ...args);
        };
        syncBuiltinESMExports();
      }
    `);
    flags.push(`--import=${pathToFileURL(preload).href}`);
  }
  if (lockfileOnly) {
    const preload = join(scratch, 'trace-updater-exit.mjs');
    writeFileSync(preload, `
      import { basename } from 'node:path';
      import { writeFileSync } from 'node:fs';
      if (basename(process.argv[1] ?? '') === 'update.mjs') {
        process.on('exit', code => writeFileSync(${JSON.stringify(join(scratch, 'updater-exit'))}, String(code)));
      }
    `);
    flags.push(`--import=${pathToFileURL(preload).href}`);
  }
  if (nodeOptions) flags.push(nodeOptions);
  if (unknownPrevious) {
    const preload = join(scratch, 'unknown-previous.mjs');
    writeFileSync(preload, `
      import imports from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      import { basename } from 'node:path';
      const spawn = imports.spawn;
      imports.spawn = (cmd, args, options) => /^git(?:[.]exe)?$/i.test(basename(cmd)) && args.join(' ') === 'rev-parse HEAD'
        ? spawn(process.execPath, ['-e', 'process.exitCode = 1'], options) : spawn(cmd, args, options);
      syncBuiltinESMExports();
    `);
    flags.push(`--import=${pathToFileURL(preload).href}`);
  }
  if (withoutDeps) rmSync(join(repo, 'client', 'node_modules'), { recursive: true, force: true });
  const place = (rel, content) => {
    const path = join(repo, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  if (lockfileOnly) {
    place('client/node_modules/stale-lockfile', 'stale');
    place('server/node_modules/keep-server', 'keep');
    place('node_modules/keep-root', 'keep');
  }
  if (pendingLockfiles) {
    place('server/node_modules/stale-pending', 'stale');
    place('client/node_modules/keep-client', 'keep');
    place('node_modules/keep-root', 'keep');
    place('data/dependency-reconcile-pending.json', JSON.stringify({
      lockfiles: pendingLockfiles,
      recordedAt: '2026-01-01T00:00:00.000Z'
    }));
  }


  return { scratch, repo, bin, calls, npxCalls, withoutPathPm2, optionalCalls, dependencyCalls, daemonEnv, forceClean, releaseFile, nodeOptions: flags.join(' '), headSha, aheadSha, peerTarget };
}

function terminatePosixTree(rootPid, killSignal) {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return;
  const targets = [];
  const detachedGroups = new Set();
  try {
    const out = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid='], {
      encoding: 'utf8', timeout: 2000, maxBuffer: 1024 * 1024,
    });
    const rows = out.trim().split('\n').map((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
      return match ? { pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]) } : null;
    }).filter(Boolean);
    const ownPgid = rows.find(row => row.pid === process.pid)?.pgid ?? null;
    const tree = new Set([rootPid]);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (!tree.has(row.pid) && tree.has(row.ppid)) {
          tree.add(row.pid);
          changed = true;
        }
      }
    }
    for (const row of rows) {
      if (row.pid !== rootPid && tree.has(row.pid)) {
        targets.push(row.pid);
        // Only signal a descendant's process group when it is its own detached
        // group leader (e.g. deferred-update.mjs's inner update.sh), never the
        // test runner's or pregate's own group.
        if (row.pgid === row.pid && row.pgid !== ownPgid) detachedGroups.add(row.pgid);
      }
    }
  } catch { /* fall back to signaling rootPid directly */ }
  for (const pgid of detachedGroups) {
    try { process.kill(-pgid, killSignal); } catch { /* already exited */ }
  }
  for (const pid of targets) {
    try { process.kill(pid, killSignal); } catch { /* already exited */ }
  }
  try { process.kill(rootPid, killSignal); } catch { /* already exited */ }
}

function runUpdate(sandbox, { onStart, automatic = false, operationId, applyPm2Privacy = false, signal, localHead } = {}) {
  if (signal?.aborted) return Promise.reject(abortError('Updater run aborted before start'));
  return new Promise((resolve, reject) => {
    let hostPath = (process.env.PATH || process.env.Path || '').split(delimiter);
    if (sandbox.withoutPathPm2) {
      const names = WINDOWS ? ['pm2.exe', 'pm2.cmd', 'pm2.bat', 'pm2.com'] : ['pm2'];
      hostPath = hostPath.filter(dir => dir && !names.some(name => existsSync(join(dir, name))));
    }
    const env = { ...process.env, PORTOS_DATA_ROOT: sandbox.repo, HOME: sandbox.scratch,
      PATH: [sandbox.bin, ...hostPath].join(delimiter) };
    delete env.PORTOS_UPDATE_LOCAL_HEAD;
    if (localHead) env.PORTOS_UPDATE_LOCAL_HEAD = localHead;
    delete env.PORTOS_UPDATE_APPLY_PM2_PRIVACY;
    if (applyPm2Privacy) {
      env.PORTOS_UPDATE_APPLY_PM2_PRIVACY = '1';
      env.PM2_DISABLE_VERSION_CHECK = 'true';
      env.PM2_DISCRETE_MODE = 'true';
    }
    if (WINDOWS) delete env.Path;
    if (operationId) env.PORTOS_DEFERRED_UPDATE_ID = operationId;
    if (sandbox.forceClean) env.PORTOS_FORCE_CLEAN_WORKSPACES = 'server';
    if (sandbox.nodeOptions) env.NODE_OPTIONS = sandbox.nodeOptions;
    if (sandbox.peerTarget) {
      env.PORTOS_PEER_UPDATE_TARGET_SHA = sandbox.aheadSha;
      env.PORTOS_PEER_UPDATE_EXPECTED_SHA = sandbox.headSha;
    }
    const prefix = WINDOWS ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'] : [];
    const child = spawn(WINDOWS ? 'powershell' : 'bash', [...prefix, join(sandbox.repo, SHIM), ...(automatic ? ['--automatic'] : [])],
      { cwd: sandbox.repo, env });
    let settled = false;
    let aborted = false;
    let escalation = null;
    const cleanup = () => {
      settled = true;
      clearTimeout(escalation);
      signal?.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      if (settled || aborted) return;
      aborted = true;
      if (WINDOWS && child.pid) {
        spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' })
          .on('error', () => {})
          .unref();
      } else {
        terminatePosixTree(child.pid, 'SIGTERM');
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
        escalation = setTimeout(() => {
          if (settled) return;
          terminatePosixTree(child.pid, 'SIGKILL');
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }, 3000);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('error', (error) => {
      cleanup();
      reject(aborted ? abortError('Updater run aborted') : error);
    });
    let stdout = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stdout += d; });
    child.on('close', (status, exitSignal) => {
      cleanup();
      if (aborted) reject(abortError('Updater run aborted'));
      else resolve({ status, signal: exitSignal, stdout });
    });
    onStart?.(child);
  });
}

async function runFixtureSetup(entries, runCase, {
  concurrency,
  deadlineMs = SHARED_SETUP_DEADLINE_MS,
  drainMs = SHARED_SETUP_DRAIN_MS,
  now = Date.now,
  onController,
} = {}) {
  const limit = Math.max(1, Math.min(concurrency, entries.length || 1));
  const controller = new AbortController();
  const active = new Map();
  const failed = [];
  let completed = 0;
  let nextIndex = 0;
  let timedOut = false;
  let stalledSnapshot = [];

  const worker = async () => {
    while (nextIndex < entries.length && !controller.signal.aborted) {
      const [name, options] = entries[nextIndex++];
      const state = { stage: 'starting', startedAt: now() };
      active.set(name, state);
      const setStage = (stage) => { state.stage = stage; };
      try {
        await runCase(name, options, { setStage, signal: controller.signal });
        completed += 1;
      } catch (error) {
        if (!(controller.signal.aborted && error?.name === 'AbortError')) {
          failed.push({ name, stage: state.stage, error });
          if (!controller.signal.aborted) controller.abort();
        }
      } finally {
        active.delete(name);
      }
    }
  };

  const workersPromise = Promise.all(Array.from({ length: limit }, () => worker()));
  onController?.({ controller, drain: workersPromise });

  let deadlineTimer;
  const deadlinePromise = new Promise((resolve) => {
    deadlineTimer = setTimeout(() => {
      timedOut = true;
      const timestamp = now();
      stalledSnapshot = [...active.entries()].map(([name, info]) => ({
        name,
        stage: info.stage,
        elapsedMs: Math.max(0, timestamp - info.startedAt),
      }));
      controller.abort();
      resolve();
    }, deadlineMs);
  });

  await Promise.race([workersPromise, deadlinePromise]);
  clearTimeout(deadlineTimer);

  if (timedOut) {
    let drainTimer;
    await Promise.race([
      workersPromise,
      new Promise((resolve) => {
        drainTimer = setTimeout(resolve, drainMs);
      }),
    ]);
    clearTimeout(drainTimer);
    const pending = Math.max(0, entries.length - nextIndex);
    const stalledText = stalledSnapshot.length
      ? stalledSnapshot.map(({ name, stage, elapsedMs }) => `${name} (${stage}, ${elapsedMs}ms)`).join(', ')
      : 'none';
    const failedText = failed.length
      ? `; failed=[${failed.map(({ name, stage, error }) => `${name} (${stage}): ${safeFailureReason(error) || '<empty>'}`).join('; ')}]`
      : '';
    throw new Error(
      `Updater fixture setup timed out after ${deadlineMs}ms (concurrency=${limit}, completed=${completed}/${entries.length}, pending=${pending}): stalled=[${stalledText}]${failedText}`,
    );
  }

  await workersPromise;
  if (failed.length > 0) {
    const detail = failed
      .map(({ name, stage, error }) => `${name} (${stage}): ${safeFailureReason(error) || '<empty>'}`)
      .join('; ');
    throw new Error(
      `Updater fixture setup failed (concurrency=${limit}, completed=${completed}/${entries.length}): ${detail}`,
      { cause: failed[0].error },
    );
  }
}

// Resolves once a sentinel appears, so a test can act at a precise point in the
// window instead of guessing at a delay.
function waitForFile(path, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (existsSync(path)) return resolve();
      if (Date.now() > deadline) return reject(new Error(`timed out waiting for ${path}`));
      setTimeout(poll, 25);
    };
    poll();
  });
}

const pm2Calls = (sandbox) =>
  (existsSync(sandbox.calls) ? readFileSync(sandbox.calls, 'utf8') : '').split(/\r?\n/).filter(Boolean);

describe('updater fixture setup concurrency and diagnostics', () => {
  it('bounds macOS fixture fan-out to the active test worker budget and retains the Windows cap', () => {
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { PORTOS_PREGATE_MAX_WORKERS: '1' }, configuredMaxWorkers: 4 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { PORTOS_PREGATE_MAX_WORKERS: '2' }, configuredMaxWorkers: 2 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: {}, configuredMaxWorkers: 3 })).toBe(3);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { PORTOS_PREGATE_MAX_WORKERS: '16' }, configuredMaxWorkers: 4 })).toBe(4);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { CI: 'true', PORTOS_PREGATE_MAX_WORKERS: '1' }, configuredMaxWorkers: 4 })).toBe(4);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { CI: 'true', PORTOS_CI_MAX_WORKERS: '2' }, configuredMaxWorkers: 4 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'win32', env: {}, configuredMaxWorkers: 4 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'win32', env: { CI: 'true', PORTOS_CI_MAX_WORKERS: '2' }, configuredMaxWorkers: 2 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'win32', env: { PORTOS_PREGATE_MAX_WORKERS: '1' }, configuredMaxWorkers: 1 })).toBe(2);
    expect(resolveFixtureConcurrency({ platform: 'darwin', env: { PORTOS_PREGATE_MAX_WORKERS: 'invalid' }, configuredMaxWorkers: null })).toBe(4);
  });

  it('caps concurrent fixture setup workers and reports named stalled stages on deadline', async () => {
    let activeCount = 0;
    let peakActive = 0;
    const completed = [];
    await runFixtureSetup(
      [['alpha', {}], ['beta', {}], ['gamma', {}], ['delta', {}]],
      async (name, _options, { setStage }) => {
        activeCount += 1;
        peakActive = Math.max(peakActive, activeCount);
        setStage('run updater (manual)');
        await new Promise(resolve => setTimeout(resolve, 15));
        completed.push(name);
        activeCount -= 1;
      },
      { concurrency: 2, deadlineMs: 5000, drainMs: 1000 },
    );
    expect(peakActive).toBe(2);
    expect(completed).toHaveLength(4);

    const drained = [];
    let deadlineError;
    try {
      await runFixtureSetup(
        [['fast', {}], ['stalledCase', {}], ['inFlightSibling', {}], ['neverStarted', {}]],
        async (name, _options, { setStage, signal }) => {
          if (name === 'fast') {
            setStage('run updater (manual)');
            return;
          }
          setStage(name === 'stalledCase' ? 'push upstream changes (git push origin main)' : 'run updater (manual)');
          await new Promise((resolve, reject) => {
            signal.addEventListener('abort', () => {
              setTimeout(() => {
                drained.push(name);
                reject(abortError('aborted'));
              }, 20);
            }, { once: true });
          });
        },
        { concurrency: 2, deadlineMs: 40, drainMs: 500 },
      );
    } catch (error) {
      deadlineError = error;
    }
    expect(deadlineError?.message).toMatch(
      /^Updater fixture setup timed out after 40ms \(concurrency=2, completed=1\/4, pending=1\): stalled=\[stalledCase \(push upstream changes \(git push origin main\), \d+ms\), inFlightSibling \(run updater \(manual\), \d+ms\)\]$/,
    );
    expect(deadlineError?.message).not.toContain('failed=[');
    expect(drained.sort()).toEqual(['inFlightSibling', 'stalledCase']);
  });

  it('reports the named failing fixture stage and aborts remaining setup work', async () => {
    const started = [];
    await expect(runFixtureSetup(
      [['broken', {}], ['queued', {}]],
      async (name, _options, { setStage }) => {
        started.push(name);
        setStage('stage fixture (git add .)');
        throw new Error('simulated stage exit');
      },
      { concurrency: 1, deadlineMs: 5000, drainMs: 500 },
    )).rejects.toThrow(
      'Updater fixture setup failed (concurrency=1, completed=0/2): broken (stage fixture (git add .)): simulated stage exit',
    );
    expect(started).toEqual(['broken']);
  });
});

it.skipIf(SKIP_HEAVY_INTEGRATION)('reports a silent fixture-stage exit and removes the failed sandbox', async () => {
  let scratch;
  const { execGit } = gitProcess;
  const git = vi.spyOn(gitProcess, 'execGit').mockImplementation((args, cwd, options) => {
    if (args[0] !== 'add' || args[1] !== '.') return execGit(args, cwd, options);
    scratch = dirname(cwd);
    // A quiet diff of different files produces a real, silent exit 1 on both platforms.
    return execGit(['diff', '--no-index', '--quiet', '--', 'initial.txt', 'package.json'], cwd, options);
  });
  try {
    await expect(makeSandbox()).rejects.toThrow(
      'Updater fixture setup (stage fixture, git add .): exitCode=1; signal=none; stdout=<empty>; stderr=<empty>',
    );
    expect(scratch).toBeDefined();
    expect(existsSync(scratch)).toBe(false);
  } finally {
    git.mockRestore();
    await destroyGitSandbox(scratch);
  }
}, 30000);

describe.skipIf(SKIP_HEAVY_INTEGRATION)('shared updater headless-install guard', () => {
  const sandboxes = {};
  const results = {};
  let setupLifecycle = null;

  beforeAll(async () => {
    const cases = {
      failed: {},
      clean: { failAfterDelete: false, privacyDrift: true },
      privacyRepair: { failAfterDelete: false, privacyDrift: true },
      privacyUnverified: { failAfterDelete: false, privacyDrift: true, omitAfterRestart: true },
      preDelete: { origin: false },
      unhealthy: { healthy: false },
      failedRestart: { failAfterDelete: false, healthy: false },
      // A target whose Node requirement the installed runtime no longer meets.
      oldNode: { nodeVersion: '22.12.0' },
      manualOldNode: { nodeVersion: '22.12.0' },
      // Same, with a pull pending: the refusal must come before HEAD moves, on
      // both the upstream and the peer-target (ff-only merge) paths.
      oldNodeAhead: { nodeVersion: '22.12.0', origin: true, originAhead: true },
      oldNodePeer: { nodeVersion: '22.12.0', origin: true, originAhead: true, peerTarget: true },
      // The pre-pull archive gate passes, the pull lands, and only the post-pull
      // gate refuses: the checkout must be rolled back with apps untouched.
      postPullRefusal: { origin: true, originAhead: true, aheadRefusesInCheckout: true },
      unknownPrevious: { originAhead: true, aheadRefusesInCheckout: true, unknownPrevious: true },
      startFails: { failAfterDelete: false, pm2StartFailure: true },
      cleanAhead: { failAfterDelete: false, originAhead: true, verified: true },
      // Both server install attempts fail and leave the local PM2 wiped.
      pm2Wiped: { npmShim: 'fail', forceClean: true, pm2OnPath: true, verified: true }
    };
    const entries = Object.entries(cases);
    const concurrency = resolveFixtureConcurrency();
    let setupFinished = false;
    try {
      await runFixtureSetup(entries, async (name, options, { setStage, signal }) => {
        const box = await makeSandbox({ ...options, onStage: setStage, signal });
        if (setupFinished || signal.aborted) {
          await destroyGitSandbox(box.scratch);
          if (signal.aborted) throw abortError('Updater setup aborted');
          return;
        }
        sandboxes[name] = box;
        const automatic = ['preDelete', 'oldNode', 'oldNodeAhead', 'oldNodePeer', 'postPullRefusal', 'unknownPrevious'].includes(name);
        setStage(`run updater (${automatic ? 'automatic' : 'manual'})`);
        results[name] = await runUpdate(box, { automatic, applyPm2Privacy: name.startsWith('privacy'), signal });
      }, {
        concurrency,
        deadlineMs: SHARED_SETUP_DEADLINE_MS,
        drainMs: SHARED_SETUP_DRAIN_MS,
        onController: lifecycle => { setupLifecycle = lifecycle; },
      });
    } finally {
      setupFinished = true;
    }
  }, SHARED_SETUP_HOOK_TIMEOUT_MS);

  afterAll(async () => {
    if (setupLifecycle) {
      setupLifecycle.controller.abort();
      let drainTimer;
      await Promise.race([
        setupLifecycle.drain,
        new Promise((resolve) => {
          drainTimer = setTimeout(resolve, SHARED_SETUP_DRAIN_MS);
        }),
      ]);
      clearTimeout(drainTimer);
    }
    const outcomes = await Promise.allSettled(
      Object.values(sandboxes).map(box => destroyGitSandbox(box.scratch)),
    );
    const rejected = outcomes.filter(outcome => outcome.status === 'rejected').map(outcome => outcome.reason);
    if (rejected.length === 1) throw rejected[0];
    if (rejected.length > 1) throw new AggregateError(rejected, 'Updater fixture teardown failed');
  });

  it('restarts the PM2 apps it deleted when a later step aborts the update', () => {
    const calls = pm2Calls(sandboxes.failed);
    const deleteAt = calls.findIndex(c => c.startsWith('delete portos-server'));
    const startAt = calls.findIndex(c => c.startsWith('start ecosystem.config.cjs'));
    expect(deleteAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(-1);
    expect(startAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(deleteAt);
  });

  it('still reports the update as failed after recovering', () => {
    expect(results.failed.status).not.toBe(0);
    expect(results.failed.stdout).toContain('STEP:restart:warning:');
  });

  it('starts the apps exactly once on an update that succeeds', () => {
    expect(results.clean.status, results.clean.stdout).toBe(0);
    expect(pm2Calls(sandboxes.clean).filter(c => c.startsWith('start ecosystem.config.cjs'))).toHaveLength(1);
    expect(results.clean.stdout).toContain('STEP:restart:done:');
    expect(results.clean.stdout).toMatch(/Post-health setup hook [a-f0-9]{40}/);
    expect(results.failedRestart.status).not.toBe(0);
    expect(results.failedRestart.stdout).not.toContain('Post-health setup hook');
    expect(results.clean.stdout).not.toContain('STEP:restart:warning:');
  });

  it('does not restart a current daemon just because PM2 privacy settings are missing', () => {
    expect(results.clean.status).toBe(0);
    expect(readFileSync(join(sandboxes.clean.repo, 'data', 'update.log'), 'utf8')).toContain('PM2 daemon refresh skipped');
    expect(pm2Calls(sandboxes.clean)).not.toContain('update');
    expect(JSON.parse(readFileSync(sandboxes.clean.daemonEnv, 'utf8'))).toEqual({ PM2_DISCRETE_MODE: 'operator-override' });
  });

  it('restarts the daemon for an explicit repair and verifies both settings including the existing override', () => {
    expect(results.privacyRepair.status, results.privacyRepair.stdout).toBe(0);
    expect(pm2Calls(sandboxes.privacyRepair).filter(call => call === 'update')).toHaveLength(1);
    expect(results.privacyRepair.stdout).toContain('STEP:pm2-privacy:done:');
    expect(JSON.parse(readFileSync(sandboxes.privacyRepair.daemonEnv, 'utf8'))).toEqual({
      PM2_DISABLE_VERSION_CHECK: 'true', PM2_DISCRETE_MODE: 'operator-override',
    });
  });

  it('brings PortOS back but reports a failed repair when either setting is missing after restart', () => {
    expect(results.privacyUnverified.status).not.toBe(0);
    expect(results.privacyUnverified.stdout).toContain('STEP:verify:done:');
    expect(results.privacyUnverified.stdout).toContain('STEP:pm2-privacy:error:');
    expect(results.privacyUnverified.stdout).not.toContain('STEP:pm2-privacy:done:');
    expect(existsSync(join(sandboxes.privacyUnverified.repo, 'data', 'update-complete.json'))).toBe(false);
  });

  it('does not claim a recovery the health probe never confirmed', () => {
    expect(results.unhealthy.status).not.toBe(0);
    expect(results.unhealthy.stdout).toContain('STEP:restart:error:');
    expect(results.unhealthy.stdout).not.toContain('STEP:restart:warning:');
  });

  it('restarts through a pm2 the failed install did not delete', () => {
    // A failed server reinstall can remove the local PM2 before recovery. A
    // restart hardcoded to that local binary would be a
    // no-op on the most likely failure of all.
    const box = sandboxes.pm2Wiped;
    expect(existsSync(join(box.repo, 'server', 'node_modules'))).toBe(false);
    const calls = pm2Calls(box);
    const deleteAt = calls.findIndex(c => c.startsWith('delete portos-server'));
    const startAt = calls.findIndex(c => c.startsWith('start ecosystem.config.cjs'));
    expect(deleteAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(-1);
    expect(startAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(deleteAt);
    expect(results.pm2Wiped.status).not.toBe(0);
  });

  it('reports the failed restart without fetching PM2 when no installed PM2 remains', async () => {
    const box = await makeSandbox({ npmShim: 'fail', forceClean: true, withoutPathPm2: true, verified: true });
    try {
      const { status, stdout } = await runUpdate(box);
      expect(status, stdout).toBe(1);
      expect(stdout).toContain('npm install failed for server after retry');
      expect(existsSync(join(box.repo, 'server', 'node_modules'))).toBe(false);
      expect(pm2Calls(box)).toContain('delete portos-server --silent');
      expect(pm2Calls(box).some(call => call.startsWith('start '))).toBe(false);
      expect(readFileSync(box.npxCalls, 'utf8')).toBe('');
      expect(stdout).toContain('STEP:restart:error:Update failed and PortOS is DOWN');
      expect(stdout).toContain('Recover with: npm start');
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  const interruptCases = WINDOWS ? [['SIGINT', 130], ['SIGHUP', 129]] : [['SIGTERM', 143]];
  it.each(interruptCases)('restarts the apps when the updater receives %s during the delete itself', async (signal, status) => {
    const box = await makeSandbox({ stallDelete: true });
    if (WINDOWS) {
      // Win32 TerminateProcess cannot run signal handlers. Inject the console
      // signal event in the real Node updater, while its child is still busy.
      const preload = join(box.scratch, 'console-signal.mjs');
      writeFileSync(preload, `
        import { existsSync, rmSync } from 'node:fs';
        if (process.argv[1]?.endsWith('update.mjs') && process.env.PORTOS_DEFERRED_UPDATE_ID) {
          const path = ${JSON.stringify(box.releaseFile)};
          const timer = setInterval(() => {
            if (!existsSync(path)) return;
            process.emit(${JSON.stringify(signal)});
            rmSync(path, { force: true });
            clearInterval(timer);
          }, 20);
          timer.unref();
        }
      `);
      box.nodeOptions = [box.nodeOptions, `--import=${pathToFileURL(preload).href}`].filter(Boolean).join(' ');
    }
    try {
      const result = await runUpdate(box, {
        onStart: WINDOWS ? undefined : (child) => {
          waitForFile(box.releaseFile)
            .then(() => {
              child.kill(signal);
              rmSync(box.releaseFile, { force: true });
            })
            .catch(() => child.kill('SIGKILL'));
        }
      });
      const calls = pm2Calls(box);
      const deleteAt = calls.findIndex(c => c.startsWith('delete portos-server'));
      const startAt = calls.findIndex(c => c.startsWith('start ecosystem.config.cjs'));
      expect(startAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(deleteAt);
      expect(result.status).toBe(status);
      expect(result.stdout).toContain('STEP:restart:warning:');
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('refuses an unsupported Node runtime before stopping apps or installing on an automatic update', () => {
    const { status, stdout } = results.oldNode;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('Node.js ^22.22.2');
    expect(stdout).not.toContain('STEP:pm2-stop:');
    expect(stdout).not.toContain('STEP:npm-install:');
    expect(pm2Calls(sandboxes.oldNode)).toEqual([]);
  });

  it('restarts the gracefully stopped services when a manual update refuses the target runtime', () => {
    const { status, stdout } = results.manualOldNode;
    const calls = pm2Calls(sandboxes.manualOldNode);
    expect(status).toBe(1);
    expect(stdout.indexOf('STEP:pm2-stop:running:')).toBeLessThan(stdout.indexOf('STEP:runtime-preflight:failed:'));
    expect(stdout).not.toContain('STEP:npm-install:');
    expect(stdout).toContain('STEP:restart:warning:');
    expect(calls.filter(c => c.startsWith('start ecosystem.config.cjs'))).toHaveLength(1);
  });

  it.each(['oldNodeAhead', 'oldNodePeer'])('refuses an unsupported runtime before the checkout moves (%s)', (name) => {
    const { status, stdout } = results[name];
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sandboxes[name].repo, encoding: 'utf8' }).trim();
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('Node.js ^22.22.2');
    expect(stdout).not.toContain('STEP:git-pull:done:');
    expect(stdout).not.toContain('STEP:submodules:');
    expect(head()).toBe(sandboxes[name].headSha);
    expect(existsSync(join(sandboxes[name].repo, 'ahead.txt'))).toBe(false);
    expect(pm2Calls(sandboxes[name])).toEqual([]);
  });

  it('rolls the checkout back to the pre-pull commit when only the post-pull Node gate refuses', () => {
    const { repo, headSha } = sandboxes.postPullRefusal;
    const { status, stdout } = results.postPullRefusal;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:git-pull:done:');
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('checkout rolled back');
    expect(stdout).not.toContain('STEP:pm2-stop:');
    expect(stdout).not.toContain('STEP:restart:');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(headSha);
    expect(existsSync(join(repo, 'ahead.txt'))).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
    expect(pm2Calls(sandboxes.postPullRefusal)).toEqual([]);
  });

  it('never resets to an unknown pre-pull commit', () => {
    const { repo, aheadSha } = sandboxes.unknownPrevious;
    const { status, stdout } = results.unknownPrevious;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:Unsupported Node.js runtime; update stopped');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(aheadSha);
    expect(existsSync(join(repo, 'ahead.txt'))).toBe(true);
    expect(pm2Calls(sandboxes.unknownPrevious)).toEqual([]);
  });

  it('preserves the manual update step protocol exactly', () => {
    const steps = results.clean.stdout.split(/\r?\n/).filter(line => /^STEP:/.test(line))
      .map(line => line.split(':').slice(1, 3).join(':')).filter(step => !step.startsWith('waiting:'));
    expect(steps).toEqual(['pm2-stop', 'git-pull', 'submodules', 'runtime-preflight', 'npm-install', 'setup',
      'network-setup', 'ffmpeg', 'migrations', 'slash-do', 'build', 'restart', 'verify']
      .flatMap(name => [`${name}:running`, `${name}:done`]));
  });

  it('dispatches ffmpeg and slash-do through their fail-soft shared helpers', () => {
    expect(readFileSync(sandboxes.clean.optionalCalls, 'utf8').trim().split(/\r?\n/))
      .toEqual(['ensure-ffmpeg.js', 'install-slashdo.js']);
    expect(results.clean.status).toBe(0);
  });

  it('deletes stale Vite and starts only production apps on success and recovery', () => {
    for (const box of [sandboxes.clean, sandboxes.failed, sandboxes.pm2Wiped]) {
      const calls = pm2Calls(box);
      const start = calls.findIndex(line => line.startsWith('start ecosystem.config.cjs'));
      expect(start).toBeGreaterThan(0);
      expect(calls.slice(0, start)).toContain('delete portos-ui --silent');
      expect(calls).not.toContain('delete ecosystem.config.cjs --silent');
      expect(calls.some(line => line.startsWith('delete portos-browser'))).toBe(false);
      expect(calls.filter(line => line.startsWith('start '))).toEqual([`start ecosystem.config.cjs --only ${productionApps}`]);
    }
  });

  it('removes the completion marker on startup failure before restoring apps', () => {
    expect(results.startFails.status).toBe(1);
    expect(results.startFails.stdout).toContain('STEP:restart:warning:');
    expect(existsSync(join(sandboxes.startFails.repo, 'data', 'update-complete.json'))).toBe(false);
    expect(JSON.parse(readFileSync(join(sandboxes.clean.repo, 'data', 'update-complete.json'), 'utf8')).version).toBe('0.0.0');
  });

  it('publishes failed terminal evidence after recovery without any application dependencies', async () => {
    const box = await makeSandbox({ withoutDeps: true, npmShim: 'fail', pm2OnPath: true });
    try {
      expect(existsSync(join(box.repo, 'node_modules'))).toBe(false);
      const admission = createMaintenanceAdmission(join(box.repo, 'data'));
      const operation = admission.deferredUpdate.request();
      admission.deferredUpdate.acquire(operation.id);
      const result = await runUpdate(box, { operationId: operation.id });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('STEP:restart:warning:');
      expect(admission.deferredUpdate.get().operation.terminal).toEqual({ success: false });
      admission.deferredUpdate.reconcile({ absent: () => true, platform: process.platform });
      expect(admission.held()).toBe(false);
      expect(admission.deferredUpdate.get().result.success).toBe(false);
    } finally { await destroyGitSandbox(box.scratch); }
  }, 30000);

  it('still pulls and updates when the target supports the runtime', () => {
    const { repo, aheadSha } = sandboxes.cleanAhead;
    expect(results.cleanAhead.status, results.cleanAhead.stdout).toBe(0);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(aheadSha);
  });

  it('checks the target runtime after gracefully stopping services for a manual update', () => {
    expect(results.clean.stdout).toContain('STEP:runtime-preflight:done:');
    expect(results.clean.stdout.indexOf('STEP:runtime-preflight:done:'))
      .toBeGreaterThan(results.clean.stdout.indexOf('STEP:pm2-stop:running:'));
  });

  it('does not touch PM2 when the update aborts before the delete', () => {
    expect(results.preDelete.status).not.toBe(0);
    expect(pm2Calls(sandboxes.preDelete)).toEqual([]);
  });

  const dependencyCalls = box => readFileSync(box.dependencyCalls, 'utf8').trim().split(/\r?\n/);
  const installCalls = box => dependencyCalls(box).filter(call => call.endsWith(' install --no-save'));

  it('builds and verifies a real code-only update without any workspace installs', () => {
    const box = sandboxes.cleanAhead;
    expect(results.cleanAhead.status, results.cleanAhead.stdout).toBe(0);
    expect(dependencyCalls(box)).toEqual(['rebuild server', 'root run build', 'health']);
    expect(pm2Calls(box).filter(call => call.startsWith('start '))).toHaveLength(1);
    expect(results.cleanAhead.stdout).toContain('STEP:npm-install:done:Verified existing workspace dependencies');
    expect(results.cleanAhead.stdout).toContain('STEP:verify:done:');
  });

  function dependencyReceipt(dir) {
    const hash = createHash('sha256').update(readFileSync(join(dir, 'package.json'))).update('\0');
    const lockfile = join(dir, 'package-lock.json');
    hash.update(existsSync(lockfile) ? readFileSync(lockfile) : '<no-lockfile>');
    return `v2:${hash.digest('hex')}`;
  }

  // The sandbox's own ensure-deps, with npm replaced so a redundant install is visible.
  function attachEnsureDeps(repo) {
    mkdirSync(join(repo, 'server', 'lib'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'scripts', 'ensure-deps.js'), join(repo, 'scripts', 'ensure-deps.js'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'workspaceDependencies.js'), join(repo, 'scripts', 'lib', 'workspaceDependencies.js'));
    writeFileSync(join(repo, 'scripts', 'trusted-rebuilds.js'), 'export const rebuildTrusted = () => true;\n');
    writeFileSync(join(repo, 'server', 'lib', 'bufferedSpawn.js'), `
      import { fileURLToPath } from 'node:url';
      export const prepareCliSpawn = (command, args) => ({
        command: process.execPath,
        args: [fileURLToPath(new URL('../../fake-npm.js', import.meta.url)), ...args]
      });
    `);
    writeFileSync(join(repo, 'fake-npm.js'), `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const cwd = process.cwd();
      const marker = join(cwd, 'node_modules', 'npm-ran');
      mkdirSync(join(marker, '..'), { recursive: true });
      writeFileSync(marker, '1');
    `);
  }

  it('wipes node_modules for a lockfile-only update and leaves a receipt ensure-deps trusts', async () => {
    const box = await makeSandbox({
      failAfterDelete: false, origin: true, originAhead: true, lockfileOnly: true, verified: true
    });
    try {
      const result = await runUpdate(box);
      // Each file contains only a fixture-owned exit code or settlement observation.
      const observation = name => {
        try { return JSON.parse(readFileSync(join(box.scratch, name), 'utf8')); }
        catch (error) { return error.code === 'ENOENT' ? 'unobserved' : 'unreadable'; }
      };
      const handoff = {
        completion: result.stdout.includes('Update Complete!'),
        updater: observation('updater-exit'),
        innerShell: observation('inner-shell'),
        supervisor: observation('supervisor-exit'),
        outerShell: { code: result.status, signal: result.signal },
      };
      expect(result.status, JSON.stringify(handoff)).toBe(0);
      expect(handoff).toEqual({
        completion: true, updater: 0, innerShell: { code: 0, signal: null, terminal: true },
        supervisor: 0, outerShell: { code: 0, signal: null },
      });
      expect(installCalls(box)).toEqual(['client install --no-save']);
      expect(result.stdout).toContain('🧹 client package-lock.json changed in this update — clean reinstall (wiping node_modules)');
      expect(result.stdout).not.toContain('🧹 server ');
      expect(result.stdout).not.toContain('🧹 root ');
      expect(existsSync(join(box.repo, 'client', 'node_modules', 'stale-lockfile'))).toBe(false);
      expect(existsSync(join(box.repo, 'server', 'node_modules', 'keep-server'))).toBe(true);
      expect(existsSync(join(box.repo, 'node_modules', 'keep-root'))).toBe(true);
      const hashes = JSON.parse(readFileSync(join(box.repo, 'data', 'deps-hashes.json'), 'utf8'));
      expect(hashes.client).toBe(dependencyReceipt(join(box.repo, 'client')));
      expect(hashes).not.toHaveProperty('root');
      expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
      attachEnsureDeps(box.repo);
      const output = execFileSync(process.execPath, [join(box.repo, 'scripts', 'ensure-deps.js')], { cwd: box.repo, encoding: 'utf8' });
      expect(output).not.toMatch(/reinstall|installing/i);
      for (const rel of ['node_modules/npm-ran', 'client/node_modules/npm-ran', 'server/node_modules/npm-ran']) {
        expect(existsSync(join(box.repo, rel))).toBe(false);
      }
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('wipes the workspace named by a pending reconcile marker when the pull diff is empty', async () => {
    const box = await makeSandbox({
      failAfterDelete: false, verified: true, pendingLockfiles: ['server/package-lock.json']
    });
    try {
      const result = await runUpdate(box);
      expect(result.status, result.stdout).toBe(0);
      expect(installCalls(box)).toEqual(['server install --no-save']);
      expect(result.stdout).toContain('🧹 server package-lock.json changed in this update — clean reinstall (wiping node_modules)');
      expect(result.stdout).not.toContain('🧹 client ');
      expect(result.stdout).not.toContain('🧹 root ');
      expect(existsSync(join(box.repo, 'server', 'node_modules', 'stale-pending'))).toBe(false);
      expect(existsSync(join(box.repo, 'client', 'node_modules', 'keep-client'))).toBe(true);
      expect(existsSync(join(box.repo, 'node_modules', 'keep-root'))).toBe(true);
      expect(existsSync(join(box.repo, 'data', 'dependency-reconcile-pending.json'))).toBe(false);
      const hashes = JSON.parse(readFileSync(join(box.repo, 'data', 'deps-hashes.json'), 'utf8'));
      expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
      attachEnsureDeps(box.repo);
      const output = execFileSync(process.execPath, [join(box.repo, 'scripts', 'ensure-deps.js')], { cwd: box.repo, encoding: 'utf8' });
      expect(output).not.toMatch(/reinstall|installing/i);
      expect(existsSync(join(box.repo, 'server', 'node_modules', 'npm-ran'))).toBe(false);
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it.each([
    ['changed npm config', { originAhead: true, configOnly: true }, ['client']],
    ['missing package', {}, ['server']],
    ['stale package version', {}, ['server']],
    ['missing workspace receipt', {}, ['server']],
    ['unknown Git baseline', { unknownPrevious: true }, ['client', 'server']],
    ['forced clean repair', { forceClean: true }, ['server']],
  ])('repairs %s and reuses the other verified workspaces', async (scenario, options, expected) => {
    const box = await makeSandbox({ failAfterDelete: false, verified: true, ...options });
    try {
      const pg = join(box.repo, 'server', 'node_modules', 'pg', 'package.json');
      const receipt = join(box.repo, 'data', 'deps-hashes.json');
      if (scenario === 'missing package') rmSync(pg);
      if (scenario === 'stale package version') writeFileSync(pg, '{"version":"0.0.1"}');
      if (scenario === 'missing workspace receipt') {
        const hashes = JSON.parse(readFileSync(receipt, 'utf8'));
        delete hashes.server;
        writeFileSync(receipt, JSON.stringify(hashes));
      }

      const result = await runUpdate(box, { automatic: true });
      expect(result.status, result.stdout).toBe(0);
      expect(installCalls(box)).toEqual(expected.map(label => `${label} install --no-save`));
      expect(JSON.parse(readFileSync(pg, 'utf8')).version).toBe('0.0.0');
      const hashes = JSON.parse(readFileSync(receipt, 'utf8'));
      expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
      if (scenario === 'changed npm config') {
        const config = readFileSync(join(box.repo, 'client', '.npmrc'));
        expect(config.toString()).toContain('prefer-offline=true');
        expect(hashes.npmrc.client).toBe(createHash('sha256').update(config).digest('hex'));
      }
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('reconciles the pinned local revision without pulling a newer origin commit or touching the running browser', async () => {
    const box = await makeSandbox({ failAfterDelete: false, verified: true, originAhead: true });
    try {
      const result = await runUpdate(box, { automatic: true, localHead: box.headSha });
      expect(result.status, result.stdout).toBe(0);
      expect(result.stdout).toContain('Using the checked-out revision without pulling');
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: box.repo, encoding: 'utf8' }).trim()).toBe(box.headSha);
      for (const step of ['npm-install', 'migrations', 'build', 'verify']) {
        expect(result.stdout).toContain(`STEP:${step}:done:`);
      }
      expect(pm2Calls(box).filter(line => line.startsWith('start '))).toEqual([`start ecosystem.config.cjs --only ${productionApps}`]);
      expect(pm2Calls(box)).not.toContain('delete portos-browser --silent');
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it.each([
    ['a leftover REBASE_HEAD marker', (box) => writeFileSync(join(box.repo, '.git', 'REBASE_HEAD'), box.headSha + '\n')],
    ['an in-progress rebase', (box) => mkdirSync(join(box.repo, '.git', 'rebase-merge'))],
    ['an in-progress patch', (box) => mkdirSync(join(box.repo, '.git', 'rebase-apply'))],
  ])('refuses %s before the stop-first update touches PM2', async (_description, installMarker) => {
    const box = await makeSandbox({ verified: true, originAhead: true });
    try {
      installMarker(box);
      const result = await runUpdate(box); // manual/deferred path intentionally stops first
      expect(result.status, result.stdout).not.toBe(0);
      expect(result.stdout).toContain('An existing rebase or patch application must be resolved before updating');
      expect(pm2Calls(box)).toEqual([]);
      expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: box.repo, encoding: 'utf8' }).trim()).toBe(box.headSha);
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('refuses a moved local revision before stopping any process', async () => {
    const box = await makeSandbox({ verified: true, originAhead: true });
    try {
      const result = await runUpdate(box, { automatic: true, localHead: box.aheadSha });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain('The local revision changed before reconciliation');
      expect(pm2Calls(box)).toEqual([]);
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('preserves a stopped browser and starts only a missing browser registration', async () => {
    for (const browserStatus of ['stopped', 'missing']) {
      const box = await makeSandbox({ failAfterDelete: false, verified: true, browserStatus });
      try {
        const result = await runUpdate(box, { automatic: true });
        expect(result.status, result.stdout).toBe(0);
        expect(pm2Calls(box).includes('start ecosystem.config.cjs --only portos-browser')).toBe(browserStatus === 'missing');
        expect(pm2Calls(box)).not.toContain('delete portos-browser --silent');
      } finally {
        await destroyGitSandbox(box.scratch);
      }
    }
  }, 120000);

  it('preserves the pending reconciliation marker and prior receipts on failed native rebuild', async () => {
    const box = await makeSandbox({ verified: true, pendingLockfiles: ['server/package-lock.json'] });
    try {
      const receipt = join(box.repo, 'data', 'deps-hashes.json');
      const before = readFileSync(receipt, 'utf8');
      const result = await runUpdate(box, { automatic: true });
      expect(result.status).toBe(1);
      expect(installCalls(box)).toEqual(['server install --no-save']);
      expect(result.stdout).toContain('STEP:restart:warning:');
      expect(existsSync(join(box.repo, 'data', 'dependency-reconcile-pending.json'))).toBe(true);
      expect(readFileSync(receipt, 'utf8')).toBe(before);
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);

  it('refuses a linked tree before dependency commands or stopping apps', async () => {
    const box = await makeSandbox({ verified: true });
    try {
      const modules = join(box.repo, 'server', 'node_modules');
      const shared = join(box.scratch, 'shared-deps');
      renameSync(modules, shared);
      symlinkSync(shared, modules, WINDOWS ? 'junction' : 'dir');
      const result = await runUpdate(box, { automatic: true });
      expect(result.status).toBe(1);
      expect(result.stdout).toContain('Refusing update: node_modules is linked to another checkout.');
      expect(pm2Calls(box)).toEqual([]);
      expect(existsSync(box.dependencyCalls)).toBe(false);
      expect(readFileSync(join(shared, 'pg', 'package.json'), 'utf8')).toContain('0.0.0');
    } finally {
      await destroyGitSandbox(box.scratch);
    }
  }, 120000);
});
