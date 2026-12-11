// Exercise the same ordinary-agent lifecycle against each platform's native supervisor.
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { execFile, spawn } from '../../lib/childProcess.js';
import { killProcessTree } from '../../lib/bufferedSpawn.js';
import { prepareAgentLaunch, spawnPreparedAgent } from '../../lib/windowsAgentProcess.js';
import { createRunnerShutdown } from '../../cos-runner/shutdown.js';

export const containmentEndings = ['complete', 'terminate', 'force', 'shutdown', 'graceful'];

export async function exerciseAgentContainment(cwd, agentId, { observer, sample, modes = containmentEndings } = {}) {
  await mkdir(cwd, { recursive: true });
  const script = join(cwd, 'agent.cjs');
  await writeFile(script, `const { spawn } = require('node:child_process');
const fs = require('node:fs');
const [role, mode] = process.argv.slice(2);
if (role === 'root') {
  const children = mode === 'graceful' ? ['cooperative'] : ['cooperative', 'resistant'];
  let ready = 0;
  for (const role of children) {
    const child = spawn(process.execPath, [__filename, role, mode], {
      detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc']
    });
    child.on('message', () => {
      if (++ready === children.length) {
        fs.writeFileSync(mode + '-ready', 'ready');
        if (mode === 'complete' || mode === 'graceful') {
          if (process.platform !== 'win32') process.exit(7);
          setInterval(() => { if (fs.existsSync(mode + '-observing')) process.exit(7); }, 5);
        }
      }
    });
  }
} else {
  process.on('SIGTERM', () => { if (role === 'cooperative') process.exit(0); });
  // Windows does not provide SIGTERM. The IPC disconnect lets a cooperative
  // tool finish on root exit on every platform.
  process.on('disconnect', () => { if (role === 'cooperative') process.exit(0); });
  setTimeout(() => process.exit(99), 30000);
  fs.writeFileSync(mode + '-' + role, String(process.pid));
  process.send('ready');
}`);
  const log = vi.spyOn(console, 'log');
  try {
    for (const mode of modes) {
      const id = agentId + '-' + mode;
      const env = withSpawnCwdEnv(process.env, cwd);
      const launch = await prepareAgentLaunch(id, process.execPath, [script, 'root', mode], { cwd, env });
      expect(launch.containment.spec.graceMs).toBe(15000);
      launch.containment.spec.graceMs = 350;
      const child = spawnPreparedAgent(launch, spawn, { cwd, env, stdio: 'pipe' });
      const closed = once(child, 'close');
      try {
        await vi.waitFor(() => expect(existsSync(join(cwd, mode + '-ready'))).toBe(true), { timeout: 10000 });
        const roles = mode === 'graceful' ? ['cooperative'] : ['cooperative', 'resistant'];
        const pids = await Promise.all(roles.map(async role => Number(await readFile(join(cwd, mode + '-' + role), 'utf8'))));
        for (const pid of pids) expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
        let observation;
        if (observer) {
          const ready = join(cwd, mode + '-observing');
          observation = new Promise(resolve => {
            execFile(observer, [ready, String(child.pid), ...pids.map(String)], { timeout: 20000 },
              (error, stdout) => resolve({ status: error ? error.code ?? -1 : 0, stdout }));
          });
          await Promise.race([
            vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 10000 }),
            observation.then(({ status }) => expect(status, 'observer startup').toBe(0)),
          ]);
        }
        if (mode === 'shutdown') {
          const runner = createRunnerShutdown({ stopIntake() {}, closeTransports() {}, drainState() {}, exit() {} });
          child.once('close', runner.agentExit(id, { process: child }, () => {}));
          expect(await runner.shutdown()).toBe(true);
        } else if (mode === 'terminate' || mode === 'force') {
          killProcessTree(child, mode === 'force' ? 'SIGKILL' : 'SIGTERM');
        }
        const [code] = await closed;
        // Preserve the old numeric PID observation alongside the exact native object.
        const pidGone = pids.map(pid => {
          try { process.kill(pid, 0); return 0; }
          catch (error) { if (error.code === 'ESRCH') return 1; throw error; }
        });
        if (mode === 'complete' || mode === 'graceful') expect(code).toBe(7);
        if (observation) {
          const { status, stdout } = await observation;
          expect(status, 'observer exit').toBe(0);
          const rows = stdout.trim().split(/\r?\n/).map(line => line.split(' ').map(Number));
          expect(rows).toHaveLength(roles.length);
          for (const [index, role] of roles.entries()) {
            const [supervisor, immediate, bounded, elapsedUs, childExit] = rows[index];
            process.stdout.write(`Containment sample=${sample} mode=${mode} role=${role} supervisor=${supervisor} immediate=${immediate} bounded=${bounded} elapsedUs=${elapsedUs} childExit=${childExit} pidGone=${pidGone[index]}\n`);
            expect.soft(supervisor).toBe(code);
            expect.soft(bounded, role).toBe(0);
            expect.soft(immediate, role).toBe(0);
            expect.soft(childExit).toBe(role === 'cooperative' ? 0 : 1);
          }
        }
        expect(pidGone).toEqual(roles.map(() => 1));
        const messages = log.mock.calls.map(([line]) => line).filter(line => String(line).includes('Agent ' + id + ' killed'));
        expect(messages).toEqual(mode === 'graceful' ? [] : [`🧹 Agent ${id} killed 1 surviving descendant`]);
      } finally {
        child.kill();
        await closed;
      }
    }
  } finally { log.mockRestore(); }
}
