/** Defer sequential module imports until after the primary server is listening. */
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { isSmokeBoot, isTestRunner } from './runtimeEnv.js';

export const DEFAULT_WARMUP_SETTLE_MS = 5_000;
const serverRoot = new URL('../', import.meta.url);
const managedServerImporters = ['./start.js', './index.js', './services/bootHooks.js']
  .map(specifier => new URL(specifier, serverRoot).href);
const warmupEnabled = () => !isSmokeBoot() && !isTestRunner();
let serverModuleTracker;

function logWarmupFailure(label, error) {
  const message = String(error?.message ?? error).replace(/[\r\n]+/g, ' ');
  console.error(`❌ warmup: ${label} warmup failed: ${message}`);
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

  for await (const [label, load, options] of loads) {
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

/**
 * Observe Node's actual loads so the deferred pass starts from the active
 * graph, including static dependencies of any router or service just warmed.
 * Track URLs only during startup. Source reads and tokenization wait until
 * the post-listen pass.
 */
export function trackDeferredModules(root, { managedImporters = [] } = {}) {
  const loaded = new Set();
  const managed = new Set(managedImporters);
  const rootPathLength = fileURLToPath(root).length;
  const runtimeModulePath = (href) => {
    if (!href.startsWith(root.href)) return null;
    const path = fileURLToPath(href).slice(rootPathLength).replaceAll('\\', '/');
    return /\.[cm]?js$/.test(path)
      && !/(?:^|\/)(?:scripts|node_modules|test|tests|__tests__|fixtures)\//.test(path)
      && !/\.(?:test|spec)\.[cm]?js$/.test(path) ? path : null;
  };
  const hook = registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context);
      if (url.startsWith(root.href)) loaded.add(url);
      return result;
    },
  });
  const stop = () => {
    hook.deregister();
    loaded.clear();
  };
  const warm = async ({ signal } = {}) => {
    const { moduleImports } = await import('../../scripts/lib/sourceTokens.js');
    const attempted = new Set();
    async function* discoverLoads() {
      // Set iteration also visits the new files observed by imports during
      // this pass, including their static dependencies and later lazy edges.
      for (const source of loaded) {
        if (signal?.aborted) return;
        const path = runtimeModulePath(source);
        if (!path || managed.has(source)) continue;
        let deferred;
        try {
          const text = await readFile(new URL(source), 'utf8');
          if (!/\bimport\s*[(/]/.test(text)) continue;
          ({ deferred } = moduleImports(text, { jsx: false }));
        } catch (error) {
          logWarmupFailure(`Deferred source ${path}`, error);
          continue;
        }
        for (const specifier of deferred) {
          if (!specifier.startsWith('./') && !specifier.startsWith('../')) continue;
          try {
            const candidate = new URL(specifier, source).href;
            if (!runtimeModulePath(candidate) || loaded.has(candidate) || attempted.has(candidate)) continue;
            attempted.add(candidate);
            // Resolve symlinks the same way as the handler's import, then
            // check scope again before evaluating anything at that URL.
            const target = import.meta.resolve(candidate);
            const targetPath = runtimeModulePath(target);
            if (!targetPath || loaded.has(target) || (target !== candidate && attempted.has(target))) continue;
            attempted.add(target);
            yield [`Deferred module ${targetPath}`, () => import(target)];
          } catch (error) {
            logWarmupFailure(`Deferred import ${specifier} in ${path}`, error);
          }
        }
      }
    }
    await warmModuleLoads(discoverLoads(), { signal });
  };
  return { warm, stop };
}

export function trackServerModuleLoads() {
  if (warmupEnabled()) serverModuleTracker = trackDeferredModules(serverRoot, {
    // The entrypoints own gated startup imports. Routers and media hooks
    // enter the observed graph through their existing warmup passes.
    managedImporters: managedServerImporters,
  });
}

export const warmDeferredServerModules = (options) => serverModuleTracker?.warm(options);

export function stopTrackingServerModules() {
  serverModuleTracker?.stop();
  serverModuleTracker = undefined;
}

export function scheduleModuleWarmup(server, warm, { settleMs = DEFAULT_WARMUP_SETTLE_MS, onDone } = {}) {
  if (!warmupEnabled()) return () => {};
  const delayMs = Number.isFinite(settleMs) && settleMs >= 0 ? settleMs : DEFAULT_WARMUP_SETTLE_MS;
  const controller = new AbortController();
  let timer = null;
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    server.off?.('close', cancel);
    onDone?.();
  };
  const cancel = () => {
    server.off?.('listening', onListening);
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    controller.abort();
    finish();
  };
  const onListening = () => {
    timer = scheduleUnrefTimer(() => {
      timer = null;
      Promise.resolve()
        .then(() => warm({ signal: controller.signal }))
        .catch(error => logWarmupFailure('Server module', error))
        .finally(finish);
    }, delayMs);
  };
  server.once('listening', onListening);
  server.once?.('close', cancel);
  return cancel;
}
