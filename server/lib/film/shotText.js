/** Normalize timed Film shot text and map it to the shared title-card painter. */
import {
  TITLE_CARD_DEFAULTS, TITLE_CARD_FONTS, TITLE_CARD_LIMITS, TITLE_CARD_POSITIONS,
} from '../musicVideo/musicVideoTitleCard.js';
import { isWholeShotSignal, MUSIC_VIDEO_SHOT_GLITCH_LIMIT } from '../musicVideo/signalTuning.js';
import { activeTitleVersion, normalizeTitleDesign } from './title/titleDesign.js';

// How the text arrives and leaves. `cut` shows or hides it at once.
export const SHOT_TEXT_ENTRANCES = ['fade', 'slide', 'type', 'rise', 'cut'];
export const SHOT_TEXT_EXITS = ['cut', 'fade'];
export const SHOT_TEXT_STYLES = ['outline', 'plain', 'plate'];
// The frame as a grid, row by row.
export const SHOT_TEXT_POSITIONS = [
  'upper-left', 'upper-center', 'upper-right',
  'middle-left', 'center', 'middle-right',
  'lower-left', 'lower-center', 'lower-right',
];
export const SHOT_TEXT_LIMITS = { textMax: TITLE_CARD_LIMITS.textMax, sizeMin: TITLE_CARD_LIMITS.sizeMin, sizeMax: 400, secMin: 0.1, secMax: 3, windowMin: 0.1, startMax: 3600 };
export const SHOT_TEXT_DEFAULTS = {
  font: 'sans', position: 'lower-left', entrance: 'fade', size: 70, entranceSec: 0.8,
  subtitle: '', startSec: 0, endSec: null, exit: 'cut', exitSec: 0.8, style: 'outline', color: TITLE_CARD_DEFAULTS.color,
};

export const DESIGN_PLACEMENT_DEFAULTS = { x: 0, y: 0, scale: 100 };
export const DESIGN_PLACEMENT_LIMITS = { offset: 80, minScale: 50, maxScale: 150 };

const LINE_UNDER_TITLE = 0.7;
const cleanLine = (value) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '');
const pick = (list, value, fallback) => (list.includes(value) ? value : fallback);
const clamp = (value, min, max, fallback) => (Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback);

/**
 * A shot's text from any input, null without a first line. The fields added after the first version (`subtitle`, the
 * `startSec`/`endSec` window counted from the shot's in point, the exit, `style`, `color`) are kept only when they
 * differ from SHOT_TEXT_DEFAULTS, so text that uses none of them stays readable by older peers (shotTextIsTimedEra).
 * `design` is an agent-designed title that draws the same words over the same window (title/titleDesign.js).
 */
export function normalizeShotText(input) {
  const D = SHOT_TEXT_DEFAULTS;
  const L = SHOT_TEXT_LIMITS;
  const text = cleanLine(input?.text);
  if (!text || text.length > L.textMax) return null;
  const subtitle = cleanLine(input.subtitle).slice(0, L.textMax);
  const startSec = clamp(input.startSec, 0, L.startMax, 0);
  const endSec = Number.isFinite(input.endSec) ? Math.max(startSec + L.windowMin, Math.min(L.startMax + L.windowMin, input.endSec)) : null;
  const exit = pick(SHOT_TEXT_EXITS, input.exit, D.exit);
  const style = pick(SHOT_TEXT_STYLES, input.style, D.style);
  const design = normalizeTitleDesign(input.design);
  const { offset, minScale, maxScale } = DESIGN_PLACEMENT_LIMITS;
  const x = clamp(input.designPlacement?.x, -offset, offset, 0);
  const y = clamp(input.designPlacement?.y, -offset, offset, 0);
  const scale = clamp(input.designPlacement?.scale, minScale, maxScale, 100);
  const color = typeof input.color === 'string' && /^#[0-9a-f]{6}$/i.test(input.color) ? input.color.toLowerCase() : D.color;
  return {
    text,
    font: pick(TITLE_CARD_FONTS, input.font, D.font),
    position: pick(SHOT_TEXT_POSITIONS, input.position, D.position),
    entrance: pick(SHOT_TEXT_ENTRANCES, input.entrance, D.entrance),
    entranceSec: clamp(input.entranceSec, L.secMin, L.secMax, D.entranceSec),
    size: Number.isInteger(input.size) ? clamp(input.size, L.sizeMin, L.sizeMax) : D.size,
    ...(subtitle ? { subtitle } : {}),
    ...(startSec > 0 ? { startSec } : {}),
    ...(endSec !== null ? { endSec } : {}),
    ...(exit !== D.exit ? { exit, exitSec: clamp(input.exitSec, L.secMin, L.secMax, D.exitSec) } : {}),
    ...(style !== D.style ? { style } : {}),
    ...(color !== D.color ? { color } : {}),
    ...(input.hidden === true ? { hidden: true } : {}),
    ...(design ? { design } : {}),
    ...(design && (x || y || scale !== 100) ? { designPlacement: { x, y, scale } } : {}),
  };
}

/** The text as a prepared cut carries it: only the design version that draws, none while the simple style shows. */
export function shotTextForCut(effect) {
  if (effect?.hidden) return null;
  const version = activeTitleVersion(effect?.design);
  if (!effect?.design) return effect;
  const { design: _design, designPlacement: _placement, ...words } = effect;
  return version ? { ...effect, design: { active: version.id, versions: [version] } } : words;
}

const TIMED_ERA_FIELDS = ['subtitle', 'startSec', 'endSec', 'exit', 'exitSec', 'style', 'color', 'design'];

/** True when the text uses something a build with only the first version of shot text would drop or replace. */
export const shotTextIsTimedEra = (effect) => TIMED_ERA_FIELDS.some((field) => effect?.[field] != null)
  || ['rise', 'cut'].includes(effect?.entrance)
  || (typeof effect?.position === 'string' && !TITLE_CARD_POSITIONS.includes(effect.position))
  || effect?.size > TITLE_CARD_LIMITS.sizeMax;

/** Where the text shows on the film clock for a shot at `startSec`-`endSec`. Null when hidden or starting after the shot ends. */
export function shotTextWindow(effect, startSec, endSec) {
  if (effect.hidden) return null;
  const from = startSec + (effect.startSec ?? 0);
  const to = effect.endSec == null ? endSec : Math.min(endSec, startSec + effect.endSec);
  return to > from ? { startSec: from, endSec: to } : null;
}

/** The title card that paints the text over its shot, or null when nothing of it shows. */
export function shotTextCard(effect, startSec, endSec) {
  const window = shotTextWindow(effect, startSec, endSec);
  if (!window) return null;
  const { entrance } = effect;
  const color = effect.color ?? SHOT_TEXT_DEFAULTS.color;
  const seconds = Math.min(effect.entranceSec, (window.endSec - window.startSec) / 2);
  const version = activeTitleVersion(effect.design);
  // A design times its own arrival and exit; `designCode` tells the page to draw with it.
  if (version) return { ...TITLE_CARD_DEFAULTS, ...window, title: effect.text, extra: effect.subtitle ?? '', quoteTitle: false, fadeSec: 0, fadeOutSec: 0,
    designCode: version.code, designPlacement: effect.designPlacement };
  return {
    ...TITLE_CARD_DEFAULTS, ...window, title: effect.text, extra: effect.subtitle ?? '', quoteTitle: false,
    font: effect.font, position: effect.position, size: effect.size, metaScale: LINE_UNDER_TITLE,
    style: effect.style === 'plate' ? 'mtv' : effect.style ?? SHOT_TEXT_DEFAULTS.style,
    color, titleColor: color, accentColor: color,
    fadeSec: entrance === 'type' || entrance === 'cut' ? 0 : seconds,
    fadeOutSec: effect.exit === 'fade' ? effect.exitSec ?? SHOT_TEXT_DEFAULTS.exitSec : 0,
    slideIn: { slide: 'left', rise: 'up' }[entrance] ?? 'none',
    slideSec: seconds, slidePct: 6,
    typeOnSec: entrance === 'type' ? seconds : 0,
  };
}

/**
 * The text of the two halves of a shot split `firstSec` in, as `[first, second]`. Text that starts in the second half
 * moves there with its time; any other text stays with the first half.
 */
export function splitShotText(effect, firstSec) {
  if (!effect || !((effect.startSec ?? 0) >= firstSec)) return [effect, undefined];
  return [undefined, shiftShotText(effect, -firstSec)];
}

const shiftSec = (sec, bySec) => Math.round((sec + bySec) * 1000) / 1000;
const shiftShotText = (effect, bySec) => effect && {
  ...effect, startSec: shiftSec(effect.startSec ?? 0, bySec), ...(effect.endSec == null ? {} : { endSec: shiftSec(effect.endSec, bySec) }),
};

/**
 * The effects of the two halves of a shot split `firstSec` in, as `[first, second]`, for Film and the Video Timeline.
 * The way in stays with the first half and the way out goes to the second; glitches and text follow their own time.
 * A field a half does not get is `undefined`, so spreading a half over the shot clears it.
 */
export function splitShotEffects(effects, firstSec) {
  const { transitionIn, transitionOut, wipeIn, wipeOut, cutEffect, textEffect } = effects;
  const glitches = Array.isArray(effects.glitches) ? effects.glitches : [];
  // Each piece restarts its whole-shot treatment. Its saved timed start is dormant.
  const earlier = glitches.filter((glitch) => isWholeShotSignal(glitch) || glitch.atSec < firstSec);
  const later = glitches.filter((glitch) => isWholeShotSignal(glitch) || glitch.atSec >= firstSec)
    .map((glitch) => isWholeShotSignal(glitch) ? glitch : { ...glitch, atSec: shiftSec(glitch.atSec, -firstSec) });
  const [firstText, secondText] = splitShotText(textEffect, firstSec);
  return [
    { transitionIn, transitionOut: undefined, transitionInPlacement: effects.transitionInPlacement, transitionOutPlacement: undefined, wipeIn, wipeOut: undefined, cutEffect: undefined, glitches: earlier.length ? earlier : undefined, textEffect: firstText },
    { transitionIn: undefined, transitionOut, transitionInPlacement: undefined, transitionOutPlacement: effects.transitionOutPlacement, wipeIn: undefined, wipeOut, cutEffect, glitches: later.length ? later : undefined, textEffect: secondText },
  ];
}

/**
 * The effects of two shots joined into one, the opposite of `splitShotEffects`. `second` starts `firstSec` into the
 * joined shot, and `keepSecond` says whose shot stays. The way in comes from the first and the way out from the second.
 * Timed glitches of both stay at their place in the film; a whole-shot one is the kept shot's only. The kept shot's
 * text wins; the other's is taken when it has none. What the first shot held past its end stays out of the second part:
 * its late text is left out and its late glitches stay at the cut. Over the glitch limit, switched-off ones go first,
 * then the latest, and `droppedGlitches` counts them.
 */
export function mergeShotEffects(first, second, firstSec, { keepSecond = false } = {}) {
  const own = (effects, kept) => (Array.isArray(effects.glitches) ? effects.glitches : []).filter((glitch) => kept || !isWholeShotSignal(glitch));
  const beforeCut = (glitch) => (isWholeShotSignal(glitch) || !(glitch.atSec >= firstSec) ? glitch : { ...glitch, atSec: shiftSec(firstSec, -0.001) });
  let glitches = [...own(first, !keepSecond).map(beforeCut),
    ...own(second, keepSecond).map((glitch) => isWholeShotSignal(glitch) ? glitch : { ...glitch, atSec: shiftSec(glitch.atSec, firstSec) })];
  const over = glitches.length - MUSIC_VIDEO_SHOT_GLITCH_LIMIT;
  if (over > 0) {
    const startOf = (glitch) => (isWholeShotSignal(glitch) ? 0 : glitch.atSec);
    const off = (glitch) => Number(glitch.strength === 0);
    glitches = glitches.sort((a, b) => off(a) - off(b) || startOf(a) - startOf(b))
      .slice(0, MUSIC_VIDEO_SHOT_GLITCH_LIMIT).sort((a, b) => startOf(a) - startOf(b));
  }
  const firstText = (first.textEffect?.startSec ?? 0) >= firstSec ? undefined : first.textEffect;
  const laterText = shiftShotText(second.textEffect, firstSec);
  const textEffect = keepSecond ? laterText ?? firstText : firstText ?? laterText;
  const { transitionIn, wipeIn } = first;
  const { transitionOut, wipeOut, cutEffect } = second;
  return {
    transitionIn, transitionOut,
    transitionInPlacement: transitionIn ? first.transitionInPlacement : undefined,
    transitionOutPlacement: transitionOut ? second.transitionOutPlacement : undefined,
    wipeIn, wipeOut, cutEffect, glitches: glitches.length ? glitches : undefined, textEffect,
    droppedGlitches: over > 0 ? over : undefined,
  };
}
