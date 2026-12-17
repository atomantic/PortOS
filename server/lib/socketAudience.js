/** Operator audience filter for Socket.IO broadcasts. */

// Room joined by every peer-authenticated socket (paired peer token, legacy
// Basic relay, or a peer-identified socket on a password-free install). Peers
// never join OPERATOR_SOCKET_ROOM.
export const PEER_SOCKET_ROOM = 'peer-sockets';

// Room joined only by sockets with operator authority: a verified session
// (browser or delegated PORTOS_API_TOKEN) when a password is set, or a local
// non-peer connection on a password-free install. A remote LAN/tailnet socket
// on a password-free install never joins, so operator broadcasts fail closed.
export const OPERATOR_SOCKET_ROOM = 'operator-sockets';

/** Emit to operators on the supplied Socket.IO server (or broadcast operator). */
export function emitToOperatorsOn(io, event, ...args) {
  io?.to(OPERATOR_SOCKET_ROOM).emit(event, ...args);
}
