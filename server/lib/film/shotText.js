/** Normalize timed Film shot text and map it to the shared title-card painter. */
import { TITLE_CARD_DEFAULTS, TITLE_CARD_FONTS, TITLE_CARD_LIMITS, TITLE_CARD_POSITIONS } from '../musicVideo/musicVideoTitleCard.js';

export const SHOT_TEXT_ENTRANCES = ['fade', 'slide', 'type'];
export const SHOT_TEXT_DEFAULTS = { font: 'sans', position: 'lower-left', entrance: 'fade', size: 70, entranceSec: 0.8 };

export function normalizeShotText(input) {
  const text = typeof input?.text === 'string' ? input.text.replace(/\s+/g, ' ').trim() : '';
  if (!text || text.length > TITLE_CARD_LIMITS.textMax) return null;
  const { font, position, entrance, entranceSec, size } = input;
  return {
    text,
    font: TITLE_CARD_FONTS.includes(font) ? font : SHOT_TEXT_DEFAULTS.font,
    position: TITLE_CARD_POSITIONS.includes(position) ? position : SHOT_TEXT_DEFAULTS.position,
    entrance: SHOT_TEXT_ENTRANCES.includes(entrance) ? entrance : SHOT_TEXT_DEFAULTS.entrance,
    entranceSec: Number.isFinite(entranceSec) ? Math.max(0.1, Math.min(3, entranceSec)) : SHOT_TEXT_DEFAULTS.entranceSec,
    size: Number.isInteger(size) ? Math.max(TITLE_CARD_LIMITS.sizeMin, Math.min(TITLE_CARD_LIMITS.sizeMax, size)) : SHOT_TEXT_DEFAULTS.size,
  };
}

export function shotTextCard(effect, startSec, endSec) {
  const seconds = Math.min(effect.entranceSec, (endSec - startSec) / 2);
  return {
    ...TITLE_CARD_DEFAULTS, title: effect.text, quoteTitle: false, startSec, endSec,
    font: effect.font, position: effect.position, size: effect.size,
    fadeSec: effect.entrance === 'type' ? 0 : seconds,
    fadeOutSec: 0,
    slideIn: effect.entrance === 'slide' ? 'left' : 'none',
    slideSec: seconds, slidePct: 6,
    typeOnSec: effect.entrance === 'type' ? seconds : 0,
  };
}
