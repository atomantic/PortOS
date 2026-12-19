/**
 * Singleton Socket.IO client over relative path (Tailscale-friendly).
 */

import { io } from '../../../server/lib/realtime/client.js';
import { isPublicGuestRoute } from '../lib/publicGuestRoutes';
import { showStaleBuildToast } from './staleBuildToast';
import { createBuildDriftWatcher, SERVED_BUILD_ID } from '../lib/buildStamp.js';
import { readShellBootstrap } from './shellBootstrap.js';
import { getSystemBuild } from './apiAppShell';
import toast from '../components/ui/Toast';

// Connect to Socket.IO using relative path (works with Tailscale)
// The connection will use the same host the page was loaded from
const isHostedAudienceRoute = typeof window !== 'undefined' &&
  isPublicGuestRoute(window.location.pathname);
// The server is the user's own machine, so there is no "give up" case: a
// capped attempt count (#12027) left every push-driven view silently frozen
// after a laptop sleep outlasted the retries, because nothing re-arms the
// manager once it emits `reconnect_failed`. Retry forever, with the backoff
// capped so recovery after a long outage never waits more than 10 s.
const socket = io({
  path: '/socket.io',
  transports: ['websocket', 'polling'],
  autoConnect: !isHostedAudienceRoute,
  reconnection: true,
  reconnectionAttempts: Infinity,
  reconnectionDelay: 1000,
  reconnectionDelayMax: 10000
});

// Belt and braces for the backoff: the browser knows the moment the network
// is back (`online`) and the moment the user is looking again (tab visible),
// so reconnect right then instead of waiting out the current backoff. A
// hosted-audience route never opens this socket (`autoConnect` above), and
// `connect()` reuses a transport or namespace handshake already in flight.
const reconnectIfDisconnected = () => {
  if (isHostedAudienceRoute || socket.connected) return;
  socket.connect();
};

if (typeof window !== 'undefined') {
  window.addEventListener('online', reconnectIfDisconnected);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') reconnectIfDisconnected();
  });
}

socket.on('connect_error', (err) => {
  // Auth gate rejected the handshake (server: services/authGate.js socketAuthGate).
  // Bounce to /login so the user can sign back in; skip if already there.
  if (err?.data?.code === 'AUTH_REQUIRED' && typeof window !== 'undefined') {
    if (!window.location.pathname.startsWith('/login') && !isHostedAudienceRoute) {
      const next = encodeURIComponent(window.location.pathname + window.location.search);
      window.location.replace(`/login?next=${next}`);
    }
  }
  // Other connection errors: Socket.IO will retry automatically.
});

// Embedded build id from the served index.html — the server injects a
// <meta name="portos-build-id"> tag at boot, and a freshly-rebuilt-and-restarted
// server carries a different one. Defined in lib/buildStamp.js so the drift
// check here and the surfaces that DISPLAY the bundle stamp share one answer to
// "was this page served from a real build?".
const EMBEDDED_BUILD_ID = SERVED_BUILD_ID;

// One frame, two different staleness problems with two different remedies —
// `resolveBuildFrame` owns that decision (it is pure and tested); this just
// dispatches, once per kind per tab.
const TOAST_IDS = { reload: 'portos-stale-build' };

// The bundle hash arrives on the socket; the commit is FETCHED over the
// authenticated API, because the server's `connection` handler also fires for
// peer relays and must not ship this machine's branch name to another install
// (see server/services/socket.js and routes/systemHealth.js). The merge and
// the once-per-kind latching live in a tested factory.
const buildWatcher = createBuildDriftWatcher({
  embeddedBuildId: EMBEDDED_BUILD_ID,
  fetchIdentity: () => readShellBootstrap('build', () => getSystemBuild({ silent: true })),
  onShow: (action) => (action === 'reload' ? showStaleBuildToast() : undefined),
  onClear: (action) => action === 'reload' ? toast.dismiss(TOAST_IDS.reload) : undefined
});

let hasConnected = false;
const reconnectHandlers = new Set();

socket.on('build:id', ({ buildId } = {}) => buildWatcher.onBuildId(buildId));

socket.on('connect', () => {
  const isReconnect = hasConnected;
  hasConnected = true;
  buildWatcher.refreshIdentity();
  if (isReconnect) {
    for (const handler of [...reconnectHandlers]) handler();
  }
});

/** Run the handler on every connect after the first one this page has seen. Returns an unsubscribe. */
export function onSocketReconnect(handler) {
  const listener = () => handler();
  reconnectHandlers.add(listener);
  return () => { reconnectHandlers.delete(listener); };
}

// Attach via a well-known Symbol so shared hooks (`useSocketEvent`,
// `useSocketSubscription`) can use reconnect-only reconciliation without
// requiring every test stub of `services/socket` to declare named exports.
socket[Symbol.for('portos.socket.onReconnect')] = onSocketReconnect;

export default socket;
