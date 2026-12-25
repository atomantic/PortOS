/**
 * The sandboxed page a designed title is drawn in while editing: `titleFrameDoc(code)` for an `<iframe sandbox="allow-scripts">`,
 * and `loadTitleFaces()` for the typefaces it is sent. The page only holds a canvas and hands it to the worker the
 * design's code runs in (titleWorker.js); the code never touches this page or the frame. The editor sends the words,
 * the time and the font files, and the page answers `ready` or `error`.
 */
import { TITLE_DESIGN_FONTS } from '../../../../../server/lib/film/title/titleDesign.js';
import { TITLE_WORKER_POLICY, titleWorkerSource } from '../../../../../server/lib/film/title/titleWorker.js';

const CSP = `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; ${TITLE_WORKER_POLICY}; form-action 'none'; base-uri 'none'`;
export const TITLE_FRAME_SOURCE = 'portos-title';

const host = (code) => `
const send = (type, message) => parent.postMessage({ source: '${TITLE_FRAME_SOURCE}', type, message }, '*');
const fail = (message) => send('error', String(message || 'The title could not be drawn.').slice(0, 300));
let worker = null, drawing = false, next = null;
// One frame at a time, always the latest: a slow design skips frames instead of falling behind.
const draw = () => {
  if (drawing || !next) return;
  drawing = true;
  worker.postMessage({ id: 1, design: 0, frame: next.frame });
  next = null;
};
function start(faces) {
  worker = new Worker(URL.createObjectURL(new Blob([${JSON.stringify(titleWorkerSource([code])).replace(/</g, '\\u003c')}], { type: 'text/javascript' })));
  drawing = true;
  worker.onerror = (event) => fail(event.message);
  worker.onmessage = ({ data }) => { drawing = false; if (data.error) fail(data.error); draw(); };
  const canvas = document.getElementById('title').transferControlToOffscreen();
  worker.postMessage({ faces, canvas }, [canvas]);
}
addEventListener('message', ({ source, data }) => {
  if (source !== parent || !data || data.source !== '${TITLE_FRAME_SOURCE}') return;
  try {
    if (data.type === 'fonts' && !worker) start(data.faces);
    if (data.type === 'draw') { next = { frame: data.frame }; if (worker) draw(); }
  } catch (error) { fail(error && error.message); }
});
send('ready');`;

export const titleFrameDoc = (code) => `<!doctype html><html style="color-scheme:light"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<style>html,body{margin:0;background:transparent;overflow:hidden}canvas{display:block;width:100vw;height:100vh}</style></head><body><canvas id="title"></canvas>
<script>${host(code)}</script></body></html>`;

let faces = null;

/** `[{ family, bytes }]` for every typeface a design can use, read once per page; one that fails to load is left out. */
export function loadTitleFaces() {
  faces ??= Promise.all(TITLE_DESIGN_FONTS.map(async ({ family, file }) => {
    const response = await globalThis.fetch(`/fonts/title-card/${file}`).catch(() => null);
    return response?.ok ? { family, bytes: await response.arrayBuffer() } : null;
  })).then((loaded) => loaded.filter(Boolean));
  return faces;
}
