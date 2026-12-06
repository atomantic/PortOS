/** Watch the raw HTTP request stream and report an upload once its body stops arriving. */

import { REQUEST_BODY_IDLE_MS } from '../uploadLimits.js';

// Watch the original request, including for compressed bodies whose decoder
// may buffer input without producing a chunk. Stop at end, before any final
// decompression or file flush, and on every parser exit.
export function watchBodyIdle(req, onTimeout) {
  let received = 0;
  const timer = setTimeout(() => {
    stop();
    const error = new Error('Upload stalled: no data received for 2 minutes');
    error.status = 408;
    error.code = 'REQUEST_BODY_IDLE';
    error.received = received;
    onTimeout(error);
  }, REQUEST_BODY_IDLE_MS);
  timer.unref();

  function onData(chunk) {
    received += chunk.length;
    timer.refresh();
  }

  function stop() {
    clearTimeout(timer);
    req.off('data', onData);
    req.off('end', stop);
    req.off('close', stop);
  }

  req.on('data', onData);
  req.once('end', stop);
  req.once('close', stop);
  return stop;
}
