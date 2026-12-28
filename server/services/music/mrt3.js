/** Manage the private Magenta RealTime 3 environment and one interactive PCM stream per host. */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { execFile, spawn } from '../../lib/childProcess.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import { isAppleSilicon } from '../../lib/platform.js';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { PATHS } from '../../lib/paths.js';
import { safeChildProcessOptions } from '../../lib/processEnv.js';
import { ServerError } from '../../lib/errorHandler.js';
import { resolvePatchedUv } from '../../lib/pythonSetup.js';

const revision = 'd432ee581d834114ee99e1b11cca1b1d91f5b61b';
const root = join(PATHS.data, 'venvs', 'mrt3');
const python = join(root, 'env/bin/python');
const worker = join(PATHS.root, 'scripts/ml/mrt3.py');
const marker = join(root, revision);
const model = join(root, 'magenta-rt-v3/models/mrt3_base/mrt3_base.mlxfn');
const run = promisify(execFile);
const failure = (message, status = 503) => new ServerError(message, { status });
let live = null;
let changing = false;

function options(offline) {
  return safeChildProcessOptions({
    cwd: root,
    env: withSpawnCwdEnv({
      HOME: root, PATH: '/usr/bin:/bin', MAGENTA_HOME: root, HF_HOME: join(root, 'hf'),
      UV_PYTHON_INSTALL_DIR: join(root, 'python'), HF_HUB_OFFLINE: offline ? '1' : '0',
      HF_HUB_DISABLE_TELEMETRY: '1', HF_HUB_DISABLE_PROGRESS_BARS: '1',
    }, root),
  });
}

async function install() {
  const resolved = await resolvePatchedUv(() => {});
  if (!resolved.ok) throw failure(resolved.reason);
  await mkdir(root, { recursive: true });
  await rm(marker, { force: true });
  const setup = { ...options(false), timeout: 1800000 };
  const uv = (...args) => run(resolved.uv, ['--no-config', '--no-cache', ...args], setup);
  try {
    await uv('venv', '--clear', '--python', '3.12', '--managed-python', join(root, 'env'));
    await uv('pip', 'install', '--python', python, '--only-binary', ':all:', '--require-hashes', '--no-deps',
      '-r', join(PATHS.root, 'scripts/ml/mrt3.lock'));
    await run(python, ['-I', worker, '--revision', revision], setup);
    await writeFile(marker, '3.0.0');
  } catch {
    throw failure('MRT3 setup failed. Check available disk space, network access and macOS version, then retry.');
  }
}

function connect(startupToken = null) {
  const child = spawn(python, ['-I', '-u', worker], { ...options(true), stdio: ['pipe', 'pipe', 'ignore'] });
  const lines = createInterface({ input: child.stdout });
  let pending;
  let timer;
  const session = randomUUID();
  const close = (reason = 'MRT3 stopped responding. Start a new session or reinstall the runtime.') => {
    if (live?.session !== session) return;
    live = null;
    clearTimeout(timer);
    const inflight = pending;
    pending = null;
    lines.close();
    inflight?.reject(failure(reason));
    child.kill('SIGKILL');
  };
  child.once('error', () => close());
  child.once('close', () => close());
  child.stdin.on('error', () => close());
  child.stdout.on('error', () => close());
  lines.on('error', () => close());
  lines.on('line', line => {
    if (!pending || live?.session !== session) return;
    clearTimeout(timer);
    timer = setTimeout(() => close(), 30000);
    const inflight = pending;
    pending = null;
    inflight.resolve(line);
  });
  function exchange(data, timeout = 5000) {
    if (pending) throw failure('A frame is already in progress.', 409);
    clearTimeout(timer);
    return new Promise((resolve, reject) => {
      pending = { resolve, reject };
      timer = setTimeout(() => close(), timeout);
      child.stdin.write(data + '\n');
    });
  }
  return { session, startupToken, warming: true, close, exchange };
}

export async function liveMusic({ action, role, style, session, pcm, startupToken }, { signal } = {}) {
  const supported = isAppleSilicon();
  const status = () => ({
    supported, installed: supported && existsSync(root),
    ready: supported && !changing && [marker, python, model].every(path => existsSync(path)),
    busy: changing || Boolean(live),
  });
  if (action === 'status') return status();
  if (!supported) throw failure('MRT3 requires Apple Silicon.');
  if (action === 'cancel') {
    if (startupToken && live?.warming && live.startupToken === startupToken) {
      live.close('Startup cancelled.');
    }
    return status();
  }
  if (action === 'stop' || action === 'frame') {
    if (!live || session !== live.session) throw failure('Session expired.', 409);
    if (action === 'stop') {
      live.close();
      return status();
    }
    return { pcm: await live.exchange(pcm) };
  }
  if (changing || live) throw failure('MRT3 is already in use.', 409);
  if (action === 'start') {
    if (!status().ready) throw failure('Install MRT3 first.');
    if (signal?.aborted) throw failure('Startup cancelled.', 499);
    const current = connect(startupToken || null);
    live = current;
    const onAbort = () => {
      if (live?.session === current.session && current.warming) current.close('Startup cancelled.');
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      if (await current.exchange(JSON.stringify({ role, style }), 120000) !== 'ready') {
        current.close();
        throw failure('MRT3 could not initialize.');
      }
      if (signal?.aborted || live?.session !== current.session) {
        current.close('Startup cancelled.');
        throw failure('Startup cancelled.', 499);
      }
      current.warming = false;
      return { session: current.session };
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }
  changing = true;
  try {
    if (action === 'remove') await rm(root, { recursive: true, force: true });
    else if (action === 'install') await install();
  } finally {
    changing = false;
  }
  return status();
}
