// Suspense-cached Three.js loader results keyed by loader class and URL, with preload and per-URL eviction for retries.
//
// One loader instance serves each class, and `configure(loader)` runs before
// every new load, so preloads and mounts share decoders and settings. A failed
// load stays cached as a rejection, re-thrown on every render with the message
// `Could not load <url>: <reason>` (callers tell load failures from later ones
// by that prefix), until `clearAsset` evicts it for a retry.
import { use } from 'react';

const loaders = new Map();
const cache = new Map();

function loaderFor(LoaderClass) {
  let loader = loaders.get(LoaderClass);
  if (!loader) {
    loader = new LoaderClass();
    loaders.set(LoaderClass, loader);
  }
  return loader;
}

// The promise carries its own settled state, so `use()` returns a cached
// result synchronously instead of suspending for one more tick.
function track(promise) {
  promise.status = 'pending';
  promise.then(
    (value) => { Object.assign(promise, { status: 'fulfilled', value }); },
    (reason) => { Object.assign(promise, { status: 'rejected', reason }); },
  );
  return promise;
}

function load(LoaderClass, url, configure) {
  let byUrl = cache.get(LoaderClass);
  if (!byUrl) {
    byUrl = new Map();
    cache.set(LoaderClass, byUrl);
  }
  let promise = byUrl.get(url);
  if (!promise) {
    const loader = loaderFor(LoaderClass);
    configure?.(loader);
    promise = track(new Promise((resolve, reject) => {
      loader.load(url, resolve, undefined, (error) => reject(new Error(`Could not load ${url}: ${error?.message}`, { cause: error })));
    }));
    byUrl.set(url, promise);
  }
  return promise;
}

/** The loaded asset for `url`, suspending until it arrives; a failed load throws its error. */
export function useLoadedAsset(LoaderClass, url, configure) {
  return use(load(LoaderClass, url, configure));
}

/** Starts loading `url` into the cache without a component waiting on it. */
export function preloadAsset(LoaderClass, url, configure) {
  load(LoaderClass, url, configure).catch(() => {});
}

/** Drops the cached result for `url`, so the next use loads it again. */
export function clearAsset(LoaderClass, url) {
  cache.get(LoaderClass)?.delete(url);
}
