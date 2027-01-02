/**
 * Starts an installed Docker engine that is not running, and waits until it answers.
 *
 * Called only when something needs a contained run. macOS opens the installed app in the background (Docker Desktop,
 * then OrbStack) or starts Colima. Linux starts the system service as root or with passwordless sudo; PortOS never
 * asks for a password.
 */

import { existsSync } from 'node:fs';
import { bufferedSpawn, spawnFailureDetail } from '../lib/bufferedSpawn.js';
import { sleep as defaultSleep } from '../lib/fileCore.js';
import { whichFirst } from '../lib/processEnv.js';
import { createSingleFlight } from '../lib/singleFlight.js';
import { clipDiagnostic, resolveDockerEngine } from './dockerEngine.js';

const READY_TIMEOUT_MS = 3 * 60_000;
const READY_POLL_MS = 2_000;
const START_TIMEOUT_MS = 3 * 60_000;
const startFlight = createSingleFlight();

const MAC_APPS = [['Docker', '/Applications/Docker.app'], ['OrbStack', '/Applications/OrbStack.app']];

/** The command that starts this machine's engine, or null when PortOS has none to run. */
async function startCommand({ platform, exists, which, isRoot }) {
  if (platform === 'darwin') {
    const app = MAC_APPS.find(([, path]) => exists(path));
    if (app) return ['open', ['-g', '-a', app[0]]];
    const colima = await which('colima') || ['/opt/homebrew/bin/colima', '/usr/local/bin/colima'].find((path) => exists(path));
    return colima ? [colima, ['start']] : null;
  }
  if (platform === 'linux' && await which('systemctl')) {
    return isRoot ? ['systemctl', ['start', 'docker']] : ['sudo', ['-n', 'systemctl', 'start', 'docker']];
  }
  return null;
}

/**
 * The engine verdict, after starting Docker when it was only stopped.
 * @param {object} [deps] - test seams
 */
export function ensureDockerEngine(deps = {}) {
  return startFlight.run('engine', () => ensureOnce(deps));
}

async function ensureOnce({
  resolveEngine = resolveDockerEngine, spawn = bufferedSpawn, sleep = defaultSleep, now = Date.now,
  platform = process.platform, exists = existsSync, which = whichFirst, isRoot = process.getuid?.() === 0,
}) {
  const engine = await resolveEngine();
  if (engine.state !== 'docker-stopped') return engine;
  const command = await startCommand({ platform, exists, which, isRoot });
  if (!command) return engine;
  console.log('🐳 Starting Docker for a contained run');
  const started = await spawn(command[0], command[1], { timeoutMs: START_TIMEOUT_MS, shell: false })
    .catch((err) => ({ success: false, stderr: err.message }));
  if (!started.success) {
    return { ...engine, message: `PortOS could not start Docker: ${clipDiagnostic(spawnFailureDetail(started, 'the start command failed'))}` };
  }
  const deadline = now() + READY_TIMEOUT_MS;
  let latest = await resolveEngine();
  while (latest.state === 'docker-stopped' && now() < deadline) {
    await sleep(READY_POLL_MS);
    latest = await resolveEngine();
  }
  return latest;
}
