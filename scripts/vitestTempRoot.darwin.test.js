import { afterAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { STALE_ROOT_AGE_MS, sweepStaleRunRoots } from './lib/vitestStaleRunRoots.js';
import { ownTestBodies, recordTempRootOwner } from '../server/lib/mockPathsDataRoot.js';
import { readTestProcesses } from './lib/testOwnedProcesses.js';

const owned = ownTestBodies(it);
afterAll(() => owned.drain());

describe('orphaned test browser sweep', () => {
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
