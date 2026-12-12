/**
 * Decks — the print step: lays a deck's faces out N-up at a real card trim with the deck's back on duplex pages, as a print-ready PDF.
 *
 * The layout comes from `deckPrintDescription` (shared with the client
 * preview): each card prints its active image, the one the grid shows and an
 * approval signs off, and `approvedOnly` limits the faces to signed-off cards.
 */

import { slugifyForFilename } from '../lib/civitai.js';
import { deckPrintDescription } from '../lib/deckTemplates.js';
import { buildPrintSheetPdf } from '../lib/print/printSheetPdf.js';
import { ServerError } from '../lib/errorHandler.js';
import { getDeck } from './decks.js';

export async function buildDeckPrintPdf(id, { trim, approvedOnly = false, ...options } = {}) {
  const deck = await getDeck(id);
  if (!deck) throw new ServerError('Deck not found', { status: 404, code: 'NOT_FOUND' });
  const description = deckPrintDescription(deck, { trim, approvedOnly });
  const result = await buildPrintSheetPdf({ ...options, ...description });
  console.log(`🖨️ deck print sheet "${deck.name}": ${description.sections[0].items.length} cards, ${result.pages} pages`);
  return { ...result, filename: `${slugifyForFilename(deck.name) || 'deck'}-print.pdf` };
}
