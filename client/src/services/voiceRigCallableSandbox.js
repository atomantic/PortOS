/** Privileged parent only fetches and verifies a pinned, data-only bundle. Execution is opaque and network-denied. */
import { CALLABLE_ASSETS, CALLABLE_BROWSER_VERIFIED } from '../../../server/lib/voice/callableAssets.js';
import frameSource from './voiceRigCallableFrame.js?raw';
import workerSource from './voiceRigCallable.worker.js?raw';
import runtime from './voiceRigCallableRuntime.js?raw';
import processor from '../lib/voiceRigCallableProcessor.js?raw';
import resampler from '../lib/voiceRigResampler.js?raw';
import pose from '../lib/voiceRigCallablePose.js?raw';
import { callableFrameDocument, supportsCallableBrowser } from './voiceRigCallablePolicy.js';

export const fetchVerifiedCallableAsset = async (name, signal) => {
  if (!Object.hasOwn(CALLABLE_ASSETS, name)) throw new Error('Unknown Callable Tiny asset');
  const pin = CALLABLE_ASSETS[name];
  // Runtime files have two or three path segments. License texts stay on
  // the host and are never fetched into the executable inference context.
  const [first, second, third, extra] = name.split('/');
  if (!second || extra) throw new Error('Not a Callable Tiny runtime asset');
  const path = third ? `/api/voice/avatar/callable/assets/${first}/${second}/${third}`
    : `/api/voice/avatar/callable/assets/${first}/${second}`;
  const response = await fetch(path, {
    method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store', signal,
  });
  if (!response.ok || !response.body) throw new Error('Callable Tiny is unavailable');
  const bytes = new Uint8Array(pin.bytes);
  let offset = 0;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (offset + value.byteLength > bytes.byteLength) throw new Error('Callable Tiny asset oversized');
      bytes.set(value, offset);
      offset += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (offset !== pin.bytes) throw new Error('Callable Tiny asset size mismatch');
  const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(n => n.toString(16).padStart(2, '0')).join('');
  if (hash !== pin.sha256) throw new Error('Callable Tiny asset integrity check failed');
  return bytes.buffer;
};

// Mimics only the tiny Worker surface used by the controller. The owned iframe
// holds the private port and validates all traffic before forwarding it.
export function createCallableSandboxWorker() {
  if (!CALLABLE_BROWSER_VERIFIED) throw new Error('Callable Tiny browser isolation verification is pending');
  if (!supportsCallableBrowser()) throw new Error('Callable Tiny requires a compatible secure Chromium browser');
  const controller = new AbortController();
  const nonce = [...crypto.getRandomValues(new Uint8Array(24))].map(n => n.toString(16).padStart(2, '0')).join('');
  const frame = document.createElement('iframe');
  frame.hidden = true;
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.referrerPolicy = 'no-referrer';
  frame.setAttribute('allow', "camera 'none'; microphone 'none'; geolocation 'none'; payment 'none'; usb 'none'; display-capture 'none'");
  frame.title = 'Isolated local lip-sync runtime';
  const { port1, port2 } = new MessageChannel();
  let closed = false;
  const proxy = {
    onmessage: null, onerror: null, onmessageerror: null,
    postMessage(message, transfer) { if (!closed) port1.postMessage(message, transfer); },
    terminate() {
      if (closed) return;
      closed = true;
      controller.abort();
      try { port1.postMessage({ event: 'close' }); } catch { /* already closed */ }
      port1.close();
      port2.close();
      frame.remove();
    },
  };
  port1.onmessage = event => { if (!closed) proxy.onmessage?.(event); };
  port1.onmessageerror = event => { if (!closed) proxy.onmessageerror?.(event); };
  const initialize = async () => {
    // License texts stay installed on the host, not in the execution context.
    const assets = Object.create(null);
    for (const name of Object.keys(CALLABLE_ASSETS)) {
      if (!name.startsWith('js/') && !name.startsWith('models/') && !name.startsWith('dist/')) continue;
      assets[name] = await fetchVerifiedCallableAsset(name, controller.signal);
    }
    if (closed) return;
    frame.addEventListener('load', () => {
      if (closed) return;
      try {
        const target = frame.contentWindow;
        if (!target) throw new Error('Callable Tiny sandbox frame unavailable');
        let opaque = false;
        try { void target.document; } catch (error) { opaque = error?.name === 'SecurityError'; }
        if (!opaque) throw new Error('Callable Tiny frame is not opaque');
        target.postMessage({
          event: 'setup', assets, workerSource, sources: { runtime, processor, resampler, pose },
        }, '*', [port2, ...Object.values(assets)]);
      } catch (error) { proxy.onerror?.(error); }
    }, { once: true });
    frame.srcdoc = callableFrameDocument(nonce, frameSource);
    document.body.append(frame);
  };
  void initialize().catch(error => { if (!closed) proxy.onerror?.(error); });
  return proxy;
}
