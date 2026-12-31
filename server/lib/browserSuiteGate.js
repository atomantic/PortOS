/**
 * `probeChromeH264(path)` runs a deadline-bound child process probing Chrome H.264 support and
 * resolves `{ ok }` or `{ ok:false, cause }`, for gating browser test suites.
 */

import { spawn } from './childProcess.js';
import { withoutServerSecretsEnv } from './serverSecretEnv.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The one Chrome resolver lives in scripts/lib so client tests can share it (#12315).
export { resolveTestChrome } from '../../scripts/lib/testChrome.js';

// The React plugin is client/vite.react.js, in the repository rather than node_modules.
const CLIENT_BUNDLER_PACKAGES = Object.freeze(['vite', '@tailwindcss/postcss']);

/**
 * The resolved paths of the client workspace's bundler packages (Vite and
 * Tailwind's PostCSS plugin), or undefined when any is missing — the shape a
 * `browserSuiteCanRun` prerequisite map treats as absent. Only
 * MODULE_NOT_FOUND counts as missing; any other resolution error throws.
 */
export function resolveClientBundler(repoRoot) {
  try {
    const requireClient = createRequire(join(repoRoot, 'client', 'package.json'));
    return CLIENT_BUNDLER_PACKAGES.map((name) => requireClient.resolve(name));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    return undefined;
  }
}

/**
 * Keep cross-workspace browser suites as visible skips on machines without
 * Chrome, ffmpeg or the client workspace, while letting the one CI job that
 * provisions them fail fast instead of passing green on a skip.
 *
 * `prerequisites` maps a human label to whatever was discovered (a path, a
 * resolved bundler list, or undefined/null when absent; `chromeWithH264` may
 * also report `{ probeFailure }` for a probe that ran and failed). `onUnavailable` runs
 * before the skip or the throw: prerequisite discovery can initialize mocked
 * path fixtures, and Vitest runs no cleanup hooks for a skipped (or failed) file.
 *
 * `browserSuiteBlockReason` is the verdict alone (null when every prerequisite
 * is present), so a caller that only reports — the local pregate — can share
 * the exact wording the suites print without the skip/throw side effects.
 */
export function browserSuiteBlockReason(prerequisites) {
  const entries = Object.entries(prerequisites);
  // A probe that ran but failed is a distinct verdict from an absent prerequisite.
  const failed = entries.filter(([, found]) => found?.probeFailure);
  const missing = entries.filter(([, found]) => !found).map(([name]) => name);
  if (missing.length === 0 && failed.length === 0) return null;
  return [
    ...(missing.length ? [`missing ${missing.join(', ')}`] : []),
    ...failed.map(([name, found]) => `${name} probe failed (${found.probeFailure})${found.probeDiagnostics ? `; ${found.probeDiagnostics}` : ''}`),
  ].join('; ');
}

export function browserSuiteCanRun(label, prerequisites, { onUnavailable } = {}) {
  const reason = browserSuiteBlockReason(prerequisites);
  if (reason === null) return true;

  onUnavailable?.();
  if (process.env.PORTOS_REQUIRE_BROWSER_SUITES) {
    throw new Error(`${label}: browser suite skipped but PORTOS_REQUIRE_BROWSER_SUITES is set — ${reason}`);
  }

  console.log(`⏭️ ${label}: skipping suite — ${reason}`);
  return false;
}

const H264_PROBE_PAGE = `data:text/html,<body><script>document.body.textContent='H264:'+document.createElement('video').canPlayType('video/mp4; codecs="avc1.640028"')</script></body>`;

// Kept free of bufferedSpawn.js on purpose: this module is imported ahead of
// `vi.mock('./paths.js')` factories, and that import graph reaches paths.js.
const IS_WIN32 = process.platform === 'win32';
const MAX_OUTPUT_BYTES = 64 * 1024;
// macOS Chrome can hit its teardown watchdog while waiting for the network
// utility process, which can then keep the probe's stdout open (#18373).
// The synthetic data page can run the network service in the browser process.
const MAC_PROBE_ARGS = process.platform === 'darwin' ? ['--enable-features=NetworkServiceInProcess2'] : [];

// Signals the probe's whole process group (it was spawned detached) so Chrome's
// helper processes go with it; Windows takes the tree down with taskkill.
function killProbeTree(child, signal, processGroup) {
  try {
    if (IS_WIN32 && child.pid) {
      spawn('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore' }).on('error', () => {}).unref();
      return 'requested';
    }
    let groupFailure = '';
    if (processGroup && child.pid) {
      try { process.kill(-child.pid, signal); return 'accepted'; }
      catch (error) {
        if (error.code !== 'ESRCH') groupFailure = ['EPERM', 'EACCES'].includes(error.code) ? `group-${error.code}/` : 'group-failed/';
      }
    }
    return `${groupFailure}${child.kill(signal) ? 'accepted' : 'refused'}`;
  } catch { return 'failed'; }
}

const PROBE_TIMEOUT_MS = 20000;
const PROBE_KILL_GRACE_MS = 5000;

// Runs the probe as an owned child: its own process group on POSIX, a bounded
// deadline, and a SIGTERM -> SIGKILL ladder that waits for `close` so the
// outcome says whether cleanup was actually observed. stderr is discarded, so
// no raw browser output (paths, PIDs) can reach a caller.
function runOwnedProbe(file, args, { timeoutMs, graceMs, removeProfile, env }) {
  return new Promise((resolve) => {
    const processGroup = !IS_WIN32;
    let child;
    const timers = [];
    const started = performance.now();
    const observed = { spawnMs: null, answerMs: null, exitMs: null, exitStatus: null, stdoutEndMs: null, closeMs: null,
      exitKill: 'not-attempted', term: 'not-attempted', kill: 'not-attempted', childError: 'none' };
    const elapsed = () => Math.max(0, Math.round(performance.now() - started));
    const stamp = key => { observed[key] ??= elapsed(); };
    let stdout = '';
    let timedOut = false;
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      // Preserve the private profile while this retained child can still write.
      // A signal result or an error event alone is not terminal-event proof.
      if (outcome.cleanupVerified) {
        killProbeTree(child, 'SIGKILL', processGroup);
        outcome.cleanupVerified = removeProfile();
      }
      child?.stdout?.destroy();
      resolve({ stdout, timedOut, diagnostics: { ...observed, elapsedMs: elapsed(),
        profile: outcome.cleanupVerified ? 'removed' : 'retained' }, ...outcome });
    };

    try { child = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], detached: processGroup, ...(env ? { env } : {}) }); }
    catch (error) {
      observed.childError = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) ? error.code : 'other';
      finish({ spawnErrorCode: error.code ?? 'UNKNOWN', cleanupVerified: true });
      return;
    }

    child.stdout.on('data', (chunk) => {
      stdout = (stdout + chunk).slice(-MAX_OUTPUT_BYTES);
      if (/H264:(\w*)/.test(stdout)) stamp('answerMs');
    });
    child.stdout.on('end', () => stamp('stdoutEndMs'));
    child.on('spawn', () => stamp('spawnMs'));
    child.on('exit', (code, signal) => {
      stamp('exitMs');
      observed.exitStatus = code ?? signal;
      // A renderer can inherit stdout and hold it open after Chrome exits.
      // Stop the owned group now, but drain the pipe and wait for close before
      // accepting the verdict or removing the private profile.
      if (!settled && processGroup && observed.stdoutEndMs === null) {
        observed.exitKill = killProbeTree(child, 'SIGKILL', processGroup);
      }
    });
    child.on('error', (error) => {
      observed.childError = ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(error.code) ? error.code : 'other';
      if (!child.pid) finish({ spawnErrorCode: error.code ?? 'UNKNOWN', cleanupVerified: true });
    });
    child.on('close', (code, signal) => {
      stamp('closeMs');
      if (settled) {
        // An unverified timeout stays a failure even when cleanup finishes later.
        if (!removeProfile()) console.error('❌ H.264 probe late profile removal failed');
        return;
      }
      finish({ code, signal, cleanupVerified: true });
    });

    timers.push(setTimeout(() => {
      timedOut = true;
      observed.term = killProbeTree(child, 'SIGTERM', processGroup);
      timers.push(setTimeout(() => {
        observed.kill = killProbeTree(child, 'SIGKILL', processGroup);
        timers.push(setTimeout(() => finish({ cleanupVerified: false }), graceMs));
      }, graceMs));
    }, timeoutMs));
  });
}

// Chromium on macOS creates $TMPDIR/com.google.Chrome.*/SingletonSocket
// outside --user-data-dir, so removing the profile leaves com.google.Chrome.*
// in host temp forever. Outside Vitest (where PORTOS_TEST_TEMP_ROOT is unset),
// a 4-char prefix keeps <tmpdir>/ph2-XXXXXX/com.google.Chrome.XXXXXX/SingletonSocket
// under macOS's 104-byte sockaddr_un limit; inside Vitest we inherit the run
// temp root rather than nesting another directory.
const OWNED_TEMP_KEYS = ['TMPDIR', 'TMP', 'TEMP', 'MAC_CHROMIUM_TMPDIR'];

function applyOwnedTemp(env, probeTemp) {
  if (!probeTemp) return undefined;
  const owned = { ...env };
  for (const key of OWNED_TEMP_KEYS) owned[key] = probeTemp;
  return owned;
}

/**
 * Probes whether a Chrome binary can decode H.264 and says why when it cannot.
 * Resolves `{ ok: true, chromePath }` or `{ ok: false, cause, ... }` with cause:
 * - `missing-executable` — no path, or the file does not exist
 * - `codec-unavailable` — Chrome answered cleanly and reported no H.264
 * - `probe-timeout` — no close within the deadline (`cleanupVerified` says whether
 *   the child was observed to close after the kill ladder)
 * - `teardown-failed` — Chrome answered but then exited nonzero or by signal;
 *   the codec answer is NOT trusted from a probe that did not shut down cleanly
 * - `no-answer` — Chrome did not report a codec verdict at all
 * The profile is removed only after terminal-event proof; an unverified timeout
 * retains it until that exact child eventually closes.
 */
export async function probeChromeH264(chromePath, { timeoutMs = PROBE_TIMEOUT_MS, graceMs = PROBE_KILL_GRACE_MS } = {}) {
  if (!chromePath) return { ok: false, cause: 'missing-executable' };
  const profile = mkdtempSync(join(tmpdir(), 'portos-h264-probe-'));
  let probeTemp = null;
  let removed = false;
  const removeProfile = () => {
    if (removed) return true;
    try {
      rmSync(profile, { recursive: true, force: true });
      if (probeTemp) rmSync(probeTemp, { recursive: true, force: true });
      removed = true;
      return true;
    } catch { return false; }
  };
  try {
    probeTemp = process.env.PORTOS_TEST_TEMP_ROOT ? null : mkdtempSync(join(tmpdir(), 'ph2-'));
  } catch (error) {
    removeProfile();
    throw error;
  }
  const run = await runOwnedProbe(chromePath, [
    '--headless=new', '--disable-gpu', '--no-sandbox',
    '--no-first-run', '--no-default-browser-check',
    '--disable-background-networking', '--disable-component-update',
    '--disable-sync', '--disable-breakpad',
    '--password-store=basic', '--use-mock-keychain',
    ...MAC_PROBE_ARGS,
    `--user-data-dir=${profile}`, '--virtual-time-budget=2000', '--dump-dom', H264_PROBE_PAGE,
  ], { timeoutMs, graceMs, removeProfile, env: applyOwnedTemp(withoutServerSecretsEnv(), probeTemp) });
  const evidence = { cleanupVerified: run.cleanupVerified, diagnostics: run.diagnostics };
  if (run.spawnErrorCode) {
    return { ok: false, cause: ['ENOENT', 'ENOTDIR'].includes(run.spawnErrorCode) ? 'missing-executable' : 'no-answer', ...evidence };
  }
  if (run.timedOut) return { ok: false, cause: 'probe-timeout', timeoutMs, ...evidence };
  const answer = /H264:(\w*)/.exec(run.stdout);
  if (run.code !== 0 || !run.cleanupVerified) {
    return { ok: false, cause: answer ? 'teardown-failed' : 'no-answer', exit: run.code ?? run.signal, ...evidence };
  }
  if (!answer) return { ok: false, cause: 'no-answer', exit: 0, ...evidence };
  return answer[1] ? { ok: true, chromePath } : { ok: false, cause: 'codec-unavailable' };
}

const describeProbePhases = diagnostics => `probe phases ${Object.entries(diagnostics).map(([key, value]) => `${key}=${value ?? 'unobserved'}`).join(' ')}`;

/** One-line, path/PID-free description of a failed `probeChromeH264` result. */
function describeProbeOutcome({ cause, exit, timeoutMs, cleanupVerified }) {
  switch (cause) {
    case 'missing-executable': return 'Chrome executable not found';
    case 'codec-unavailable': return 'Chrome reports no H.264 decode support';
    case 'probe-timeout':
      return `Chrome H.264 probe timed out after ${Math.round(timeoutMs / 1000)}s; child cleanup ${cleanupVerified ? 'verified' : 'unverified'}`;
    case 'teardown-failed':
      return `Chrome answered the H.264 probe but then failed to shut down cleanly (exit ${exit}); a browser lifecycle failure, not a missing codec`;
    default: return `Chrome H.264 probe produced no codec answer${exit === undefined ? '' : ` (exit ${exit})`}`;
  }
}

export function describeH264Probe(result) {
  return `${describeProbeOutcome(result)}${result.diagnostics ? `; ${describeProbePhases(result.diagnostics)}` : ''}`;
}

/**
 * Whether a Chrome binary can decode H.264 (Playwright's bundled Chromium has
 * no proprietary codecs). Resolves the binary path when it can, null when the
 * executable or the codec is genuinely absent — so it drops straight into a
 * `browserSuiteCanRun` prerequisite map — and `{ probeFailure }` when the probe
 * itself failed, which `browserSuiteCanRun` reports as a lifecycle failure
 * rather than a missing prerequisite.
 */
export async function chromeWithH264(chromePath, options) {
  const result = await probeChromeH264(chromePath, options);
  if (result.ok) return result.chromePath;
  if (result.cause === 'missing-executable' || result.cause === 'codec-unavailable') return null;
  return { ...(result.diagnostics ? { probeDiagnostics: describeProbePhases(result.diagnostics) } : {}),
    probeFailure: result.cause === 'probe-timeout' && !result.cleanupVerified
    ? 'probe-timeout, cleanup unverified' : result.cause };
}
