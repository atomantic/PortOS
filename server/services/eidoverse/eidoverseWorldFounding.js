/** Found the selected managed world for the PortOS resident, and stop the runtime's single writer safely. */
import { createConnection } from 'node:net';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { parseCommandArgs } from '../../lib/commandSecurity.js';
import { EIDOVERSE_PORT, EIDOVERSE_PROCESS_NAME } from '../../lib/eidoverse/eidoversePort.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import * as pm2Service from '../pm2.js';

const FOUND_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 30_000;
const READY_INTERVAL_MS = 500;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Stop the managed sequencer and confirm nothing still listens on its port.
 * The Worlds CLI takes the world root's writer lease, which the running
 * sequencer holds. Resolves false when the runtime could not be confirmed stopped.
 */
export async function stopEidoverseWriter(app) {
  const status = () => pm2Service.getAppStatusStrict(EIDOVERSE_PROCESS_NAME, app.pm2Home);
  const stopped = value => ['not_found', 'stopped', 'errored'].includes(value?.status) && !(value?.pid > 0);
  const before = await status();
  if (!before) return false;
  if (!stopped(before)) {
    if ((await pm2Service.stopApp(EIDOVERSE_PROCESS_NAME, app.pm2Home))?.success !== true) return false;
    if (!stopped(await status())) return false;
  }
  // The managed app is loopback only. Detect another listener even if PM2
  // reported the requested process stopped. The CLI also excludes writers
  // on this particular root that honor its on-disk lease.
  return new Promise(done => {
    const socket = createConnection({ host: '127.0.0.1', port: EIDOVERSE_PORT });
    const finish = value => { socket.destroy(); done(value); };
    socket.once('connect', () => finish(false));
    socket.once('error', error => finish(error.code === 'ECONNREFUSED'));
    socket.setTimeout(1500, () => finish(false));
  });
}

/** Run `tools/world.ts found` from the managed checkout with its own `.env.portos` (the runtime's paths). */
async function runFoundCli(app, world, account) {
  const [bun] = parseCommandArgs(app.startCommands?.[0] || '');
  // Only what Bun needs: PortOS's own secrets never reach the Worlds CLI.
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  const result = await bufferedSpawn(bun || 'bun', [
    '--env-file=.env.portos', '--no-install', 'tools/world.ts', 'found', world, '--owner', account, '--title', world,
  ], { cwd: app.repoPath, env: withSpawnCwdEnv(env, app.repoPath), shell: false, processGroup: true, timeoutMs: FOUND_TIMEOUT_MS });
  if (result.success === true) return;
  const why = (result.stderr || result.stdout || '').trim().split(/\r?\n/).at(-1)?.slice(0, 300);
  throw new Error(result.timedOut ? 'The Worlds CLI timed out while founding the world.' : `The Worlds CLI did not found the world${why ? `: ${why}` : '.'}`);
}

async function waitForRuntime({ timeoutMs = READY_TIMEOUT_MS, intervalMs = READY_INTERVAL_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const ready = await fetch(`http://127.0.0.1:${EIDOVERSE_PORT}/version`, { redirect: 'error', signal: AbortSignal.timeout(2000) })
      .then((response) => response.ok, () => false);
    if (ready) return;
    if (Date.now() + intervalMs > deadline) throw new Error('The managed Eidoverse runtime did not come back after founding the world.');
    await delay(intervalMs);
  }
}

/**
 * Found `world` owned by `account` (the resident). Upstream founds a world
 * only through a joined world or the operator CLI, and a world that does not
 * exist cannot be joined, so the CLI runs while the runtime is briefly
 * stopped. The runtime is restarted whatever happened once it was stopped.
 */
export async function foundManagedWorld({ app, world, account }, deps = {}) {
  const {
    stop = stopEidoverseWriter, found = runFoundCli, waitReady = waitForRuntime,
    restart = async (target) => (await import('./eidoverseLaunch.js')).restartEidoverseProcess(target),
  } = deps;
  let failure = null;
  try {
    if (!await stop(app)) throw new Error('PortOS could not stop the managed Eidoverse runtime to found the world.');
    await found(app, world, account);
  } catch (error) {
    failure = error;
  }
  const restarted = await restart(app);
  if (restarted?.success === false) throw failure ?? new Error('The managed Eidoverse runtime could not restart after founding the world.');
  await waitReady();
  if (failure) throw failure;
  console.log(`🌱 Eidoverse world "${world}" founded for the PortOS resident`);
}
