#!/usr/bin/env node
// Server boot smoke test.
//
// Imports server/start.js in a child process and
// waits for readiness, verifies it stays alive for SMOKE_WINDOW_MS, and
// requires a clean shutdown. Catches the
// class of bug where top-level initialization code throws (e.g. chaining
// .catch on a sync function that returns undefined), which is invisible to
// unit tests that import service modules in isolation.
//
// The child is a HERMETIC boot (#8343). Run from an install that holds real
// runtime data, a smoke that inherited the parent environment read that
// install's records and armed its configured background services. So the
// child gets:
//   - a disposable install root (PORTOS_DATA_ROOT) seeded like a fresh install
//     — a copy of the shipped `data.reference/` plus the `data/` that
//     `scripts/setup-data.js` would seed from it — and the disposable-root
//     marker `server/lib/dataRoot.js` requires before a worktree may honor the pin;
//   - HOME / TMPDIR inside that root, so nothing reads or writes user config;
//   - an allowlisted environment — no provider keys, tokens, database
//     credentials, or test escape hatches from the parent;
//   - a test-only database name, so even a reachable Postgres is never the
//     install's real one;
//   - PORTOS_SMOKE_BOOT=1, which makes boot skip schedulers, agent
//     spawning/recovery, crash-recovery passes (including the LoRA run
//     reconcile), peer polling/sync, and other external integrations
//     (SMOKE_BOOT_DISABLED_STEPS in bootstrapSequence.js).
// The root is removed on every exit path, success or failure.
//
// While the server runs without a password, checkOpenReads() proves that no open
// read gives another device a value that Settings or the app list hides, private
// task text, an artist's contact details or the data folder's path. Then checkSignIn() proves that it refuses callers
// without the password, and agents where the owner must approve.

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_KEY_FILE_ENV } from '../lib/agentKeyFile.js';
import { DEV_PROXY_CLIENT_ADDRESS_HEADER } from '../lib/portosAuthCore.js';
import { DATA_ROOT_ENV, DISPOSABLE_ROOT_MARKER } from '../server/lib/dataRoot.js';
import { io } from '../server/lib/realtime/nodeClient.js';
import { SMOKE_BOOT_ENV, SMOKE_SHUTDOWN_MESSAGE } from '../server/lib/runtimeEnv.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { checkOpenReads, seedPrivateFiles } from './lib/openReadPrivacy.js';
import { seedDataDir } from './lib/seedDataDir.js';
import { rewriteAppsPortosRoot } from './lib/rewriteAppsPortosRoot.js';

const __dirname = import.meta.dirname;
const CODE_ROOT = join(__dirname, '..');
const SERVER_ENTRY = join(CODE_ROOT, 'server', 'start.js');

/** Ends in `_test`, so `server/lib/db.js` treats it as a test database. */
export const SMOKE_DATABASE = 'portos_smoke_test';

// Only what a Node process needs to start and spawn helpers on each platform.
// Everything else — provider API keys, PORTOS_API_TOKEN, PG* credentials,
// TEST_DB_OK, MEMORY_BACKEND, a leaked PORTOS_DATA_ROOT — stays behind.
const PASSTHROUGH_ENV = ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'CI'];

// Parse SMOKE_WINDOW_MS safely: ignore missing/empty/non-numeric values so a
// bad env var can't silently reduce the window to 0ms (which would always pass).
const parseMs = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

/**
 * Create the disposable install root: marker, private home and temp dirs, a
 * physical copy of the shipped `data.reference/` (boot migrations read it from
 * the install root; a copy, never a link, so nothing the child writes can land
 * in the checkout), and `data/` seeded from it exactly as setup-data seeds a
 * fresh install — so boot migrations see the tree a real first boot sees.
 */
export function createSmokeRoot({ codeRoot = CODE_ROOT, tmpBase = tmpdir() } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpBase, 'portos-smoke-')));
  try {
    seedSmokeRoot({ root, codeRoot });
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
  return root;
}

/** Seed an owned empty root so callers can clean it up even if interrupted during seeding. */
export function seedSmokeRoot({ root, codeRoot = CODE_ROOT }) {
  if (readdirSync(root).length !== 0) throw new Error('Smoke root must be empty before seeding');
  writeFileSync(join(root, DISPOSABLE_ROOT_MARKER), 'Disposable PortOS boot-smoke root; deleted when the smoke exits.\n');
  for (const dir of ['home', 'tmp']) mkdirSync(join(root, dir));
  const referenceDir = join(root, 'data.reference');
  const dataDir = join(root, 'data');
  cpSync(join(codeRoot, 'data.reference'), referenceDir, { recursive: true, dereference: true });
  seedDataDir({ referenceDir, dataDir });
  rewriteAppsPortosRoot(dataDir, codeRoot);
}

/** The child's complete environment — built from an allowlist, never a spread. */
export function buildSmokeEnv({ root, parentEnv = process.env }) {
  const env = {};
  for (const key of PASSTHROUGH_ENV) {
    if (parentEnv[key] !== undefined) env[key] = parentEnv[key];
  }
  const home = join(root, 'home');
  const tmp = join(root, 'tmp');
  // Preserve pre-existing NODE_OPTIONS (e.g. --max-old-space-size from CI)
  // and append our flags instead of replacing.
  const existingNodeOpts = parentEnv.NODE_OPTIONS ? `${parentEnv.NODE_OPTIONS} ` : '';
  return {
    ...env,
    NODE_ENV: 'test',
    [SMOKE_BOOT_ENV]: '1',
    [DATA_ROOT_ENV]: root,
    HOME: home,
    USERPROFILE: home,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    // checkSignIn() turns the agent key on, which must never replace the key of a running install.
    [AGENT_KEY_FILE_ENV]: join(root, 'agent-key.json'),
    PGDATABASE: SMOKE_DATABASE,
    // Loopback only, so nothing on the network can reach the throwaway server.
    // Port 0 lets the kernel pick a free port per child, so concurrent smokes
    // (parallel worktree pregates, #12543) and a running install never share a
    // listener; readiness arrives over this child's IPC, never a port probe.
    // An explicit SMOKE_PORT / SMOKE_HTTP_PORT still pins one, and an empty
    // value counts as unset rather than falling through to the production port.
    HOST: '127.0.0.1',
    PORT: parentEnv.SMOKE_PORT || '0',
    PORTOS_HTTP_PORT: parentEnv.SMOKE_HTTP_PORT || '0',
    NODE_OPTIONS: `${existingNodeOpts}--unhandled-rejections=strict`
  };
}

/**
 * Set a password on the running server, then call it as each kind of caller. Route suites mount
 * the gates on an app of their own, so only this shows that `server/index.js` mounts them.
 */
export async function checkSignIn(port, agentKeyFile) {
  const origin = `http://127.0.0.1:${port}`;
  const expect = (caller, answer, wanted) => {
    if (answer !== wanted) throw new Error(`Sign-in check: ${caller} got ${answer}, expected ${wanted}.`);
  };
  const request = async (caller, wanted, route, headers = {}, body) => {
    const [method, path] = route.split(' ');
    const response = await fetch(`${origin}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(10000)
    });
    expect(`${caller} calling ${route}`, response.status, wanted);
    return response;
  };

  // Without a password only this machine has host control, so another one cannot set it.
  const password = { newPassword: randomUUID() };
  await request('another machine', 403, 'POST /api/auth/password', { [DEV_PROXY_CLIENT_ADDRESS_HEADER]: '192.0.2.1' }, password);
  const session = await request('this machine', 200, 'POST /api/auth/password', {}, password);
  const signedIn = { Cookie: session.headers.get('set-cookie').split(';')[0] };
  await request('a caller without a session', 401, 'GET /api/settings');
  await request('a signed-in caller', 200, 'GET /api/settings', signedIn);

  // An agent key opens what the owner's session does, except sending or posting in the owner's name.
  await request('a signed-in caller', 200, 'PUT /api/auth/agent-key', signedIn, { enabled: true });
  const agent = { Authorization: `Bearer ${JSON.parse(readFileSync(agentKeyFile, 'utf8')).token}` };
  await request('an agent', 200, 'GET /api/settings', agent);
  await request('an agent', 403, 'POST /api/messages/drafts/none/send', agent);

  const socket = io(origin, { forceNew: true, reconnection: false });
  const answer = await new Promise((resolve) => {
    setTimeout(resolve, 10000, 'no answer').unref();
    socket.once('connect', () => resolve('connected'));
    socket.once('connect_error', (err) => resolve(err.data?.code ?? err.message));
  });
  socket.close();
  expect('a socket without a session', answer, 'AUTH_REQUIRED');
}

/**
 * Observe the actual child lifecycle. Readiness belongs to this child (IPC),
 * not another process that happens to answer on the smoke port.
 * All failure cleanup is bounded and can never turn a failure into a pass.
 * `check` runs against the ready server; shutdown waits for it.
 */
export function monitorSmokeChild(child, {
  startupMs = 120000,
  windowMs = 4000,
  shutdownMs = 10000,
  postKillMs = 2000,
  check = null
} = {}) {
  return new Promise((resolve) => {
    let phase = 'startup';
    let failure = null;
    let timer;
    const finish = (error) => {
      if (phase === 'done') return;
      phase = 'done';
      clearTimeout(timer);
      child.removeListener('message', onMessage);
      child.removeListener('exit', onExit);
      child.removeListener('error', onError);
      resolve({ ok: !error, error });
    };
    const forceKill = () => {
      failure ??= 'Server required SIGKILL during shutdown.';
      phase = 'killing';
      timer = setTimeout(() => finish(failure), postKillMs);
      child.kill('SIGKILL');
    };
    const shutdown = () => {
      if (phase === 'done') return;
      clearTimeout(timer);
      phase = 'shutdown';
      timer = setTimeout(forceKill, shutdownMs);
      // On Windows, ChildProcess.kill('SIGTERM') terminates the child before it can drain.
      if (!child.connected) {
        child.kill('SIGTERM');
        return;
      }
      child.send({ type: SMOKE_SHUTDOWN_MESSAGE }, (err) => {
        // The IPC channel can close between the connected check and delivery.
        if (err && phase === 'shutdown') child.kill('SIGTERM');
      });
    };
    const onMessage = (message) => {
      if (phase !== 'startup' || message?.type !== 'portos:smoke-ready') return;
      clearTimeout(timer);
      phase = 'survival';
      const where = Number.isInteger(message.port) ? ` on 127.0.0.1:${message.port}` : '';
      console.log(`🚀 Smoke child is ready${where}; starting survival window.`);
      const checked = check?.(message.port).catch((err) => { failure ??= err.message; });
      timer = setTimeout(() => (checked ? checked.then(shutdown) : shutdown()), windowMs);
    };
    const onExit = (code, signal) => {
      const clean = phase === 'shutdown' && code === 0 && !signal;
      finish(failure ?? (clean ? null : `Server exited during ${phase} (code ${code}, signal ${signal}).`));
    };
    const onError = (err) => {
      failure ??= `Child process error: ${err.message}`;
      // Spawn failure has no process to reap. A kill error still needs the
      // existing shutdown/escalation timers to bound cleanup.
      if (!child.pid) finish(failure);
      else if (phase === 'startup' || phase === 'survival') shutdown();
    };
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.on('error', onError);
    timer = setTimeout(() => {
      failure = `Server did not become ready within ${startupMs}ms.`;
      shutdown();
    }, startupMs);
  });
}

async function runSmoke() {
  const windowMs = parseMs(process.env.SMOKE_WINDOW_MS, 4000);
  const startupMs = parseMs(process.env.SMOKE_STARTUP_TIMEOUT_MS, 120000);
  // Match the server's graceful-shutdown budget; escalation is a failure.
  const shutdownMs = parseMs(process.env.SMOKE_SHUTDOWN_GRACE_MS, 10000);
  const postKillMs = parseMs(process.env.SMOKE_POST_SIGKILL_MS, 2000);

  let root = null;
  let child = null;
  // Every exit path — success, crash, timeout, signal, a throw during setup —
  // goes through process.exit, so one synchronous 'exit' hook removes the root.
  process.on('exit', () => {
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (root) {
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // Best-effort cleanup: EBUSY immediately after SIGKILL must not mask the smoke exit code.
      }
    }
  });
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      console.error(`❌ Smoke interrupted by ${signal}.`);
      process.exit(1);
    });
  }

  root = createSmokeRoot();
  seedPrivateFiles(root);
  const env = buildSmokeEnv({ root });
  child = spawn(process.execPath, [SERVER_ENTRY], {
    cwd: root,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true
  });

  child.stdout.on('data', (d) => process.stdout.write(`[smoke] ${d}`));
  child.stderr.on('data', (d) => process.stderr.write(`[smoke err] ${d}`));
  const check = async (port) => {
    await checkOpenReads(port, root);
    await checkSignIn(port, env[AGENT_KEY_FILE_ENV]);
  };
  const result = await monitorSmokeChild(child, { startupMs, windowMs, shutdownMs, postKillMs, check });
  if (result.ok) console.log(`✅ Server ready, passed the open read and sign-in checks, survived ${windowMs}ms, and shut down cleanly.`);
  else console.error(`❌ smoke boot: ${result.error}`);
  process.exit(result.ok ? 0 : 1);
}

if (isDirectlyInvoked(import.meta.url)) {
  runSmoke().catch((err) => {
    console.error(`❌ Boot smoke failed: ${err.message}`);
    process.exit(1);
  });
}
