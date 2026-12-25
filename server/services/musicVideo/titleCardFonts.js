/**
 * The opening title card's bundled font faces as data URLs, and the card runtime with them registered.
 *
 * The opening title card's bundled faces (lib/musicVideo/musicVideoTitleCard.js
 * TITLE_CARD_FONT_FACES, SIL OFL 1.1 — licences beside the files in
 * titleCardFonts/) as data URLs, and the card runtime with them registered.
 * The data URLs ride inside the runtime script, so the card draws its face on
 * every page it is installed in (live preview, lyric pages, document renders,
 * the composed overlay) without each page shipping font files.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathWithin } from '../../../lib/pathWithin.js';
import { TITLE_CARD_FONT_FACES, titleCardRuntimeSource } from '../../lib/musicVideo/musicVideoTitleCard.js';
import { TITLE_DESIGN_FONTS, TITLE_DESIGN_PAINTER_SOURCE, titleDesignExpression } from '../../lib/film/title/titleDesign.js';

const TITLE_CARD_FONTS_DIR = join(import.meta.dirname, 'titleCardFonts');

let cached = null;

/** `{ family: dataUrl }` for every bundled face, read once per process. */
function titleCardFontSources() {
  if (!cached) {
    cached = Object.fromEntries(Object.values(TITLE_CARD_FONT_FACES).map(({ family, file }) => [
      family, `data:font/woff2;base64,${readFileSync(pathWithin(TITLE_CARD_FONTS_DIR, file)).toString('base64')}`,
    ]));
  }
  return cached;
}

// A page that draws lyrics declares these two itself. The finishing pass that paints Film shot text is a bare page, so its runtime brings them.
let lyricFaces = null;
function lyricFontSources() {
  const dir = join(import.meta.dirname, 'documentTemplates', 'shared', 'fonts');
  lyricFaces ??= Object.fromEntries([['MV Archivo', 'archivo-variable.woff2'], ['MV Mono', 'ibm-plex-mono-500.woff2']].map(([family, file]) => [
    family, `data:font/woff2;base64,${readFileSync(pathWithin(dir, file)).toString('base64')}`,
  ]));
  return lyricFaces;
}

// Generated title code reaches the page as static source: its CSP has no eval, and a syntax error fails the page loudly.
const designSource = (codes) => (codes.length ? `${TITLE_DESIGN_PAINTER_SOURCE}
  const titleDesignFonts = ${JSON.stringify(TITLE_DESIGN_FONTS.map(({ family }) => `700 40px "${family}"`))};
  const titleDesigns = [${codes.map(titleDesignExpression).join(',\n')}];` : '');

/** titleCardRuntimeSource with the bundled faces registered; `options` are its own (`untilSec`, `shotCards`). */
export const titleCardRuntime = (card, { shotCards = [], ...options } = {}) => {
  const codes = [];
  const cards = shotCards.map(({ designCode, ...shotCard }) => (designCode ? { ...shotCard, design: codes.push(designCode) - 1 } : shotCard));
  return titleCardRuntimeSource(card, {
    ...options, shotCards: cards, designSource: designSource(codes),
    fonts: cards.length ? { ...titleCardFontSources(), ...lyricFontSources() } : titleCardFontSources(),
  });
};
