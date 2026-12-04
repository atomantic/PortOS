/**
 * Demand-driven samples shared by HTTP readers and socket viewers. Readers
 * inspect external state only: subscribing never loads a model or runs AI.
 * No sample payload goes over the socket; existing authenticated routes retain
 * their projections and failure semantics.
 */
import { broadcastToSet, createDemandObserver, createJsonSignature } from '../lib/demandObserver.js';

const resources = new Map();
const groups = new Map();
const modelSignature = createJsonSignature(['timestamp', 'checkedAt', 'responseTime', 'latencyMs']);

export function observeModelResource(namespace, probe, intervalMs = 20_000) {
  const subscribers = groups.get(namespace) ?? new Set();
  groups.set(namespace, subscribers);
  const observer = createDemandObserver({
    intervalMs,
    subscribers,
    probe,
    signature: modelSignature,
    emitInitial: true,
    cache: true,
    onChange: () => broadcastToSet(subscribers, `${namespace}:changed`, {}),
  });
  const resource = {
    read: (opts) => observer.read(opts),
    observe: (opts) => observer.observe(opts),
    invalidate: () => observer.invalidate(),
    stop: () => observer.stop(),
  };
  resources.set(namespace, resource);
  if (subscribers.size) observer.observe({ fresh: false });
  return resource;
}

export function invalidateModelObservation(namespace) {
  resources.get(namespace)?.invalidate();
}

// Register only named resources, never arbitrary client-supplied probe targets.
export function registerModelObservationSocket(socket) {
  const register = namespace => {
    const subscribers = groups.get(namespace) ?? new Set();
    groups.set(namespace, subscribers);
    socket.on(`${namespace}:subscribe`, () => {
      subscribers.add(socket);
      resources.get(namespace)?.observe({ fresh: false });
    });
    const release = () => {
      if (subscribers.delete(socket) && !subscribers.size) resources.get(namespace)?.stop();
    };
    socket.on(`${namespace}:unsubscribe`, release);
    socket.on('disconnect', release);
  };
  register('loaded-models');
  register('voice-readiness');
  register('provider-readiness');
  register('provider-status');
  register('codex-account');
}

/** Mutations invalidate even on failure: an external action may partially apply. */
export function observeModelMutations(...namespaces) {
  return (req, res, next) => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method)) {
      res.once('finish', () => namespaces.forEach(invalidateModelObservation));
    }
    next();
  };
}

export function __resetModelObservationsForTests() {
  for (const resource of resources.values()) resource.stop();
  resources.clear();
  groups.clear();
}
