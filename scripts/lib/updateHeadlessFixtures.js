/** Synthetic Git, PM2, and subprocess fixtures shared by the headless updater suites. */

import { safeFailureReason } from './fidelityDiagnostic.js';
import { writeDependencyHashes } from './dependencyReceipts.js';
import { installUpdateTestSupervisor } from './updateTestSupervisor.js';
import { beforeAll, afterAll } from 'vitest';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync, chmodSync, rmSync } from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdir, rmdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import * as gitProcess from '../../server/lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox } from '../../server/lib/gitTestRepo.js';

export const REPO_ROOT = join(import.meta.dirname, '..', '..');
export const WINDOWS = process.platform === 'win32';
const SHIM = WINDOWS ? 'update.ps1' : 'update.sh';
const ecosystem = JSON.parse(execFileSync(process.execPath, ['-p',
  'JSON.stringify(require(process.argv[1]).apps.map(x => x.name))', join(REPO_ROOT, 'ecosystem.config.cjs'),
], { encoding: 'utf8' }));
export const productionApps = ecosystem.filter(name => !['portos-ui', 'portos-browser'].includes(name)).join(',');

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
const CASE_SETUP_DEADLINE_MS = 165000;
const CASE_SETUP_DRAIN_MS = 10000;
// A Windows slot holder is one case of another suite's shared setup, bounded by
// its deadline and drain, so a waiter outside that setup needs the same budget.
export const WINDOWS_FIXTURE_SLOT_WAIT_MS = CASE_SETUP_DEADLINE_MS + CASE_SETUP_DRAIN_MS;

function parsePositiveInt(value) {
  if (typeof value === 'number') return Number.isInteger(value) && value >= 1 ? value : null;
  return /^[1-9]\d*$/.test(String(value ?? '')) ? Number(value) : null;
}

export function resolveFixtureConcurrency({
  platform = process.platform,
  env = process.env,
  configuredMaxWorkers = globalThis.__vitest_worker__?.config?.maxWorkers,
} = {}) {
  // Vitest's worker cap does not limit the Git brokers and updater children
  // inside this worker. Bound internal fan-out to the active test worker budget
  // (retaining Windows' proven aggregate cap of 2, #19092 / #21804),
  // with a floor of one fixture for each suite.
  if (platform === 'win32') return WINDOWS_FIXTURE_CONCURRENCY_CAP;
  const budgets = [DEFAULT_WORKER_BUDGET];
  const envBudget = parsePositiveInt(env.CI ? env.PORTOS_CI_MAX_WORKERS : env.PORTOS_PREGATE_MAX_WORKERS);
  const configured = parsePositiveInt(configuredMaxWorkers);
  if (envBudget !== null) budgets.push(envBudget);
  if (configured !== null) budgets.push(configured);
  return Math.max(MIN_FIXTURE_CONCURRENCY, Math.min(...budgets));
}

export function abortError(message) {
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
export async function makeSandbox({ origin = true, onStage, signal, ...options } = {}) {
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
  privacyDrift = false, omitAfterRestart = false, browserStatus = 'online', buildFails = false, checkoutMoves = false,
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
  const startPath = join(scratch, 'pm2-start-path');
  const startEnv = join(scratch, 'pm2-start-env.json');
  // The PATH of the running server: a folder with tools the updater's own PATH lacks, and a removed one.
  const serverTools = join(scratch, 'server-tools');
  const removedTools = join(scratch, 'removed-tools');
  mkdirSync(serverTools);
  const timeline = join(scratch, 'timeline.log');
  const servedIndex = join(repo, 'client', 'dist', 'index.html');
  // Every faked command appends its name and which client the server would serve at that moment.
  const timelineModule = join(scratch, 'timeline.cjs');
  writeFileSync(timelineModule, `
    const fs = require('node:fs');
    exports.mark = name => fs.appendFileSync(${JSON.stringify(timeline)},
      name + ' | ' + fs.readFileSync(${JSON.stringify(servedIndex)}, 'utf8') + '\\n');
  `);
  const mark = name => `import timeline from ${JSON.stringify(pathToFileURL(timelineModule).href)}; timeline.mark(${JSON.stringify(name)});\n`;

  mkdirSync(bin, { recursive: true });
  mkdirSync(join(repo, 'scripts'), { recursive: true });
  if (!withoutDeps) mkdirSync(join(repo, 'server', 'node_modules', 'pm2', 'bin'), { recursive: true });

  installUpdateTestSupervisor(repo, { traceDir: lockfileOnly ? scratch : null, browserRunning: browserStatus === 'online' });
  for (const file of ['update.sh', 'update.ps1', 'scripts/update.mjs', 'scripts/lib/dependencyReceipts.js', 'scripts/lib/dependencyReconcile.js',
    'scripts/lib/nodePinRestore.js', 'scripts/lib/envFile.js', 'scripts/lib/envFile.cjs',
    'scripts/lib/workspaceDependencies.js', 'scripts/lib/pm2Resolve.js', 'scripts/publish-client-build.js',
    'server/lib/http/instanceAppIcons.js', 'server/lib/pm2Privacy.js', 'server/lib/aiToolkit/internal/windowsSafeSpawn.js']) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    copyFileSync(join(REPO_ROOT, file), join(repo, file));
  }
  if (!WINDOWS) chmodSync(join(repo, SHIM), 0o755);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: 'sandbox', version: '0.0.0', type: 'module' }));
  writeFileSync(join(repo, 'ecosystem.config.cjs'), 'module.exports = { apps: [] };\n');
  // Mirror the production ignore rule so update.sh's own runtime log does not
  // turn an otherwise clean synthetic checkout into a dirty one.
  writeFileSync(join(repo, '.gitignore'), '.env\ndata/*\nnode_modules/\ndist/\n/client/.dist-stage-*/\n');
  mkdirSync(dirname(servedIndex), { recursive: true });
  writeFileSync(servedIndex, 'old client');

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
require(${JSON.stringify(timelineModule)}).mark('pm2 ' + args);
if (args === 'jlist') {
  const status = ${JSON.stringify(browserStatus)};
  console.log(JSON.stringify(status === 'missing' ? [] : [
    { name: 'portos-browser', pm2_env: { status } },
    { name: 'portos-server', pm2_env: { PATH: ${JSON.stringify([serverTools, removedTools].join(delimiter))} } },
  ]));
}
if (args.startsWith('start ')) {
  fs.writeFileSync(${JSON.stringify(startPath)}, process.env.PATH);
  const { PORTOS_NODE_INTERPRETER: pin = null, PORTOS_UPDATE_NODE_RESTORE: handoff = null } = process.env;
  fs.writeFileSync(${JSON.stringify(startEnv)}, JSON.stringify({ pin, handoff }));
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
  writeFileSync(join(repo, 'scripts', 'trusted-rebuilds.js'), mark('trusted-rebuilds.js') + record('rebuild server', failAfterDelete ? 1 : 0));
  for (const stub of STUB_SCRIPTS) {
    const optional = ['ensure-ffmpeg.js', 'install-slashdo.js'].includes(stub);
    // Executed by the real Node process, not a simulated updater step.
    writeFileSync(join(repo, 'scripts', stub), mark(stub) + (optional ?
      `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(optionalCalls)}, ${JSON.stringify(stub + '\n')}); process.exit(1);\n`
      : 'process.exit(0);\n'));
  }
  if (checkoutMoves) {
    writeFileSync(join(repo, 'scripts', 'setup-browser.js'), `${mark('setup-browser.js')}
      import { execFileSync } from 'node:child_process';
      execFileSync('git', ['commit', '--allow-empty', '-m', 'moved during the update']);\n`);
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
  // The real build script runs this in place of Vite, so staging and publishing are not simulated.
  const viteFixture = `import { appendFileSync, writeFileSync } from 'node:fs';
    import { join } from 'node:path';
    ${mark('build')}
    appendFileSync(${JSON.stringify(dependencyCalls)}, 'build client\\n');
    writeFileSync(join(process.argv[process.argv.indexOf('--outDir') + 1], 'index.html'), 'new client');
    process.exit(${buildFails ? 1 : 0});\n`;
  writeFileSync(join(repo, 'client', 'node_modules', 'vite', 'bin', 'vite.js'), viteFixture);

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
    import timeline from ${JSON.stringify(pathToFileURL(timelineModule).href)};
    const args = process.argv.slice(2);
    const dir = process.cwd();
    const name = basename(dir);
    const label = ['client', 'server'].includes(name) ? name : 'root';
    appendFileSync(${JSON.stringify(dependencyCalls)}, label + ' ' + args.join(' ') + ${JSON.stringify('\n')});
    timeline.mark('npm ' + args[0] + ' ' + label);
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
      if (label === 'client') write('node_modules/vite/bin/vite.js', ${JSON.stringify(viteFixture)});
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


  return { scratch, repo, bin, calls, npxCalls, withoutPathPm2, optionalCalls, dependencyCalls, timeline, servedIndex, daemonEnv, startPath, startEnv, serverTools, removedTools, forceClean, releaseFile, nodeOptions: flags.join(' '), headSha, aheadSha, peerTarget };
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

/**
 * Assertion message for an updater run. The raw output opens with the first `STEP:waiting` line, so a bare
 * output message reads as a step assertion even when the real failure is the exit status; lead with the
 * status and signal, then keep the whole output (stdout and stderr arrive interleaved in one stream).
 */
export function updateOutcome({ status, signal, stdout }) {
  return `updater exited with status ${status}${signal ? ` (signal ${signal})` : ''}; output (stdout and stderr):\n${stdout}`;
}

export function runUpdate(sandbox, { onStart, automatic = false, interrupt = false, operationId, applyPm2Privacy = false, signal, localHead, releaseTag, targetCommit, env: extraEnv } = {}) {
  if (signal?.aborted) return Promise.reject(abortError('Updater run aborted before start'));
  return new Promise((resolve, reject) => {
    let hostPath = (process.env.PATH || process.env.Path || '').split(delimiter);
    if (sandbox.withoutPathPm2) {
      const names = WINDOWS ? ['pm2.exe', 'pm2.cmd', 'pm2.bat', 'pm2.com'] : ['pm2'];
      hostPath = hostPath.filter(dir => dir && !names.some(name => existsSync(join(dir, name))));
    }
    const env = { ...process.env, PORTOS_DATA_ROOT: sandbox.repo, HOME: sandbox.scratch,
      PATH: [sandbox.bin, ...hostPath].join(delimiter), ...extraEnv };
    delete env.PORTOS_UPDATE_LOCAL_HEAD;
    if (localHead) env.PORTOS_UPDATE_LOCAL_HEAD = localHead;
    delete env.PORTOS_UPDATE_RELEASE_TAG;
    if (releaseTag) env.PORTOS_UPDATE_RELEASE_TAG = releaseTag;
    delete env.PORTOS_UPDATE_TARGET_COMMIT;
    if (targetCommit !== undefined) env.PORTOS_UPDATE_TARGET_COMMIT = targetCommit;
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
    const child = spawn(WINDOWS ? 'powershell' : 'bash', [...prefix, join(sandbox.repo, SHIM), ...(automatic ? ['--automatic'] : []), ...(interrupt ? ['--interrupt'] : [])],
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

export async function runFixtureSetup(entries, runCase, {
  concurrency,
  deadlineMs = CASE_SETUP_DEADLINE_MS,
  drainMs = CASE_SETUP_DRAIN_MS,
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
  const deadline = Promise.withResolvers();

  const expire = () => {
    timedOut = true;
    const timestamp = now();
    stalledSnapshot = [...active.entries()].map(([name, info]) => ({
      name,
      stage: info.stage,
      elapsedMs: Math.max(0, timestamp - info.startedAt),
    }));
    // One report per run: a later case deadline must not replace this snapshot.
    for (const { timer } of active.values()) clearTimeout(timer);
    controller.abort();
    deadline.resolve();
  };

  const worker = async () => {
    while (nextIndex < entries.length && !controller.signal.aborted) {
      const [name, options] = entries[nextIndex++];
      const state = { stage: 'starting', startedAt: now(), timer: setTimeout(expire, deadlineMs) };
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
        clearTimeout(state.timer);
        active.delete(name);
      }
    }
  };

  const workersPromise = Promise.all(Array.from({ length: limit }, () => worker()));
  onController?.({ controller, drain: workersPromise });

  await Promise.race([workersPromise, deadline.promise]);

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
export function waitForFile(path, timeoutMs = 30000) {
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

/** The faked commands an update ran, in order, each with the client that was being served when it ran. */
export const timelineOf = (sandbox) =>
  (existsSync(sandbox.timeline) ? readFileSync(sandbox.timeline, 'utf8') : '').split(/\r?\n/).filter(Boolean)
    .map(line => { const [name, client] = line.split(' | '); return { name, client }; });

export const pm2Calls = (sandbox) =>
  (existsSync(sandbox.calls) ? readFileSync(sandbox.calls, 'utf8') : '').split(/\r?\n/).filter(Boolean);

// The three suites run in separate Windows workers. Share the existing host
// cap within the Vitest run so an idle worker's slot can serve another suite.
// A crashed worker's claim remains until run teardown. The case setup deadline
// bounds waiters, and no process can reclaim the slot while children may live.
export async function withWindowsFixtureSlot(run, signal, root = tmpdir()) {
  while (!signal?.aborted) {
    for (let index = 0; index < WINDOWS_FIXTURE_CONCURRENCY_CAP; index += 1) {
      const slot = join(root, `updater-fixture-slot-${index}`);
      try {
        await mkdir(slot);
      } catch (error) {
        if (error.code === 'EEXIST') continue;
        throw error;
      }
      try {
        return await run();
      } finally {
        await rmdir(slot);
      }
    }
    await delay(50, undefined, { signal });
  }
  throw abortError('Updater fixture slot wait aborted');
}

export function registerUpdateFixtures(cases) {
  const sandboxes = {};
  const results = {};
  let setupLifecycle = null;
  // Cases may run one at a time, so the hook outlasts every case's deadline and
  // drain: the named report always fires before Vitest's bare hook timeout.
  const hookTimeoutMs = Object.keys(cases).length * (CASE_SETUP_DEADLINE_MS + CASE_SETUP_DRAIN_MS);

  beforeAll(async () => {
    const entries = Object.entries(cases);
    // POSIX budgets are split evenly between the three suites. Windows workers
    // instead borrow from the same two run-scoped slots.
    const concurrency = WINDOWS ? WINDOWS_FIXTURE_CONCURRENCY_CAP : Math.floor(resolveFixtureConcurrency() / 3);
    let setupFinished = false;
    try {
      await runFixtureSetup(entries, async (name, { automatic = false, interrupt = false, applyPm2Privacy = false, prepare, ...options }, { setStage, signal }) => {
        const run = async () => {
          const box = await makeSandbox({ ...options, onStage: setStage, signal });
          if (setupFinished || signal.aborted) {
            await destroyGitSandbox(box.scratch);
            if (signal.aborted) throw abortError('Updater setup aborted');
            return;
          }
          sandboxes[name] = box;
          const updateOptions = await prepare?.(box);
          setStage(`run updater (${automatic ? 'automatic' : interrupt ? 'interrupt' : 'manual'})`);
          results[name] = await runUpdate(box, { automatic, interrupt, applyPm2Privacy, ...updateOptions, signal });
        };
        if (!WINDOWS) return run();
        setStage('wait for Windows fixture slot');
        return withWindowsFixtureSlot(run, signal);
      }, {
        concurrency,
        onController: lifecycle => { setupLifecycle = lifecycle; },
      });
    } finally {
      setupFinished = true;
    }
  }, hookTimeoutMs);

  afterAll(async () => {
    if (setupLifecycle) {
      setupLifecycle.controller.abort();
      let drainTimer;
      await Promise.race([
        setupLifecycle.drain,
        new Promise((resolve) => {
          drainTimer = setTimeout(resolve, CASE_SETUP_DRAIN_MS);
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

  return { sandboxes, results };
}
