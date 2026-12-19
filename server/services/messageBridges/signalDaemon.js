// Installs the pinned, unmodified signal-cli and supervises one private JSON-RPC daemon for this install.
import { randomUUID } from 'node:crypto';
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
import { createSignalRpcTransport, openSignalRpc } from './signalRpc.js';

const VERSION = '0.14.11';
const ARCHIVE = `signal-cli-${VERSION}`;
const SHA256 = '8653c5eb2b6ca7ba7561a198142b5534b7aa082460e4080afa2968948d969c77';
const RUNTIME_DIR = join(PATHS.tools, 'signal-cli');
const EXECUTABLE = join(RUNTIME_DIR, ARCHIVE, 'bin', 'signal-cli');
const NATIVE_ARCHIVE = `${ARCHIVE}-Linux-native`;
const NATIVE_SHA256 = 'ec27e647a24fc308fa538bdedc5e47bb3029d4736993f3a067e5ffa3b834310a';
const NATIVE_EXECUTABLE = join(RUNTIME_DIR, NATIVE_ARCHIVE, 'signal-cli');
const NATIVE_BASE = 'ubuntu@sha256:d66b366dac61b575bee2aef07e9c26e8070096fbe84a3d4d3eb0da069b5d76db';
const DATA_DIR = join(BRIDGE_SESSIONS_DIR, 'signal');
const run = promisify(execFile);
let daemon = null;
let startup = null;
let shutdown = new AbortController();
const unavailable = message => Object.assign(new Error(message), { code: 'SIGNAL_RUNTIME_UNAVAILABLE' });

async function installSignalCli(signal, native = false) {
  await mkdir(RUNTIME_DIR, { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(RUNTIME_DIR, '.install-'));
  const release = native ? NATIVE_ARCHIVE : ARCHIVE;
  const archive = join(staging, `${release}.tar.gz`);
  const nativeDir = join(staging, 'native');
  try {
    await streamResumableDownload({
      url: `https://github.com/AsamK/signal-cli/releases/download/v${VERSION}/${release}.tar.gz`,
      destPath: archive, expectedSha256: native ? NATIVE_SHA256 : SHA256, signal,
    });
    if (native) await mkdir(nativeDir, { mode: 0o700 });
    await run('/usr/bin/tar', ['-xzf', archive, '-C', native ? nativeDir : staging, ...(native ? ['signal-cli'] : [])], { signal, env: { PATH: '/usr/bin:/bin' } });
    await rename(native ? nativeDir : join(staging, ARCHIVE), join(RUNTIME_DIR, release));
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function prepareDataDir() {
  await mkdir(DATA_DIR, { recursive: true, mode: 0o700 });
  await chmod(DATA_DIR, 0o700);
}

export function signalNativeDockerArgs({ name, uid, gid, executable, dataDir }) {
  if ([executable, dataDir].some(path => /[",\r\n]/.test(path))) {
    throw unavailable('The Signal runtime or data path contains characters Docker cannot mount safely.');
  }
  return [
    '--rm', '--interactive', '--name', name, '--platform', 'linux/amd64', '--pull', 'never',
    '--read-only', '--log-driver', 'none', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--pids-limit', '128', '--memory', '768m', '--user', `${uid}:${gid}`,
    // libsignal extracts its packaged native library here for dynamic loading.
    '--tmpfs', '/tmp:rw,exec,nosuid,nodev,mode=1777,size=256m',
    '--mount', `type=bind,src=${executable},dst=/signal-cli,readonly`,
    '--mount', `type=bind,src=${dataDir},dst=/signal-data`,
    NATIVE_BASE, '/signal-cli', '--scrub-log', '--data-dir', '/signal-data', 'jsonRpc',
    '--receive-mode=manual', '--ignore-attachments',
  ];
}

async function startNativeDaemon({ install, signal }) {
  const hasNative = findCommandOnPath(NATIVE_EXECUTABLE);
  if (!install && !hasNative) throw unavailable('Start pairing a Signal account to install the Java-free sidecar.');
  const { resolveDockerEngine } = await import('../dockerEngine.js');
  const engine = await resolveDockerEngine();
  signal.throwIfAborted();
  if (!engine.ready) throw unavailable('The Java-free Signal bridge requires a running local Docker engine.');
  const cli = engine.cli;
  if (!hasNative) await installSignalCli(signal, true);
  const image = await cli.capture(['image', 'inspect', NATIVE_BASE], { timeoutMs: 5_000 });
  signal.throwIfAborted();
  if (!image.success) {
    const pull = await cli.capture(['pull', '--platform', 'linux/amd64', NATIVE_BASE], { timeoutMs: 120_000, processGroup: true });
    if (!pull.success) throw unavailable('Could not stage the pinned Linux image for Signal.');
  }
  signal.throwIfAborted();
  await prepareDataDir();
  const name = `portos-signal-${randomUUID()}`;
  const supervisor = fileURLToPath(new URL('./signalNativeProcess.js', import.meta.url));
  const args = signalNativeDockerArgs({
    name, uid: process.getuid(), gid: process.getgid(), executable: NATIVE_EXECUTABLE, dataDir: DATA_DIR,
  });
  const child = fork(supervisor, [cli.bin, name, JSON.stringify(cli.globalArgs), ...args], {
    env: cli.env, execArgv: [], stdio: ['pipe', 'pipe', 'ignore', 'ipc'],
  });
  const transport = createSignalRpcTransport(child.stdout, child.stdin, () => child.stdin.end());
  const current = {
    child, native: true, transport,
    done: new Promise(resolve => {
      child.on('error', transport.close);
      child.once('close', () => {
        transport.close();
        if (daemon === current) daemon = null;
        resolve();
      });
    }),
  };
  const readiness = transport.open();
  const abort = () => transport.close();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const accounts = await readiness.call('listAccounts', {}, 20_000);
    if (!Array.isArray(accounts)) throw unavailable('The Signal sidecar returned an invalid readiness response.');
    daemon = current;
    return current;
  } catch {
    await stopChild(current);
    throw unavailable('The native Signal sidecar did not start. On ARM hosts check Docker’s linux/amd64 emulation.');
  } finally {
    signal.removeEventListener('abort', abort);
    readiness.close();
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
  if (!available || findCommandOnPath(NATIVE_EXECUTABLE)) return startNativeDaemon({ install, signal });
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
  await prepareDataDir();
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
  current.transport?.close();
  current.child.kill();
  const force = setTimeout(() => current.child.kill('SIGKILL'), current.native ? 8_000 : 1_500);
  force.unref();
  try {
    await current.done;
  } finally {
    clearTimeout(force);
  }
}

export async function connectSignalRpc({ install = false, onReceive, onClose } = {}) {
  if (!daemon) {
    startup ??= startDaemon({ install, signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(240_000)]) })
      .finally(() => { startup = null; });
    await startup;
  }
  if (!daemon) throw new Error('The Signal sidecar disconnected.');
  return daemon.native ? daemon.transport.open({ onReceive, onClose }) : openSignalRpc(daemon.path, { onReceive, onClose });
}

export async function stopSignalDaemon() {
  shutdown.abort();
  await startup?.catch(() => {});
  if (daemon) await stopChild(daemon);
  shutdown = new AbortController();
}
