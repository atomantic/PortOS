/** A shared, explicit CSP for the opaque, network-denied Callable bootstrap. */
export const CALLABLE_SANDBOX_POLICY = nonce => [
  "default-src 'none'", "connect-src 'none'", "object-src 'none'", "base-uri 'none'",
  "form-action 'none'", "frame-src 'none'", "media-src 'none'", "img-src 'none'",
  "style-src 'none'", "font-src 'none'", "worker-src blob:",
  `script-src 'nonce-${nonce}' blob: 'wasm-unsafe-eval'`,
].join('; ');

export function callableFrameDocument(nonce, source) {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CALLABLE_SANDBOX_POLICY(nonce)}"><script nonce="${nonce}">${source.replace(/<\/script/gi, '<\\/script')}</script>`;
}
