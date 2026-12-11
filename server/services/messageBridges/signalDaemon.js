// Installs the pinned, unmodified signal-cli and supervises one private JSON-RPC daemon for this install.
import { chmod, mkdir, mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { execFile, fork } from '../../lib/childProcess.js';
import { streamResumableDownload } from '../../lib/downloadPreflight.js';
import { PATHS } from '../../lib/paths.js';
import { findCommandOnPath } from '../../lib/processEnv.js';
import { BRIDGE_SESSIONS_DIR } from './sessions.js';
import { openSignalRpc } from './signalRpc.js';

const VERSION = '0.14.11';
const ARCHIVE = `signal-cli-${VERSION}`;
const SHA256 = '8653c5eb2b6ca7ba7561a198142b5534b7aa082460e4080afa2968948d969c77';
const RUNTIME_DIR = join(PATHS.tools, 'signal-cli');
const EXECUTABLE = join(RUNTIME_DIR, ARCHIVE, 'bin', 'signal-cli');
const DATA_DIR = join(BRIDGE_SESSIONS_DIR, 'signal');
const run = promisify(execFile);
let daemon = null;
let startup = null;
let shutdown = new AbortController();
const unavailable = message => Object.assign(new Error(message), { code: 'SIGNAL_RUNTIME_UNAVAILABLE' });

async function installSignalCli(signal) {
  await mkdir(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(RUNTIME_DIR, '.install-'));
  const archive = join(staging, `${ARCHIVE}.tar.gz`);
  try {
    await streamResumableDownload({
      url: `https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/${ARCHIVE}.tar.gz`,
      destPath: archive, expectedSha256: SHA256, signal,
    });
    await run('/usr/bin/tar', ['-xzf', archive, '-C', staging], { signal, env: { PATH: '/usr/bin:/bin' } });
    await rename(join(staging, ARCHIVE), join(RUNTIME_DIR, ARCHIVE));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function startDaemon({ install, signal }) {
  if (process.platform === 'win32') throw unavailable('The Signal bridge requires a macOS or Linux host with Unix socket support.');
  const java = findCommandOnPath('java');
  const javaHome = process.env.JAVA_HOME || (java ? join(java, '..', '..') : null);
  const env = { HOME: homedir(), PATH: '/usr/bin:/bin', ...(javaHome ? { JAVA_HOME: javaHome } : {}) };
  const javaCommand = javaHome ? join(javaHome, 'bin', 'java') : '/usr/bin/java';
  const available = await run(javaCommand, ['-version'], { signal, env, timeout: 5_000 })
    .then(({ stderr }) => Number(/version "(\d+)/.exec(stderr)?.[1]) >= 25, () => false);
  if (!available) throw unavailable('The Signal bridge requires Java 25 or newer on the PortOS host. Set JAVA_HOME and retry.');
  if (!findCommandOnPath(EXECUTABLE)) {
    if (!install) {
      // A previously installed version authorizes upgrading the managed runtime.
      const entries = await readdir(RUNTIME_DIR).catch(error => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (!entries.some(entry => /^signal-cli-\d+\.\d+\.\d+$/.test(entry))) {
        throw unavailable('The Signal sidecar is missing. Start pairing a Signal account to install it.');
      }
    }
    await installSignalCli(signal);
  }
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700);
  // Keep the address short even for deeply nested installs. Only this process's user can reach it.
  const directory = await mkdtemp('/tmp/portos-signal-');
  const path = join(directory, 'rpc');
  const supervisor = fileURLToPath(new URL('./signalDaemonProcess.js', import.meta.url));
  const child = fork(supervisor, [EXECUTABLE, DATA_DIR, directory], {
    env, execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  let exited = false;
  const current = {
    path, child,
    done: new Promise(resolve => {
      child.once('error', () => { exited = true; });
      child.once('close', () => {
        exited = true;
        if (daemon === current) daemon = null;
        resolve();
      });
    }).finally(() => rm(directory, { recursive: true, force: true })),
  };
  // Observe cleanup errors even when a child exits without an active stop request.
  current.done.catch(() => console.error('❌ Signal daemon socket directory could not be removed'));
  try {
    const deadline = Date.now() + 15_000;
    while (!exited && Date.now() < deadline) {
      signal.throwIfAborted();
      const probe = await openSignalRpc(path).catch(() => null);
      if (probe) {
        probe.close();
        daemon = current;
        return current;
      }
      await delay(100, undefined, { signal });
    }
    throw unavailable('Signal could not start its local sidecar. Check the Java runtime and host architecture.');
  } catch (error) {
    await stopChild(current);
    throw error;
  }
}

async function stopChild(current) {
  current.child.kill();
  const force = setTimeout(() => current.child.kill('SIGKILL'), 1_500);
  force.unref();
  try {
    await current.done;
  } finally {
    clearTimeout(force);
  }
}

export async function connectSignalRpc({ install = false, onReceive, onClose } = {}) {
  if (!daemon) {
    startup ??= startDaemon({ install, signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(90_000)]) })
      .finally(() => { startup = null; });
    await startup;
  }
  if (!daemon) throw new Error('The Signal sidecar disconnected.');
  return openSignalRpc(daemon.path, { onReceive, onClose });
}

export async function stopSignalDaemon() {
  shutdown.abort();
  await startup?.catch(() => {});
  if (daemon) await stopChild(daemon);
  shutdown = new AbortController();
}
