/**
 * Per-event Socket.IO authentication, peer-relay allowlist, host-control
 * gating, and live session revocation.
 */
import { PEER_INSTANCE_HEADER } from '../../lib/peer/peerHttpClient.js';
import { OPERATOR_SOCKET_ROOM, PEER_SOCKET_ROOM } from '../../lib/socketAudience.js';
import {
  isHostControlSocketEvent,
  resolveSocketErrorChannel,
} from '../../lib/socketAccessPolicy.js';
import { authEvents, isAuthEnabled, verifyRequestSession } from '../auth.js';
import {
  HOST_CONTROL_FORBIDDEN_MESSAGE,
  socketHasHostControl,
  verifyPeerToken,
} from '../authGate.js';
import { closeLiveViewForSocket } from '../browser/liveView.js';
import { closeGeneratedPreviewsForSocket } from '../generatedPreview/sessions.js';

// A verified peer or a socket that identifies itself as a relay belongs to
// the peer namespace. A relay identity alone carries no CoS subscription grant.
export const isPeerSocket = (socket) => {
  const method = socket.data?.portosAuthMethod;
  if (method === 'peer' || method === 'basic') return true;
  return method !== 'session' && Boolean(socket.handshake?.headers?.[PEER_INSTANCE_HEADER.toLowerCase()]);
};

// A peer relay (server/services/peer/peerSocketRelay.js) authenticates the socket
// handshake with the paired peer token or the legacy Basic password (#8386) —
// never a session — so it can never satisfy the per-event re-check below on
// its own. This is the ONLY carve-out: a minimal, read-only allowlist of the
// subscribe/unsubscribe events the relay needs to receive `cos:agent:*`
// broadcasts and realtime `peer:sync:event` frames (room membership only; the
// frames themselves are filtered per peer and category on the way out). Every
// other event disconnects the peer relay, even on a password-free install.
export const PEER_RELAY_ALLOWED_EVENTS = new Set([
  'cos:subscribe',
  'cos:unsubscribe',
  'peer:sync:subscribe',
  'peer:sync:unsubscribe',
]);

// A refusal goes out on the error event the event's own client already
// listens on (resolved by lib/socketAccessPolicy.js), so the waiting UI settles
// instead of hanging.
const hostControlRefusal = (event, payload) => {
  const [channel, extras] = resolveSocketErrorChannel(event, payload);
  return [channel, {
    ...extras,
    code: 'HOST_CONTROL_FORBIDDEN',
    error: HOST_CONTROL_FORBIDDEN_MESSAGE,
    message: HOST_CONTROL_FORBIDDEN_MESSAGE,
  }];
};

export function registerAuthHandlers(socket, _io) {
  // Broadcast audience, fixed at the handshake: socketAuthGate marks operator
  // authority, and an auth-state change disconnects every socket (below), so
  // membership never outlives the grant it was derived from.
  if (isPeerSocket(socket)) socket.join?.(PEER_SOCKET_ROOM);
  else if (socket.data?.portosOperator === true) socket.join?.(OPERATOR_SOCKET_ROOM);
  // Per-event auth re-check: the handshake gate only runs once at connection
  // time, so every inbound event re-verifies an enabled session. With auth
  // off, host-control events still need a local connection.
  if (typeof socket.use === 'function') {
    socket.use(async (packet, next) => {
      const [event, payload] = packet;
      try {
        const isPeer = isPeerSocket(socket);
        if (isPeer && !PEER_RELAY_ALLOWED_EVENTS.has(event)) {
          socket.disconnect(true);
          return;
        }
        const peerAuthMethod = socket.data?.portosAuthMethod;
        if (!(await isAuthEnabled())) {
          if (!isHostControlSocketEvent(event)) return next();
          // A scoped relay needs a live pair credential even on a password-free install.
          if (isPeer ? peerAuthMethod === 'peer' && await verifyPeerToken(socket.handshake?.headers) : socketHasHostControl(socket)) {
            return next();
          }
          console.log(`🚫 Refused host-control socket event ${event} without operator or relay authority`);
          const [channel, refusal] = hostControlRefusal(event, payload);
          if (event === 'app:deploy:cancel') {
            const acknowledge = packet.at(-1);
            if (typeof acknowledge === 'function') acknowledge({ ok: false, ...refusal });
          } else {
            socket.emit(channel, refusal);
          }
          // After the refusal so the client settles on the error before the close.
          if (event.startsWith('generated-preview:')) await closeGeneratedPreviewsForSocket(socket.id);
          if (event.startsWith('browser-live:')) closeLiveViewForSocket(socket.id, 'forbidden');
          return;
        }
        if (await verifyRequestSession({ headers: socket.handshake?.headers || {} })) return next();
        if (PEER_RELAY_ALLOWED_EVENTS.has(event)) {
          if (peerAuthMethod === 'basic') return next();
          // A peer socket is only as good as its token now: a disabled,
          // removed or re-keyed peer is dropped on its next event (#17905).
          if (peerAuthMethod === 'peer' && await verifyPeerToken(socket.handshake?.headers)) return next();
        }
        socket.disconnect(true);
      } catch (err) {
        console.error(`❌ Socket auth middleware error: ${err?.message ?? err}`);
        socket.disconnect(true);
      }
    });
  }
}

export function registerAuthRevocationHandler(io) {
  // Auth-state changes (first-time enable, rotation, disable) all funnel
  // through revokeAllSessions in services/auth.js. Disconnect every current
  // socket so its next event cannot use a stale handshake-time grant.
  authEvents.on('sessions:revoked-all', () => {
    console.log('🔐 Auth state changed — disconnecting all sockets');
    if (typeof io.disconnectSockets === 'function') io.disconnectSockets(true);
  });
  authEvents.on('sessions:revoked', (sessionIds) => {
    // The operator namespace is local to this server. Disconnect synchronously
    // so passive subscribers stop receiving events as soon as revocation persists.
    const revoked = new Set(sessionIds);
    for (const socket of io.sockets.sockets.values()) {
      if (!revoked.has(socket.data.portosSessionId)) continue;
      try {
        socket.disconnect(true);
      } catch (err) {
        console.error(`❌ Session socket revocation failed: ${err?.message ?? err}`);
      }
    }
  });
}
