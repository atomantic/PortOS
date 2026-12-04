/**
 * Bounded readiness invalidations. No snapshot, credentials or record content
 * goes onto the socket. One observer serves all open readiness views; it stops
 * with the last subscriber. Snapshot readers only inspect readiness (never
 * generate, warm a model, restart a process, or run CoS's repairing health check).
 *
 * Internal inputs: settings (health/voice/network/reviewer config), app and PM2
 * mutations, CoS lifecycle/config/memory, media queues, providers/status,
 * calendar/message accounts, genome and Telegram lifecycle.
 * External inputs: filesystem and OS telemetry, DB/forge reachability, PM2
 * changes outside PortOS, CUDA, provider binaries/local daemon readiness and
 * Tailscale/cert state. Shared snapshot readers keep observer and HTTP failure
 * semantics identical; timestamps alone never trigger an invalidation.
 */
import { createDemandObserver, createJsonSignature } from '../lib/demandObserver.js';
import { cancelPendingReadiness, noteReadinessChanged, readinessSubscribers as subscribers } from './readinessSignal.js';

// Writers import the leaf directly; these re-exports keep the observer's API whole.

let stopWatchers = null;

const READERS = {
  health: () => import('./systemHealthSnapshot.js').then(m => m.getSystemHealthSnapshot()),
  capabilities: () => import('./capabilitiesSnapshot.js').then(m => m.getCapabilitiesSnapshot()),
};
export const READINESS_OBSERVE_MS = 20_000;

// Clock fields must not turn an unchanged observer sample into an invalidation.
// Resource usage is real telemetry and remains part of health change detection.
const domainSignature = createJsonSignature([
  'timestamp', 'checkedAt', 'responseTime', 'uptime', 'uptimeFormatted',
]);

const observer = createDemandObserver({
  intervalMs: READINESS_OBSERVE_MS,
  subscribers,
  probe: async () => Object.fromEntries(await Promise.all(
    Object.entries(READERS).map(async ([domain, read]) => [
      domain,
      // Failure is a distinct state, never an empty or healthy snapshot.
      await read().then(domainSignature, () => 'probe-unavailable'),
    ]),
  )),
  signature: createJsonSignature([]),
  onChange({ value, previousValue }) {
    for (const domain of Object.keys(READERS)) {
      if (previousValue && previousValue[domain] !== value[domain]) noteReadinessChanged(domain);
    }
  },
  onStop: cancelPendingReadiness,
});

export function registerReadinessSocket(socket) {
  const release = () => observer.unsubscribe(socket);
  socket.on('readiness:subscribe', () => observer.subscribe(socket, { fresh: true }));
  socket.on('readiness:unsubscribe', release);
  socket.on('disconnect', release);
}

/** Forward existing service buses without their private payloads. */
export async function armReadinessWatchers() {
  if (stopWatchers) return;
  const offs = [];
  // Set synchronously to make concurrent initialization idempotent.
  stopWatchers = () => offs.splice(0).forEach(off => off());
  try {
    const [{ cosEvents }, { settingsEvents }, { appsEvents }, { providerStatusEvents }, { mediaJobEvents }] = await Promise.all([
      import('./cos/cosEvents.js'), import('./settings.js'), import('./apps.js'), import('./provider/providerStatus.js'), import('./mediaJobQueue/index.js'),
    ]);
    const listen = (bus, events, domains) => {
      for (const event of events) {
        const handler = () => domains.forEach(noteReadinessChanged);
        bus.on(event, handler);
        offs.push(() => bus.off(event, handler));
      }
    };
    listen(settingsEvents, ['settings:updated', 'settings:invalidated'], ['health', 'capabilities']);
    listen(appsEvents, ['changed'], ['health', 'capabilities']);
    listen(mediaJobEvents, ['enqueued', 'started', 'completed', 'failed', 'canceled'], ['health']);
    listen(providerStatusEvents, ['status:changed'], ['capabilities']);
    listen(cosEvents, ['health:check', 'health:critical', 'agent:spawned', 'agent:completed', 'tasks:changed', 'status', 'status:paused', 'status:resumed'], ['health']);
    listen(cosEvents, ['config:changed', 'memory:created', 'memory:updated', 'memory:deleted', 'memory:approved', 'memory:rejected'], ['capabilities']);
  } catch (err) {
    stopWatchers();
    stopWatchers = null;
    throw err;
  }
}

export function __resetReadinessForTests() {
  observer.reset();
  stopWatchers?.();
  stopWatchers = null;
}
