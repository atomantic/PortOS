import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { currentContainmentMechanism, processAlive, runContainedWorker, runTrustedLocalWorker } from './containedWorker.js';

// Memory-reading failure injection. The watchdog reads memory through `ps` on
// macOS and through /proc on Linux; both reads are counted here, and a counted
// reading fails when `fail(index)` says so. `fail` is null outside the tests.
const memoryReadings = vi.hoisted(() => ({
  fail: null,
  seen: 0,
  next() {
    const index = this.seen;
    this.seen += 1;
    return this.fail ? this.fail(index) : false;
  },
}));
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal();
  const readFile = (path, ...rest) => {
    if (/^\/proc\/\d+\/status$/.test(String(path)) && memoryReadings.next()) {
      return Promise.reject(Object.assign(new Error('simulated read failure'), { code: 'EAGAIN' }));
    }
    return actual.readFile(path, ...rest);
  };
  return { ...actual, readFile };
});
vi.mock('../../lib/childProcess.js', async (importOriginal) => {
  const { promisify } = await import('node:util');
  const actual = await importOriginal();
  const execFileAsync = actual.execFile[promisify.custom];
  const execFile = Object.assign((...args) => actual.execFile(...args), {
    [promisify.custom]: (file, args, ...rest) => {
      const memoryReading = file === '/bin/ps' && args.some((arg) => String(arg).includes('rss='));
      if (memoryReading && memoryReadings.next()) {
        return Promise.reject(Object.assign(new Error('simulated spawn failure'), { code: 'EAGAIN' }));
      }
      return execFileAsync(file, args, ...rest);
    },
  });
  return { ...actual, execFile };
});

// Real-mechanism suite: these run only where the enforced sandbox exists. The
// adversarial boundary and limit checks run end to end through the probe route
// (routes/codeAnimationExecution.test.js); this file pins the worker lifecycle.
const mechanism = await currentContainmentMechanism();
const supported = mechanism.supported;
if (process.env.PORTOS_REQUIRE_LINUX_CONTAINMENT === '1' && mechanism.id !== 'linux-bubblewrap') {
  throw new Error(`Real Linux containment is required by this test job: ${mechanism.reason}`);
}
const roots = [];
afterEach(() => vi.unstubAllEnvs());
const workspaceRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), 'portos-contained-worker-'));
  roots.push(root);
  return root;
};
const node = (extra = []) => ({ executable: process.execPath, argv: (entry) => [entry, ...extra] });
afterAll(async () => { await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))); });

describe('contained worker refusal', () => {
  it.skipIf(process.platform !== 'linux')('refuses a present wrapper that cannot create namespaces before staging', async () => {
    const root = await workspaceRoot();
    await expect(runContainedWorker({
      tool: node(), workspaceRoot: root, bubblewrapPath: '/usr/bin/false',
    })).rejects.toMatchObject({ code: 'CODE_ANIMATION_CONTAINMENT_UNAVAILABLE', message: expect.stringContaining('user namespaces') });
    expect(await readdir(root)).toEqual([]);
  });


  it('refuses with no enforced mechanism and creates no workspace', async () => {
    const root = await workspaceRoot();
    await expect(runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs',
      files: [{ path: 'main.cjs', content: 'require("fs").writeFileSync("/tmp/never", "x")' }],
      seatbeltPath: join(root, 'missing-sandbox-exec'),
      bubblewrapPath: join(root, 'missing-bwrap'),
    })).rejects.toMatchObject({ status: 503, code: 'CODE_ANIMATION_CONTAINMENT_UNAVAILABLE' });
    expect(await readdir(root)).toEqual([]);
  });
});

describe.skipIf(!supported)('contained worker lifecycle under the real host sandbox', () => {
  it('allows native worker threads to complete without granting subprocess creation', async () => {
    const root = await workspaceRoot();
    const result = await runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs',
      files: [{ path: 'main.cjs', content: `
const { Worker } = require('worker_threads');
const worker = new Worker('require("worker_threads").parentPort.postMessage("thread complete")', { eval: true });
worker.on('message', (value) => console.log(value));
worker.on('error', () => process.exit(1));
` }],
    });
    expect(result).toMatchObject({ status: 'completed', processGroupClear: true });
    expect(result.stdout).toContain('thread complete');
    expect(await readdir(root)).toEqual([]);
  });


  it('stages input read-only, collects regular output files, then removes the workspace', async () => {
    const root = await workspaceRoot();
    let collected = null;
    const result = await runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'src/main.cjs',
      files: [
        { path: 'src/main.cjs', content: 'const fs = require("fs"); const out = process.env.PORTOS_WORKER_OUTPUT; fs.mkdirSync(out + "/frames"); fs.writeFileSync(out + "/frames/0001.txt", fs.readFileSync(__dirname + "/../assets/cue.txt")); console.log("rendered");' },
        { path: 'assets/cue.txt', content: Buffer.from('frame').toString('base64'), encoding: 'base64' },
      ],
      onOutput: async (dir, outputs) => { collected = { outputs, body: await readFile(join(dir, 'frames/0001.txt'), 'utf8') }; },
    });
    expect(result).toMatchObject({ status: 'completed', mechanism: mechanism.id, exitCode: 0, processGroupClear: true });
    expect(result.stdout).toContain('rendered');
    expect(collected).toEqual({ outputs: [{ path: 'frames/0001.txt', bytes: 5 }], body: 'frame' });
    expect(await readdir(root)).toEqual([]);
  });

  it('refuses output a worker linked rather than wrote, without handing it to the caller', async () => {
    const root = await workspaceRoot();
    let handed = false;
    const result = await runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs',
      files: [{ path: 'main.cjs', content: 'require("fs").symlinkSync("/etc/hosts", process.env.PORTOS_WORKER_OUTPUT + "/hosts")' }],
      onOutput: async () => { handed = true; },
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'output-invalid', invalidOutputs: ['hosts'], outputs: [] });
    expect(handed).toBe(false);
  });

  it('reports a failing worker with its diagnostics and an empty process group', async () => {
    const root = await workspaceRoot();
    const result = await runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs',
      files: [{ path: 'main.cjs', content: 'console.error("scene failed: missing camera"); process.exit(3)' }],
    });
    expect(result).toMatchObject({ status: 'failed', reason: 'exit', exitCode: 3, processGroupClear: true });
    expect(result.stderr).toContain('scene failed: missing camera');
  });

  it('refuses an entrypoint that is not a staged file before spawning', async () => {
    const root = await workspaceRoot();
    await expect(runContainedWorker({
      tool: node(), workspaceRoot: root, entrypoint: '../escape.cjs', files: [{ path: 'main.cjs', content: '' }],
    })).rejects.toMatchObject({ status: 400, code: 'CODE_ANIMATION_STAGE_PATH' });
    expect(await readdir(root)).toEqual([]);
  });
});


describe.skipIf(!['darwin', 'linux'].includes(process.platform))('explicit trusted-local worker supervision', () => {
  it('hands each output line to its callback while the worker is still running, and survives a throwing callback', async () => {
    const root = await workspaceRoot();
    const lines = [];
    // The worker only finishes once the callback for its first line has answered
    // it through the workspace: a callback that waited for exit would hang here.
    const result = await runTrustedLocalWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs', limits: { wallSeconds: 15 },
      files: [{ path: 'main.cjs', content: `
const fs = require('fs');
const answered = process.env.PORTOS_WORKER_OUTPUT + '/answered';
process.stdout.write('first\\npart');
const wait = setInterval(() => {
  if (!fs.existsSync(answered)) return;
  clearInterval(wait);
  console.error('warned');
  console.error('warned again');
  console.error('warned last');
  process.stdout.write('ial line\\r\\nlast');
}, 20);
` }],
      onStdoutLine: (line) => {
        lines.push(line);
        if (line === 'first') writeFileSync(join(root, readdirSync(root)[0], 'output', 'answered'), 'yes');
      },
      onStderrLine: (() => {
        const errors = [null, undefined, new Error('a caller bug')];
        return () => { throw errors.shift(); };
      })(),
    });
    expect(result).toMatchObject({ status: 'completed', processGroupClear: true });
    // Split on line ends across chunks, CR dropped, and the unterminated tail delivered at exit.
    expect(lines).toEqual(['first', 'partial line', 'last']);
    expect(result.stdout).toContain('last');
    expect(result.stderr).toContain('warned');
  }, 20000);

  it('scrubs credentials and kills the owned parent and child group on cancel', async () => {
    vi.stubEnv('PORTOS_API_TOKEN', 'synthetic-worker-token');
    const root = await workspaceRoot();
    const controller = new AbortController();
    // The source announces its child, then requests cancellation through an
    // output marker observed by this test; no timing assumption about startup.
    const pending = runTrustedLocalWorker({
      tool: node(), workspaceRoot: root, entrypoint: 'main.cjs', signal: controller.signal,
      files: [{ path: 'main.cjs', content: `
const fs = require('fs');
const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
console.log(JSON.stringify({ child: child.pid, token: !!process.env.PORTOS_API_TOKEN }));
fs.writeFileSync(process.env.PORTOS_WORKER_OUTPUT + '/ready', 'ready');
setInterval(() => {}, 1000);
` }], limits: { wallSeconds: 15 },
    });
    let ready = false;
    for (let attempt = 0; attempt < 150 && !ready; attempt += 1) {
      for (const directory of await readdir(root)) {
        ready ||= await readFile(join(root, directory, 'output', 'ready'), 'utf8').then(() => true, () => false);
      }
      if (!ready) await new Promise(resolve => setTimeout(resolve, 50));
    }
    controller.abort();
    const result = await pending;
    expect(ready).toBe(true);
    expect(result).toMatchObject({ status: 'terminated', reason: 'canceled', contained: false, mechanism: 'trusted-local', processGroupClear: true });
    const evidence = JSON.parse(result.stdout.trim());
    expect(evidence.child).toBeGreaterThan(0);
    expect(evidence.token).toBe(false);
    expect(processAlive(evidence.child)).toBe(false);
    expect(await readdir(root)).toEqual([]);
  }, 20000);

  it('keeps a trusted-local worker running when single memory readings fail between good ones', async () => {
    const root = await workspaceRoot();
    memoryReadings.seen = 0;
    memoryReadings.fail = (index) => index % 2 === 1;
    try {
      const result = await runTrustedLocalWorker({
        tool: node(), workspaceRoot: root, entrypoint: 'main.cjs', tickMs: 5, limits: { wallSeconds: 15 },
        files: [{ path: 'main.cjs', content: 'setTimeout(() => console.log("finished"), 1000);' }],
      });
      expect(result).toMatchObject({ status: 'completed', reason: null, processGroupClear: true });
      expect(result.stdout).toContain('finished');
      // Many readings happened, and every other one failed: the count resets on each good reading.
      expect(memoryReadings.seen).toBeGreaterThan(20);
    } finally {
      memoryReadings.fail = null;
    }
  }, 20000);

  it('stops a trusted-local worker with reason watchdog after ten memory readings fail in a row', async () => {
    const root = await workspaceRoot();
    memoryReadings.seen = 0;
    memoryReadings.fail = () => true;
    try {
      const result = await runTrustedLocalWorker({
        tool: node(), workspaceRoot: root, entrypoint: 'main.cjs', tickMs: 5, limits: { wallSeconds: 15 },
        files: [{ path: 'main.cjs', content: 'setTimeout(() => console.log("finished"), 10000);' }],
      });
      expect(result).toMatchObject({ status: 'terminated', reason: 'watchdog' });
      expect(memoryReadings.seen).toBe(10);
      expect(result.durationMs).toBeLessThan(8000);
    } finally {
      memoryReadings.fail = null;
    }
  }, 20000);
});

describe('groupAlive EPERM resolution', () => {
  const eperm = () => { throw Object.assign(new Error('Synthetic EPERM'), { code: 'EPERM' }); };
  it('treats a darwin EPERM group with no live member as clear, and keeps a live member or failed observation alive', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    expect(await groupAlive(99, { kill: eperm, platform: 'darwin', observe: async () => false })).toBe(false);
    expect(await groupAlive(99, { kill: eperm, platform: 'darwin', observe: async () => true })).toBe(true);
    expect(await groupAlive(99, { kill: eperm, platform: 'linux' })).toBe(true);
    expect(await groupAlive(99, { kill: () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); }, platform: 'darwin' })).toBe(false);
  });
});

describe('groupAlive Linux async /proc scan', () => {
  const aliveKill = () => {};

  it('short-circuits without listing /proc when the group leader is alive', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    const readProcDir = vi.fn(async () => []);
    const readStat = vi.fn(async (pid) => (pid === 420 ? { state: 'S', group: 420 } : null));
    expect(await groupAlive(420, { kill: aliveKill, platform: 'linux', readProcDir, readStat })).toBe(true);
    expect(readStat).toHaveBeenCalledTimes(1);
    expect(readStat).toHaveBeenCalledWith(420);
    expect(readProcDir).not.toHaveBeenCalled();
  });

  it('scans /proc with bounded concurrency and stops starting reads once a live non-leader member is found', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    const entries = ['self', 'cpuinfo', '420', ...Array.from({ length: 200 }, (_, i) => String(1000 + i))];
    let inFlight = 0;
    let maxInFlight = 0;
    const readPids = [];
    const readStat = vi.fn(async (pid) => {
      readPids.push(pid);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 2));
      inFlight -= 1;
      if (pid === 420) return { state: 'Z', group: 420 };
      if (pid === 1010) return { state: 'R', group: 420 };
      return { state: 'S', group: pid };
    });

    expect(await groupAlive(420, {
      kill: aliveKill, platform: 'linux', readProcDir: async () => entries, readStat,
    })).toBe(true);
    expect(maxInFlight).toBeLessThanOrEqual(32);
    // Leader read + initial bounded batch (<= 32), stopping well before scanning all 200 entries.
    expect(readPids.length).toBeLessThan(64);
  });

  it('returns false for a zombie-only group', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    const entries = ['420', '421', '422', '900'];
    const stats = new Map([
      [420, { state: 'Z', group: 420 }],
      [421, { state: 'X', group: 420 }],
      [422, null],
      [900, { state: 'S', group: 900 }],
    ]);
    const readStat = vi.fn(async (pid) => stats.get(pid) ?? null);
    expect(await groupAlive(420, {
      kill: aliveKill, platform: 'linux', readProcDir: async () => entries, readStat,
    })).toBe(false);
    // Leader 420 is checked once before readdir and skipped during the scan.
    expect(readStat.mock.calls.filter(([pid]) => pid === 420)).toHaveLength(1);
  });

  it('returns true if listing /proc fails so teardown is never falsely reported complete', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    const readProcDir = vi.fn(async () => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    const readStat = vi.fn(async () => null);
    expect(await groupAlive(420, { kill: aliveKill, platform: 'linux', readProcDir, readStat })).toBe(true);
  });

  it('does not block the event loop while scanning a large /proc directory', async () => {
    const { groupAlive } = await import('./containedWorker.js');
    const entries = Array.from({ length: 400 }, (_, i) => String(2000 + i));
    let timerTicks = 0;
    const ticker = setInterval(() => { timerTicks += 1; }, 1);
    try {
      const readStat = async (pid) => {
        await new Promise((resolve) => setTimeout(resolve, 1));
        return pid === 420 ? null : { state: 'S', group: pid };
      };
      expect(await groupAlive(420, {
        kill: aliveKill, platform: 'linux', readProcDir: async () => entries, readStat,
      })).toBe(false);
      expect(timerTicks).toBeGreaterThan(0);
    } finally {
      clearInterval(ticker);
    }
  });
});
