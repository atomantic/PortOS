/** Defer sequential module imports until after the primary server is listening. */
import { isSmokeBoot, isTestRunner } from './runtimeEnv.js';

export const DEFAULT_WARMUP_SETTLE_MS = 5_000;

function logWarmupFailure(label, error) {
  const message = String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
  console.error(`❌ ${label} warmup failed: ${message}`);
}

function scheduleUnrefTimer(fn, delayMs) {
  const timer = setTimeout(fn, delayMs);
  timer.unref?.();
  return timer;
}

function yieldToIo(signal) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    timer = scheduleUnrefTimer(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function normalizeFeatureIds(options) {
  if (Array.isArray(options?.featureIds)) return options.featureIds.filter(Boolean);
  return options?.featureId ? [options.featureId] : [];
}

export async function warmModuleLoads(loads, { isFeatureEnabled, signal } = {}) {
  const featureCache = new Map();
  const isEnabled = (featureId) => {
    if (!featureCache.has(featureId)) {
      featureCache.set(featureId, Promise.resolve()
        .then(() => isFeatureEnabled(featureId))
        .then(Boolean)
        .catch((error) => {
          logWarmupFailure(`Feature "${featureId}" check`, error);
          // Fail open on unexpected check failures so a transient error does not
          // leave modules cold for the lifetime of the process.
          return true;
        }));
    }
    return featureCache.get(featureId);
  };
  const shouldWarm = async (options) => {
    const featureIds = normalizeFeatureIds(options);
    if (featureIds.length === 0 || typeof isFeatureEnabled !== 'function') return true;
    for (const featureId of featureIds) {
      if (await isEnabled(featureId)) return true;
    }
    return false;
  };

  for (const [label, load, options] of loads) {
    if (signal?.aborted) return;
    if (!(await shouldWarm(options))) continue;
    await yieldToIo(signal);
    if (signal?.aborted) return;
    try {
      await load();
    } catch (error) {
      logWarmupFailure(label, error);
    }
  }
}

export function scheduleModuleWarmup(server, warm, { settleMs = DEFAULT_WARMUP_SETTLE_MS } = {}) {
  if (isSmokeBoot() || isTestRunner()) return () => {};
  const delayMs = Number.isFinite(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_WARMUP_SETTLE_MS;
  const controller = new AbortController();
  let timer = null;
  const cancel = () => {
    server.off?.('listening', onListening);
    server.off?.('close', cancel);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    controller.abort();
  };
  const onListening = () => {
    timer = scheduleUnrefTimer(() => {
      timer = null;
      Promise.resolve()
        .then(() => warm({ signal: controller.signal }))
        .catch(error => logWarmupFailure('Server module', error))
        .finally(() => server.off?.('close', cancel));
    }, delayMs);
  };
  server.once('listening', onListening);
  server.once?.('close', cancel);
  return cancel;
}
