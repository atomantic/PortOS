// test-memo: git-fixture — Git only runs in temporary repositories created for this suite.
import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createMaintenanceAdmission } from '../server/lib/maintenanceAdmission.js';
import { createMaintenanceJournal } from '../server/lib/maintenanceJournal.js';
import * as gitProcess from '../server/lib/execGit.js';
import { destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../server/lib/gitTestRepo.js';
import {
  WINDOWS, WINDOWS_FIXTURE_SLOT_WAIT_MS, abortError, makeSandbox, pm2Calls, productionApps, resolveFixtureConcurrency,
  runFixtureSetup, registerUpdateFixtures, timelineOf, updateOutcome, waitForFile, withWindowsFixtureSlot,
} from './lib/updateHeadlessFixtures.js';

describe('updater fixture setup concurrency and diagnostics', () => {
  it('leads a failed run message with its exit status and keeps the whole output', () => {
    const stdout = ['STEP:waiting:running:Waiting', ...Array.from({ length: 80 }, (_, i) => `line ${i}`)].join('\n');
    const message = updateOutcome({ status: 1, signal: null, stdout });
    expect(message).toMatch(/^updater exited with status 1; output/);
    expect(message).toContain('STEP:waiting:running:Waiting');
    expect(message).toContain('line 79');
    expect(updateOutcome({ status: null, signal: 'SIGKILL', stdout: '' })).toContain('(signal SIGKILL)');
  });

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

  it('gives each queued case its own deadline', async () => {
    vi.useFakeTimers();
    try {
      const completed = [];
      const run = runFixtureSetup(
        [['first', {}], ['second', {}], ['third', {}]],
        async (name) => {
          await new Promise(resolve => setTimeout(resolve, 60));
          completed.push(name);
        },
        { concurrency: 1, deadlineMs: 100, drainMs: 10 },
      );
      await Promise.all([expect(run).resolves.toBeUndefined(), vi.advanceTimersByTimeAsync(180)]);
      expect(completed).toEqual(['first', 'second', 'third']);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('names a late queued case that outlives its own deadline', async () => {
    vi.useFakeTimers();
    try {
      const run = runFixtureSetup(
        [['first', {}], ['second', {}], ['hung', {}]],
        async (name, _options, { setStage }) => {
          setStage('run updater (manual)');
          // The hung case ignores the abort, so the drain has to give up on it.
          await new Promise(resolve => { if (name !== 'hung') setTimeout(resolve, 60); });
        },
        { concurrency: 1, deadlineMs: 100, drainMs: 10 },
      );
      await Promise.all([
        expect(run).rejects.toThrow(
          'Updater fixture setup timed out after 100ms (concurrency=1, completed=2/3, pending=0): stalled=[hung (run updater (manual), 100ms)]',
        ),
        vi.advanceTimersByTimeAsync(230),
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shares two fixture slots across queues and cancels an extra waiter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'update-slots-'));
    const controller = new AbortController();
    const occupied = Promise.withResolvers();
    const release = Promise.withResolvers();
    let active = 0;
    const hold = async () => {
      if (++active === 2) occupied.resolve();
      await release.promise;
    };
    const holding = [
      withWindowsFixtureSlot(hold, controller.signal, root),
      withWindowsFixtureSlot(hold, controller.signal, root),
    ];
    try {
      await occupied.promise;
      const extra = vi.fn();
      const waiting = withWindowsFixtureSlot(extra, controller.signal, root);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
      expect(extra).not.toHaveBeenCalled();
      release.resolve();
      await Promise.all(holding);
      await expect(withWindowsFixtureSlot(() => 'available', undefined, root)).resolves.toBe('available');
    } finally {
      release.resolve();
      await Promise.allSettled(holding);
      rmSync(root, { recursive: true, force: true });
    }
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

const SETUP_DEADLINE_MS = WINDOWS ? 120_000 : 25_000;

it.skipIf(SKIP_HEAVY_INTEGRATION)('reports a silent fixture-stage exit and removes the failed sandbox', async () => {
  let scratch;
  const { execGit } = gitProcess;
  const git = vi.spyOn(gitProcess, 'execGit').mockImplementation((args, cwd, options) => {
    if (args[0] !== 'add' || args[1] !== '.') return execGit(args, cwd, options);
    scratch = dirname(cwd);
    // A quiet diff of different files produces a real, silent exit 1 on both platforms.
    return execGit(['diff', '--no-index', '--quiet', '--', 'initial.txt', 'package.json'], cwd, options);
  });
  // The setup budget starts once a Windows slot is held: the wait for the other
  // suite's fixtures to release one is bounded separately (#24410).
  let stage = 'not started';
  const setup = () => makeSandbox({
    onStage: (name) => { stage = name; },
    signal: AbortSignal.timeout(SETUP_DEADLINE_MS),
  });
  try {
    const fixture = WINDOWS ? withWindowsFixtureSlot(setup, AbortSignal.timeout(WINDOWS_FIXTURE_SLOT_WAIT_MS)) : setup();
    const error = await fixture.then(() => null, (failure) => failure);
    expect(error?.message, `fixture setup stopped at: ${stage}`).toContain(
      'Updater fixture setup (stage fixture, git add .): exitCode=1; signal=none; stdout=<empty>; stderr=<empty>',
    );
    expect(scratch).toBeDefined();
    expect(existsSync(scratch)).toBe(false);
  } finally {
    git.mockRestore();
    await destroyGitSandbox(scratch);
  }
}, SETUP_DEADLINE_MS + (WINDOWS ? WINDOWS_FIXTURE_SLOT_WAIT_MS : 0) + 15_000);

const interruptCases = WINDOWS ? [['SIGINT', 130], ['SIGHUP', 129]] : [['SIGTERM', 143]];
const browserCases = ['stopped', 'missing'];

function interruptUpdate(box, signal) {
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
  return {
    onStart: WINDOWS ? undefined : (child) => {
      waitForFile(box.releaseFile)
        .then(() => {
          child.kill(signal);
          rmSync(box.releaseFile, { force: true });
        })
        .catch(() => child.kill('SIGKILL'));
    },
  };
}

/** Leave a reservation whose owner is gone, as a crashed run would. */
function abandonReservation(box) {
  const admission = createMaintenanceAdmission(join(box.repo, 'data'));
  const { id } = admission.admit('api-run', 'abandoned-call');
  createMaintenanceJournal(join(box.repo, 'data')).transaction(state => {
    state.operations.find(operation => operation.id === id).pid = 2147483647;
  });
  return admission;
}

const reservationsOf = box => createMaintenanceAdmission(join(box.repo, 'data')).operations();

/** Split the faked commands into those run while PortOS was up and those run while it was stopped. */
function stoppedWindow(box) {
  const marks = timelineOf(box);
  const stop = marks.findIndex(({ name }) => name.startsWith('pm2 delete portos-server'));
  const start = marks.findIndex(({ name }) => name.startsWith('pm2 start ecosystem.config.cjs'));
  const steps = part => part.filter(({ name }) => !name.startsWith('pm2 '));
  const names = part => steps(part).map(({ name }) => name);
  return { online: names(marks.slice(0, stop)), stopped: names(marks.slice(stop, start)),
    // Every step, and the stop itself, must still see the old client; only the start sees the new one.
    clientsBeforePublish: [...new Set([marks[stop], ...steps(marks.slice(0, start))].map(mark => mark?.client))],
    clientAtStart: marks[start]?.client };
}

const HOST_STEPS = ['setup-browser.js', 'setup-ghostty.js', 'setup-cert.js', 'ensure-ffmpeg.js', 'install-slashdo.js'];
const DATA_STEPS = ['trusted-rebuilds.js', 'setup-data.js', 'setup-db.js', 'run-migrations.js'];
const WINDOW_LINE = /Stopped window: \d+\.\d s until PortOS was started again, \d+\.\d s until it answered/;

// What a Node.js update leaves behind before it launches: `.env` and the LaunchAgent name the new Node, the
// script's environment leads with it and carries what to put back. Everything stays in the sandbox.
function nodeSwitch(box, { previous = true, handoff = true, newerPin = false } = {}) {
  const binary = version => join(box.scratch, 'nvm', 'versions', 'node', version, 'bin', 'node');
  const old = previous ? binary('v1.0.0') : null;
  const pinned = binary('v2.0.0');
  const agent = join(box.scratch, 'pm2.example.plist');
  const envFile = join(box.repo, '.env');
  box.node = { old, pinned, newer: binary('v3.0.0'), agent, envFile };
  writeFileSync(envFile, `PGMODE=docker\nPORTOS_NODE_INTERPRETER=${newerPin ? box.node.newer : pinned}\n`);
  writeFileSync(agent, 'new agent');
  const env = {
    PORTOS_NODE_INTERPRETER: pinned,
    PATH: [dirname(pinned), box.bin, process.env.PATH || process.env.Path].join(delimiter),
  };
  if (handoff) {
    env.PORTOS_UPDATE_NODE_RESTORE = JSON.stringify({ pinned, saved: old, exported: old,
      launchAgent: { file: agent, contents: 'old agent' } });
  }
  return { env };
}

const nodeState = box => ({
  saved: readFileSync(box.node.envFile, 'utf8'),
  agent: readFileSync(box.node.agent, 'utf8'),
  started: JSON.parse(readFileSync(box.startEnv, 'utf8')),
});
const keptNewNode = box => ({
  saved: `PGMODE=docker\nPORTOS_NODE_INTERPRETER=${box.node.pinned}\n`,
  agent: 'new agent',
  started: { pin: box.node.pinned, handoff: null },
});

describe.skipIf(SKIP_HEAVY_INTEGRATION)('headless updater app recovery', () => {
  let startedWithoutDeps;
  let terminalAdmission;
  const { sandboxes, results } = registerUpdateFixtures({
    failed: {},
    // Node.js updates: an install that fails, a manual continuation that fails to pull, a failure once the
    // install is done (every workspace reused), a newer pin, and an update that did not change Node.
    nodeInstallFails: { prepare: box => nodeSwitch(box) },
    nodePullFails: { interrupt: true, origin: false, prepare: box => nodeSwitch(box, { previous: false }) },
    nodeStartFails: { failAfterDelete: false, verified: true, pm2StartFailure: true, prepare: box => nodeSwitch(box) },
    nodeNewerPin: { prepare: box => nodeSwitch(box, { newerPin: true }) },
    nodeUnchanged: { prepare: box => nodeSwitch(box, { handoff: false }) },
    // Whole updates are slow, so these three also carry the stop-order cases: a manual update that keeps PortOS
    // online, an interrupting one, and one started by a supervisor from before the settle flag, which asks a
    // manual update to stop first.
    clean: { failAfterDelete: false, verified: true, privacyDrift: true, prepare: box => { abandonReservation(box); } },
    privacyRepair: {
      interrupt: true, applyPm2Privacy: true, failAfterDelete: false, verified: true, privacyDrift: true,
      prepare: box => { abandonReservation(box); },
    },
    privacyUnverified: {
      applyPm2Privacy: true, failAfterDelete: false, verified: true, privacyDrift: true, omitAfterRestart: true,
      prepare: box => {
        const admission = abandonReservation(box);
        const operation = admission.deferredUpdate.request();
        admission.deferredUpdate.acquire(operation.id, { stopFirst: true });
        return { operationId: operation.id, env: { PORTOS_UPDATE_STOP_FIRST: '1' } };
      },
    },
    preDelete: { automatic: true, origin: false },
    unhealthy: { healthy: false },
    failedRestart: { failAfterDelete: false, healthy: false },
    // A target whose Node requirement the installed runtime no longer meets.
    oldNode: { automatic: true, nodeVersion: '22.12.0' },
    interruptOldNode: { interrupt: true, nodeVersion: '22.12.0' },
    buildFails: { failAfterDelete: false, verified: true, buildFails: true },
    checkoutMoves: { failAfterDelete: false, verified: true, checkoutMoves: true },
    startFails: { failAfterDelete: false, pm2StartFailure: true },
    // Both server install attempts fail and leave the local PM2 wiped.
    pm2Wiped: { npmShim: 'fail', forceClean: true, pm2OnPath: true, verified: true },
    missingPm2: { npmShim: 'fail', forceClean: true, withoutPathPm2: true, verified: true },
    ...Object.fromEntries(interruptCases.map(([signal]) => [signal, {
      stallDelete: true, prepare: box => interruptUpdate(box, signal),
    }])),
    terminal: {
      withoutDeps: true, npmShim: 'fail', pm2OnPath: true,
      prepare: box => {
        startedWithoutDeps = !existsSync(join(box.repo, 'node_modules'));
        terminalAdmission = createMaintenanceAdmission(join(box.repo, 'data'));
        const operation = terminalAdmission.deferredUpdate.request();
        terminalAdmission.deferredUpdate.acquire(operation.id);
        return { operationId: operation.id };
      },
    },
    ...Object.fromEntries(browserCases.map(browserStatus => [browserStatus, {
      failAfterDelete: false, verified: true, browserStatus, automatic: true,
    }])),
  });

  it('restarts on the previous Node when the install fails after PortOS stopped', () => {
    const box = sandboxes.nodeInstallFails;
    expect(results.nodeInstallFails.stdout).toContain('STEP:restart:warning:');
    expect(nodeState(box)).toEqual({
      saved: `PGMODE=docker\nPORTOS_NODE_INTERPRETER=${box.node.old}\n`,
      agent: 'old agent',
      started: { pin: box.node.old, handoff: null },
    });
  });

  it('restarts on the previous Node, with no pin where there was none, when an interrupting update fails to pull', () => {
    const box = sandboxes.nodePullFails;
    expect(results.nodePullFails.stdout).toContain('STEP:git-pull:failed:');
    expect(nodeState(box)).toEqual({
      saved: 'PGMODE=docker\nPORTOS_NODE_INTERPRETER=\n',
      agent: 'old agent',
      started: { pin: null, handoff: null },
    });
    expect(readFileSync(box.startPath, 'utf8').split(delimiter)).not.toContain(dirname(box.node.pinned));
  });

  it('keeps the new Node when the update fails after the install finished', () => {
    const box = sandboxes.nodeStartFails;
    expect(results.nodeStartFails.stdout).toContain('Reusing verified deps (server)');
    expect(results.nodeStartFails.stdout).toContain('STEP:restart:warning:');
    expect(nodeState(box)).toEqual(keptNewNode(box));
  });

  it('leaves a newer pin and its LaunchAgent alone', () => {
    const box = sandboxes.nodeNewerPin;
    expect(results.nodeNewerPin.stdout).toContain('STEP:restart:warning:');
    expect(nodeState(box)).toEqual({ ...keptNewNode(box),
      saved: `PGMODE=docker\nPORTOS_NODE_INTERPRETER=${box.node.newer}\n` });
  });

  it('restores nothing for a failed update that did not change Node', () => {
    const box = sandboxes.nodeUnchanged;
    expect(results.nodeUnchanged.stdout).toContain('STEP:restart:warning:');
    expect(nodeState(box)).toEqual(keptNewNode(box));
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
    const { repo, headSha } = sandboxes.clean;
    expect(results.clean.status, updateOutcome(results.clean)).toBe(0);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(headSha);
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
    expect(results.privacyRepair.status, updateOutcome(results.privacyRepair)).toBe(0);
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

  it('reports the failed restart without fetching PM2 when no installed PM2 remains', () => {
    const box = sandboxes.missingPm2;
    const { status, stdout } = results.missingPm2;
    expect(status, stdout).toBe(1);
    expect(stdout).toContain('npm install failed for server after retry');
    expect(existsSync(join(box.repo, 'server', 'node_modules'))).toBe(false);
    expect(pm2Calls(box)).toContain('delete portos-server --silent');
    expect(pm2Calls(box).some(call => call.startsWith('start '))).toBe(false);
    expect(readFileSync(box.npxCalls, 'utf8')).toBe('');
    expect(stdout).toContain('STEP:restart:error:Update failed and PortOS is DOWN');
    expect(stdout).toContain('Recover with: npm start');
  });

  it.each(interruptCases)('restarts the apps when the updater receives %s during the delete itself', (signal, status) => {
    const box = sandboxes[signal];
    const result = results[signal];
    const calls = pm2Calls(box);
    const deleteAt = calls.findIndex(c => c.startsWith('delete portos-server'));
    const startAt = calls.findIndex(c => c.startsWith('start ecosystem.config.cjs'));
    expect(startAt, `pm2 calls were: ${JSON.stringify(calls)}`).toBeGreaterThan(deleteAt);
    expect(result.status).toBe(status);
    expect(result.stdout).toContain('STEP:restart:warning:');
  });

  it('refuses an unsupported Node runtime before stopping apps or installing on an automatic update', () => {
    const { status, stdout } = results.oldNode;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('Node.js ^24.15.0');
    expect(stdout).not.toContain('STEP:pm2-stop:');
    expect(stdout).not.toContain('STEP:npm-install:');
    expect(stdout).toContain('This update did not stop PortOS.');
    expect(pm2Calls(sandboxes.oldNode)).toEqual([]);
  });

  it('restarts the stopped services when an interrupting update refuses the target runtime', () => {
    const { status, stdout } = results.interruptOldNode;
    const calls = pm2Calls(sandboxes.interruptOldNode);
    expect(status).toBe(1);
    expect(stdout.indexOf('STEP:pm2-stop:running:')).toBeLessThan(stdout.indexOf('STEP:runtime-preflight:failed:'));
    expect(stdout).not.toContain('STEP:npm-install:');
    expect(stdout).toContain('STEP:restart:warning:');
    expect(calls.filter(c => c.startsWith('start ecosystem.config.cjs'))).toHaveLength(1);
  });

  it('preserves the manual update step protocol exactly', () => {
    const steps = results.clean.stdout.split(/\r?\n/).filter(line => /^STEP:/.test(line))
      .map(line => line.split(':').slice(1, 3).join(':')).filter(step => !step.startsWith('waiting:'));
    expect(steps).toEqual(['git-pull', 'submodules', 'runtime-preflight', 'setup', 'network-setup', 'ffmpeg', 'slash-do',
      'build', 'pm2-stop', 'npm-install', 'data-setup', 'migrations', 'publish', 'restart', 'verify']
      .flatMap(name => [`${name}:running`, `${name}:done`]));
  });

  // 'stopped' is the automatic update of an install whose dependencies did not change.
  it.each(['clean', 'stopped'])('stops PortOS only for data work and publishing when dependencies are unchanged (%s)', name => {
    const box = sandboxes[name];
    const { status, stdout } = results[name];
    expect(status, updateOutcome(results[name])).toBe(0);
    expect(stoppedWindow(box)).toEqual({ online: [...HOST_STEPS, 'build'], stopped: DATA_STEPS,
      clientsBeforePublish: ['old client'], clientAtStart: 'new client' });
    expect(pm2Calls(box).filter(call => call === 'delete portos-server --silent')).toHaveLength(1);
    expect(stdout).toMatch(WINDOW_LINE);
    expect(readFileSync(join(box.repo, 'data', 'update.log'), 'utf8')).toMatch(WINDOW_LINE);
    expect(readdirSync(join(box.repo, 'client')).filter(entry => entry.startsWith('.dist-stage-'))).toEqual([]);
  });

  it('retires abandoned reservations once a manual update has stopped PortOS', () => {
    expect(reservationsOf(sandboxes.clean)).toEqual([]);
  });

  it.each([
    ['--interrupt', 'privacyRepair'], ['an older supervisor', 'privacyUnverified'],
  ])('stops before touching the checkout and retires abandoned reservations for %s', (_starter, name) => {
    const box = sandboxes[name];
    const { stdout } = results[name];
    expect(stdout.indexOf('STEP:pm2-stop:done:')).toBeGreaterThan(-1);
    expect(stdout.indexOf('STEP:pm2-stop:done:')).toBeLessThan(stdout.indexOf('STEP:git-pull:running:'));
    expect(stoppedWindow(box)).toEqual({ online: [], stopped: [...HOST_STEPS, 'build', ...DATA_STEPS],
      clientsBeforePublish: ['old client'], clientAtStart: 'new client' });
    expect(reservationsOf(box).filter(({ kind }) => kind !== 'deferred-update')).toEqual([]);
  });

  it('leaves the running server and its client alone when the client build fails', () => {
    const box = sandboxes.buildFails;
    const { status, stdout } = results.buildFails;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:build:error:Client build failed; PortOS keeps running the previous version');
    expect(stdout).toContain('This update did not stop PortOS.');
    expect(pm2Calls(box)).toEqual([]);
    expect(timelineOf(box).map(({ name }) => name)).not.toContain('run-migrations.js');
    expect(readFileSync(box.servedIndex, 'utf8')).toBe('old client');
    expect(readdirSync(join(box.repo, 'client')).filter(entry => entry.startsWith('.dist-stage-'))).toEqual([]);
    expect(createMaintenanceAdmission(join(box.repo, 'data')).deferredUpdate.get().result.success).toBe(false);
    expect(createMaintenanceAdmission(join(box.repo, 'data')).held()).toBe(false);
  });

  it('refuses to stop PortOS for a checkout that moved after the client was built', () => {
    expect(results.checkoutMoves.status).toBe(1);
    expect(results.checkoutMoves.stdout).toContain('STEP:pm2-stop:error:The checkout changed while the update was prepared');
    expect(pm2Calls(sandboxes.checkoutMoves)).toEqual([]);
    expect(readFileSync(sandboxes.checkoutMoves.servedIndex, 'utf8')).toBe('old client');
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

  it('publishes failed terminal evidence after recovery without any application dependencies', () => {
    expect(startedWithoutDeps).toBe(true);
    const result = results.terminal;
    const admission = terminalAdmission;
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('STEP:restart:warning:');
    expect(admission.deferredUpdate.get().operation.terminal).toEqual({ success: false });
    admission.deferredUpdate.reconcile({ absent: () => true, platform: process.platform });
    expect(admission.held()).toBe(false);
    expect(admission.deferredUpdate.get().result.success).toBe(false);
  });

  it('does not touch PM2 when the update aborts before the delete', () => {
    expect(results.preDelete.status).not.toBe(0);
    expect(pm2Calls(sandboxes.preDelete)).toEqual([]);
  });

  it('preserves a stopped browser and starts only a missing browser registration', () => {
    for (const browserStatus of browserCases) {
      const box = sandboxes[browserStatus];
      const result = results[browserStatus];
      expect(result.status, updateOutcome(result)).toBe(0);
      expect(pm2Calls(box).includes('start ecosystem.config.cjs --only portos-browser')).toBe(browserStatus === 'missing');
      expect(pm2Calls(box)).not.toContain('delete portos-browser --silent');
    }
  });
});
