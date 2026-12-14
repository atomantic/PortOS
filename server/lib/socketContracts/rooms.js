/** Subscriber namespaces for room-only Socket.IO events. */

export const SOCKET_EVENT_ROOMS = Object.freeze({
  'capabilities:changed': 'readiness',
  'fleet-host:changed': 'fleet-host',
  'fleet-host:usage:changed': 'fleet-host',
  'provider-readiness:changed': 'provider-readiness',
  'system:health:changed': 'readiness',
});
