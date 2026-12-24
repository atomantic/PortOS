// Test support for securityScan.process.test.js: a real supervised Node child
// plus teardown that reports process-table failures without leaking the temp
// fixture directory. Not production code.
import { rm, readFile } from 'node:fs/promises';
import { spawn } from '../lib/childProcess.js';

/** Spawn the real supervisor and record how it exits, so a launch failure can
 *  be reported with its exit code, signal, stderr or spawn/IPC error. */
export function startSupervisorFixture({ supervisor, root, marker, execPath = process.execPath }) {
  const child = spawn(execPath, [supervisor, root], { detached: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, PORTOS_SECURITY_SCAN_OWNER: marker } });
  const state = { stderr: '', failure: null };
  child.stderr?.on('data', chunk => { state.stderr = (state.stderr + chunk).slice(-2000); });
  child.stdout?.resume();
  child.on('error', err => { state.failure ??= `spawn/IPC error: ${err.code || err.message}`; });
  const exit = new Promise(resolve => child.once('exit', (code, signal) => {
    state.failure ??= `exited before it was released (code=${code} signal=${signal})`;
    resolve({ code, signal });
  }));
  return { child, exit, state, owner: { pid: child.pid, startedAt: Date.now(), marker, outputDir: root } };
}

/** Poll for the worker's launch marker. If the supervisor dies or errors
 *  first, throw that specific cause instead of a bare missing-file ENOENT. */
export async function waitForLaunchMarker(fixture, markerFile, { timeoutMs = 20000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const text = await readFile(markerFile, 'utf8').catch(err => { if (err.code === 'ENOENT') return null; throw err; });
    const pid = Number(text);
    if (text && pid > 1) return pid;
    // A child that exits before launching never writes the marker: say why.
    if (fixture.state.failure) {
      throw new Error(`scanner supervisor fixture failed before launching its worker: ${fixture.state.failure}${fixture.state.stderr ? `; stderr: ${fixture.state.stderr.trim()}` : ''}`);
    }
    if (Date.now() > deadline) throw new Error(`scanner supervisor fixture did not create ${markerFile} within ${timeoutMs}ms and has not exited`);
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

/** Run the ownership-checked cleanup for every owner, then always remove the
 *  test-owned directory. A rejected or unconfirmed cleanup is reported, never
 *  treated as verified, and never skips directory disposal. */
export async function disposeFixture({ owners, root, cleanup }) {
  const errors = [];
  for (const owner of owners.splice(0)) {
    try {
      if ((await cleanup(owner)) !== true) errors.push(new Error(`scanner group ${owner.pid} cleanup was not confirmed`));
    } catch (err) {
      errors.push(new Error(`scanner group ${owner.pid} cleanup failed: ${err.message}`, { cause: err }));
    }
  }
  try { await rm(root, { recursive: true, force: true }); }
  catch (err) { errors.push(new Error(`fixture directory removal failed: ${err.message}`, { cause: err })); }
  if (errors.length) throw new AggregateError(errors, errors.map(e => e.message).join('; '));
}
