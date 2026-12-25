/**
 * The worker a designed title's code runs in, for the editor, the check and the final cut alike.
 *
 * The code gets an OffscreenCanvas in a dedicated worker, so there is no document, window or link to reach: it cannot
 * navigate, open or read anything. The page that makes the worker carries a policy the worker inherits, with no source
 * allowed for connections or outside scripts, so the browser refuses every request. The code can still start a worker
 * from a blob of its own, which inherits the same policy. `titleCodeProblem` only tells the agent early; this is the boundary. Browser-safe: builds source text, runs nothing.
 */
import { TITLE_DESIGN_PAINTER_SOURCE, titleDesignExpression } from './titleDesign.js';

/** What the page around the worker must allow, and all it may allow, for the worker's code. */
export const TITLE_WORKER_POLICY = "worker-src blob:; connect-src 'none'";

// Drawn letters, for the check that no word is left out.
const PROBE = `const letters = new Set();
for (const name of ['fillText', 'strokeText']) {
  const proto = OffscreenCanvasRenderingContext2D.prototype, paint = proto[name];
  proto[name] = function (text, ...rest) { for (const letter of String(text).toLowerCase()) letters.add(letter); return paint.call(this, text, ...rest); };
}`;

/**
 * Messages in: `{ faces: [{ family, bytes }], canvas? }` once, then `{ id, design, frame }`, `design` an index into `codes`
 * and `frame` null for an empty canvas. With `canvas` (a transferred one) frames show there; without it each reply
 * carries the frame as `bitmap`. Replies: `{ ready }`, `{ id, bitmap?, letters? }` or `{ id?, error }`.
 */
export const titleWorkerSource = (codes, { probe = false } = {}) => `
const post = self.postMessage.bind(self);
const say = (error) => String(error && error.message || error).slice(0, 300);
${probe ? PROBE : ''}
${TITLE_DESIGN_PAINTER_SOURCE}
let stage = null, shows = false;
self.onmessage = async ({ data }) => {
  if (data.faces) {
    shows = Boolean(data.canvas);
    stage = data.canvas || new OffscreenCanvas(1, 1);
    await Promise.all(data.faces.map(({ family, bytes }) => {
      const face = new FontFace(family, bytes, { weight: '100 900' });
      self.fonts.add(face);
      return face.load().catch(() => {});
    }));
    post({ ready: true });
    return;
  }
  const { id, design, frame } = data;
  try {
    const ctx = stage.getContext('2d');
    if (frame) paintTitleDesign(ctx, designs[design], frame);
    else ctx.clearRect(0, 0, stage.width, stage.height);
    const bitmap = shows ? null : stage.transferToImageBitmap();
    post({ id, bitmap, ${probe ? 'letters: [...letters]' : ''} }, bitmap ? [bitmap] : []);
  } catch (error) { post({ id, error: say(error) }); }
};
const designs = [${codes.map(titleDesignExpression).join(',\n')}];`;

/**
 * Page source defining `titleDesigns.paint(design, frame)`, which resolves to the frame as an ImageBitmap, for a page
 * whose policy has TITLE_WORKER_POLICY. `faces` maps a font family to its data URL.
 */
export const titleDesignsSource = (codes, { faces, probe = false }) => `
  const titleDesigns = (() => {
    const bytesOf = (url) => Uint8Array.from(atob(url.slice(url.indexOf(',') + 1)), (c) => c.charCodeAt(0)).buffer;
    const waiting = new Map();
    let worker = null, ready = null, count = 0, broken = null;
    const start = () => ready ??= new Promise((resolve, reject) => {
      const url = URL.createObjectURL(new Blob([${JSON.stringify(titleWorkerSource(codes, { probe })).replace(/</g, '\\u003c')}], { type: 'text/javascript' }));
      worker = new Worker(url);
      worker.onerror = (event) => {
        broken = new Error('Title design failed: ' + (event.message || 'its worker did not start'));
        reject(broken);
        for (const { reject: fail } of waiting.values()) fail(broken);
        waiting.clear();
      };
      worker.onmessage = ({ data }) => {
        if (data.ready) { resolve(); return; }
        const job = waiting.get(data.id);
        if (!job) return;
        waiting.delete(data.id);
        ${probe ? 'for (const letter of data.letters || []) (globalThis.__drawnText ??= new Set()).add(letter);' : ''}
        if (data.error) job.reject(new Error('Title design failed: ' + data.error));
        else job.resolve(data.bitmap);
      };
      const faces = Object.entries(${JSON.stringify(faces).replace(/</g, '\\u003c')}).map(([family, src]) => ({ family, bytes: bytesOf(src) }));
      worker.postMessage({ faces }, faces.map(({ bytes }) => bytes));
    });
    return { paint: (design, frame) => start().then(() => new Promise((resolve, reject) => {
      if (broken) { reject(broken); return; }
      const id = ++count;
      waiting.set(id, { resolve, reject });
      worker.postMessage({ id, design, frame });
    })) };
  })();`;
