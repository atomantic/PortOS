import { broadcastToSet, createDemandObserver, createJsonSignature } from '../lib/demandObserver.js';
import { runtimeUpdateEvents } from './runtimeUpdateEvents.js';

// CDP, PM2 and completed downloads can change outside PortOS without callbacks.
// Only mounted Browser consumers pay for this shared, read-only observation.
export const BROWSER_OBSERVE_MS = 5000;

// browserService.js (CDP, PM2, downloads) loads on the first probe so sockets that never
// subscribe do not pay for it at boot. Its invalidation listeners attach in the same tick
// the module resolves: a cached sample can only exist after a probe, which loads it first.
let serviceLoad = null;
const loadBrowserService = () => (serviceLoad ??= import('./browserService.js').then((service) => {
  for (const event of ['config:changed', 'status:changed', 'pages:changed', 'downloads:changed']) {
    service.browserEvents.on(event, () => observer.invalidate());
  }
  return service;
}, (error) => {
  serviceLoad = null;
  throw error;
}));

const observer = createDemandObserver({
  intervalMs: BROWSER_OBSERVE_MS,
  probe: async () => (await loadBrowserService()).getFullStatus({ strict: true }),
  signature: createJsonSignature([]),
  errorSignature: (err) => `error:${err.message}`,
  emitInitial: true,
  cache: true,
  cacheWithoutSubscribers: true,
  onChange({ value, error, previousValue, previousSignature }) {
    broadcastToSet(observer.subscribers, 'browser:changed', {});
    const hadError = previousSignature?.startsWith('error:');
    const browserChanged = Boolean(error || hadError || (previousValue && (
      previousValue.connected !== value.connected
      || previousValue.process?.pid !== value.process?.pid
      || previousValue.cdpEndpoint !== value.cdpEndpoint
      || previousValue.version?.Browser !== value.version?.Browser
    )));
    if (browserChanged) runtimeUpdateEvents.emit('changed', { browserChanged: true });
  },
});

export const getBrowserStatusSnapshot = (opts) => observer.read(opts);

export function registerBrowserStatusSocket(socket) {
  const release = () => observer.unsubscribe(socket);
  socket.on('browser:subscribe', () => observer.subscribe(socket, { fresh: true }));
  socket.on('browser:unsubscribe', release);
  socket.on('disconnect', release);
}
