import { describe, it, expect, afterEach, vi } from 'vitest';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { execFile } from './childProcess.js';
import { promisify } from 'node:util';
import { killProcessTree } from './bufferedSpawn.js';
import { spawnDetached, reapDetached, reapAndCleanDetachedDirs, reattachDetached, isDetachedRunning } from './detachedSpawn.js';
import { collect, createDetachedControlDirs, onClose, waitUntil } from '../test/detachedSpawnFixtures.js';

// Lifecycle-specific suite; durable admission has its own subprocess contract.
vi.mock('./databaseWriterRegistry.js', () => ({ reserveDatabaseWriter: () => ({
  assertLaunchAllowed() {}, launched() {}, completed() {},
}) }));

vi.mock('./bufferedSpawn.js', async (importOriginal) => ({
  ...(await importOriginal()),
  killProcessTree: vi.fn(),
}));

const execFileAsync = promisify(execFile);

const { cleanupControlDirs, tmpControlDir } = createDetachedControlDirs();
afterEach(cleanupControlDirs);

const ppidOf = async (pid) => {
  const { stdout } = await execFileAsync('ps', ['-o', 'ppid=', '-p', String(pid)]).catch(() => ({ stdout: '' }));
  const n = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(n) ? n : 0;
};
const aliveByPs = async (pid) => {
  const { stdout } = await execFileAsync('ps', ['-o', 'pid=', '-p', String(pid)]).catch(() => ({ stdout: '' }));
  return stdout.trim().length > 0;
};
// Walk a process's ancestor chain to the root (PPID 1 / 0).
const ancestorsOf = async (pid) => {
  const chain = [];
  let cur = await ppidOf(pid);
  while (cur > 1 && chain.length < 50) {
    chain.push(cur);
    cur = await ppidOf(cur);
  }
  return chain;
};

// The job's stdout as the tailer sees it on disk.
const readStdoutLog = (controlDir) => readFile(join(controlDir, 'stdout.log'), 'utf8').catch(() => '');

// A `sh` fragment that blocks until the test writes `marker`. Replaces a fixed
// `sleep N` in the fixtures below: the window a test needs open stays open for
// exactly as long as the test needs it, and not a second longer.
const blockUntil = (marker) => `while [ ! -f "${marker}" ]; do sleep 0.02; done`;

describe('spawnDetached', () => {
  it('reparents the job out of the spawner tree (escapes pm2 TreeKill)', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    expect(handle.pid).toBeGreaterThan(0);
    // The double-fork reparents the supervisor (the job's parent) to init once
    // the outer sh exits. TreeKill walks DOWN from the spawner's PID, so the
    // job escapes iff this test process is NOT an ancestor of the job. Poll
    // briefly to let the outer sh exit, then assert the spawner is absent from
    // the job's full ancestor chain.
    let ancestors = [];
    await waitUntil(async () => {
      ancestors = await ancestorsOf(handle.pid);
      return !ancestors.includes(process.pid);
    });
    expect(ancestors).not.toContain(process.pid);
    handle.kill('SIGKILL');
    await onClose(handle);
  });

  it('kill() signals the reparented job and surfaces the signal on close', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    expect(handle.pid).toBeGreaterThan(0);
    // Wait for the sleeper to actually be running under the recorded PID —
    // signalling before then would test nothing.
    await waitUntil(() => aliveByPs(handle.pid));
    const killed = handle.kill('SIGKILL');
    expect(killed).toBe(true);
    const { code, signal } = await onClose(handle);
    expect(signal).toBe('SIGKILL');
    expect(code).toBeNull();
    expect(handle.signalCode).toBe('SIGKILL');
  });

  it('killProcessGroup terminates a wrapper and its runtime child', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('python3', ['-c', [
      'import os, subprocess, time',
      'os.setpgid(0, 0)',
      "child = subprocess.Popen(['sleep', '30'])",
      'print(child.pid, flush=True)',
      'time.sleep(30)',
    ].join('; ')], { controlDir, pollMs: 25, killProcessGroup: true });
    const getOut = collect(handle.stdout);
    let runtimePid = 0;
    await waitUntil(() => {
      runtimePid = Number.parseInt(getOut().trim(), 10);
      return runtimePid > 0;
    });
    expect(runtimePid).toBeGreaterThan(0);
    expect(await aliveByPs(runtimePid)).toBe(true);
    const closed = onClose(handle);
    expect(handle.kill('SIGKILL')).toBe(true);
    await closed;
    let alive = true;
    await waitUntil(async () => {
      alive = await aliveByPs(runtimePid);
      return !alive;
    });
    expect(alive).toBe(false);
  });

  it('removes the control dir after the job ends when cleanup is set', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'printf "x\\n"; exit 0'], { controlDir, pollMs: 25, cleanup: true });
    await onClose(handle);
    // finish() fires the rm off unawaited after emitting close — wait for the
    // dir to actually be gone rather than for a fixed budget.
    await waitUntil(async () => !(await stat(controlDir).then(() => true).catch(() => false)));
    const present = await stat(controlDir).then(() => true).catch(() => false);
    expect(present).toBe(false);
  });

  it('surfaces a setup failure as an error event, not a rejection', async () => {
    // controlDir under a regular FILE → ensureDir fails (ENOTDIR). spawnDetached
    // must still resolve a handle and emit 'error' so the caller's on('error')
    // finalization runs (rejecting would strand the run / leak temps).
    const base = await tmpControlDir();
    const filePath = join(base, 'not-a-dir');
    await writeFile(filePath, 'x');
    const handle = await spawnDetached('sh', ['-c', 'true'], { controlDir: join(filePath, 'sub') });
    const err = await new Promise((resolve) => handle.on('error', resolve));
    expect(err).toBeInstanceOf(Error);
    expect(handle.pid).toBeNull();
  });

  // This shared quoted-argv/nonzero-exit contract runs locally on POSIX too;
  // the actual PowerShell launcher still needs a real Windows CI host.
  it('leaves the POSIX path on its own pid/group signalling (no tree-kill)', async () => {
    killProcessTree.mockClear();
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    // Attach the close listener BEFORE killing — the tail loop can fire 'close'
    // as soon as the signal lands.
    const closed = onClose(handle);
    await waitUntil(() => aliveByPs(handle.pid));
    expect(handle.kill('SIGKILL')).toBe(true);
    expect(killProcessTree).not.toHaveBeenCalled();
    await closed;
  });


  describe('reapDetached', () => {
    it('SIGTERMs a surviving orphan and reports it reaped', async () => {
      const controlDir = await tmpControlDir();
      const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
      const pid = handle.pid;
      expect(pid).toBeGreaterThan(0);
      // Attach the close listener BEFORE reaping — the killed sleeper writes
      // exit and the handle's own tail loop can fire 'close' before reap returns.
      const closed = onClose(handle);
      await waitUntil(() => aliveByPs(pid));
      const res = await reapDetached(controlDir, { graceMs: 3000, pollMs: 25 });
      expect(res.reaped).toBe(true);
      expect(res.pid).toBe(pid);
      expect(await aliveByPs(pid)).toBe(false);
      await closed;
    });

  });

  describe('reapAndCleanDetachedDirs', () => {
    it('reaps every surviving orphan under the parent and removes the dirs', async () => {
      const parent = await tmpControlDir();
      const a = join(parent, 'job-a');
      const b = join(parent, 'job-b');
      const hA = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir: a, pollMs: 25 });
      const hB = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir: b, pollMs: 25 });
      const closedA = onClose(hA);
      const closedB = onClose(hB);
      await waitUntil(async () => (await aliveByPs(hA.pid)) && (await aliveByPs(hB.pid)));
      // pollMs matches the per-job cadence the rest of this suite spawns with;
      // the default 250ms sentinel poll costs a quarter-second per dir here.
      // graceMs is explicit for the same reason the single-dir reap tests above
      // set it (#7951): the sweep reaps SEQUENTIALLY, and each dir is capped at
      // graceMs + 5000, so the 12s production default makes this one case cost
      // up to 34s — past any sane testTimeout. It normally finishes in ~150ms
      // because SIGTERM lands immediately, but on a machine loaded enough that
      // the exit is not observed before the grace elapses, both dirs wait out
      // the full escalation and the file times out with nothing wrong. What
      // this test asserts is that the sweep reaps every dir and removes it, not
      // how long production waits before SIGKILL — reapDetached's own tests
      // cover the escalation.
      const res = await reapAndCleanDetachedDirs(parent, { pollMs: 25, graceMs: 3000 });
      expect(res.reaped).toBe(2);
      expect(res.scanned).toBe(2);
      expect(await stat(a).then(() => true).catch(() => false)).toBe(false);
      expect(await stat(b).then(() => true).catch(() => false)).toBe(false);
      // Settle the handles, but do NOT require 'close' (#7951). Every assertion
      // above is already done; this only exists so the tailers are not left
      // polling. It cannot be an unconditional await: the sweep REMOVES each
      // control dir, and a handle learns its job ended by reading the `exit`
      // sentinel inside that dir. If the tailer has not observed the sentinel
      // before the rm — which is a race it wins on an idle machine and loses on
      // a loaded one — 'close' can never fire, and the await hangs until the
      // test times out no matter how large that budget is. That is what made
      // this case blow a 60s allowance while asserting nothing slow.
      await Promise.all([closedA, closedB].map((closed) => Promise.race([
        closed.catch(() => {}),
        new Promise((resolve) => { setTimeout(resolve, 1000); }),
      ])));
    // This case gets its own timeout because its worst case genuinely exceeds
    // the suite's 30s budget — it is the heaviest case in the file, and the
    // number below is derived, not padded (#7951):
    //
    //   2 x spawnDetached, each bounded by PID_TIMEOUT_MS ......... 20s
    //   waitUntil(...) for both children to be live ...............  5s
    //   reapAndCleanDetachedDirs, 2 dirs SEQUENTIALLY at
    //     graceMs 3000 + the 5000 hard-cap margin .................. 16s
    //   bounded settle of the two handles ......................... 1s
    //                                                              ----
    //                                                               42s
    //
    // Every term is now BOUNDED — that is the point. An earlier version of this
    // case ended on an unconditional `await` for both 'close' events, which the
    // dir removal above can make unreachable, so it could exceed any budget.
    //
    // It costs ~150ms when the machine is idle; every term above is a ceiling
    // that only a heavily loaded box approaches. Raising the GLOBAL budget to
    // cover this one case would blind every other test, so the allowance is
    // scoped here. If this starts timing out again, the cost moved — measure
    // which term grew rather than raising this number.
    }, 60000);

  });
});

describe('reattachDetached eligibility', () => {
  it('returns a handle while the recorded child is still alive', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    expect(await reattachDetached(controlDir, { deferTail: true })).toMatchObject({ pid: handle.pid });
    handle.kill('SIGKILL');
    await onClose(handle);
  });

  it('returns a replay handle after the child exited (RESULT line still unprocessed on disk)', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'printf "x\\n"; exit 0'], { controlDir, pollMs: 25 });
    await onClose(handle);
    expect(await reattachDetached(controlDir, { deferTail: true })).toMatchObject({ pid: handle.pid });
  });
});

describe('isDetachedRunning', () => {
  it('is true while the recorded child is still alive with no exit sentinel', async () => {
    const controlDir = await tmpControlDir();
    const handle = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    expect(await isDetachedRunning(controlDir)).toBe(true);
    handle.kill('SIGKILL');
    await onClose(handle);
  });

  it('is true when the live process matches the expected executable', async () => {
    const controlDir = await tmpControlDir();
    await writeFile(join(controlDir, 'pid'), String(process.pid));
    expect(await isDetachedRunning(controlDir, { executable: basename(process.execPath) })).toBe(true);
  });

  it('is false when a recycled live PID belongs to another process', async () => {
    const controlDir = await tmpControlDir();
    await writeFile(join(controlDir, 'pid'), String(process.pid));
    expect(await isDetachedRunning(controlDir, {
      executable: 'bash',
      args: ['/example/update.sh']
    })).toBe(false);
  });
});

describe('reattachDetached', () => {
  it('can defer replay until its owner has attached listeners', async () => {
    const controlDir = await tmpControlDir();
    const original = await spawnDetached('sh', ['-c', 'printf "RESULT:ok\\n"; exit 0'], { controlDir, pollMs: 25 });
    await onClose(original);
    const reattached = await reattachDetached(controlDir, { pollMs: 25, deferTail: true });
    const getOut = collect(reattached.stdout);
    const closed = onClose(reattached);
    reattached.startTail();
    expect((await closed).code).toBe(0);
    expect(getOut()).toBe('RESULT:ok\n');
  });
  it('replays a still-running survivor from the start and closes with its exit code', async () => {
    const controlDir = await tmpControlDir();
    const release = join(controlDir, 'go');
    // early output, then a pause the TEST releases, then late output + a
    // non-zero exit.
    const original = await spawnDetached(
      'sh', ['-c', `printf "early\\n"; ${blockUntil(release)}; printf "late\\n"; exit 5`],
      { controlDir, pollMs: 25 }
    );
    // Attach the original's close listener NOW (before it can fire) — 'close' is
    // one-shot, so a listener added after the child exits would never resolve.
    const originalClosed = onClose(original);
    // Let "early" land on disk, then re-attach as if the server had restarted.
    await waitUntil(async () => (await readStdoutLog(controlDir)).includes('early'));
    const reattached = await reattachDetached(controlDir, { pollMs: 25 });
    expect(reattached).not.toBeNull();
    expect(reattached.pid).toBe(original.pid);
    const getOut = collect(reattached.stdout);
    await writeFile(release, '1');
    const { code, signal } = await onClose(reattached);
    // The re-attached tailer reads from offset 0, so it sees the FULL output —
    // including bytes written before it attached — and the terminal exit code.
    expect(getOut()).toBe('early\nlate\n');
    expect(code).toBe(5);
    expect(signal).toBeNull();
    await originalClosed.catch(() => {});
  });

  it('recovers a job that FINISHED during the downtime (replays its result + close)', async () => {
    const controlDir = await tmpControlDir();
    const original = await spawnDetached('sh', ['-c', 'printf "RESULT:ok\\n"; exit 0'], { controlDir, pollMs: 25 });
    await onClose(original); // job already exited before we re-attach
    const reattached = await reattachDetached(controlDir, { pollMs: 25 });
    expect(reattached).not.toBeNull();
    const getOut = collect(reattached.stdout);
    const { code } = await onClose(reattached);
    expect(getOut()).toBe('RESULT:ok\n');
    expect(code).toBe(0);
  });

  it('emits a one-time "replayed" signal once the initial backlog is drained', async () => {
    const controlDir = await tmpControlDir();
    const release = join(controlDir, 'go');
    const original = await spawnDetached(
      'sh', ['-c', `printf "h1\\nh2\\n"; ${blockUntil(release)}; printf "live\\n"; exit 0`],
      { controlDir, pollMs: 25 }
    );
    const originalClosed = onClose(original);
    // let the backlog (h1/h2) land
    await waitUntil(async () => (await readStdoutLog(controlDir)).includes('h2'));
    const reattached = await reattachDetached(controlDir, { pollMs: 25 });
    const getOut = collect(reattached.stdout);
    let replayedCount = 0;
    let outAtReplayed = null;
    const replayed = new Promise((resolve) => {
      reattached.on('replayed', () => { replayedCount += 1; outAtReplayed = getOut(); resolve(); });
    });
    // Release "live" only once the replay boundary has been observed. The old
    // `sleep 1` made that ordering a race the test happened to win; gating on
    // the event makes it the thing the fixture guarantees.
    await replayed;
    await writeFile(release, '1');
    const { code } = await onClose(reattached);
    // 'replayed' fires exactly once, AFTER the pre-existing backlog was emitted
    // but BEFORE the post-restart "live" line — that's the boundary the stall
    // detector uses to avoid arming on instantly-replayed step history.
    expect(replayedCount).toBe(1);
    expect(outAtReplayed).toBe('h1\nh2\n');
    expect(getOut()).toBe('h1\nh2\nlive\n');
    expect(code).toBe(0);
    await originalClosed.catch(() => {});
  });

  it('returns null when there is no pid to attach to', async () => {
    const controlDir = await tmpControlDir();
    expect(await reattachDetached(controlDir, { pollMs: 25 })).toBeNull();
  });

  it('returns null for a dead pid with no exit sentinel', async () => {
    const controlDir = await tmpControlDir();
    await writeFile(join(controlDir, 'pid'), '2147483647');
    expect(await reattachDetached(controlDir, { pollMs: 25 })).toBeNull();
  });

  it('can SIGTERM the survivor through the re-attached handle', async () => {
    const controlDir = await tmpControlDir();
    const original = await spawnDetached('sh', ['-c', 'sleep 30'], { controlDir, pollMs: 25 });
    // Attach before the kill — the shared child's death closes BOTH handles, and
    // 'close' is one-shot, so the original's listener has to be wired up front.
    const originalClosed = onClose(original);
    await waitUntil(() => aliveByPs(original.pid));
    const reattached = await reattachDetached(controlDir, { pollMs: 25 });
    const closed = onClose(reattached);
    expect(reattached.kill('SIGTERM')).toBe(true);
    const { signal } = await closed;
    expect(signal).toBe('SIGTERM');
    await originalClosed.catch(() => {});
  });
});

describe('snapshotProcesses', () => {
  it('reports the ps state of each row and includes this process', async () => {
    const { snapshotProcesses } = await import('./detachedSpawn.js');
    const own = (await snapshotProcesses()).find(row => row.pid === process.pid);
    expect(own).toMatchObject({ ppid: process.ppid, pgid: expect.any(Number), state: expect.stringMatching(/^[A-Za-z]/) });
    expect(Number.isFinite(own.startedAt)).toBe(true);
  });
});
