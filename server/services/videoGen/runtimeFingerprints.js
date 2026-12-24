/** Collect and cache host and runtime fingerprints for Video Gen diagnostics. */

import { spawn } from '../../lib/childProcess.js';
import { pathExists } from '../../lib/fileCore.js';
import { join } from 'node:path';
import { cpus, type as osType, release as osRelease } from 'node:os';
import { PATHS } from '../../lib/fileUtils.js';
import { safeChildProcessOptions, withoutServerSecretsEnv } from '../../lib/processEnv.js';
import { BYOV_RUNTIME_INFO } from './runtimeRegistry.js';
import { isByovRuntimeCurrent, isByovRuntimeInstalled } from './runtimeProbes.js';

// Standalone runtime-fingerprint probe (scripts/ml/runtime_fingerprint.py). Run in
// each installed BYOV venv by resolveRuntimeFingerprint() to surface resolved
// package versions on GET /api/video-gen/status without running a render. Shares
// its fingerprint definition with the inline render-time emit (_runner_common).
const RUNTIME_FINGERPRINT_SCRIPT = join(PATHS.root, 'scripts', 'ml', 'runtime_fingerprint.py');

// Cache runtime fingerprints per BYOV runtime for the life of the process.
// An entry holds EITHER a resolved fingerprint object (success — stable until a
// reinstall) OR the in-flight Promise while a probe runs, so overlapping
// /status calls await one shared probe instead of spawning a stampede of python
// children. Errors (timeout / spawn-fail / unparseable) are NOT cached — the
// entry is dropped on failure so a freshly finished install reflects on the
// next /status. invalidate on (re)install.
const fingerprintCache = new Map();
export function invalidateRuntimeFingerprintCache(runtimeId) {
  if (runtimeId) fingerprintCache.delete(runtimeId); else fingerprintCache.clear();
}

// Max bytes of probe stdout to buffer — the fingerprint JSON is a few hundred
// bytes; cap it so a misbehaving venv that spews warnings to stdout can't bloat
// the Node heap. A truncated payload simply fails to parse → { error }.
const FINGERPRINT_STDOUT_CAP = 64 * 1024;

// Run the standalone probe in one installed BYOV venv → its fingerprint object
// ({ runtime, versions, chip, os, python }) or { error } on any failure.
// Best-effort and bounded (15s SIGKILL) so a wedged venv can't hang /status.
async function probeRuntimeFingerprint(runtimeId) {
  const info = BYOV_RUNTIME_INFO[runtimeId];
  if (!info || !await pathExists(info.venvPython)) return null;
  // A resolved object OR an in-flight Promise both short-circuit here; only a
  // missing/dropped entry (undefined) triggers a fresh probe.
  const cached = fingerprintCache.get(runtimeId);
  if (cached !== undefined) return cached;
  const inFlight = (async () => {
    const result = await new Promise((resolve) => {
      let out = '';
      const child = spawn(
        info.venvPython,
        info.fingerprintProbeArgs
          || [RUNTIME_FINGERPRINT_SCRIPT, runtimeId, ...(info.fingerprintPackages || [])],
        safeChildProcessOptions({ env: withoutServerSecretsEnv(process.env), stdio: ['ignore', 'pipe', 'ignore'] }),
      );
      const timer = setTimeout(() => { if (!child.killed) child.kill('SIGKILL'); resolve({ error: 'timeout' }); }, 15000);
      timer.unref?.();
      child.stdout.on('data', (c) => { if (out.length < FINGERPRINT_STDOUT_CAP) out += c.toString(); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code !== 0) return resolve({ error: `exit ${code}` });
        const lastLine = out.trim().split('\n').filter(Boolean).pop() || '';
        if (info.fingerprintProbeArgs) {
          return resolve({
            runtime: runtimeId,
            versions: { [info.fingerprintVersionKey || runtimeId]: lastLine },
            ...hostRuntimeFingerprint(),
          });
        }
        // The Python probe prints exactly one JSON line; take the last non-empty
        // line defensively in case a venv import prints a stray warning.
        try { resolve(JSON.parse(lastLine)); } catch { resolve({ error: 'unparseable' }); }
      });
      child.on('error', () => { clearTimeout(timer); resolve({ error: 'spawn-failed' }); });
    });
    // Keep successful results cached; drop the in-flight entry on failure so the
    // next request re-probes (don't cache errors).
    if (result && !result.error) fingerprintCache.set(runtimeId, result);
    else fingerprintCache.delete(runtimeId);
    return result;
  })();
  fingerprintCache.set(runtimeId, inFlight);
  return inFlight;
}

// Reuse needs current evidence, rather than the status page's process-lifetime
// observation. Missing/unverified runtime evidence leaves reactive recovery intact.
export async function currentMetalProfileFingerprint(runtimeId) {
  if (!BYOV_RUNTIME_INFO[runtimeId]?.expectedRevision || !await isByovRuntimeCurrent(runtimeId)) return null;
  invalidateRuntimeFingerprintCache(runtimeId);
  const fingerprint = await probeRuntimeFingerprint(runtimeId);
  return fingerprint?.error ? null : fingerprint;
}

// Host runtime fingerprint computed in Node — cheap, always present (no python).
// chip/os/arch are useful even before any BYOV runtime is installed.
export function hostRuntimeFingerprint() {
  return {
    chip: cpus()?.[0]?.model || 'unknown',
    os: `${osType()} ${osRelease()}`,
    platform: process.platform,
    arch: process.arch,
    node: process.version,
  };
}

// Full runtime block for GET /api/video-gen/status: the Node-side host info plus
// per-installed-BYOV-runtime resolved package versions. Surfaces "what am I
// running" so a garbled-output bug report carries the exact numerical stack
// without running a render (#1325).
//
// NON-BLOCKING: /status is the page-load probe that populates the models list +
// install/runtime gates, so it must never wait on a python fingerprint probe (a
// cold or wedged venv could otherwise stall the whole Video Gen page for up to
// the 15s probe timeout). We therefore return host info immediately plus only
// the fingerprints already resolved in cache, and kick off a background warm for
// any uncached installed runtime so its versions appear on the next /status.
export async function resolveRuntimeFingerprint() {
  const runtimes = {};
  for (const id of Object.keys(BYOV_RUNTIME_INFO)) {
    if (!await isByovRuntimeInstalled(id)) continue;
    const cached = fingerprintCache.get(id);
    if (cached && typeof cached.then !== 'function') {
      // A resolved fingerprint object (never an error — errors aren't cached).
      runtimes[id] = cached;
    } else if (cached === undefined) {
      // Not cached and not already in flight — warm it in the background; the
      // result lands in the cache for a subsequent /status. Fire-and-forget.
      probeRuntimeFingerprint(id).catch(() => {});
    }
    // An in-flight Promise means a warm is already running — skip (don't await).
  }
  return { host: hostRuntimeFingerprint(), runtimes };
}

/**
 * Single runtime fingerprint to quote in a crash/failure report. Prefers the
 * fingerprint the dead child itself emitted (`RUNTIME:` line → `job.runtime`) —
 * that's the exact venv that just crashed. Falls back to the /status probe's
 * already-resolved entry for this render's runtime, then to host-only info, so
 * even the bare `mlx_video.generate_av` path (which emits no `RUNTIME:` line)
 * still names the chip + OS build.
 *
 * Non-blocking and non-throwing by construction: resolveRuntimeFingerprint()
 * returns only cached runtime entries (warming the rest in the background), so a
 * cold or wedged venv can never stall a failure message.
 *
 * @param {object} [ctx]
 * @param {object|null} [ctx.emitted] - fingerprint the child emitted (job.runtime)
 * @param {string|null} [ctx.runtimeId] - BYOV runtime id of the model being rendered
 * @returns {Promise<object|null>}
 */
export async function pickDeathFingerprint({ emitted = null, runtimeId = null } = {}) {
  if (emitted && typeof emitted === 'object') return emitted;
  const block = await resolveRuntimeFingerprint().catch(() => null);
  if (!block) return null;
  return (runtimeId && block.runtimes?.[runtimeId]) || block.host || null;
}
