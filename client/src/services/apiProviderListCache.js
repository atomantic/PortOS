// Shares provider list reads and invalidates the snapshot after provider changes.

import { request } from './apiCore.js';
import socket from './socket.js';
import toast from '../components/ui/Toast';

let generation = 0;
let snapshot = null;
let expiresAt = 0;
let pending = null;

export const invalidateProviders = () => {
  generation += 1;
  snapshot = null;
  pending = null;
  expiresAt = 0;
};
let listenersInstalled = false;
const listenForProviderChanges = () => {
  if (listenersInstalled) return;
  socket.on('providers:changed', invalidateProviders);
  socket.on('connect', invalidateProviders);
  listenersInstalled = true;
};

// Chained onto each mutation's own `request('/providers…')` call (rather than
// wrapping `request` in a path-taking helper) so every mutation path stays a
// literal the client↔server route-parity scan can check.
export const invalidateAfter = (result) => {
  invalidateProviders();
  return result;
};

// The shared request has no caller's signal: aborting one picker must not
// cancel another. Toasting remains per caller, including mixed silent callers.
export const getProviders = (options = {}) => {
  listenForProviderChanges();
  const { fresh = false, signal, silent = false, ...rest } = options;
  if (fresh) invalidateProviders();
  if (signal?.aborted) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
  if (!snapshot || Date.now() >= expiresAt) {
    if (!pending) {
      const readGeneration = generation;
      const read = request('/providers', { ...rest, silent: true }).then(data => {
        if (readGeneration === generation) {
          snapshot = data;
          expiresAt = Date.now() + 60_000;
        }
        return data;
      }).finally(() => { if (pending === read) pending = null; });
      pending = read;
    }
  }
  const read = snapshot && Date.now() < expiresAt ? Promise.resolve(snapshot) : pending;
  const detached = signal ? Promise.race([
    read,
    new Promise((_, reject) => {
      const abort = () => reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
      signal.addEventListener('abort', abort, { once: true });
      read.finally(() => signal.removeEventListener('abort', abort)).catch(() => {});
    }),
  ]) : read;
  return detached.then(data => structuredClone(data), error => {
    if (!silent && error?.name !== 'AbortError' && error?.code !== 'AUTH_REQUIRED') toast.error(error.message);
    throw error;
  });
};
