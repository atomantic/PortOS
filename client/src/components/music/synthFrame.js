/**
 * Sandboxed compile-only iframe for the PortOS Synth music language.
 *
 * Song modules are arbitrary JavaScript, so they never run in the PortOS
 * origin. `buildSynthFrameDoc()` is the `srcdoc` of an
 * `<iframe sandbox="allow-scripts">` (no `allow-same-origin`) with a
 * zero-network CSP. The frame holds only our own compiler
 * (`songSynthLanguage.js`, inlined as text), compiles the source and posts
 * back the plain JSON score; it never makes sound. The page validates that
 * score (`songSynthScore.js`) and owns playback (`synthPlayer.js`).
 *
 * Protocol (postMessage; every message carries `source: SYNTH_FRAME_SOURCE`),
 * the same one the Walzer frame speaks:
 *   panel → frame  { type: 'compile', code, requestId }
 *   frame → panel  { type: 'ready' }
 *                  { type: 'compiled', requestId, result }
 *                  { type: 'error', requestId, message, line }
 */

import languageSource from '../../../../server/lib/songSynth/songSynthLanguage.js?raw';
import { SONG_SYNTH_VERSION } from '../../../../server/lib/songSynth/songSynthLanguage.js';

export const SYNTH_VERSION = SONG_SYNTH_VERSION;
export const SYNTH_FRAME_SOURCE = 'portos-synth-frame';

export const SYNTH_FRAME_CSP = [
  "default-src 'none'",
  // The compiler runs a song module through `new Function`.
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join('; ');

/** An import-free ES module's source as a classic script: `export` keywords removed. */
export const moduleSourceAsScript = (source) => String(source).replace(/^export\s+(?=(?:const|function|let)\b)/gm, '');

const SYNTH_FRAME_CONTROLLER = `
  const SOURCE = ${JSON.stringify(SYNTH_FRAME_SOURCE)};
  const post = (msg) => parent.postMessage({ source: SOURCE, ...msg }, '*');
  const statusEl = document.getElementById('status');
  const show = (text) => { if (statusEl) statusEl.textContent = text; };
  window.addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const msg = event.data || {};
    if (msg.type !== 'compile') return;
    const requestId = msg.requestId ?? null;
    try {
      const score = compileSongSynth(typeof msg.code === 'string' ? msg.code : '');
      show('Compiled');
      post({ type: 'compiled', requestId, result: { score } });
    } catch (err) {
      const message = String((err && err.message) || err || 'Unknown compile error').slice(0, 600);
      const match = /^Line (\\d+):/.exec(message);
      show('Compile error');
      post({ type: 'error', requestId, message, line: match ? Number(match[1]) : null });
    }
  });
  show('Ready');
  post({ type: 'ready' });
`;

const escapeInlineScript = (source) => String(source || '').replace(/<\/(script)/gi, '<\\/$1');

/** Complete `srcdoc` for the zero-network compile iframe. */
export function buildSynthFrameDoc() {
  return `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${SYNTH_FRAME_CSP}">
<style>
  html, body { margin: 0; height: 100%; background: transparent; color: #9ca3af; font: 12px/1.4 ui-sans-serif, system-ui, sans-serif; }
  body { display: flex; align-items: center; padding: 0 8px; overflow: hidden; }
  #status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style></head>
<body>
<span id="status">Loading PortOS Synth ${SYNTH_VERSION}…</span>
<script>(() => {
'use strict';
${escapeInlineScript(moduleSourceAsScript(languageSource))}
${SYNTH_FRAME_CONTROLLER}
})();</script>
</body></html>`;
}
