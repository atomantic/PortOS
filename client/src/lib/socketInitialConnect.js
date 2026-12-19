/**
 * True while `connect` listeners run for the page's first socket connect.
 *
 * Mount-time HTTP fetches race that handshake, so reconcile refetches skip it (#24339). services/socket.js stamps the flag from its own earlier listener; sockets without it (test doubles) are never initial.
 */
export const isInitialSocketConnect = (socket) => socket.isInitialConnect === true;
