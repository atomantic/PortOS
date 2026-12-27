/** Owned bootstrap executed in an opaque-origin iframe. Never loads network resources. */
(() => {
  const exactKeys = (value, expected) => value && typeof value === 'object'
    && Object.keys(value).length === expected.length && expected.every(key => Object.hasOwn(value, key));
  const validPacket = value => exactKeys(value, ['event', 'epoch', 'at', 'rate', 'samples'])
    && value.event === 'pcm' && Number.isSafeInteger(value.epoch) && Number.isFinite(value.at)
    && Number.isInteger(value.rate) && value.rate >= 8000 && value.rate <= 192000
    && value.samples instanceof Float32Array && value.samples.length > 0
    && value.samples.length <= Math.floor(value.rate * .081) && value.samples.every(Number.isFinite);
  const validFrames = value => Array.isArray(value) && value.length <= 8
    && value.every(frame => exactKeys(frame, ['at', 'weights']) && Number.isFinite(frame.at)
      && frame.weights instanceof Float32Array && frame.weights.length === 51 && frame.weights.every(Number.isFinite));

  function setup(event) {
    if (event.source !== parent || event.data?.event !== 'setup' || event.ports.length !== 1) return;
    removeEventListener('message', setup);
    const port = event.ports[0];
    const { workerSource, sources, assets } = event.data;
    let worker;
    let workerUrl;
    let pending = null;
    let ready = false;
    let closed = false;
    function close(notify = true) {
      if (closed) return;
      closed = true;
      if (notify) port.postMessage({ event: 'failed' });
      worker?.terminate();
      if (workerUrl) URL.revokeObjectURL(workerUrl);
      port.close();
    }
    try {
      if (self.origin !== 'null') throw new Error('Callable Tiny frame is not opaque');
      workerUrl = URL.createObjectURL(new Blob([workerSource], { type: 'text/javascript' }));
      // A classic blob worker can start under an opaque origin. Chromium rejects
      // a module worker's initial blob fetch in this context. Its own dynamic
      // imports still obey this document's inherited CSP.
      worker = new Worker(workerUrl, { type: 'classic' });
      worker.onerror = worker.onmessageerror = () => close();
      worker.onmessage = ({ data }) => {
        if (closed) return;
        if (!ready && exactKeys(data, ['event']) && data.event === 'ready') {
          ready = true;
          port.postMessage({ event: 'ready' });
          return;
        }
        if (data?.event === 'failed') { close(); return; }
        if (!ready || pending === null || !exactKeys(data, ['event', 'epoch', 'frames'])
          || data.event !== 'result' || data.epoch !== pending || !validFrames(data.frames)) { close(); return; }
        pending = null;
        // Reconstruct the entire allowed reply. No untrusted values become
        // URLs, commands, DOM, tool calls or parent application events.
        const frames = data.frames.map(frame => ({ at: frame.at, weights: Float32Array.from(frame.weights) }));
        port.postMessage({ event: 'result', epoch: data.epoch, frames }, frames.map(frame => frame.weights.buffer));
      };
      port.onmessageerror = () => close();
      port.onmessage = ({ data }) => {
        if (data?.event === 'close') { close(false); return; }
        if (!ready || pending !== null || !validPacket(data)) { close(); return; }
        pending = data.epoch;
        // Forward only the specific scheduled assistant PCM packet.
        const packet = { event: 'pcm', epoch: data.epoch, at: data.at, rate: data.rate, samples: data.samples };
        worker.postMessage(packet, [packet.samples.buffer]);
      };
      // All executable and model bytes have already been verified by the
      // parent. The worker is opaque, and this CSP also applies to blob workers.
      worker.postMessage({ event: 'init', sources, assets }, Object.values(assets));
    } catch { close(); }
  }
  addEventListener('message', setup);
})();
