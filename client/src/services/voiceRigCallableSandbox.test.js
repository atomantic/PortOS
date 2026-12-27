import { afterEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { createCallableSandboxWorker, fetchVerifiedCallableAsset } from './voiceRigCallableSandbox.js';
import { callableFrameDocument, CALLABLE_SANDBOX_POLICY, supportsCallableBrowser } from './voiceRigCallablePolicy.js';

afterEach(() => vi.unstubAllGlobals());

it('sets an opaque-frame CSP denying network, navigation helpers and unrelated capabilities', () => {
  const html = callableFrameDocument('testnonce', '/* owned fixture */');
  expect(html).toContain('Content-Security-Policy');
  const csp = CALLABLE_SANDBOX_POLICY('testnonce');
  for (const directive of ['default-src', 'connect-src', 'base-uri', 'form-action', 'frame-src', 'img-src', 'object-src', 'media-src']) {
    expect(csp).toContain(`${directive} 'none'`);
  }
  expect(csp).toContain("worker-src blob:");
  expect(csp).toContain("script-src 'nonce-testnonce' blob: 'wasm-unsafe-eval'");
  expect(csp).not.toContain("'self'");
  expect(csp).not.toContain("'unsafe-eval'");
  expect(csp).not.toMatch(/https?:|\*/);
});

it('refuses an integrity failure before inserting an executable iframe', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const payload = new Uint8Array(4400);
  vi.stubGlobal('fetch', vi.fn(async () => new Response(payload)));
  await expect(fetchVerifiedCallableAsset('js/index.js')).rejects.toThrow('integrity check failed');
  expect(document.querySelector('iframe[title="Isolated local lip-sync runtime"]')).toBeNull();
  expect(fetch).toHaveBeenCalledWith('/api/voice/avatar/callable/assets/js/index.js', expect.objectContaining({
    method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }));
  expect(() => createCallableSandboxWorker()).toThrow('compatible secure Chromium browser');
});


it('limits experimental activation to secure Chromium 156+ without treating the browser brand as authority', () => {
  const capabilities = { isSecureContext: true, crypto: webcrypto, WebAssembly, Worker: function Worker() {}, MessageChannel };
  const chromium = version => ({ ...capabilities, navigator: { userAgentData: { brands: [{ brand: 'Chromium', version }] } } });
  expect(supportsCallableBrowser(chromium('156'))).toBe(true);
  expect(supportsCallableBrowser(chromium('159'))).toBe(true);
  expect(supportsCallableBrowser(chromium('155'))).toBe(false);
  expect(supportsCallableBrowser({ ...chromium('156'), isSecureContext: false })).toBe(false);
  expect(supportsCallableBrowser({ ...chromium('156'), Worker: undefined })).toBe(false);
  expect(supportsCallableBrowser({ ...capabilities, navigator: { userAgent: 'CriOS Safari' } })).toBe(false);
  expect(supportsCallableBrowser({ ...capabilities, navigator: { userAgentData: { brands: [{ brand: 'Safari', version: '156' }] } } })).toBe(false);
});

it('fetches pinned nested runtime assets at their mounted path without fetching notices or unknown assets', async () => {
  const fetchMock = vi.fn(async () => new Response(new Uint8Array(1)));
  vi.stubGlobal('fetch', fetchMock);
  await expect(fetchVerifiedCallableAsset('models/tiny/aud.onnx')).rejects.toThrow('asset size mismatch');
  expect(fetchMock).toHaveBeenCalledExactlyOnceWith('/api/voice/avatar/callable/assets/models/tiny/aud.onnx', expect.objectContaining({
    method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }));
  await expect(fetchVerifiedCallableAsset('LICENSE')).rejects.toThrow('Not a Callable Tiny runtime asset');
  await expect(fetchVerifiedCallableAsset('../private')).rejects.toThrow('Unknown Callable Tiny asset');
  expect(fetchMock).toHaveBeenCalledOnce();
});
