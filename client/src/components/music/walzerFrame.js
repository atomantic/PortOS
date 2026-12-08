/**
 * Sandboxed compile-only iframe for the Music Designer's Walzer language (#22108).
 *
 * Walzer songs are arbitrary JavaScript modules. They never run in the PortOS
 * origin. `buildWalzerFrameDoc()` renders an `<iframe sandbox="allow-scripts">`
 * (no `allow-same-origin`) with a zero-network CSP (`default-src 'none'`,
 * `connect-src 'none'`, no remote `script-src`). The frame compiles the source
 * with the pinned `walzerjs` compiler and posts back the plain JSON compile
 * result; it never creates an AudioContext or plays audio. The parent validates
 * the score allowlist (`walzerScore.js`) and owns playback (`walzerPlayer.js`).
 *
 * Protocol (postMessage; every message carries `source: WALZER_FRAME_SOURCE`):
 *   panel → frame  { type: 'compile', code, requestId }
 *   frame → panel  { type: 'ready' }
 *                  { type: 'compiled', requestId, result }
 *                  { type: 'error', requestId, message, line }
 */

import { WALZER_VERSION } from '../../../../server/lib/walzerSampleCatalog.js';

export { WALZER_VERSION };

export const WALZER_FRAME_SOURCE = 'portos-walzer-frame';
export const WALZER_COMPILER_URL = '/walzer/compiler.js';

// Zero-network CSP: scripts run inline (for the pinned compiler + controller)
// and via Function/eval (which `walzerjs`'s `evaluate()` uses for song modules),
// with no network access of any kind.
export const WALZER_FRAME_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

const WALZER_FRAME_CONTROLLER = `
(() => {
  'use strict';
  const SOURCE = ${JSON.stringify(WALZER_FRAME_SOURCE)};
  const post = (msg) => parent.postMessage({ source: SOURCE, ...msg }, '*');
  const statusEl = document.getElementById('status');
  const show = (text) => { if (statusEl) statusEl.textContent = text; };

  const extractLine = (err, text) => {
    const direct = err && typeof err === 'object' ? (err.line ?? err.loc?.line ?? err.lineNumber) : null;
    if (Number.isInteger(direct) && direct > 0) return direct;
    const match = String(text || '').match(/\\bline\\s*:?\\s*(\\d+)\\b/i);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isInteger(parsed) && parsed > 0) return parsed;
    }
    return null;
  };

  const formatError = (err) => {
    const raw = String((err && err.message) || err || 'Unknown compile error');
    const line = extractLine(err, raw);
    const message = (line && !/\\bline\\s*:?\\s*\\d+\\b/i.test(raw) ? 'Line ' + line + ': ' + raw : raw).slice(0, 600);
    return { message, line };
  };

  const walzer = window.__walzer;
  if (!walzer || typeof walzer.evaluate !== 'function' || typeof walzer.compileProgram !== 'function') {
    show('Error: Walzer compiler unavailable');
    post({ type: 'error', requestId: null, message: 'Walzer compiler failed to initialize.', line: null });
    return;
  }

  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const msg = event.data || {};
    if (msg.type !== 'compile') return;
    const requestId = msg.requestId ?? null;
    const code = typeof msg.code === 'string' ? msg.code : '';
    if (!code.trim()) {
      show('Error: empty song');
      post({ type: 'error', requestId, message: 'There is no Walzer code to compile.', line: null });
      return;
    }
    try {
      const program = walzer.evaluate(code);
      const compiled = walzer.compileProgram(program);
      show('Compiled');
      post({
        type: 'compiled',
        requestId,
        result: {
          score: compiled.score,
          sources: compiled.sources || {},
          deferred: compiled.deferred || [],
          warnings: compiled.warnings || [],
          locations: compiled.locations || [],
          needs: compiled.needs || [],
          needsMaps: compiled.needsMaps || [],
          needsOptIn: compiled.needsOptIn || [],
          programSamples: Array.isArray(program?.samples) ? program.samples : [],
        },
      });
    } catch (err) {
      const { message, line } = formatError(err);
      show('Compile error');
      post({ type: 'error', requestId, message, line });
    }
  });

  show('Ready');
  post({ type: 'ready' });
})();
`;

const escapeInlineScript = (source) => String(source || '').replace(/<\/(script)/gi, '<\\/$1');

/** Complete `srcdoc` for the zero-network Walzer compile iframe. */
export function buildWalzerFrameDoc(compilerSource = '') {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${WALZER_FRAME_CSP}">
<style>
  html, body { margin: 0; height: 100%; background: transparent; color: #9ca3af; font: 12px/1.4 ui-sans-serif, system-ui, sans-serif; }
  body { display: flex; align-items: center; padding: 0 8px; overflow: hidden; }
  #status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style></head>
<body>
<span id="status">Loading Walzer ${WALZER_VERSION}…</span>
<script>${escapeInlineScript(compilerSource)}</script>
<script>${WALZER_FRAME_CONTROLLER}</script>
</body></html>`;
}

let cachedCompilerPromise = null;

/** Fetch the pinned Walzer compiler script once from the local client build. */
export function loadWalzerCompilerScript() {
  if (!cachedCompilerPromise) {
    cachedCompilerPromise = fetch(WALZER_COMPILER_URL, { credentials: 'same-origin' })
      .then((res) => {
        if (!res.ok) throw new Error(`Could not load Walzer compiler (HTTP ${res.status})`);
        return res.text();
      })
      .catch((err) => {
        cachedCompilerPromise = null;
        throw err;
      });
  }
  return cachedCompilerPromise;
}
