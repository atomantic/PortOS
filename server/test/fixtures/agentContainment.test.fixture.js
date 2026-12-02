// Exercise the same ordinary-agent lifecycle against each platform's native supervisor.
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, vi } from 'vitest';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { spawn } from '../../lib/childProcess.js';
import { killProcessTree } from '../../lib/bufferedSpawn.js';
import { prepareAgentLaunch, spawnPreparedAgent } from '../../lib/windowsAgentProcess.js';
import { createRunnerShutdown } from '../../cos-runner/shutdown.js';

export async function exerciseAgentContainment(cwd, agentId) {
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
        if (mode === 'complete' || mode === 'graceful') process.exit(7);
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
    for (const mode of ['complete', 'terminate', 'force', 'shutdown', 'graceful']) {
      const id = agentId + '-' + mode;
      const env = withSpawnCwdEnv(process.env, cwd);
      const launch = await prepareAgentLaunch(id, process.execPath, [script, 'root', mode], { cwd, env });
      expect(launch.containment.spec.graceMs).toBe(15000);
      launch.containment.spec.graceMs = 350;
      const child = spawnPreparedAgent(launch, spawn, { cwd, env, stdio: 'pipe' });
      const closed = once(child, 'close');
      try {
        await vi.waitFor(() => expect(existsSync(join(cwd, mode + '-ready'))).toBe(true), { timeout: 10000 });
        if (mode === 'shutdown') {
          const runner = createRunnerShutdown({ stopIntake() {}, closeTransports() {}, drainState() {}, exit() {} });
          child.once('close', runner.agentExit(id, { process: child }, () => {}));
          expect(await runner.shutdown()).toBe(true);
        } else if (mode === 'terminate' || mode === 'force') {
          killProcessTree(child, mode === 'force' ? 'SIGKILL' : 'SIGTERM');
        }
        const [code] = await closed;
        if (mode === 'complete' || mode === 'graceful') expect(code).toBe(7);
        const roles = mode === 'graceful' ? ['cooperative'] : ['cooperative', 'resistant'];
        for (const role of roles) {
          const pid = Number(await readFile(join(cwd, mode + '-' + role), 'utf8'));
          expect(pid).toBeGreaterThan(0);
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        }
        const messages = log.mock.calls.map(([line]) => line).filter(line => String(line).includes('Agent ' + id + ' killed'));
        expect(messages).toEqual(mode === 'graceful' ? [] : [`🧹 Agent ${id} killed 1 surviving descendant`]);
      } finally {
        child.kill();
        await closed;
      }
    }
  } finally { log.mockRestore(); }
}
