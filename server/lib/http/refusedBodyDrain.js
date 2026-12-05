/**
 * Lets a client still uploading read a refusal sent before its body finished, closing the connection after a bounded drain.
 *
 * Node's server ends a connection that will not be reused by calling
 * `socket.destroySoon()` once the last response is written, which closes the
 * socket while the client's unread upload is still arriving. The kernel then
 * answers with a reset, and on macOS that reset reaches the client while it is
 * still writing and discards the refusal it had not read yet
 * (`write ECONNRESET`, #21680). For a refused request the close instead
 * half-closes the socket (the response and FIN still go out at once), reads and
 * discards the remainder without buffering it, and destroys the socket when the
 * body ends or after `REFUSED_BODY_DRAIN_MS`, whichever comes first, so a sender
 * that keeps uploading or never finishes is still cut off.
 */

export const REFUSED_BODY_DRAIN_MS = 5_000;

function destroyAfterFlush(socket) {
  if (socket.writableFinished) socket.destroy();
  else socket.once('finish', () => socket.destroy());
}

/** Call when refusing `req` before its body was read to the end: marks the response `Connection: close` and drains the rest of the body for a bounded time before closing. */
export function drainRefusedBody(req, res) {
  const { socket } = req;
  if (req.complete !== false || req.destroyed || !socket) return;
  res.setHeader('Connection', 'close');
  // An own property shadows net.Socket.prototype.destroySoon for this connection only.
  socket.destroySoon = () => {
    delete socket.destroySoon;
    socket.end();
    if (req.complete) {
      destroyAfterFlush(socket);
      return;
    }
    const timer = setTimeout(() => socket.destroy(), REFUSED_BODY_DRAIN_MS);
    timer.unref();
    socket.once('close', () => clearTimeout(timer));
    req.once('end', () => destroyAfterFlush(socket));
    req.resume();
  };
}
