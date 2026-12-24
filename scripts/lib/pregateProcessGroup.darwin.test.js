import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { usePregateFixture } from './pregateTestFixtures.js';

describe('stage process ownership', () => {
  const fixture = usePregateFixture();
  const { git, write } = fixture;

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
      const child = spawn(process.execPath, ['scripts/pregate.js', '--base', fixture.base, '--tests', '--skip-lint'], {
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
});

// A temporary directory stands in for Git's common directory: real worktrees queue on the real one.
describe.skipIf(process.platform !== 'darwin')('shared test slot queue', () => {
  const moduleUrl = pathToFileURL(join(import.meta.dirname, 'pregateProcessGroup.js')).href;

  async function withQueue(body) {
    const dir = mkdtempSync(join(tmpdir(), 'portos-pregate-queue-'));
    const log = join(dir, 'events');
    const driver = join(dir, 'driver.mjs');
    writeFileSync(log, '');
    writeFileSync(driver, `
      import { installOwnerCancellation, runStage } from ${JSON.stringify(moduleUrl)};
      const [name, hold] = process.argv.slice(2);
      const stage = { name, command: process.execPath, env: {}, sharedTestSlot: true, args: ['--input-type=module', '-e', \`
        import { appendFileSync } from 'fs';
        const log = ${JSON.stringify(log)};
        appendFileSync(log, 'start \${name}\\\\n');
        if (\${hold === 'hold'}) await new Promise((done) => process.stdin.on('end', done).resume());
        else await new Promise((done) => setTimeout(done, 200));
        appendFileSync(log, 'end \${name}\\\\n');
      \`] };
      const owner = installOwnerCancellation();
      await runStage(stage, owner, ${JSON.stringify(dir)}, ${JSON.stringify(dir)});
      owner.release();
      if (owner.signal) process.kill(process.pid, owner.signal);
    `);
    const runs = [];
    const start = (name, hold = '') => {
      const child = spawn(process.execPath, [driver, name, hold], { stdio: ['pipe', 'pipe', 'pipe'] });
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
    const events = () => readFileSync(log, 'utf8').trim().split('\n');
    const tickets = () => readdirSync(dir).filter(file => file.includes('ticket'));
    const queued = async (name) => {
      const run = start(name);
      await expect.poll(run.output, { timeout: 10000 }).toContain('waiting for the shared local test slot');
      return run;
    };
    const hold = async () => {
      const run = start('holder', 'hold');
      await expect.poll(events, { timeout: 10000 }).toContain('start holder');
      return run;
    };
    try {
      await body({ start, queued, hold, events, tickets });
    } finally {
      for (const { child } of runs) {
        child.stdin.end();
        child.kill('SIGCONT');
        child.kill('SIGTERM');
      }
      await Promise.allSettled(runs.map(({ closed }) => closed));
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const served = (...names) => names.flatMap(name => [`start ${name}`, `end ${name}`]);

  it('serves waiting runs in arrival order, even when the oldest is slow to try', () => withQueue(async ({ queued, hold, events, tickets }) => {
    const holder = await hold();
    const first = await queued('first');
    const second = await queued('second');
    const third = await queued('third');
    // A stopped oldest waiter still holds its place while the slot is free.
    first.child.kill('SIGSTOP');
    holder.child.stdin.end();
    await holder.closed;
    const late = await queued('late');
    await delay(2500);
    expect(events()).toEqual(served('holder'));
    first.child.kill('SIGCONT');
    await Promise.all([first, second, third, late].map(run => run.closed));
    expect(events()).toEqual(served('holder', 'first', 'second', 'third', 'late'));
    expect([first, second, third, late].map(run => run.output().match(/place (\d+) in the queue/)?.[1])).toEqual(['1', '2', '3', '4']);
    expect(tickets()).toEqual([]);
  }), 30000);

  it('drops killed and interrupted waiters without blocking the runs behind them', () => withQueue(async ({ queued, hold, events, tickets }) => {
    const holder = await hold();
    const killed = await queued('killed');
    const interrupted = await queued('interrupted');
    const survivor = await queued('survivor');
    expect(tickets()).toHaveLength(3);
    interrupted.child.kill('SIGTERM');
    expect(await interrupted.closed).toEqual({ status: null, signal: 'SIGTERM' });
    expect(tickets()).toHaveLength(2);
    killed.child.kill('SIGKILL');
    await killed.closed;
    holder.child.stdin.end();
    expect(await survivor.closed).toEqual({ status: 0, signal: null });
    expect(events()).toEqual(served('holder', 'survivor'));
    expect(tickets()).toEqual([]);
  }), 30000);
});
