import { describe, expect, it } from 'vitest';
import { spawn } from 'child_process';
import { mkdirSync } from 'fs';
import { dirname, join } from 'path';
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
});
