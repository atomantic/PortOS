/**
 * An agent-designed title over a Film shot: the stored design, the code's rules, and the painter every surface draws it with.
 *
 * The words and the timing stay on the shot's text (shotText.js); a design is only the code that draws them, so editing
 * a word never needs the agent again. The code is one `function render(ctx, env)` painting a transparent canvas. It is
 * generated, so it runs only in the worker of titleWorker.js, in the editor's sandboxed frame or the composition browser,
 * never in this process. Browser-safe.
 */
import { TITLE_CARD_FONT_FACES } from '../../musicVideo/musicVideoTitleCard.js';

export const TITLE_DESIGN_LIMITS = Object.freeze({ briefMax: 2000, noteMax: 1000, codeMax: 24000, versionsMax: 6 });

/** The faces a design can set type in: `env.fonts[id]` in the code, the family it registers as, and its bundled file. */
export const TITLE_DESIGN_FONTS = Object.freeze([
  { id: 'sans', family: 'MV Archivo', file: 'archivo-variable.woff2', use: 'clean grotesque, every weight from 100 to 900' },
  { id: 'mono', family: 'MV Mono', file: 'ibm-plex-mono-500.woff2', use: 'typewriter-like monospace, weight 500' },
  ...[
    ['playfair', 'high-contrast literary serif, weight 700'], ['oswald', 'tall condensed poster sans, weight 700'],
    ['righteous', 'rounded 1970s display, weight 400'], ['pacifico', 'brush script, weight 400'],
    ['orbitron', 'geometric science fiction, weight 700'], ['audiowide', 'wide techno display, weight 400'],
  ].map(([id, use]) => ({ id, ...TITLE_CARD_FONT_FACES[id], use })),
]);

const BANNED = [
  [/\bMath\s*\.\s*random\b|\bgetRandomValues\b/, 'Math.random (use env.random)'],
  [/\bDate\b|\bperformance\b/, 'a clock (use env.t)'],
  [/\b(?:setTimeout|setInterval|requestAnimationFrame|queueMicrotask|Promise|async|await)\b/, 'timers or async code (draw the whole frame in render)'],
  [/\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|importScripts|RTCPeerConnection|WebTransport|Worker|FontFace|Image)\b|\bimport\s*[({"'*]/, 'loading or network calls'],
  [/\b(?:eval|Function)\s*\(/, 'eval'],
  [/\b(?:document|window|globalThis|self|postMessage)\s*(?:\.|\(|\[)/, 'the page (draw with ctx and env only)'],
  [/<\/?script|<!--/i, 'HTML'],
];

/** Why this source can't be a design's code, in words the agent can act on; null when it can. Not a security boundary: titleWorker.js is. Never runs the source. */
export function titleCodeProblem(code) {
  if (typeof code !== 'string' || !/\bfunction\s+render\s*\(/.test(code)) return 'The code must define function render(ctx, env).';
  if (code.length > TITLE_DESIGN_LIMITS.codeMax) return `The code is ${code.length} characters; the limit is ${TITLE_DESIGN_LIMITS.codeMax}.`;
  if (!/\benv\s*\.\s*title\b|\{[^}]*\btitle\b[^}]*\}\s*=\s*env\b/.test(code)) return 'The code must draw env.title, not a copy of the words.';
  const banned = BANNED.find(([pattern]) => pattern.test(code));
  return banned ? `The code uses ${banned[1]}, which is not available.` : null;
}

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

function cleanVersion(version) {
  if (typeof version?.id !== 'string' || !version.id || version.id.length > 64 || titleCodeProblem(version.code)) return null;
  const note = text(version.note, TITLE_DESIGN_LIMITS.noteMax);
  const model = text(version.model, 200);
  const createdAt = text(version.createdAt, 40);
  return { id: version.id, code: version.code, ...(note ? { note } : {}), ...(model ? { model } : {}), ...(createdAt ? { createdAt } : {}) };
}

/** A stored design from any input, or null without usable code. `off` keeps it while the shot's simple text shows. */
export function normalizeTitleDesign(input) {
  const versions = (Array.isArray(input?.versions) ? input.versions : []).map(cleanVersion).filter(Boolean).slice(-TITLE_DESIGN_LIMITS.versionsMax);
  if (!versions.length) return null;
  const brief = text(input.brief, TITLE_DESIGN_LIMITS.briefMax);
  return {
    ...(brief ? { brief } : {}),
    active: versions.some(({ id }) => id === input.active) ? input.active : versions.at(-1).id,
    ...(input.off === true ? { off: true } : {}),
    versions,
  };
}

/** The version that draws the shot's text, or null while the simple style does. */
export const activeTitleVersion = (design) => (design && !design.off
  ? design.versions.find(({ id }) => id === design.active) ?? null : null);

/** `design` with a new version on top and showing; the oldest one goes once there are too many. */
export const addTitleVersion = (design, version, brief) => normalizeTitleDesign({
  brief: brief ?? design?.brief, active: version.id, versions: [...(design?.versions ?? []), version],
});

/** A shared film's saved finishing with every title design switched off: its code runs once the owner here picks it. */
export const finishingWithDesignsOff = (finishing) => (finishing?.shots ? { ...finishing,
  shots: Object.fromEntries(Object.entries(finishing.shots).map(([id, shot]) => [id, shot.textEffect?.design
    ? { ...shot, textEffect: { ...shot.textEffect, design: { ...shot.textEffect.design, off: true } } } : shot])) } : finishing);

/**
 * Page source of `paintTitleDesign(ctx, design, frame)`, shared by every worker that draws a design (titleWorker.js).
 * A string rather than a function's `toString()`, so a minified client build draws the same pixels as the server.
 * `design` is `{ render, layers }` and lives as long as its page; `frame` is `{ title, subtitle, t, durationSec, width, height, placement? }`.
 */
export const TITLE_DESIGN_PAINTER_SOURCE = `
const TITLE_FONT_FAMILIES = ${JSON.stringify(Object.fromEntries(TITLE_DESIGN_FONTS.map(({ id, family }) => [id, `"${family}"`])))};
function paintTitleDesign(ctx, design, frame) {
  const { title, subtitle, t, durationSec, width, height } = frame;
  // Assigning the size, even unchanged, clears the bitmap and every 2D setting an earlier frame left.
  ctx.canvas.width = width;
  ctx.canvas.height = height;
  const inset = { x: width * 0.06, y: height * 0.07 };
  // Place the finished pixels so a design can reset its own transform without undoing the editor's adjustment.
  const { placement } = frame;
  let target = ctx;
  if (placement) {
    const surface = design.surface ??= new OffscreenCanvas(width, height);
    surface.width = width;
    surface.height = height;
    target = surface.getContext('2d');
  }
  design.render(target, {
    title, subtitle, t, durationSec, width, height,
    left: Math.max(0, durationSec - t), progress: durationSec > 0 ? Math.min(1, t / durationSec) : 1, u: height / 1080,
    safe: { x: inset.x, y: inset.y, w: width - inset.x * 2, h: height - inset.y * 2 },
    fonts: TITLE_FONT_FAMILIES,
    random(seed) { const x = Math.sin((Number(seed) || 0) * 127.1 + 311.7) * 43758.5453123; return x - Math.floor(x); },
    layer(name, w = width, h = height) {
      const canvas = design.layers[name] || (design.layers[name] = new OffscreenCanvas(1, 1));
      canvas.width = Math.max(1, Math.min(4096, Math.round(w)));
      canvas.height = Math.max(1, Math.min(4096, Math.round(h)));
      return canvas.getContext('2d');
    },
  });
  if (placement) {
    const scale = placement.scale / 100;
    const left = (1 - scale) / 2 + placement.x / 100;
    const top = (1 - scale) / 2 + placement.y / 100;
    ctx.drawImage(target.canvas, width * left, height * top, width * scale, height * scale);
  }
}`;

/** A page expression for one design ready to paint. `code` has passed `titleCodeProblem`. */
export const titleDesignExpression = (code) => `{ layers: {}, render: (() => { "use strict";\n${code}\nreturn render; })() }`;
