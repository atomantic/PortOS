/** Local operator subscriptions only; notifications never carry host keys or usage records. */
import { createDemandObserver, createJsonSignature } from '../lib/demandObserver.js';
import { createForgeListCache, PROBE_REUSE_MS } from '../lib/github/forgeListCache.js';
import { getFleetLlmHostQueue, getFleetLlmHostStatus } from './fleetLlmHost.js';
import {
  fleetHostSubscribers as subscribers, noteFleetHostChanged, queueFleetHostEvent, resetFleetHostSignal,
  getFleetHostRevision, getCachedFleetHostStatus, setCachedFleetHostStatus,
} from './fleetHostSignal.js';

export { noteFleetHostChanged };
export const FLEET_HOST_OBSERVE_MS = 15_000;

const observer = createDemandObserver({
  intervalMs: FLEET_HOST_OBSERVE_MS,
  subscribers,
  probe: getFleetLlmHostStatus,
  signature: createJsonSignature([]),
  getRevision: getFleetHostRevision,
  onSample({ value }) {
    if (value !== undefined) setCachedFleetHostStatus(value);
  },
  onChange() {
    // The sample is already cached; do not discard it and probe again.
    noteFleetHostChanged({ usageOnly: true });
    queueFleetHostEvent('fleet-host:changed');
  },
  onStop: resetFleetHostSignal,
});

const recentProbes = createForgeListCache({ ttlMs: PROBE_REUSE_MS });
const withLiveQueue = (status) => ({ ...status, queue: getFleetLlmHostQueue() });

// The observer and concurrent HTTP consumers share the same probe. A mutation
// during a probe invalidates its answer and drains one fresh read before return.
// `reuseProbe` also answers from a probe made within the last minute with no subscriber;
// it is keyed by the host revision, so starting, stopping or setting up the host drops it.
export async function readFleetHostStatus({ refresh = false, reuseProbe = false } = {}) {
  if (refresh) setCachedFleetHostStatus(null);
  const snapshot = getCachedFleetHostStatus();
  if (!observer.isPending() && snapshot && subscribers.size) return withLiveQueue(snapshot);
  if (!reuseProbe) return observer.read({ fresh: refresh });
  return withLiveQueue(await recentProbes.get(String(getFleetHostRevision()), () => observer.read()));
}

export function releaseFleetHostSocket(socket) {
  observer.unsubscribe(socket);
}

export function subscribeFleetHostSocket(socket) {
  observer.subscribe(socket, { fresh: true });
}
