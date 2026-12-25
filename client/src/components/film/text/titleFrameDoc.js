/**
 * The sandboxed page a designed title is drawn in while editing: `titleFrameDoc(code)` for an `<iframe sandbox="allow-scripts">`,
 * and `loadTitleFaces()` for the typefaces it is sent. The page has an opaque origin and no network; the editor sends it
 * the words, the time and the font files, and it answers `ready` or `error`.
 */
import { TITLE_DESIGN_FONTS, TITLE_DESIGN_PAINTER_SOURCE, titleDesignExpression } from '../../../../../server/lib/film/title/titleDesign.js';

const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'; connect-src 'none'; frame-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'";
export const TITLE_FRAME_SOURCE = 'portos-title';

// WebRTC ignores the page policy, so its constructors go before the design's code runs.
const HOST = `
const send = (type, message) => parent.postMessage({ source: '${TITLE_FRAME_SOURCE}', type, message }, '*');
for (const key of ['RTCPeerConnection', 'webkitRTCPeerConnection', 'WebTransport']) try { Object.defineProperty(window, key, { value: undefined }); } catch {}
addEventListener('error', (event) => send('error', String(event.message || 'The title could not be drawn.').slice(0, 300)));
let design = null, frame = null;
function draw() {
  const canvas = document.getElementById('title');
  const ctx = canvas.getContext('2d');
  if (!frame || !design) { ctx.clearRect(0, 0, canvas.width, canvas.height); return; }
  paintTitleDesign(ctx, design, frame);
}
addEventListener('message', ({ source, data }) => {
  if (source !== parent || !data || data.source !== '${TITLE_FRAME_SOURCE}') return;
  if (data.type === 'draw') { frame = data.frame; draw(); return; }
  if (data.type !== 'fonts') return;
  Promise.all(data.faces.map(({ family, bytes }) => {
    const face = new FontFace(family, bytes, { weight: '100 900' });
    document.fonts.add(face);
    return face.load().catch(() => {});
  })).then(() => { design = titleDesign(); draw(); }).catch((error) => send('error', String(error && error.message || error).slice(0, 300)));
});`;

// The code is a script of its own, so a syntax error in it still leaves the page able to report one.
export const titleFrameDoc = (code) => `<!doctype html><html style="color-scheme:light"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>html,body{margin:0;background:transparent;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head><body><canvas id="title"></canvas>
<script>${HOST}\n${TITLE_DESIGN_PAINTER_SOURCE}</script>
<script>const titleDesign = () => (${titleDesignExpression(code)});</script>
<script>send('ready');</script></body></html>`;

let faces = null;

/** `[{ family, bytes }]` for every typeface a design can use, read once per page; one that fails to load is left out. */
export function loadTitleFaces() {
  faces ??= Promise.all(TITLE_DESIGN_FONTS.map(async ({ family, file }) => {
    const response = await globalThis.fetch(`/fonts/title-card/${file}`).catch(() => null);
    return response?.ok ? { family, bytes: await response.arrayBuffer() } : null;
  })).then((loaded) => loaded.filter(Boolean));
  return faces;
}
