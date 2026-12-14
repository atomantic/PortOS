import { cosWorkerBudget } from './cosWorkerBudget.js';
import { describe, it, expect } from 'vitest';
import { spawn, spawnSync } from 'child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { dirname, join } from 'path';
import { pregateWorkerEnv, stageSpawnEnv, sweepStageGroup } from './pregateProcessGroup.js';

import { usePregateFixture } from './pregateTestFixtures.js';

describe('owned stage group settlement', () => {
  const pgid = 424242;
  const fail = code => { throw Object.assign(new Error(code), { code }); };

  it('waits through a zombie-only EPERM until a fresh exact-group probe returns ESRCH', async () => {
    let elapsed = 0;
    const calls = [];
    const result = await sweepStageGroup(pgid, {
      kill: (pid, signal) => {
        calls.push([pid, signal]);
        // Reproduce the held-zombie -> reaped transition without timing sleeps.
        return fail(elapsed === 0 ? 'EPERM' : 'ESRCH');
      },
      now: () => elapsed,
      wait: async ms => { elapsed += ms; },
      inspect: group => { expect(group).toBe(pgid); return `${pgid}:Z`; },
    });
    expect(result).toEqual({ settled: true, lingered: true });
    expect(calls).toEqual([[-pgid, 'SIGKILL'], [-pgid, 0], [-pgid, 0]]);
    expect(elapsed).toBe(25);
  });

  it.each([
    ['live', 'present', '424242:S'],
    ['uninspectable', 'EPERM', 'unavailable (EACCES)'],
    ['zombie-only', 'EPERM', '424242:Z'],
    ['empty snapshot with denied probe', 'EPERM', 'none observed'],
    ['failed probe', 'EIO', 'unavailable (EIO)'],
  ])('refuses a %s group without a fresh ESRCH', async (_state, probe, members) => {
    let elapsed = 0;
    const signals = [];
    const result = await sweepStageGroup(pgid, {
      kill: (pid, signal) => {
        expect(pid).toBe(-pgid);
        signals.push(signal);
        if (signal === 'SIGKILL') return fail('EPERM');
        if (probe !== 'present') return fail(probe);
      },
      now: () => elapsed,
      wait: async ms => { elapsed += ms; },
      inspect: group => { expect(group).toBe(pgid); return members; },
    });
    expect(result).toEqual({ settled: false, reason: `group kill failed (EPERM); pgid=${pgid}; probe=${probe}; members=${members}` });
    expect(signals[0]).toBe('SIGKILL');
    expect(signals.slice(1).every(signal => signal === 0)).toBe(true);
    expect(elapsed).toBe(probe === 'EIO' ? 0 : 5000);
  });
});

describe('pregateWorkerEnv', () => {
  it('derives the budget from the CoS settings but honors an explicit handoff', () => {
    expect(pregateWorkerEnv({}).PORTOS_PREGATE_MAX_WORKERS).toBe(String(cosWorkerBudget()));
    expect(pregateWorkerEnv({ PORTOS_PREGATE_MAX_WORKERS: '2' }).PORTOS_PREGATE_MAX_WORKERS).toBe('2');
  });
});

describe('stageSpawnEnv', () => {
  it('applies stage values and removes the variables a stage sets to undefined', () => {
    const env = stageSpawnEnv({ TEST_DB_OK: '1', PGDATABASE: 'portos', KEEP: 'x' }, { TEST_DB_OK: undefined, PGDATABASE: 'portos_test' }, { ownsGroup: false });
    expect(env).toEqual({ KEEP: 'x', PGDATABASE: 'portos_test', PORTOS_PREGATE_MAX_WORKERS: String(cosWorkerBudget()) });
    expect('TEST_DB_OK' in env).toBe(false);
  });

  it('keeps the test runner\'s npm and Vitest inside the stage group pregate owns', () => {
    expect(stageSpawnEnv({}, {}, { ownsGroup: true }).PORTOS_CI_TEST_SUPERVISED_GROUP).toBe('1');
  });
});

describe('stage process ownership', () => {
  const fixture = usePregateFixture();
  const { trackedPath, clean, git, write, run, prepareGuardFixture } = fixture;

  it.skipIf(process.platform !== 'darwin')('queues test stages across worktrees and cancels an individual waiter', async () => {
    const testPath = 'server/test/guards/repo.guard.test.js';
    const runtimeGuard = 'server/test/guards/runtime.guard.test.js';
    const otherTest = 'server/lib/apiRouteParity.test.js';
    write('scripts/scan-diff-hidden-content.js', 'export {};\n');
    write('scripts/run-ci-tests.js', `
      const files = JSON.parse(process.env.CI_TEST_FILES);
      const repoGuardSelected = files.includes(${JSON.stringify(testPath)}) || files.includes(${JSON.stringify(runtimeGuard)});
      if (repoGuardSelected !== (process.env.PORTOS_PREGATE_REPO_GUARD_SLOT === '1')) {
        throw new Error('Shared guard slot marker did not match the selection');
      }
      console.log('fixture test stage entered', files.join(','));
      if (repoGuardSelected && process.env.FIXTURE_HOLD_TEST_SLOT === '1') process.stdin.resume();
    `);
    mkdirSync(dirname(join(fixture.root, testPath)), { recursive: true });
    write(testPath, '// Shared test selection fixture\n');
    write(runtimeGuard, '// Shared runtime guard selection fixture\n');
    write(otherTest, '// Always-run test selection fixture\n');
    git('add', '--all');
    git('commit', '-qm', 'shared test slot fixture');
    fixture.base = git('rev-parse', 'HEAD');
    const linked = join(fixture.scratch, 'linked-worktree');
    git('worktree', 'add', '--detach', linked, 'HEAD');
    for (const workspace of ['', 'client', 'server']) {
      mkdirSync(join(linked, workspace, 'node_modules'));
    }

    const runs = [];
    const start = (cwd, hold = false) => {
      const env = { ...process.env, FIXTURE_HOLD_TEST_SLOT: hold ? '1' : '0' };
      delete env.CI;
      const child = spawn(process.execPath, ['scripts/pregate.js', '--base', fixture.base, '--skip-lint'], {
        cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', data => { output += data; });
      child.stderr.on('data', data => { output += data; });
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', (status, signal) => resolve({ status, signal }));
      });
      const run = { child, closed, output: () => output };
      runs.push(run);
      return run;
    };
    const entered = 'fixture test stage entered';
    const waiting = 'waiting for the shared local test slot';
    const first = start(fixture.root, true);
    try {
      await expect.poll(first.output, { timeout: 10000 }).toContain(entered);
      const cancelled = start(linked);
      await expect.poll(cancelled.output, { timeout: 10000 }).toContain(waiting);
      cancelled.child.kill('SIGTERM');
      expect(await cancelled.closed).toEqual({ status: null, signal: 'SIGTERM' });
      expect(cancelled.output()).not.toContain(entered);

      const next = start(linked);
      await expect.poll(next.output, { timeout: 10000 }).toContain(waiting);
      expect(next.output()).not.toContain(entered);
      first.child.stdin.end();
      expect(await first.closed).toEqual({ status: 0, signal: null });
      expect(await next.closed).toEqual({ status: 0, signal: null });
      expect(next.output()).toContain(entered);
      const selections = next.output().split('\n').filter(line => line.startsWith(entered));
      expect(selections).toEqual([`${entered} ${testPath},${runtimeGuard}`, `${entered} ${otherTest}`]);
      expect(next.output()).toContain('Pregate passed');
    } finally {
      for (const { child } of runs) {
        child.stdin.end();
        child.kill('SIGTERM');
      }
      await Promise.allSettled(runs.map(({ closed }) => closed));
    }
  });

  // Only the fixture-owned scan process is signaled; no real test runner starts.
  it.skipIf(process.platform === 'win32')('attributes owner cancellation to its active stage and preserves SIGTERM', async () => {
    write('scripts/scan-diff-hidden-content.js', `
      console.log('fixture-stage-ready');
      setInterval(() => {}, 1000);
    `);
    const runner = spawn(process.execPath, ['scripts/pregate.js', '--base', fixture.base, '--skip-lint'], {
      cwd: fixture.root, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    runner.stderr.on('data', (data) => { stderr += data; });
    runner.stdout.on('data', (data) => {
      stdout += data;
      if (stdout.includes('fixture-stage-ready')) runner.kill('SIGTERM');
    });
    try {
      const result = await new Promise((resolve, reject) => {
        runner.once('error', reject);
        runner.once('close', (status, signal) => resolve({ status, signal }));
      });
      expect(result).toEqual({ status: null, signal: 'SIGTERM' });
      expect(stderr).toContain(`Pregate incomplete: stage="hidden-content scan" owner_pid=${runner.pid}`);
      expect(stderr).toMatch(/child_pid=\d+ received_signal=SIGTERM/);
      expect(stdout).not.toContain('Pregate passed');
    } finally {
      runner.kill('SIGKILL');
    }
  });

  // #12641/#12670: a Ctrl-C reaches pregate from the terminal group AND from
  // npm's forwarding; the duplicate used to kill pregate before it signalled the
  // stage, orphaning the runner. A group SIGTERM also kills the `sh -c` wrapper
  // npm runs the script under (dash on Linux does not always exec its last
  // command), and npm exits the moment that wrapper dies. The simulated shell
  // below never execs on its own, so only the script's own `exec` keeps the
  // wrapper out of the way. The fixture stage mirrors run-ci-tests.js: a
  // launcher that settles its own separately grouped child on a signal, plus
  // an in-group descendant that ignores signals and keeps writing.
  it.skipIf(process.platform === 'win32').each(['SIGINT', 'SIGTERM'])('settles every owned stage process before npm exits on a group %s', async (signal) => {
    const heartbeat = join(fixture.scratch, 'heartbeat');
    write('scripts/scan-diff-hidden-content.js', `
      import { spawn } from 'child_process';
      import { existsSync } from 'fs';
      const straggler = spawn(process.execPath, ['-e', "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});"
        + " setInterval(() => require('fs').appendFileSync(process.env.FIXTURE_HEARTBEAT, '.'), 10);"], { stdio: 'ignore' });
      const launched = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
      const settle = () => {
        process.kill(-launched.pid, 'SIGKILL');
        launched.once('exit', () => setTimeout(() => process.exit(1), 100));
      };
      process.on('SIGINT', settle);
      process.on('SIGTERM', settle);
      // Ready only once the straggler is provably writing.
      const ready = setInterval(() => {
        if (!existsSync(process.env.FIXTURE_HEARTBEAT)) return;
        clearInterval(ready);
        console.log('fixture-stage-ready ' + JSON.stringify([process.ppid, process.pid, straggler.pid, launched.pid]));
      }, 10);
      setInterval(() => {}, 1000);
    `);
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
    const nonExecShell = join(fixture.scratch, 'non-exec-shell');
    writeFileSync(nonExecShell, '#!/bin/sh\nexec /bin/sh "$1" "$2 ; :"\n', { mode: 0o755 });
    const npm = spawn('npm', ['run', 'pregate', '--', '--base', fixture.base, '--skip-lint'], {
      cwd: fixture.root, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
      env: { ...process.env, FIXTURE_HEARTBEAT: heartbeat, npm_config_script_shell: nonExecShell },
    });
    const alive = (pid) => {
      try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
    };
    let pregatePid = null;
    let owned = [];
    let stdout = '';
    let stderr = '';
    npm.stderr.on('data', (data) => { stderr += data; });
    npm.stdout.on('data', (data) => {
      stdout += data;
      const ready = /fixture-stage-ready (\[[\d,]+\])/.exec(stdout);
      if (ready && owned.length === 0) {
        [pregatePid, ...owned] = JSON.parse(ready[1]);
        // Ctrl-C reaches the whole foreground group: npm and pregate alike.
        process.kill(-npm.pid, signal);
      }
    });
    try {
      const closed = new Promise((resolve) => npm.once('close', resolve));
      const result = await new Promise((resolve, reject) => {
        npm.once('error', reject);
        npm.once('exit', (status, exitSignal) => resolve({ status, signal: exitSignal }));
      });
      // The boundary is npm's own exit: nothing pregate owns may outlive it.
      expect(alive(pregatePid)).toBe(false);
      expect(owned).toHaveLength(3);
      expect(owned.filter(alive)).toEqual([]);
      // Output is read after `close`, which a survivor holding the pipes would delay.
      await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 5000))]);
      expect(result.status === null ? result.signal : result.status).not.toBe(0);
      expect(stderr).toMatch(new RegExp(`stage="hidden-content scan" owner_pid=${pregatePid} child_pid=${owned[0]} received_signal=${signal}`));
      expect(stderr).toContain(`stage="hidden-content scan" cancelled by ${signal}; its process group has exited.`);
      expect(stdout).not.toContain('Pregate passed');
      const written = readFileSync(heartbeat, 'utf8').length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(readFileSync(heartbeat, 'utf8').length).toBe(written);
      expect(alive(unrelated.pid)).toBe(true);
    } finally {
      for (const pid of [npm.pid, unrelated.pid, ...owned].filter(Boolean)) {
        try { process.kill(-pid, 'SIGKILL'); } catch { /* not a live group */ }
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
  });

  // #13458: replay the kernel's exit/signal crossing at the CLI boundary.
  // Only an actually absent group gets the injected refusal; the subsequent
  // probe must still go to the kernel before the stage is reported as passed.
  it.skipIf(process.platform === 'win32')('verifies exact group absence after an exit-crossing EPERM', () => {
    const preload = join(fixture.scratch, 'exit-crossing.cjs');
    writeFileSync(preload, `
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGKILL') {
          try { kill(pid, 0); } catch (error) {
            if (error.code !== 'ESRCH') throw error;
            console.log('fixture-exit-crossing pgid=' + -pid);
            throw Object.assign(new Error('exit crossing'), { code: 'EPERM' });
          }
        }
        return kill(pid, signal);
      };
    `);
    write(trackedPath, `${clean}updated\n`);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', fixture.base, '--skip-lint'], {
      cwd: fixture.root, encoding: 'utf8',
    });
    expect(result.stdout).toMatch(/fixture-exit-crossing pgid=\d+/);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain('Pregate passed');
    expect(result.stdout).toContain('hidden-content scan passed');
  });

  // run-ci-tests.js leaves npm and Vitest in pregate's stage group, so pregate
  // owns them on every exit path, not only on cancellation.
  it.skipIf(process.platform === 'win32')('kills a descendant still running in the stage group after the stage exits', () => {
    const marker = join(fixture.scratch, 'straggler-pid');
    write('scripts/scan-diff-hidden-content.js', `
      import { spawn } from 'child_process';
      import { writeFileSync } from 'fs';
      const straggler = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"], { stdio: 'ignore' });
      writeFileSync(${JSON.stringify(marker)}, String(straggler.pid));
      setTimeout(() => process.exit(0), 200);
    `);
    const result = run('--skip-lint');
    const pid = Number(readFileSync(marker, 'utf8'));
    let alive = true;
    try { process.kill(pid, 0); } catch (error) { alive = error.code !== 'ESRCH'; }
    if (alive) process.kill(pid, 'SIGKILL');
    expect(alive).toBe(false);
    // Later stages are not fixtures here; only the scan stage's outcome matters.
    expect(result.stdout).toContain('hidden-content scan passed');
    expect(result.stderr).toContain('Stage "hidden-content scan" exited before its process group settled; verified group exit.');
  });

  // #12833: a stage's exit status is its only verdict; a failing provisioning
  // command must never be reported as passed.
  it('reports a stage that exits non-zero as failed and ends with its status', () => {
    write('scripts/scan-diff-hidden-content.js', "console.error('fixture provisioning failure'); process.exit(3);\n");
    const result = run('--skip-lint');
    expect(result.status).toBe(3);
    expect(result.stderr).toContain('hidden-content scan failed after');
    expect(result.stdout).not.toContain('Pregate passed');
    expect(result.stdout).not.toContain('hidden-content scan passed');
    expect(result.stderr).not.toContain('Receipt:');
    expect(existsSync(join(fixture.root, '.cache/pregate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports cancellation between stages with the signal status', () => {
    prepareGuardFixture();
    write('server/lib/helper.js', '// Helper.\nexport const helper = 1;\n');
    // Deliver the signal event at the completed-stage boundary so it cannot
    // race with the next child spawn. Pregate re-raises the real signal on exit.
    const preload = `
      const log = console.log;
      console.log = (...args) => {
        log(...args);
        if (args[0]?.startsWith('✔️ hidden-content scan passed')) process.emit('SIGTERM');
      };
    `;
    const result = spawnSync(process.execPath, [
      '--import', `data:text/javascript,${encodeURIComponent(preload)}`, 'scripts/pregate.js', '--base', fixture.base, '--full',
    ], { cwd: fixture.root, encoding: 'utf8' });
    expect(result.signal).toBe('SIGTERM');
    expect(result.stderr).toMatch(/Pregate incomplete: owner_pid=\d+ received_signal=SIGTERM between stages/);
    expect(result.stderr).toContain('cancelled by SIGTERM before every stage ran.');
    expect(result.stdout).not.toContain('▶️ server structural guards');
    expect(result.stdout).not.toContain('Pregate passed');
    expect(existsSync(join(fixture.root, '.cache/pregate'))).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('reports a stage child signal as incomplete rather than an ordinary assertion failure', () => {
    write('scripts/scan-diff-hidden-content.js', "process.kill(process.pid, 'SIGTERM');\n");
    const result = run('--skip-lint');
    expect(result.status).toBe(143);
    expect(result.stderr).toMatch(/Pregate incomplete: stage="hidden-content scan" owner_pid=\d+ child_pid=\d+ child_signal=SIGTERM/);
    expect(result.stderr).not.toContain('failed — fix it');
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.skipIf(process.platform === 'win32')('reports a stage that cannot be spawned as failed with exit 1', () => {
    const preload = join(fixture.scratch, 'spawn-error.cjs');
    writeFileSync(preload, `
      const cp = require('child_process');
      const spawn = cp.spawn;
      cp.spawn = (command, args, options) => spawn('/nonexistent/pregate-fixture-binary', [], options);
    `);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', fixture.base, '--skip-lint'], {
      cwd: fixture.root, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/❌ hidden-content scan could not start: spawn \/nonexistent\/pregate-fixture-binary ENOENT/);
    expect(result.stdout).not.toContain('Pregate passed');
  });

  it.skipIf(process.platform === 'win32')('reports a stage group that cannot be stopped as failed with exit 1', () => {
    const preload = join(fixture.scratch, 'unsettled-group.cjs');
    writeFileSync(preload, `
      const kill = process.kill.bind(process);
      process.kill = (pid, signal) => {
        if (pid < 0 && signal === 'SIGKILL') throw Object.assign(new Error('denied'), { code: 'EACCES' });
        return kill(pid, signal);
      };
    `);
    const result = spawnSync(process.execPath, ['--require', preload, 'scripts/pregate.js', '--base', fixture.base, '--skip-lint'], {
      cwd: fixture.root, encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/❌ hidden-content scan left processes in its group that could not be stopped \(group kill failed \(EACCES\); pgid=\d+;/);
    expect(result.stdout).not.toContain('Pregate passed');
  });
});
