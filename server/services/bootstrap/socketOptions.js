/** Socket.IO transport limits and handshake options shared by boot and transport tests. */

import { SOCKET_MAX_PAYLOAD_BYTES } from '../../lib/socketPayloadLimits.js';

export const createSocketServerOptions = (allowRequest) => ({
  destroyUpgrade: false,
  maxHttpBufferSize: SOCKET_MAX_PAYLOAD_BYTES,
  maxWriteBufferBytes: Math.max(64 * 1024 * 1024, 4 * SOCKET_MAX_PAYLOAD_BYTES),
  // CORS headers are reflected only for handshakes allowRequest admits: the
  // same browser-relay guard as the HTTP gate refuses a foreign Origin or a
  // rebindable Host on both the polling and websocket transports, in both
  // auth modes (a password-free install would otherwise take shell:start from
  // any web page). Origin-less native/peer clients pass through.
  cors: {
    origin: true,
    credentials: true
  },
  allowRequest,
  path: '/socket.io'
});
