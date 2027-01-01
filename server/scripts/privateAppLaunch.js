/** PM2-owned private runtime: revalidate local authority before every child launch, including restart and resurrection. */
import { join, resolve } from 'node:path';
import { spawn } from '../lib/childProcess.js';
import { terminateWithEscalation, waitForGroupExit, confirmWindowsProcessTreeExit } from '../lib/bufferedSpawn.js';
import { acquirePrivateLaunchGate } from '../lib/privateLaunchState.js';
import { inspectOwnedPrivateListeners } from '../lib/privateListener.js';
import { resolvePrivateAppRuntime } from '../services/appOnboarding.js';
import { isDirectlyInvoked } from '../../scripts/lib/directInvocation.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const START_TIMEOUT_MS = 15000;

/** Attach termination before any async inspection; a disable racing startup
 * revokes the durable plan, then PM2 signals this runner and its child. */
export async function runPrivateAppLaunch(appId, token, {
  resolveRuntime = resolvePrivateAppRuntime, launch = spawn, check = inspectOwnedPrivateListeners,
  runtimeProcess = process, wait = sleep, timeoutMs = START_TIMEOUT_MS, terminate = terminateWithEscalation,
  waitGroup = waitForGroupExit, confirmWindows = confirmWindowsProcessTreeExit, acquireGate = acquirePrivateLaunchGate,
} = {}) {
  let child = null;
  let closed = null;
  let stopping = false;
  let cleanup = null;
  let releaseGate = null;
  const grouped = runtimeProcess.platform !== 'win32';
  const stop = () => {
    stopping = true;
    if (!child || cleanup) return;
    cleanup = (async () => {
      if (grouped && await waitGroup(child.pid, 0)) return;
      if (!grouped) {
        const confirmed = confirmWindows(child);
        if (confirmed) {
          await confirmed;
          await closed;
          return;
        }
      }
      const cancel = terminate(child, { graceMs: 2500, label: 'private app runtime', processGroup: grouped });
      try {
        if (grouped) {
          const gone = await waitGroup(child.pid, 6000);
          if (!gone) throw new Error('Private app child group did not exit cleanly.');
        } else {
          await Promise.race([closed, wait(6000)]);
        }
      } finally { cancel(); }
    })();
    void cleanup.catch(() => {});
  };
  runtimeProcess.on('SIGINT', stop);
  runtimeProcess.on('SIGTERM', stop);
  try {
    if (!appId || !/^[a-f0-9]{64}$/.test(token || '')) return 1;
    releaseGate = await acquireGate(appId);
    const plan = await resolveRuntime(appId, token);
    if (!plan || stopping) return stopping ? 0 : 1;
    const { runtime } = plan;
    // Only the inspected simple Node or Vite entry is supported. PM2's
    // registration and boot dumps retain a loopback HOST, never the private IP.
    const file = runtime.launcher.kind === 'node'
      ? resolve(runtime.workDir, runtime.launcher.file)
      : join(runtime.workDir, 'node_modules', 'vite', 'bin', 'vite.js');
    const env = { ...runtimeProcess.env, HOST: plan.host, PORT: String(runtime.port) };
    for (const key of ['PORTOS_DATA_ROOT', 'PORTOS_PRIVATE_APP_ID', 'PORTOS_PRIVATE_TOKEN', 'PORTOS_PRIVATE_RUNNER', 'PORTOS_PRIVATE_DATA_ROOT', 'PORTOS_PRIVATE_CWD', 'PORTOS_PRIVATE_ECOSYSTEM', 'pm_exec_path', 'pm_cwd']) delete env[key];
    child = launch(runtimeProcess.execPath, [file], {
      cwd: runtime.workDir, env, shell: false, detached: grouped, stdio: 'inherit',
    });
    let exit = null;
    closed = new Promise(resolve => {
      const finish = value => { exit = value; resolve(value); };
      child.once('close', (code, signal) => finish({ code, signal }));
      child.once('error', () => finish({ code: 1 }));
    });
    await releaseGate();
    releaseGate = null;
    // PM2 waits for "ready". Do not claim a successful start merely because
    // its wrapper PID is online. Reject any unapproved owned TCP listener.
    const deadline = Date.now() + timeoutMs;
    let ready = false;
    while (!stopping && !exit && Date.now() < deadline) {
      const state = await check({ host: plan.host, port: runtime.port, pid: child.pid });
      if (stopping || exit) break;
      if (state === 'ready') {
        ready = true;
        runtimeProcess.send?.('ready');
        break;
      }
      if (state === 'unsafe' || state === 'unavailable') { stop(); break; }
      await Promise.race([closed, wait(500)]);
    }
    if (!stopping && !exit && !ready) stop();
    const result = await closed;
    if (cleanup) await cleanup;
    // Never leave a forked listener behind when its normal leader exits.
    if (!stopping && grouped && !await waitGroup(child.pid, 0)) {
      stop();
      await cleanup;
    }
    return stopping ? 1 : result.code ?? 1;
  } catch {
    stop();
    if (cleanup) await cleanup.catch(() => {});
    return 1;
  } finally {
    if (releaseGate) await releaseGate();
    runtimeProcess.removeListener('SIGINT', stop);
    runtimeProcess.removeListener('SIGTERM', stop);
    if (cleanup) await cleanup;
  }
}

if (isDirectlyInvoked(import.meta.url) || (process.send && isDirectlyInvoked(import.meta.url, process.env.pm_exec_path))) {
  try {
    const code = await runPrivateAppLaunch(process.argv[2], process.argv[3]);
    if (code !== 0) console.log('⚠️ Private app launch refused or exited; refresh its onboarding plan before retrying.');
    // PM2's ProcessContainerFork retains an IPC channel even after a child
    // never started or has exited. Terminate only after cleanup has settled.
    process.exit(code);
  } catch {
    console.log('⚠️ Private app launch or cleanup could not be verified.');
    process.exitCode = 1;
    process.disconnect?.();
  }
}
