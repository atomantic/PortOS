/**
 * Lightweight, import-free registry of graceful-shutdown hooks.
 *
 * Services that own timers, sockets, sidecar processes, or debounced flushes
 * register their teardown callbacks here when loaded or started. `shutdown.js`
 * invokes only the hooks registered in this process, keeping shutdown-only
 * service trees out of the static boot closure and out of `smoke-boot`.
 */

const hooks = new Map();

/** Register a named shutdown hook. Last registration for a name wins. */
export function registerShutdownHook(name, fn) {
  if (typeof fn !== 'function') throw new TypeError(`Shutdown hook "${name}" must be a function`);
  hooks.set(name, fn);
}

/** Return the registered hook for `name`, or undefined if never registered. */
export function getShutdownHook(name) {
  return hooks.get(name);
}

/** Invoke the named hook if registered; otherwise return `fallback`. */
export function runShutdownHook(name, fallback = undefined) {
  const fn = hooks.get(name);
  return fn ? fn() : fallback;
}

/** Whether `name` has a registered hook in this process. */
export function hasShutdownHook(name) {
  return hooks.has(name);
}

/** Clear all registered hooks — test seam only. */
export function resetShutdownHooksForTests() {
  hooks.clear();
}
