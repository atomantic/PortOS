/** Local operator subscriptions only; notifications never carry host keys or usage records. */
import { createDemandObserver, createJsonSignature } from '../lib/demandObserver.js';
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

// The observer and concurrent HTTP consumers share the same probe. A mutation
// during a probe invalidates its answer and drains one fresh read before return.
export function readFleetHostStatus({ refresh = false } = {}) {
  if (refresh) setCachedFleetHostStatus(null);
  const snapshot = getCachedFleetHostStatus();
  if (!observer.isPending() && snapshot && subscribers.size) {
    return Promise.resolve({ ...snapshot, queue: getFleetLlmHostQueue() });
  }
  return observer.read({ fresh: refresh });
}

export function releaseFleetHostSocket(socket) {
  observer.unsubscribe(socket);
}

export function subscribeFleetHostSocket(socket) {
  observer.subscribe(socket, { fresh: true });
}
