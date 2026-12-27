import { afterEach, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { createCallableSandboxWorker, fetchVerifiedCallableAsset } from './voiceRigCallableSandbox.js';
import { callableFrameDocument, CALLABLE_SANDBOX_POLICY } from './voiceRigCallablePolicy.js';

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
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining('/api/voice/avatar/callable/assets/'), expect.objectContaining({
    method: 'GET', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
  }));
  expect(() => createCallableSandboxWorker()).toThrow('verification is pending');
});
