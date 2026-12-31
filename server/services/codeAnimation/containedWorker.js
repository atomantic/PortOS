/**
 * Contained Code Animation worker (#9388): stage files into a fresh, owned
 * workspace, run one operator-configured executable under the enforced OS
 * sandbox with a from-scratch environment, enforce wall-time / disk / file /
 * memory limits, own the process group through cancellation, and validate
 * what the worker left behind. No uncontained fallback exists. The separate
 * trusted-local entry point requires explicit server-side operator authorization;
 * it reuses supervision but provides no host filesystem/network boundary.
 */
import { isPidPossiblyAlive, isLinuxZombieState, readLinuxProcessStatAsync } from '../../lib/processLiveness.js';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ServerError } from '../../lib/errorHandler.js';
import { execFile, spawn } from '../../lib/childProcess.js';
import { isSettledProcessState } from '../../lib/processSettledState.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';
import {
  CODE_ANIMATION_SEATBELT, CODE_ANIMATION_BUBBLEWRAP, codeAnimationContainmentMechanism, codeAnimationSeatbeltProfile,
  codeAnimationBubblewrapArgs, codeAnimationSeccompFilter,
  codeAnimationToolRoots, codeAnimationWorkerEnv, codeAnimationWorkerLimitsSchema,
} from '../../lib/codeAnimation/containment.js';

const execFileAsync = promisify(execFile);
// Consecutive failed watchdog readings (about 10 s at the default tick) before
// a worker whose resource use cannot be read is stopped.
const WATCHDOG_MAX_FAILED_READINGS = 10;
const WORKSPACE_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEGMENT = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9_-])?$/i;
const TAIL_BYTES = 8192;
const LINE_BYTES = 64 * 1024;
const PROC_STAT_CONCURRENCY = 32;
const active = new Set();
const swept = new Set();

const canExecute = (path) => access(path, constants.X_OK).then(() => true, () => false);

/**
 * Probe namespaces with trusted system code only. A binary's presence does not
 * prove that kernel/user-namespace or AppArmor policy allows containment.
 */
export async function currentContainmentMechanism(seatbeltPath = CODE_ANIMATION_SEATBELT, bubblewrapPath = CODE_ANIMATION_BUBBLEWRAP) {
  if (process.platform !== 'linux') {
    return codeAnimationContainmentMechanism(process.platform, process.platform === 'darwin' && await canExecute(seatbeltPath));
  }
  if (!['x64', 'arm64'].includes(process.arch)) {
    return codeAnimationContainmentMechanism('linux', false, { reason: 'Linux containment unavailable: seccomp requires x64 or arm64.' });
  }
  if (!(await canExecute(bubblewrapPath))) {
    return codeAnimationContainmentMechanism('linux', false, { reason: 'Linux containment unavailable: install bubblewrap (/usr/bin/bwrap).' });
  }
  if (!(await canExecute('/bin/bash'))) {
    return codeAnimationContainmentMechanism('linux', false, { reason: 'Linux containment unavailable: /bin/bash is required for consistent resource-limit units.' });
  }
  const supported = await execFileAsync(bubblewrapPath, [
    '--unshare-all', '--unshare-user', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
    '--clearenv', '--ro-bind', '/usr', '/usr', '--ro-bind-try', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
    '--', '/usr/bin/true',
  ], { cwd: '/', env: {}, timeout: 5000, maxBuffer: 4096 }).then(() => true, () => false);
  return codeAnimationContainmentMechanism('linux', false, {
    supported,
    reason: 'Linux containment unavailable: bubblewrap could not create namespaces. Check unprivileged user namespaces and the host AppArmor policy.',
  });
}

// A crash leaves its workspace behind; nothing else may own a UUID entry here.
async function sweepOnce(root) {
  if (swept.has(root)) return;
  swept.add(root);
  for (const name of await readdir(root).catch(() => [])) {
    if (WORKSPACE_NAME.test(name) && !active.has(join(root, name))) await rm(join(root, name), { recursive: true, force: true });
  }
}

async function stage(input, files) {
  for (const file of files) {
    const parts = String(file.path).split('/');
    if (!parts.every((part) => SEGMENT.test(part))) throw new ServerError('Staged worker paths must be portable relative paths', { status: 400, code: 'CODE_ANIMATION_STAGE_PATH' });
    let parent = input;
    for (const part of parts.slice(0, -1)) {
      parent = join(parent, part);
      await mkdir(parent, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
      const info = await lstat(parent);
      if (!info.isDirectory() || info.isSymbolicLink()) throw new ServerError('Staged worker paths collide', { status: 400, code: 'CODE_ANIMATION_STAGE_PATH' });
    }
    const handle = await open(join(input, file.path), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o444);
    try {
      await handle.writeFile(Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, file.encoding === 'base64' ? 'base64' : 'utf8'));
    } finally { await handle.close(); }
  }
}

// lstat walk: never follows a link the worker made. Non-regular entries and
// multiply-linked files are reported, not read.
async function measure(dirs, { maxFiles }) {
  let bytes = 0;
  let files = 0;
  const outputs = [];
  const invalid = [];
  async function walk(path, prefix, collect) {
    for (const entry of await readdir(path, { withFileTypes: true }).catch(() => [])) {
      const full = join(path, entry.name);
      const rel = `${prefix}${entry.name}`;
      const info = await lstat(full).catch(() => null);
      if (!info) continue;
      files += 1;
      if (files > maxFiles) return;
      if (info.isDirectory()) await walk(full, `${rel}/`, collect);
      else {
        bytes += info.size;
        if (!collect) continue;
        if (!info.isFile() || info.nlink !== 1) invalid.push(rel);
        else outputs.push({ path: rel, bytes: info.size });
      }
    }
  }
  for (const [index, dir] of dirs.entries()) await walk(dir, '', index === 0);
  return { bytes, files, outputs, invalid };
}

async function residentBytes(pid, processGroup = false) {
  if (process.platform === 'linux') {
    // bwrap supervises a separate PID namespace; its own RSS is not the tool's.
    // Walk host-visible descendants, including the namespace init and worker.
    const readProc = (path) => readFile(path, 'utf8').catch((error) => {
      if (error.code === 'ENOENT' || error.code === 'ESRCH') return '';
      throw error;
    });
    const [status, children] = await Promise.all([
      readProc(`/proc/${pid}/status`), readProc(`/proc/${pid}/task/${pid}/children`),
    ]);
    const own = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] || 0) * 1024;
    const descendants = await Promise.all(children.trim().split(/\s+/).filter(Boolean).map((child) => residentBytes(Number(child))));
    return own + descendants.reduce((sum, bytes) => sum + bytes, 0);
  }
  if (processGroup) {
    const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pgid=,rss=']);
    return stdout.trim().split('\n').reduce((sum, line) => {
      const [group, rss] = line.trim().split(/\s+/).map(Number);
      return sum + (group === pid && Number.isFinite(rss) ? rss * 1024 : 0);
    }, 0);
  }
  const { stdout } = await execFileAsync('/bin/ps', ['-o', 'rss=', '-p', String(pid)]).catch(() => ({ stdout: '' }));
  const kib = Number.parseInt(stdout.trim(), 10);
  return Number.isFinite(kib) ? kib * 1024 : 0;
}

export function processAlive(pid) {
  return isPidPossiblyAlive(pid, { ignoreLinuxZombies: true });
}

// macOS reports EPERM for a group whose members are all exiting or zombies, so
// there one `ps` observation decides; a failed observation stays "alive".
async function darwinGroupHasLiveMember(pgid) {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-axo', 'pgid=,stat='], { timeout: 1000, maxBuffer: 8 * 1024 * 1024 });
    const rows = stdout.split('\n').flatMap((line) => { const m = line.trim().match(/^(\d+)\s+(\S+)$/); return m ? [[Number(m[1]), m[2]]] : []; });
    if (!rows.length) return true;
    return rows.some(([group, state]) => group === pgid && !isSettledProcessState(state));
  } catch { return true; }
}

export async function groupAlive(pgid, {
  kill = process.kill.bind(process),
  platform = process.platform,
  observe = darwinGroupHasLiveMember,
  readProcDir = () => readdir('/proc'),
  readStat = readLinuxProcessStatAsync,
} = {}) {
  try { kill(-pgid, 0); } catch (error) {
    if (error.code !== 'EPERM') return false;
    return platform === 'darwin' ? observe(pgid) : true;
  }
  if (platform !== 'linux') return true;
  const isLiveMember = (stat) => Boolean(stat && stat.group === pgid && !isLinuxZombieState(stat.state));
  if (isLiveMember(await readStat(pgid))) return true;
  let entries;
  try { entries = await readProcDir(); } catch { return true; }
  const pids = [];
  for (const name of entries) {
    if (/^\d+$/.test(name)) {
      const pid = Number(name);
      if (pid !== pgid) pids.push(pid);
    }
  }
  if (!pids.length) return false;
  return new Promise((resolve) => {
    let found = false;
    let cursor = 0;
    const workerCount = Math.min(PROC_STAT_CONCURRENCY, pids.length);
    let remaining = workerCount;
    const runWorker = async () => {
      try {
        while (!found && cursor < pids.length) {
          const pid = pids[cursor];
          cursor += 1;
          const stat = await readStat(pid);
          if (found) return;
          if (isLiveMember(stat)) {
            found = true;
            resolve(true);
            return;
          }
        }
      } catch {
        // readStat returns null on expected read errors; never leave a worker hanging.
      } finally {
        remaining -= 1;
        if (remaining === 0 && !found) resolve(false);
      }
    };
    for (let i = 0; i < workerCount; i += 1) void runWorker();
  });
}

const tail = () => {
  let text = '';
  return { push: (chunk) => { text = (text + chunk.toString('utf8')).slice(-TAIL_BYTES); }, get: () => text };
};

// Hands a stream to `onLine` one line at a time while the worker runs. A
// handler is caller code running in a stream callback: a throw there must not
// take the server down or stop supervision. An unterminated run of output is
// delivered in LINE_BYTES pieces so a worker cannot grow this buffer.
const lineFeed = (onLine) => {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const deliver = (line) => {
    try { onLine(line); } catch (error) { console.error(`❌ Code Animation worker line handler failed: ${String(error?.message ?? error)}`); }
  };
  const drain = () => {
    let at = pending.indexOf('\n');
    while (at >= 0) {
      deliver(pending.slice(0, at).replace(/\r$/, ''));
      pending = pending.slice(at + 1);
      at = pending.indexOf('\n');
    }
    while (pending.length > LINE_BYTES) {
      deliver(pending.slice(0, LINE_BYTES));
      pending = pending.slice(LINE_BYTES);
    }
  };
  return {
    push: (chunk) => { pending += decoder.write(chunk); drain(); },
    end: () => {
      pending += decoder.end();
      drain();
      if (pending) deliver(pending);
      pending = '';
    },
  };
};

/**
 * Run `tool` (`{ executable, argv(entryPath, workspace) }`, chosen by server
 * code from operator configuration, never by a package) over `files` in a new
 * workspace under `workspaceRoot`. `onOutput(outputDir, outputs)` runs only for a
 * completed, valid result, before the workspace is removed. Resolves with the
 * run's evidence; refuses (503) when no enforced mechanism is available.
 * `onStdoutLine(line)` / `onStderrLine(line)` receive the worker's output as
 * it is written (progress for a long run); the result still carries the tails.
 */
export async function runContainedWorker(options) {
  const mechanism = await currentContainmentMechanism(options.seatbeltPath, options.bubblewrapPath);
  if (!mechanism.supported) {
    throw new ServerError(`Contained execution refused: ${mechanism.reason}`, { status: 503, code: 'CODE_ANIMATION_CONTAINMENT_UNAVAILABLE' });
  }
  return runOwnedWorker(options, mechanism);
}

/**
 * Explicit trusted-local entry point. Only execution.js selects it after checking
 * machine-local operator configuration. This is NOT containment: trusted code
 * can access the host, network and subprocesses, including outside supervision.
 */
export async function runTrustedLocalWorker(options) {
  if (!['darwin', 'linux'].includes(process.platform)) {
    throw new ServerError('Trusted-local worker process supervision requires macOS or Linux', { status: 503, code: 'CODE_ANIMATION_WORKER_UNSUPPORTED' });
  }
  return runOwnedWorker(options, { id: 'trusted-local', supported: true });
}

async function runOwnedWorker({
  tool, files = [], entrypoint = null, limits: requested = {}, signal, workspaceRoot,
  onOutput, onStdoutLine = null, onStderrLine = null, tickMs = 1000,
  seatbeltPath = CODE_ANIMATION_SEATBELT, bubblewrapPath = CODE_ANIMATION_BUBBLEWRAP,
}, mechanism) {
  const limits = codeAnimationWorkerLimitsSchema.parse(requested);
  if (entrypoint !== null && !files.some((file) => file.path === entrypoint)) {
    throw new ServerError('The worker entrypoint is not a staged file', { status: 400, code: 'CODE_ANIMATION_STAGE_PATH' });
  }
  signal?.throwIfAborted();
  const executable = await realpath(tool.executable);
  await mkdir(workspaceRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(workspaceRoot);
  await sweepOnce(root);
  const workspace = join(root, randomUUID());
  // Exclusive: an existing destination is never reused or followed.
  await mkdir(workspace, { mode: 0o700 });
  active.add(workspace);
  const started = Date.now();
  try {
    for (const name of ['input', 'output', 'tmp', 'home']) await mkdir(join(workspace, name), { mode: 0o700 });
    await stage(join(workspace, 'input'), files);
    const writable = ['output', 'tmp', 'home'].map((name) => join(workspace, name));
    const linux = mechanism.id === 'linux-bubblewrap';
    const sandboxWorkspace = linux ? '/workspace' : workspace;
    const argv = tool.argv(entrypoint === null ? null : join(sandboxWorkspace, 'input', entrypoint), sandboxWorkspace);
    const config = { executable, toolRoots: codeAnimationToolRoots(executable), workspace, sandboxWorkspace, argv };
    const trustedLocal = mechanism.id === 'trusted-local';
    const wrapper = trustedLocal ? [executable, ...argv]
      : linux ? [bubblewrapPath, ...codeAnimationBubblewrapArgs(config)]
        : [seatbeltPath, '-p', codeAnimationSeatbeltProfile(config), executable, ...argv];
    // Explicit bash on Linux avoids /bin/sh's distro-dependent ulimit units.
    // Both this bash invocation and macOS sh count KiB; limits survive exec.
    const child = spawn(process.platform === 'linux' ? '/bin/bash' : '/bin/sh', ['-c', 'ulimit -c 0 && ulimit -n "$1" && ulimit -f "$2" && shift 2 && exec "$@"',
      'portos-contained-worker', String(limits.openFiles), String(Math.max(1, Math.floor(limits.diskBytes / 1024))),
      ...wrapper], {
      cwd: join(workspace, 'tmp'), env: withSpawnCwdEnv(codeAnimationWorkerEnv(workspace), join(workspace, 'tmp')),
      detached: true, stdio: linux ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
    });
    const namespaceInfo = tail();
    if (linux) {
      child.stdio[4].on('data', namespaceInfo.push);
      // bwrap consumes/closes fd 3 before tool exec. A refused setup can close
      // the pipe early; that is reported through the worker's nonzero exit.
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(codeAnimationSeccompFilter(process.arch));
    }
    const stdout = tail();
    const stderr = tail();
    child.stdout.on('data', stdout.push);
    child.stderr.on('data', stderr.push);
    const feeds = [[child.stdout, onStdoutLine], [child.stderr, onStderrLine]]
      .filter(([, onLine]) => typeof onLine === 'function')
      .map(([stream, onLine]) => {
        const feed = lineFeed(onLine);
        stream.on('data', feed.push);
        return feed;
      });
    let terminated = null;
    const kill = (reason) => {
      terminated ??= reason;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const onAbort = () => kill('canceled');
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
    const timer = setTimeout(() => kill('time'), limits.wallSeconds * 1000);
    let checking = false;
    // One failed reading can be a transient spawn or /proc error while the
    // worker is healthy. Only an unbroken run of failures stops it.
    let failedReadings = 0;
    const watchdog = setInterval(async () => {
      if (checking || terminated) return;
      checking = true;
      try {
        const usage = await measure(writable, limits);
        if (usage.bytes > limits.diskBytes) kill('disk');
        else if (usage.files > limits.maxFiles) kill('files');
        else if (await residentBytes(child.pid, trustedLocal) > limits.memoryBytes) kill('memory');
        failedReadings = 0;
      } catch (error) {
        failedReadings += 1;
        console.error(`❌ Code Animation worker watchdog failed: ${error.message}`);
        if (failedReadings >= WATCHDOG_MAX_FAILED_READINGS) kill('watchdog');
      } finally { checking = false; }
    }, tickMs);
    const exit = await new Promise((resolve) => {
      child.once('error', (error) => resolve({ code: null, signal: null, error }));
      child.once('close', (code, sig) => resolve({ code, signal: sig, error: null }));
    });
    clearTimeout(timer);
    clearInterval(watchdog);
    signal?.removeEventListener('abort', onAbort);
    // 'close' follows the streams' end, so every byte has been fed by now.
    for (const feed of feeds) feed.end();
    // Contained workers cannot fork; bwrap also owns its PID namespace and uses
    // die-with-parent. The outer group is still verified empty, and any
    // straggler is killed before the run is reported. Trusted-local code can
    // escape its group; supervision is not a hostile-code security guarantee.
    // --new-session moves the namespace child out of the outer process group.
    // bwrap's info fd names that host PID before allowing it to run; verify it
    // too, so an empty launcher group cannot masquerade as completed teardown.
    const namespacePid = linux ? Number(namespaceInfo.get().match(/"child-pid":\s*(\d+)/)?.[1]) : null;
    const cleared = async () => !(await groupAlive(child.pid)) && (!namespacePid || !processAlive(namespacePid));
    let processGroupClear = await cleared();
    for (let attempt = 0; !processGroupClear && attempt < 20; attempt += 1) {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* gone */ }
      await delay(50);
      processGroupClear = await cleared();
    }
    if (exit.signal === 'SIGXFSZ') terminated ??= 'file-size';
    const usage = await measure(writable, limits);
    if (!terminated && usage.bytes > limits.diskBytes) terminated = 'disk';
    if (!terminated && usage.files > limits.maxFiles) terminated = 'files';
    let status = 'completed';
    let reason = null;
    if (terminated) { status = 'terminated'; reason = terminated; }
    else if (exit.error || exit.code !== 0) { status = 'failed'; reason = exit.error ? 'spawn' : 'exit'; }
    else if (usage.invalid.length) { status = 'failed'; reason = 'output-invalid'; }
    else if (!processGroupClear || (linux && !namespacePid)) { status = 'failed'; reason = 'containment-status'; }
    const result = {
      status, reason, mechanism: mechanism.id, contained: !trustedLocal, exitCode: exit.code, signal: exit.signal,
      processGroupClear, durationMs: Date.now() - started, limits,
      usage: { bytes: usage.bytes, files: usage.files },
      outputs: status === 'completed' ? usage.outputs : [], invalidOutputs: usage.invalid,
      stdout: stdout.get(), stderr: stderr.get(),
    };
    if (status === 'completed' && onOutput) await onOutput(join(workspace, 'output'), result.outputs);
    return result;
  } finally {
    await rm(workspace, { recursive: true, force: true });
    active.delete(workspace);
  }
}
