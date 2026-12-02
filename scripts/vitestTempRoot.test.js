import { afterAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createVitestTempFixture, runWatchConfigRestart } from './lib/vitestTempRootFixture.js';
import { ORPHAN_SCAN_STAMP, STALE_ROOT_AGE_MS, killTestBrowsersUnder, sweepStaleRunRoots, terminatePid, writeOwnerFile } from './lib/vitestStaleRunRoots.js';
import { ownTestBodies, recordTempRootOwner } from '../server/lib/mockPathsDataRoot.js';
import { readTestProcesses, testProcessRoot, testProcessSettlement } from './lib/testOwnedProcesses.js';
import { isProcessAlive } from '../server/test/processAlive.js';

// Vitest can cancel a wrapper before its async body reaches finally.
const owned = ownTestBodies(it);
afterAll(() => owned.drain());
const SERVER_CONFIGS = Object.freeze({
  'vitest.config.js': new URL('../server/vitest.config.js', import.meta.url),
  'vitest.config.db.js': new URL('../server/vitest.config.db.js', import.meta.url),
});

describe('real workspace runner temp lifecycle', () => {
  const workspace = 'server';
  describe.each(['vitest.config.js', 'vitest.config.db.js'])('%s', (config) => {
    for (const outcome of ['success', 'failure', 'leak']) {
      it(`${workspace} removes framework scratch on ${outcome}, preserving host artifacts`, () => {
        const host = mkdtempSync(join(tmpdir(), 'vrt-'));
        recordTempRootOwner(host);
        try {
          // Even nanoid-looking pre-existing directories belong to the host.
          const untouched = 'A'.repeat(21);
          mkdirSync(join(host, untouched));
          writeFileSync(join(host, untouched, 'keep'), 'host data');
          const body = outcome === 'failure' ? "expect(true).toBe(false);"
            : outcome === 'leak' ? "writeFileSync(join(tmpdir(), 'fixture-leak'), 'unexpected');"
              : 'expect(true).toBe(true);';
          const configUrl = SERVER_CONFIGS[config];
          const { args, options } = createVitestTempFixture(host, workspace, body, configUrl);
          const result = spawnSync(process.execPath, args, options);
          expect(result.error).toBeUndefined();
          expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(outcome === 'success' ? 0 : 1);
          if (outcome === 'leak') expect(result.stderr).toContain('test temp leak: fixture-leak');
          const expected = process.platform === 'win32' ? [untouched, 'fixture'] : [untouched, 'fixture', ORPHAN_SCAN_STAMP];
          expect(readdirSync(host).sort()).toEqual(expected.sort());
        } finally {
          rmSync(host, { recursive: true, force: true });
        }
      }, 25000);
    }
  });

  owned.it('reuses config ownership on reimport and reclaims it after interruption, preserving a live owner', async () => {
    const host = mkdtempSync(join(tmpdir(), 'vrt-'));
    recordTempRootOwner(host);
    let child;
    try {
      const live = join(host, 'pvt-live');
      mkdirSync(live);
      writeOwnerFile(live);
      const env = { ...process.env, TMPDIR: host, TMP: host, TEMP: host };
      delete env.PORTOS_TEST_TEMP_ROOT;
      // Load the real config in an interrupted process; IPC acknowledges that
      // ownership is stamped before the parent kills it, without sleeps.
      child = spawn(process.execPath, ['--input-type=module', '-e',
        `await import(${JSON.stringify(new URL('../server/vitest.config.js', import.meta.url).href)});
         const root = process.env.PORTOS_TEST_TEMP_ROOT;
         await import(${JSON.stringify(new URL('../server/vitest.config.js?reimport', import.meta.url).href)});
         if (process.env.PORTOS_TEST_TEMP_ROOT !== root) throw Error('reimport created another root');
         // Keep IPC referenced until the parent deliberately interrupts this owner.
         process.on('message', () => {});
         process.send(root);`],
        { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      const closed = new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      const owned = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('config did not start')), 15000);
        child.once('message', root => { clearTimeout(timer); resolve(root); });
        child.once('error', err => { clearTimeout(timer); reject(err); });
        child.once('exit', () => { clearTimeout(timer); reject(Error('config exited before handshake')); });
      });
      expect(existsSync(owned)).toBe(true);
      const read = pids => readTestProcesses(pids ?? [process.pid, process.ppid, child.pid]);
      sweepStaleRunRoots(host, { read });
      expect(existsSync(owned)).toBe(true);
      child.kill('SIGKILL');
      await closed;
      sweepStaleRunRoots(host, { read });
      expect(existsSync(owned)).toBe(false);
      expect(existsSync(live)).toBe(true);
    } finally {
      child?.kill('SIGKILL');
      rmSync(host, { recursive: true, force: true });
    }
  }, 20000);
  owned.it('server watch-config restart re-stamps the live owner so a later sweep keeps the root', async ({ signal }) => {
    const host = mkdtempSync(join(tmpdir(), 'vrt-'));
    recordTempRootOwner(host);
    let cleanupConfirmed = true;
    try {
      await runWatchConfigRestart(host, 'server', new URL('../server/vitest.config.js', import.meta.url), ({ first, restarted, pid }) => {
        // The restart reused the pathname and the main process re-stamped it.
        expect(restarted.root).toBe(first.root);
        expect(restarted.owner.split(' ')[0]).toBe(String(pid));
        expect(existsSync(join(first.root, '.owner.pid'))).toBe(true);
        // Six idle hours later, the next launch's sweep must not reclaim a live watcher.
        const aged = new Date(Date.now() - STALE_ROOT_AGE_MS - 60000);
        utimesSync(first.root, aged, aged);
        sweepStaleRunRoots(host);
        expect(existsSync(first.root)).toBe(true);
        rmSync(mkdtempSync(join(first.root, 'after-sweep-')), { recursive: true });
      }, { signal });
    } catch (error) {
      if (error.code === 'FIXTURE_CLOSE_UNCONFIRMED') cleanupConfirmed = false;
      // Cancellation is expected, but failed process settlement is still fatal.
      if (error.code !== 'FIXTURE_CALLER_CANCELLED') throw error;
    } finally {
      if (cleanupConfirmed) rmSync(host, { recursive: true, force: true });
    }
  }, 150000); // must exceed the fixture's readiness bound (WATCH_READY_MS)
});

// #10840: a capture browser whose test process died without cleanup.
describe.skipIf(process.platform === 'win32')('orphaned test browser sweep', () => {
  // Stand-in for a test Chrome: a detached process carrying a test profile flag,
  // started by a parent that exits without cleanup. Returns both pids.
  const orphanBrowser = profile => {
    const parent = spawnSync(process.execPath, ['-e', `
      const { spawn } = require('node:child_process');
      const child = spawn(process.execPath, ['-e',
        'setInterval(() => {}, 1000); process.send("ready");',
        '--', '--headless=new', '--user-data-dir=' + ${JSON.stringify(profile)}],
        { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      const deadline = setTimeout(() => {
        child.kill('SIGKILL');
        process.exit(1);
      }, 5000);
      child.once('message', () => {
        clearTimeout(deadline);
        child.disconnect();
        child.unref();
        process.stdout.write(String(child.pid));
      });`], { encoding: 'utf8' });
    expect(parent.status, 'detached fixture parent exited without a readiness handshake').toBe(0);
    const pid = Number(parent.stdout);
    expect(Number.isSafeInteger(pid) && pid > 1, 'detached fixture did not return a valid PID').toBe(true);
    return { parentPid: parent.pid, pid };
  };
  const gone = async pid => {
    for (let i = 0; i < 100 && isProcessAlive(pid); i++) await new Promise(resolve => setTimeout(resolve, 50));
    return !isProcessAlive(pid);
  };

  owned.it('stops a browser left by a dead run and keeps one a live run still owns', async () => {
    const host = mkdtempSync(join(tmpdir(), 'vrt-'));
    recordTempRootOwner(host);
    const pids = [];
    try {
      const dead = join(host, 'pvt-dead');
      mkdirSync(join(dead, 'profile'), { recursive: true });
      const orphan = orphanBrowser(join(dead, 'profile'));
      pids.push(orphan.pid);
      // The run that owned the root is the parent that already exited.
      writeFileSync(join(dead, '.owner.pid'), `${orphan.parentPid} 0\n`);
      const live = join(host, 'pvt-live');
      mkdirSync(join(live, 'profile'), { recursive: true });
      writeOwnerFile(live);
      const owned = orphanBrowser(join(live, 'profile'));
      pids.push(owned.pid);
      expect(isProcessAlive(orphan.pid)).toBe(true);
      const read = ids => readTestProcesses(ids ?? [process.pid, process.ppid, ...pids]);

      sweepStaleRunRoots(host, { read });
      expect(await gone(orphan.pid)).toBe(true);
      // The first sweep retains ownership while its asynchronous escalation settles.
      expect(existsSync(dead)).toBe(true);
      sweepStaleRunRoots(host, { read });
      expect(existsSync(dead)).toBe(false);
      expect(isProcessAlive(owned.pid)).toBe(true);

      // The owning run stops its own browsers as it exits.
      expect(killTestBrowsersUnder(live)).toBe(1);
      expect(await gone(owned.pid)).toBe(true);
    } finally {
      for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      rmSync(host, { recursive: true, force: true });
    }
  }, 20000);

  owned.it('stops a browser whose run root was already removed when no stale directory exists', async () => {
    const host = mkdtempSync(join(tmpdir(), 'vrt-'));
    recordTempRootOwner(host);
    let pid;
    try {
      const root = join(host, 'pvt-removed');
      const profile = join(root, 'profile');
      pid = orphanBrowser(profile).pid;
      expect(existsSync(root), 'fixture run root must already be absent').toBe(false);
      const record = readTestProcesses([pid])?.find(item => item.pid === pid);
      expect(Boolean(record?.start) && record.terminal === false, 'detached fixture PID is not observable as live').toBe(true);
      expect(record.args?.includes(`--user-data-dir=${profile}`) ?? false, 'detached fixture profile flag is not observable').toBe(true);
      expect(testProcessRoot(record, host, 'pvt-') === root, 'detached fixture does not resolve to the expected run root').toBe(true);

      let recognized = false;
      let signalStage = 'not attempted';
      sweepStaleRunRoots(host, {
        // Observe the exact candidate while forwarding to the real termination path.
        terminate(candidate, { valid }) {
          if (candidate.pid !== pid || candidate.start !== record.start || candidate.root !== root) {
            return terminatePid(candidate, { valid });
          }
          recognized = true;
          return terminatePid(candidate, {
            valid,
            kill(target, signal) {
              signalStage = `${signal} rejected`;
              process.kill(target, signal);
              signalStage = `${signal} sent`;
            },
          });
        },
      });
      const terminated = await gone(pid);
      const scanned = existsSync(join(host, ORPHAN_SCAN_STAMP));
      expect(recognized, `sweep did not recognize fixture ownership (inventory recorded: ${scanned})`).toBe(true);
      const settlement = testProcessSettlement(record, readTestProcesses([pid]));
      expect(terminated && settlement === 'terminated', `sweep termination failed (signal: ${signalStage}, settlement: ${settlement})`).toBe(true);
      expect(existsSync(root), 'fixture run root must remain absent after the sweep').toBe(false);
    } finally {
      try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
      rmSync(host, { recursive: true, force: true });
    }
  }, 20000);

  it('reclaims dead-owner and aged roots with SZOMB terminal rows and retains them when a live same-euid row is incomplete', () => {
    const host = mkdtempSync(join(tmpdir(), 'vrt-'));
    recordTempRootOwner(host);
    const old = new Date(Date.now() - STALE_ROOT_AGE_MS - 60000);
    const ancestors = [
      { pid: process.pid, ppid: process.ppid, start: 'self', terminal: false, args: ['node'], env: {} },
      { pid: process.ppid, ppid: 1, start: 'parent', terminal: false, args: ['node'], env: {} },
    ];
    const zombie = { pid: 900010, ppid: process.pid, start: 'z:1', terminal: true };
    const uninspectable = { pid: 900011, ownershipComplete: false };
    try {
      const dead = join(host, 'pvt-dead');
      const aged = join(host, 'pvt-aged');
      mkdirSync(dead);
      writeFileSync(join(dead, '.owner.pid'), '2147483646 0\n');
      mkdirSync(aged);
      utimesSync(aged, old, old);

      sweepStaleRunRoots(host, {
        read: () => [...ancestors, zombie, uninspectable],
        probe: () => false,
        probePid: () => true,
      });
      expect(existsSync(dead)).toBe(true);
      expect(existsSync(aged)).toBe(true);

      sweepStaleRunRoots(host, {
        read: () => [...ancestors, zombie],
        probe: () => false,
        probePid: () => true,
      });
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(aged)).toBe(false);
    } finally {
      rmSync(host, { recursive: true, force: true });
    }
  });

  describe.skipIf(process.platform !== 'darwin')('macOS full-inventory stale root reclamation', () => {
    owned.it('reclaims dead-owner and aged roots on macOS full inventory while a zombie exists', async () => {
      const host = mkdtempSync(join(tmpdir(), 'vrt-'));
      recordTempRootOwner(host);
      const child = spawn(process.execPath, ['-e', "process.stdout.write('ready'); setInterval(()=>{},1000)"], { stdio: ['ignore', 'pipe', 'ignore'] });
      const closed = new Promise(resolve => child.once('close', resolve));
      const old = new Date(Date.now() - STALE_ROOT_AGE_MS - 60000);
      try {
        await new Promise((resolve, reject) => { child.once('error', reject); child.stdout.once('data', resolve); });
        const dead = join(host, 'pvt-dead');
        const aged = join(host, 'pvt-aged');
        mkdirSync(dead);
        writeFileSync(join(dead, '.owner.pid'), '2147483646 0\n');
        mkdirSync(aged);
        utimesSync(aged, old, old);
        process.kill(child.pid, 'SIGKILL');
        const deadline = Date.now() + 5000;
        let current;
        do {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
          current = readTestProcesses([child.pid]);
        } while (!current?.[0]?.terminal && Date.now() < deadline);
        expect(current?.[0]?.terminal).toBe(true);

        sweepStaleRunRoots(host);
        expect(existsSync(dead)).toBe(false);
        expect(existsSync(aged)).toBe(false);
      } finally {
        child.kill('SIGKILL');
        await closed;
        rmSync(host, { recursive: true, force: true });
      }
    }, 20000);
  });
});

describe('npm debug log containment', () => {
  const repo = fileURLToPath(new URL('../', import.meta.url));
  it.each(['server/vitest.config.js', 'server/vitest.config.db.js', 'client/vitest.config.js'])(
    '%s disables npm log files for workers',
    config => {
      const source = readFileSync(join(repo, config), 'utf8');
      expect(source).toMatch(/npm_config_logs_max:\s*'0'/);
    },
  );

  it('bootstrap disables npm log files for the runner process', () => {
    const source = readFileSync(join(repo, 'scripts/lib/vitestTempRoot.js'), 'utf8');
    expect(source).toMatch(/process\.env\.npm_config_logs_max\s*=\s*'0'/);
  });
});

// Uniquely catches a lifecycle body that allocates a vrt- host outside the
// owned-body drain (#13314): a sibling bail can end the worker before its
// finally removes the host, which the global leak guard then reports.
describe('lifecycle body ownership (#13314)', () => {
  it('enrolls every asynchronous lifecycle body in the owned-body drain', () => {
    const source = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    const plainAsync = source.split('\n').filter(line => /^\s*it(\.each\([^)]*\))?\(.*\basync\b/.test(line));
    expect(plainAsync).toEqual([]);
  });
});
