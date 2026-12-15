/** Incremental snapshot contracts exercised with native rsync, tar and temporary install/destination trees. */
import { authorityBodies, snapshotCutSeam } from './backup.test.fixture.js';
import { execFileSync, spawn as spawnChild } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { describe, expect, vi } from 'vitest';
import { runBackup } from './backup.js';
import { dest, excludes, fixture, native, nextRun, put, rsyncAvailable, source, stored, textHash, useIncrementalSnapshotFixture } from './backup/incremental.test.fixture.js';

describe.skipIf(!rsyncAvailable || process.platform !== 'darwin')('incremental snapshots', () => {
  useIncrementalSnapshotFixture();

  authorityBodies.it('completes twenty native backups while source directories and links vanish', async context => {
    vi.stubEnv('PORTOS_RSYNC', '/usr/bin/rsync');
    await put('stable.txt', 'always present');
    // Briefly hold each state so openrsync can observe both sides of the
    // churn without the fixture continuously flooding filesystem events.
    const startChurn = program => spawnChild(process.execPath, ['-e', `
      const pulse = new Int32Array(new SharedArrayBuffer(4));
      const dwell = () => Atomics.wait(pulse, 0, 0, 5);
      ${program}
    `, source()], { stdio: ['ignore', 'pipe', 'ignore'] });
    const churn = [
      startChurn(`
        const { mkdirSync, rmdirSync, unlinkSync, writeFileSync } = require('node:fs');
        const { join } = require('node:path');
        const paths = Array.from({ length: 48 }, (_, i) => join(process.argv[1], 'directory ' + i));
        let started = false;
        while (true) {
          for (const path of paths) {
            mkdirSync(path);
            writeFileSync(join(path, 'record'), 'synthetic');
          }
          if (!started) { process.stdout.write('ready'); started = true; }
          dwell();
          for (const path of paths) {
            unlinkSync(join(path, 'record'));
            rmdirSync(path);
          }
          dwell();
        }
      `),
      startChurn(`
        const { symlinkSync, unlinkSync } = require('node:fs');
        const { join } = require('node:path');
        const paths = Array.from({ length: 48 }, (_, i) => join(process.argv[1], 'symbolic link ' + i));
        let started = false;
        while (true) {
          for (const path of paths) symlinkSync('stable.txt', path);
          if (!started) { process.stdout.write('ready'); started = true; }
          dwell();
          for (const path of paths) unlinkSync(path);
          dwell();
        }
      `),
    ];
    const closed = churn.map(proc => once(proc, 'close'));
    try {
      await Promise.all(churn.map((proc, i) => Promise.race([
        once(proc.stdout, 'data'),
        closed[i].then(() => { throw new Error('Source churn fixture exited during startup'); }),
      ])));
      let sawDirectory = false;
      let sawSymlink = false;
      for (let i = 0; i < 20; i++) {
        // Drain the current backup after a timeout without starting another.
        if (context.signal.aborted) return;
        const result = await nextRun({ retentionCount: 1 });
        expect(result.status).toBe('ok');
        await expect(native.readFile(stored(dest, result.snapshotId, 'stable.txt'), 'utf8')).resolves.toBe('always present');
        sawDirectory ||= Object.keys(result.manifest.files).some(path => path.startsWith(`${fixture}/directory `));
        sawSymlink ||= Object.keys(result.manifest.links ?? {}).some(path => path.startsWith(`${fixture}/symbolic link `));
      }
      expect(sawDirectory).toBe(true);
      expect(sawSymlink).toBe(true);
      expect(churn.every(proc => proc.exitCode === null)).toBe(true);
    } finally {
      for (const proc of churn) proc.kill();
      await Promise.all(closed);
    }
  }, 30_000);

  authorityBodies.it('counts three files rewritten at the publication cut', async () => {
    // Keep the parent directory outside the recopy window so only changes to
    // the three existing files are under test.
    const names = ['one.txt', 'two words.txt', 'three.txt'];
    for (const name of names) await put(name, 'before');
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      for (const name of names) await put(name, 'final bytes', new Date());
      return acquire(...args);
    };

    const result = await runBackup(dest, null, { excludePaths: excludes });
    expect(result).toMatchObject({ deltaFiles: 3, manifest: { deltaFiles: 3 } });
    for (const name of names) {
      await expect(native.readFile(stored(dest, result.snapshotId, name), 'utf8')).resolves.toBe('final bytes');
    }
  });

  authorityBodies.it('captures a native atomic directory exchange before the cut', async () => {
    for (const [dir, bytes] of [['left', 'one'], ['right', 'two']]) {
      await native.mkdir(join(source(), dir));
      await put(join(dir, 'same'), bytes);
    }
    const first = await nextRun();
    snapshotCutSeam.wrap = async (acquire, ...args) => {
      execFileSync('python3', ['-c',
        'import ctypes, os, sys; lib = ctypes.CDLL(None, use_errno=True); '
        + 'assert lib.renamex_np(os.fsencode(sys.argv[1]), os.fsencode(sys.argv[2]), 2) == 0, ctypes.get_errno()',
        join(source(), 'left'), join(source(), 'right')]);
      return acquire(...args);
    };
    const next = await nextRun();
    for (const [dir, before, after] of [['left', 'one', 'two'], ['right', 'two', 'one']]) {
      const name = join(dir, 'same');
      expect(next.manifest.files[join(fixture, name)]).toBe(textHash(after));
      await expect(native.readFile(stored(dest, next.snapshotId, name), 'utf8')).resolves.toBe(after);
      await expect(native.readFile(stored(dest, first.snapshotId, name), 'utf8')).resolves.toBe(before);
    }
  });
});
