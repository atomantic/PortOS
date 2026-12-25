/**
 * Draw a new title design in the network-isolated preview browser before it is saved, with the runtime the final cut uses.
 *
 * It runs across its whole window, twice in places and out of order, so code that throws, hangs, draws nothing, misses
 * letters or depends on the frame before it is caught here instead of in the editor or in a render.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import vm from 'node:vm';
import { PATHS } from '../../../lib/fileUtils.js';
import { PREVIEW_PAGE_CSP } from '../../../lib/generatedPreviewSandbox.js';
import { shotTextCard } from '../../../lib/film/shotText.js';
import { titleCodeProblem, titleDesignExpression } from '../../../lib/film/title/titleDesign.js';
import { titleCardRuntime } from '../../musicVideo/titleCardFonts.js';

const SCRATCH_DIR = 'film-title-checks';
const SAMPLES = 16;
// A software-rendered check is slower than a person's browser, so only code that can't play anywhere fails on time.
const SLOW_FRAME_MS = 400;
const HEIGHT = 720;

const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0;background:#000"><script>
globalThis.portosComposition = { async seek() {} };
</script></body></html>`;

/** Collects what the design draws; installed before its code. */
const PROBE = `globalThis.__drawnText = new Set();
for (const proto of [CanvasRenderingContext2D.prototype, globalThis.OffscreenCanvasRenderingContext2D && OffscreenCanvasRenderingContext2D.prototype].filter(Boolean)) {
  for (const name of ['fillText', 'strokeText']) {
    const draw = proto[name];
    proto[name] = function (text, ...rest) { for (const letter of String(text).toLowerCase()) globalThis.__drawnText.add(letter); return draw.call(this, text, ...rest); };
  }
}`;

const measure = (durationSec, words) => `(async () => {
  const at = (index) => (index + 0.5) / ${SAMPLES} * ${durationSec};
  const frame = async (index) => {
    const started = performance.now();
    await portosComposition.seek(at(index));
    const canvas = __portosTitleCard.layer;
    if (!canvas) return { ink: 0, sum: 0, ms: 0 };
    const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
    const ms = performance.now() - started;
    let ink = 0, sum = 7;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] > 24) ink++;
      sum = (Math.imul(sum, 31) + data[i] + data[i + 1] * 3 + data[i + 2] * 7 + data[i + 3] * 13) | 0;
    }
    return { ink, sum, ms };
  };
  const frames = [];
  for (let index = 0; index < ${SAMPLES}; index++) frames.push(await frame(index));
  let unstable = null;
  for (const index of [${SAMPLES / 2}, 3, ${SAMPLES - 4}]) {
    if ((await frame(index)).sum !== frames[index].sum) { unstable = at(index); break; }
  }
  const missing = [...new Set(${JSON.stringify(words).replace(/</g, '\\u003c')}.toLowerCase().replace(/\\s/g, ''))].filter((letter) => !__drawnText.has(letter));
  return { ink: frames.map((item) => item.ink), ms: frames.map((item) => item.ms), unstable, missing };
})()`;

/** What the measured frames say is wrong, in words the agent can act on; null when they are fine. Pure. */
export function titleFrameProblem({ ink, ms, unstable, missing }) {
  const middle = ink.slice(Math.floor(ink.length * 0.3), Math.ceil(ink.length * 0.7));
  if (!middle.some((count) => count > 0)) return 'Nothing is drawn in the middle of the title window.';
  if (missing.length) return `These letters of the text are never drawn: ${missing.join(' ')}. Draw every character of env.title and env.subtitle.`;
  if (unstable !== null) return `The frame at t = ${unstable.toFixed(2)} looks different when it is drawn a second time after other frames. A frame may depend only on env.`;
  const typical = [...ms].sort((a, b) => a - b)[Math.floor(ms.length / 2)];
  return typical > SLOW_FRAME_MS ? `A frame takes about ${Math.round(typical)} ms to draw. Use fewer and smaller blurs, shadows and particles.` : null;
}

/** `effect` is the shot's text with the design to check as its active version. Resolves to the problem, or null. */
export async function checkTitleDesign(effect, { durationSec, aspect, signal }) {
  const card = shotTextCard(effect, 0, durationSec);
  const code = card?.designCode;
  const written = titleCodeProblem(code);
  if (written) return written;
  try {
    // Parsed only: the code itself runs in the isolated browser below.
    new vm.Script(`(${titleDesignExpression(code)})`);
  } catch (error) {
    return `The code does not parse: ${error.message}`;
  }
  const { openComposition } = await import('../../htmlComposition/browser.js');
  const directory = `${SCRATCH_DIR}/${randomUUID()}`;
  const scratch = join(PATHS.data, directory);
  const size = { width: Math.round((HEIGHT * aspect) / 2) * 2, height: HEIGHT };
  let page;
  try {
    await mkdir(scratch, { recursive: true });
    await writeFile(join(scratch, 'index.html'), PAGE);
    page = await openComposition(directory, {
      signal, ownedBrowser: true, isolation: 'required', contentSecurityPolicy: PREVIEW_PAGE_CSP, lockLoopback: true, mediaMode: 'code-only',
      initScripts: [`globalThis.PORTOS_MV = { render: ${JSON.stringify(size)} };`, PROBE, titleCardRuntime(null, { shotCards: [{ ...card, startSec: 0, endSec: card.endSec - card.startSec }] })],
    });
    return titleFrameProblem(await page.evaluate(measure(card.endSec - card.startSec, `${card.title}${card.extra}`), 'title check'));
  } catch (error) {
    signal?.throwIfAborted();
    // The design's own failure goes back to the agent; a browser that can't start is this machine's problem.
    if (/^Composition script failed/.test(error.message)) return error.message.split('\n').slice(0, 3).join(' ').slice(0, 600);
    if (/Runtime\.evaluate/.test(error.message)) return 'The code did not finish drawing its frames in time.';
    throw error;
  } finally {
    await page?.close().catch(() => {});
    await rm(scratch, { recursive: true, force: true });
  }
}
