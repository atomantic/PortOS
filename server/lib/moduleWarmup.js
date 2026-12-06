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

export async function warmModuleLoads(loads, { isFeatureEnabled, signal } = {}) {
  const featureCache = new Map();
  const shouldWarm = async (featureId) => {
    if (!featureId || typeof isFeatureEnabled !== 'function') return true;
    if (!featureCache.has(featureId)) {
      featureCache.set(featureId, Promise.resolve()
        .then(() => isFeatureEnabled(featureId))
        .then(Boolean)
        .catch((error) => {
          logWarmupFailure(`Feature "${featureId}" check`, error);
          return false;
        }));
    }
    return featureCache.get(featureId);
  };

  for (const [label, load, options] of loads) {
    if (signal?.aborted) return;
    if (!(await shouldWarm(options?.featureId))) continue;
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
