/** Probe local Video Gen runtime readiness, source currency and generation capabilities. */

import { spawn } from '../../lib/childProcess.js';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import { pathExists } from '../../lib/fileCore.js';
import { dirname, join, relative } from 'node:path';
import { PATHS } from '../../lib/fileUtils.js';
import { ServerError } from '../../lib/errorHandler.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { createSingleFlight } from '../../lib/singleFlight.js';
import { treeEntryPath, walkTree } from '../../lib/walkTree.js';
import {
  BYOV_RUNTIME_INFO,
  MINIMAX_H3_VENV_PYTHON,
  MINIMAX_H3_REPO_DIR,
  MINIMAX_H3_EXPECTED_REVISION,
} from './runtimeRegistry.js';

export async function isByovRuntimeInstalled(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return false;
  return pathExists(info.venvPython);
}

// Each invalidation detaches both the cached verdicts and their flights.
const byovProbeStates = new Map();
export function invalidateByovReadyCache(runtimeId) {
  if (runtimeId) byovProbeStates.delete(runtimeId); else byovProbeStates.clear();
}

function statIfPresent(path) {
  return stat(path).catch((err) => {
    if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
    throw err;
  });
}

function fileStamp(entry) {
  return entry && [entry.ino, entry.size, entry.mtimeMs, entry.ctimeMs].join(':');
}

async function gitStateKey({ repoDir, sourcePath }) {
  const gitDir = join(repoDir, '.git');
  const head = (await readFile(join(gitDir, 'HEAD'), 'utf8')).trim();
  const oid = /^[a-f0-9]{40}$/;
  let ref;
  let packed;
  if (!oid.test(head)) {
    const name = /^ref: (refs\/[-\w./]+)$/.exec(head)?.[1];
    if (!name || name.includes('..') || name.endsWith('/')) return null;
    ref = await readFile(join(gitDir, name), 'utf8').catch((err) => {
      if (err.code === 'ENOENT') return undefined;
      throw err;
    });
    if (ref === undefined) packed = await statIfPresent(join(gitDir, 'packed-refs'));
    if (ref === undefined ? !packed : !oid.test(ref.trim())) return null;
  }

  const gitFiles = await Promise.all(
    ['HEAD', 'index', 'config', 'info/exclude'].map((name) => statIfPresent(join(gitDir, name))),
  );
  if (!sourcePath) return [head, ref, fileStamp(packed), gitFiles.map(fileStamp)];

  // Git metadata misses unstaged edits and new modules. Observe only the
  // package covered by the existing scoped git status check.
  const root = join(repoDir, sourcePath);
  const paths = (await walkTree(root)).map(treeEntryPath).sort();
  const tree = [];
  for (let start = 0; start < paths.length; start += 64) {
    tree.push(...await Promise.all(paths.slice(start, start + 64).map(async (path) => (
      [relative(root, path), fileStamp(await lstat(path))]
    ))));
  }
  const [rootStamp, ignore] = await Promise.all([lstat(root), statIfPresent(join(repoDir, '.gitignore'))]);
  return [head, ref, fileStamp(packed), gitFiles.map(fileStamp), fileStamp(rootStamp), fileStamp(ignore), tree];
}

async function observeCurrencyState(info) {
  try {
    const python = await stat(info.venvPython);
    if (info.expectedVersion) return fileStamp(python);
    const venvDir = dirname(dirname(info.venvPython));
    const posixLib = join(venvDir, 'lib');
    const versions = await statIfPresent(posixLib) ? await readdir(posixLib) : [];
    const paths = [
      join(venvDir, 'pyvenv.cfg'),
      join(venvDir, 'Lib', 'site-packages'),
      ...versions.sort().map((name) => join(posixLib, name, 'site-packages')),
    ];
    const lockPath = info.currencyProbeArgs?.at(-1);
    const [lock, git, ...venv] = await Promise.all([
      lockPath && stat(lockPath),
      info.expectedRevision && gitStateKey(info),
      ...paths.map(statIfPresent),
    ]);
    if (git === null) return null;
    return JSON.stringify([fileStamp(python), fileStamp(lock), git, venv.map(fileStamp)]);
  } catch {
    // Unobservable layouts still run the real probes without caching.
    return null;
  }
}

function getByovProbeState(runtimeId) {
  let state = byovProbeStates.get(runtimeId);
  if (!state) {
    state = { currentFlight: createSingleFlight(), readyFlight: createSingleFlight() };
    byovProbeStates.set(runtimeId, state);
  }
  return state;
}

async function checkByovCurrency(info, state) {
  return state.currentFlight.run(info.id, async () => {
    if (!await pathExists(info.venvPython)) {
      state.currency = undefined;
      state.readyKey = undefined;
      return { current: false };
    }
    const key = await observeCurrencyState(info);
    if (key !== null && state.currency?.key === key) return state.currency;

    // Any observed change must invalidate readiness, even when currency fails.
    state.readyKey = undefined;
    const previous = state.currency;
    state.currency = undefined;

    if (info.expectedRevision && !await isByovRuntimeSourceCurrent(info)) return { current: false };
    let stale = false;
    let current = true;
    if (info.currencyProbeArgs) {
      current = await runVenvProbe(info.venvPython, info.currencyProbeArgs, `${info.id} locked dependencies`, {
        staleExitCode: 78,
        onStale: () => {
          stale = true;
          return previous?.current !== false;
        },
      });
    } else if (info.expectedVersion) {
      current = await isByovRuntimeVersionCurrent(info);
    }

    const verdict = { key, current };
    // Do not cache a verdict across a mutation or use a superseded positive
    // verdict to start a readiness probe.
    if (key !== null && key !== await observeCurrencyState(info)) return { current: false };
    if (key !== null && (current || stale)) state.currency = verdict;
    return verdict;
  });
}

export async function checkByovRuntimeReadiness(runtimeId, shouldProbe = () => true) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return { current: false, packagesReady: false };
  const state = getByovProbeState(runtimeId);
  const { current, key } = await checkByovCurrency(info, state);
  if (byovProbeStates.get(runtimeId) !== state) return { current: false, packagesReady: false };
  if (!current || !shouldProbe()) return { current, packagesReady: false };

  // The pinned executable's --version check also establishes readiness.
  if (info.expectedVersion) return { current, packagesReady: true };
  const packagesReady = await state.readyFlight.run(key, async () => {
    if (key !== null && state.readyKey === key) return true;
    const ready = await runVenvProbe(
      info.venvPython, info.probeArgs || ['-c', info.importProbe], `${runtimeId} readiness`,
    );
    if (key !== null && key !== await observeCurrencyState(info)) return false;
    if (byovProbeStates.get(runtimeId) !== state) return false;
    if (ready && key !== null) state.readyKey = key;
    return ready;
  });
  return { current, packagesReady };
}

export async function isByovRuntimeReady(runtimeId) {
  return (await checkByovRuntimeReadiness(runtimeId)).packagesReady;
}

// How much probe stderr to retain. The probes emit single diagnostic lines, so
// a few KB is generous; an unbounded buffer on a child that wedges mid-spew is
// its own failure mode. The TAIL is what we keep — Python prints the exception
// last, under whatever traceback preceded it.
const VENV_PROBE_STDERR_LIMIT = 4096;

// Collapse captured probe stderr to one log line. An empty capture reports
// itself explicitly rather than shortening the message: "the probe failed and
// said nothing" must not read like "the probe was never run".
const summarizeProbeStderr = (stderr) => stderr.replace(/\s+/g, ' ').trim() || '(no stderr output)';

// Spawn one boolean probe in a BYOV venv. Bounded (30s SIGKILL) so a wedged
// import can't pin a request open; any spawn/exit/timeout failure is `false`.
//
// stderr is piped and echoed on every negative outcome because it is the only
// channel these probes have: they name the exact import or seam that broke.
// The resolve contract stays a boolean — the reason goes to the log, not the
// return value. stdout stays ignored deliberately: nothing reads it, and an
// unread pipe can fill and block the child.
//
// Two negative outcomes, deliberately different icons: a non-zero exit is the
// probe ANSWERING — for the LoRA probe, "the runtime plus adapter cannot apply"
// is the documented normal verdict (see scripts/ml/minimax_h3_lora_probe.py),
// cached as a legitimate `false` — while a spawn error or timeout means it
// never answered at all. Calling the first one a failure cries wolf on every
// healthy install with an incompatible runtime.
//
// `label` names the runtime and which probe ran, so a status request that fans
// out over several runtimes produces attributable lines. It must never carry a
// filesystem path — venv paths embed the OS username.
function runVenvProbe(venvPython, args, label, { unsupportedExitCode, staleExitCode, onStale } = {}) {
  return new Promise((resolve) => {
    let stderr = '';
    let settled = false;
    let timer = null;
    const finish = (ok, icon, outcome, { routine = false, quiet = false } = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ok && !quiet) {
        const log = routine ? console.log : console.error;
        log(`${icon} ${label} probe ${outcome}: ${summarizeProbeStderr(stderr)}`);
      }
      resolve(ok);
    };
    const child = spawn(venvPython, args, safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'ignore', 'pipe'],
    }));
    // Decode as text on the stream, so a multi-byte character split across two
    // chunks survives rather than becoming U+FFFD. Slice per chunk, not once at
    // the end: that is what bounds the buffer.
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', (chunk) => { stderr = `${stderr}${chunk}`.slice(-VENV_PROBE_STDERR_LIMIT); });
    // These handlers run outside the request lifecycle, where a throw would
    // take the process down. Nothing in them can throw today, and nothing that
    // can may be added without its own guard.
    //
    // The timeout settles on the kill rather than waiting for `close`: the 30s
    // ceiling on the caller is the whole point of the timer, and stderr is
    // drained as it arrives, so what we hold is already everything the child
    // flushed.
    timer = setTimeout(() => {
      if (!child.killed) child.kill('SIGKILL');
      finish(false, '❌', 'timed out after 30s');
    }, 30000);
    child.on('close', (code, signal) => {
      if (staleExitCode !== undefined && code === staleExitCode && !signal) {
        // A timed-out probe already settled; its late exit is not a verdict.
        const report = !settled && (onStale?.() ?? true);
        finish(false, '🔄', 'needs a dependency upgrade', { routine: true, quiet: !report });
      } else if (unsupportedExitCode !== undefined && code === unsupportedExitCode && !signal) {
        finish(false, '🚫', 'does not support this capability', { routine: true });
      } else {
        finish(code === 0, '⚠️', signal ? `was killed by ${signal}` : `exited ${code}`);
      }
    });
    // Node's spawn-error message interpolates the full interpreter path, which
    // embeds the OS username — the code alone says what went wrong.
    child.on('error', (err) => finish(false, '❌', `could not be spawned (${err?.code || 'unknown error'})`));
  });
}

// Probed LoRA-capability verdicts per runtime. Booleans only — a missing entry
// is "never probed", which is deliberately NOT the same as a probed `false`:
// the sync accessor below must tell "we don't know yet" from "we asked and this
// runner can't". Both outcomes are cached once resolved (a checkout can't grow a
// LoRA applicator without a reinstall, and the install route invalidates); the
// concurrent-probe coalescing lives in the single-flight, not in this Map.
const loraCapabilityCache = new Map();
const loraProbeFlight = createSingleFlight();
export function invalidateByovLoraCapabilityCache(runtimeId) {
  if (runtimeId) a2vLoraStageCache.delete(runtimeId); else a2vLoraStageCache.clear();
  if (runtimeId) loraCapabilityCache.delete(runtimeId); else loraCapabilityCache.clear();
}

// Authoritative (async) answer: may this runtime take user LoRAs? Runtimes with
// no `loraProbeArgs` can never take them. An installed-but-unprobed runtime runs
// the probe once; the result is cached for the life of the process. An
// uninstalled runtime is NOT cached, matching isByovRuntimeReady's policy that
// negatives stay re-checkable so a finished install reflects immediately.
export async function resolveByovRuntimeLoraCapable(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info?.loraProbeArgs) return false;
  const cached = loraCapabilityCache.get(runtimeId);
  if (cached !== undefined) return cached;
  return loraProbeFlight.run(runtimeId, async () => {
    if (!await pathExists(info.venvPython)) return false;
    const capable = await runVenvProbe(info.venvPython, info.loraProbeArgs, `${runtimeId} LoRA-capability`);
    loraCapabilityCache.set(runtimeId, capable);
    return capable;
  });
}

// A profile request verifies the sampler seams independently of the optional
// user-LoRA capability. No model weights or network access enter this probe.
export async function resolveMiniMaxH3MlxSpeedCapable(profileId) {
  if (!await pathExists(MINIMAX_H3_VENV_PYTHON) || !await isByovRuntimeCurrent('minimax_h3')) return false;
  return runVenvProbe(MINIMAX_H3_VENV_PYTHON, [
    join(PATHS.root, 'scripts', 'ml', profileId === 'pika-h3-flex-mlx-6step' ? '_minimax_h3_mlx_flex.py' : '_minimax_h3_mlx_lightx2v.py'), '--probe',
    MINIMAX_H3_REPO_DIR, MINIMAX_H3_EXPECTED_REVISION,
  ], 'MiniMax H3 MLX LightX2V');
}

// Sync read of the same fact, for the sync paths that decorate model payloads
// (decorateVideoModel in local.js). Only a probed verdict counts — an unprobed
// runtime reads as "not capable", so the gate fails CLOSED and the UI never
// offers a LoRA control the render would then refuse. Warms the cache in the
// background so the next read reflects the truth; every path that REJECTS on
// this awaits resolveByovRuntimeLoraCapable() first, so it never decides on a
// cold read.
export function byovRuntimeLoraCapable(runtimeId) {
  const cached = loraCapabilityCache.get(runtimeId);
  if (cached !== undefined) return cached;
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (info?.loraProbeArgs) {
    resolveByovRuntimeLoraCapable(runtimeId).catch(() => {});
  }
  return false;
}

// Resolve every probe-gated runtime's LoRA verdict up front, so a caller that
// then reads the SYNC accessor above gets a probed answer instead of its
// fail-closed default. Exists because that default is indistinguishable from a
// real "no" once it is serialized into a payload: a model list built on a cold
// cache tells the client the runtime cannot take LoRAs, and the background warm
// that follows corrects the server without correcting the client, which fetched
// that list once. The user then sees "this runtime did not pass the probe" for
// the life of the page on an install where the probe passes.
//
// Cheap enough to await on a request path: the probe is a bare MLX import with
// no model load (tens of ms), and an INSTALLED runtime's verdict caches either
// way for the life of the process — so this is one spawn per server start, not
// the per-request python probe that /model-context exists to avoid. Its worst
// case is runVenvProbe's 30s SIGKILL ceiling, paid once by whichever request
// warms a wedged interpreter. Runtimes that declare no `loraProbeArgs`, and
// installed-but-absent venvs, are answered without a child at all — resolve
// short-circuits on both before it reaches the probe.
export async function warmByovLoraCapabilities() {
  // No `loraProbeArgs` filter here: resolve owns that predicate and returns
  // early on it, so re-encoding the gate would only give it a second home.
  // `.catch` because this runs on a request path where a future throw must not
  // take the whole model-list response down with it — the values are discarded.
  await Promise.all(Object.keys(BYOV_RUNTIME_INFO)
    .map(async (runtimeId) => {
      await resolveByovRuntimeLoraCapable(runtimeId).catch(() => {});
      await resolveA2vLoraStageCapable(runtimeId).catch(() => {});
    }));
}

// Single user-facing reason a video model can't take LoRAs. Lives here, beside
// the capability data it reads, so the enqueue gate (prepareParams) and the
// render gate (local.js buildArgs) can't drift into telling the user two
// different stories — and so a future probe-gated runtime adds one branch, not
// two more copies of a paragraph.
export function videoLoraUnsupportedError(model, modelId) {
  if (model?.runtime === 'minimax_h3') {
    return new ServerError(
      `The installed MiniMax H3 runtime cannot apply LoRAs. Model "${modelId}" has a quantized DiT, so PortOS needs its quantization-aware render-time adapter to pass the runtime capability probe. Repair the H3 runtime from Video Gen, then retry.`,
      { status: 400, code: 'MINIMAX_H3_LORA_UNSUPPORTED' },
    );
  }
  if (model?.runtime === 'minimax_h3_cuda') {
    // Do NOT fall through to the LTX-2 suggestion below: those are macOS/MLX
    // entries, and this runtime only appears in the Windows catalog, so the
    // advice would name models the user cannot select.
    return new ServerError(
      `The installed MiniMax H3 CUDA runtime cannot apply split Diffusers LoRAs. Repair the H3 CUDA runtime in Video Gen to install the pinned scheduler and quantization-aware adapter support, then retry model "${modelId}".`,
      { status: 400, code: 'MINIMAX_H3_LORA_UNSUPPORTED' },
    );
  }
  return new ServerError(
    `LoRAs aren't supported on this model. Model "${modelId}" runs on "${model?.runtime || 'mlx_video'}" — use an LTX-2.x model (dgrauet ltx2, or the bf16 Unified Beta).`,
    { status: 400, code: 'LORAS_REQUIRE_LTX2' },
  );
}

// Resolve a checkout's exact revision without trusting a mutable tag/branch.
// A stale source revision, executable version or dependency lock makes the UI
// offer Repair / Upgrade; nothing runs at boot.
export function isPinnedSourceStatusClean(stdout, expectedRevision) {
  const lines = String(stdout).split(/\r?\n/).filter(Boolean);
  const oid = lines.find((line) => line.startsWith('# branch.oid '))?.slice('# branch.oid '.length);
  return oid === expectedRevision && lines.every((line) => line.startsWith('# '));
}

export async function isByovRuntimeCurrent(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!(info?.expectedRevision || info?.expectedVersion || info?.currencyProbeArgs)) return true;
  const state = getByovProbeState(runtimeId);
  const { current } = await checkByovCurrency(info, state);
  return byovProbeStates.get(runtimeId) === state && current;
}

function isByovRuntimeVersionCurrent(info) {
  return new Promise((resolve) => {
    let stdout = '';
    const child = spawn(info.venvPython, ['--version'], safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve(false); }, 10000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => { if (stdout.length < 128) stdout += chunk.toString(); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve(code === 0 && stdout.trim() === info.expectedVersion);
    });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// Cap git status/rev-parse stdout at 64 KiB and fail closed if exceeded so
// long branch headers never truncate dirty entries into a clean pass.
const GIT_STATUS_STDOUT_CAP = 64 * 1024;

async function isByovRuntimeSourceCurrent(info) {
  if (!await pathExists(join(info.repoDir, '.git'))) return false;
  return new Promise((resolve) => {
    let stdout = '';
    let truncated = false;
    const args = info.sourcePath
      ? ['--no-optional-locks', '-C', info.repoDir, 'status', '--porcelain=v2', '--branch', '--untracked-files=all', '--', info.sourcePath]
      : ['-C', info.repoDir, 'rev-parse', 'HEAD'];
    const child = spawn('git', args, safeChildProcessOptions({
      env: withoutServerSecretsEnv(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
    }));
    const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve(false); }, 10000);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (truncated) return;
      const text = chunk.toString();
      if (stdout.length + text.length > GIT_STATUS_STDOUT_CAP) {
        truncated = true;
        return;
      }
      stdout += text;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (truncated) return resolve(false);
      const current = info.sourcePath
        ? isPinnedSourceStatusClean(stdout, info.expectedRevision)
        : stdout.trim() === info.expectedRevision;
      resolve(code === 0 && current);
    });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });
}

// Throws the same shape the per-runtime buildArgs used to throw inline — a
// 500 with a stable runtime-specific code the route layer and tests already
// match against. Keep `runtimeId.toUpperCase()` so every runtime retains its
// stable, specific error code.
export async function assertByovRuntimeInstalled(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info) return;
  if (await pathExists(info.venvPython)) return;
  throw new ServerError(
    `${info.label} runtime is not installed. Install or repair it from Video Gen's model setup panel.`,
    { status: 500, code: `${runtimeId.toUpperCase()}_VENV_MISSING` },
  );
}

// This capability is separate from ordinary user LoRAs: only inspected A2V
// stage seams may change their strength mid-render. No weights are loaded.
const a2vLoraStageCache = new Map();
const a2vLoraStageFlight = createSingleFlight();
export const a2vLoraStageCapable = (runtimeId) => a2vLoraStageCache.get(runtimeId) === true;
export async function resolveA2vLoraStageCapable(runtimeId, { fresh = false } = {}) {
  if (!['ltx2', 'ltx25'].includes(runtimeId)) return false;
  const cached = a2vLoraStageCache.get(runtimeId);
  if (!fresh && cached !== undefined) return cached;
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!await pathExists(info.venvPython)) return false;
  return a2vLoraStageFlight.run(runtimeId, async () => {
    const capable = await runVenvProbe(info.venvPython,
      [join(PATHS.root, 'scripts', 'ml', 'ltx_a2v_lora_probe.py')], `${runtimeId} A2V stage LoRA capability`, { unsupportedExitCode: 2 });
    a2vLoraStageCache.set(runtimeId, capable);
    return capable;
  });
}
