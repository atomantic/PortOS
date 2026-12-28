/** Run Autofixer verification commands under enforced OS containment. */
import { spawn } from '../server/lib/childProcess.js';
import { rm, mkdir, mkdtemp, realpath, lstat, access } from 'node:fs/promises';
import { constants as fsConstants } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { waitForChild } from './childProcess.js';
import {
  CODE_ANIMATION_BUBBLEWRAP, codeAnimationContainmentMechanism,
} from '../server/lib/codeAnimation/containment.js';
import {
  autofixVerifyBubblewrapArgs, autofixVerifyEnv, autofixVerifyProtectedPaths,
  autofixVerifySeccompFilter,
} from '../server/lib/autofixVerifyContainment.js';

const canExecute = (path) => access(path, fsConstants.X_OK).then(() => true, () => false);
const cancelledVerify = { ok: false, code: -1, output: '[verify] cancelled' };

/**
 * Verification needs filesystem/network AND descendant lifecycle containment.
 * Linux bubblewrap supplies a PID namespace; a process-group kill on macOS
 * cannot contain a verifier that creates a new session with setsid.
 */
export async function probeVerifyContainment() {
  if (process.platform === 'darwin') {
    return { id: null, supported: false, reason: 'macOS verification is unavailable: Seatbelt cannot prevent detached verifier descendants from surviving completion or timeout' };
  }
  if (process.platform !== 'linux') return codeAnimationContainmentMechanism(process.platform, false);
  if (!['x64', 'arm64'].includes(process.arch)) {
    return codeAnimationContainmentMechanism('linux', false, { reason: 'the verify seccomp filter requires x64 or arm64' });
  }
  if (!(await canExecute(CODE_ANIMATION_BUBBLEWRAP))) {
    return codeAnimationContainmentMechanism('linux', false, { reason: 'install bubblewrap (/usr/bin/bwrap) to verify autofixes' });
  }
  const child = spawn(CODE_ANIMATION_BUBBLEWRAP, ['--unshare-all', '--die-with-parent', '--ro-bind', '/', '/', '--', '/bin/true'], {
    cwd: '/', env: {}, stdio: ['ignore', 'ignore', 'ignore'],
  });
  const { code } = await waitForChild(child, { timeoutMs: 5000, capture: false });
  return codeAnimationContainmentMechanism('linux', false, {
    supported: code === 0,
    reason: 'bubblewrap could not create namespaces; check unprivileged user namespaces and the host AppArmor policy',
  });
}

// Run a contained command as its own process group so a timeout reaches every
// process the test runner started, not just the sandbox launcher.
function runGroup(file, args, { cwd, env, timeoutMs, seccomp = null, signal }) {
  if (signal?.aborted) return Promise.resolve(cancelledVerify);
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let child;
    try {
      child = spawn(file, args, {
        cwd, env, detached: true, stdio: seccomp ? ['ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, code: -1, output: `[verify] ${err.message}` });
      return;
    }
    const killGroup = () => {
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* already gone */ }
    };
    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', killGroup);
      resolve(signal?.aborted ? { ...cancelledVerify, output: `${output}\n${cancelledVerify.output}` } : result);
    };
    const timer = setTimeout(() => {
      killGroup();
      done({ ok: false, code: -1, output: `${output}\n[verify] timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    if (seccomp) {
      // bwrap reads the filter from fd 3; a refused setup can close it early,
      // which surfaces as bwrap's nonzero exit.
      child.stdio[3].on('error', () => {});
      child.stdio[3].end(seccomp);
    }
    child.stdout?.on('data', (d) => { output += d.toString(); });
    child.stderr?.on('data', (d) => { output += d.toString(); });
    child.on('error', (err) => done({ ok: false, code: -1, output: `${output}\n[verify] ${err.message}` }));
    child.on('close', (code) => {
      if (!signal?.aborted) killGroup();
      done({ ok: code === 0, code, output });
    });
    if (signal?.aborted) killGroup();
    else signal?.addEventListener('abort', killGroup, { once: true });
  });
}

/**
 * Run the user-configured verification command (e.g. `npm test`) against the
 * agent-edited worktree before any change reaches the live checkout. The
 * command string is trusted config, but the files it executes (tests, npm
 * lifecycle scripts) were just written by an agent driven by untrusted logs,
 * so it runs only under OS containment (`autofixVerifyContainment.js`): no
 * network or host Unix sockets, writes confined to the worktree and a private scratch dir, no reads
 * of the PortOS data directory or host credential stores, and an environment
 * built from nothing — no provider key or PortOS token. Linux bubblewrap is
 * the first choice; without it (always on macOS) the Docker containment
 * profile runs the verify in its validate phase when the operator turned that
 * feature on (`opts.docker`). Without an enforced mechanism the verify is
 * refused, which blocks promotion — it never runs on the host.
 *
 * @param {string} command  user-configured shell command
 * @param {string} cwd      worktree path
 * @param {object} [opts]
 * @param {string} [opts.dataDir]  PortOS data directory to hide from the command
 * @param {number} [opts.timeoutMs=300000]
 * @param {AbortSignal} [opts.signal]
 * @param {string} [opts.homeDir]  host home whose credential stores are hidden (default: os.homedir())
 * @param {() => Promise<{ id: string|null, supported: boolean, reason: string|null }>} [opts.probe]
 * @param {{ enabled: boolean, settings?: object, run?: Function }} [opts.docker]  the Docker containment feature flag and settings slice
 * @returns {Promise<{ ok: boolean, code: number, output: string, contained: boolean, mechanism?: string }>}
 */
export async function runVerifyCommand(command, cwd, { dataDir = null, homeDir = homedir(), timeoutMs = 300000, probe = probeVerifyContainment, docker = null, signal } = {}) {
  if (signal?.aborted) return { ...cancelledVerify, contained: false };
  const mechanism = await probe();
  if (signal?.aborted) return { ...cancelledVerify, contained: false };
  if (!mechanism.supported || mechanism.id !== 'linux-bubblewrap') {
    if (docker?.enabled) return runDockerVerify(command, cwd, { dataDir, homeDir, timeoutMs, docker, signal, bubblewrapReason: mechanism.reason });
    return { ok: false, code: -1, contained: false, output: `[verify] refused: no enforced containment for the verify command — ${mechanism.reason}` };
  }
  const scratchDir = await mkdtemp(join(tmpdir(), 'portos-autofix-verify-'));
  try {
    await Promise.all(['home', 'tmp'].map((name) => mkdir(join(scratchDir, name))));
    const worktree = await realpath(cwd);
    const scratch = await realpath(scratchDir);
    const realOrSelf = (path) => realpath(path).catch(() => path);
    const listed = autofixVerifyProtectedPaths({
      dataDir: dataDir ? await realOrSelf(dataDir) : null,
      realHome: await realOrSelf(homeDir),
    });
    // Protect a symlinked store (~/.ssh → elsewhere) through its target too.
    const protectedPaths = [...new Set([...listed, ...await Promise.all(listed.map(realOrSelf))])];
    const env = autofixVerifyEnv({ scratch, path: process.env.PATH });
    const shell = ['/bin/sh', '-c', command];
    const seccomp = autofixVerifySeccompFilter(process.arch);
    // bwrap mounts over each path, so a symlink is skipped: its resolved
    // target is already listed and is what the mount must cover.
    const present = (await Promise.all(protectedPaths.map(async (path) => [path, await lstat(path).catch(() => null)])))
      .filter(([, info]) => info && !info.isSymbolicLink());
    const bwrapArgs = autofixVerifyBubblewrapArgs({
      worktree, scratch, env,
      protectedDirs: present.filter(([, info]) => info?.isDirectory()).map(([path]) => path),
      protectedFiles: present.filter(([, info]) => !info.isDirectory()).map(([path]) => path),
    });
    const result = await runGroup(CODE_ANIMATION_BUBBLEWRAP, [...bwrapArgs, ...shell], { cwd: worktree, env, timeoutMs, seccomp, signal });
    return { ...result, contained: true, mechanism: mechanism.id };
  } finally {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

// The Docker validate phase: no network, the worktree read-only, and a work
// copy in a throwaway volume. Loaded lazily so the bubblewrap path (and its
// Linux CI job) does not pull the Docker executor in.
// A disposable worktree has no node_modules, so a repo with an npm lockfile
// gets a contained `npm ci` (registry-only network) into the same work volume
// first, under the install phase's own wall limit (the verify timeout bounds
// the verify command alone); the verify then runs with no network over it.
// The install allowlist includes the worktree's .npmrc registries; that file
// is the repository's committed one, because validateProposedDiff refuses any
// .npmrc edit before a verify runs.
async function runDockerVerify(command, cwd, { dataDir, homeDir, timeoutMs, docker, signal, bubblewrapReason }) {
  const run = docker.run ?? (await import('../server/services/dockerContainment.js')).runContained;
  const common = { worktree: cwd, settings: docker.settings ?? {}, dataDir, homeDir, signal };
  const hasLockfile = await lstat(join(cwd, 'package-lock.json')).then((info) => info.isFile(), () => false);
  if (signal?.aborted) return { ...cancelledVerify, contained: false };
  let installLog = '';
  if (hasLockfile) {
    const install = await run({ ...common, phase: 'install', command: 'npm ci' });
    if (install.status !== 'refused') installLog = `${install.log ?? ''}\n`;
    if (signal?.aborted) return { ...cancelledVerify, output: `${installLog}${cancelledVerify.output}`, contained: true, mechanism: 'docker' };
    if (install.status !== 'refused' && !(install.status === 'completed' && install.exitCode === 0)) {
      return { ok: false, code: Number.isInteger(install.exitCode) ? install.exitCode : -1, contained: true, mechanism: 'docker', output: `${installLog}[verify] the contained npm ci failed (${install.reason ?? install.error ?? `exit ${install.exitCode}`})` };
    }
  }
  const result = await run({ ...common, phase: 'validate', command, timeoutMs });
  if (result.status === 'refused') {
    return { ok: false, code: -1, contained: false, output: `[verify] refused: no enforced containment for the verify command — ${bubblewrapReason}; Docker containment unavailable — ${result.reason}` };
  }
  return dockerVerifyResult(result, timeoutMs, installLog);
}

function dockerVerifyResult(result, timeoutMs, installLog) {
  const note = result.status === 'terminated' ? `\n[verify] ${result.reason === 'timeout' ? `timed out after ${timeoutMs}ms` : 'cancelled'}` : result.error ? `\n[verify] ${result.error}` : '';
  return {
    ok: result.status === 'completed' && result.exitCode === 0,
    code: Number.isInteger(result.exitCode) ? result.exitCode : -1,
    output: `${installLog}${result.log ?? ''}${note}`,
    contained: true,
    mechanism: 'docker',
  };
}
