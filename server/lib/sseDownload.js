// Shared helpers for writing server-sent events and detecting client disconnects.

import { SSE_HEADERS } from './sseHeaders.js';

/**
 * Open an SSE response. `send` JSON-encodes a data frame, and `writeFrame` sends
 * preformatted frames such as heartbeat comments. Writes and end are safe
 * from callbacks outside the request lifecycle.
 *
 * @param {import('http').ServerResponse} res - Express/HTTP response
 * @returns {{ send: (event: object, name?: string) => void, writeFrame: (frame: string) => void, safeEnd: () => void }}
 */
export function openSseStream(res) {
  res.writeHead(200, SSE_HEADERS);
  const writeFrame = (frame) => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.write(frame);
    } catch {
      res.destroy();
    }
  };
  const send = (event, name) => {
    if (res.writableEnded || res.destroyed) return;
    writeFrame(`${name ? `event: ${name}\n` : ''}data: ${JSON.stringify(event)}\n\n`);
  };
  const safeEnd = () => {
    if (res.writableEnded || res.destroyed) return;
    try {
      res.end();
    } catch {
      res.destroy();
    }
  };
  return { send, writeFrame, safeEnd };
}

/**
 * Run `onDisconnect` when the CLIENT goes away mid-stream. Use this instead of `req.on('close', …)`: on a POST whose JSON body `express.json()` already consumed, the request is complete before the handler runs (`req.complete === true`), so Node emits `'close'` on the next tick, and a listener attached before the first `await` reads that as an instant disconnect and cancels work that never started
 * (`POST /api/music/models` aborted before its first frame, closed empty, and the UI reported success; GET routes are unaffected). The response is the right thing to watch: `res` `'close'` fires only when it actually closes, and `writableEnded` separates our own `safeEnd()` from a real disconnect.
 *
 * @param {import('http').IncomingMessage} _req - unused; kept so call sites read as (req, res)
 * @param {import('http').ServerResponse} res
 * @param {() => void} onDisconnect
 */
export function onClientDisconnect(_req, res, onDisconnect) {
  res.on('close', () => {
    if (res.writableEnded) return; // we ended it — normal completion
    onDisconnect();
  });
}
