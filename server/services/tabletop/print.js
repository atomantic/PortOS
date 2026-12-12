/**
 * Board and card game print step: builds the print-ready PDF (cards N-up with backs, boards tiled or oversize, rulebook pages) from the game's print description.
 *
 * The description (`lib/tabletop/tabletopPrint.js`) is shared with the
 * client's preview. Printed text is laid over the art by the sheet builder
 * rather than baked into the render, because image models garble lettering.
 */

import { slugifyForFilename } from '../../lib/civitai.js';
import { buildPrintSheetPdf } from '../../lib/print/printSheetPdf.js';
import { tabletopPrintDescription } from '../../lib/tabletop/tabletopPrint.js';
import { requireTabletopGame } from './records.js';

export async function buildTabletopPrintPdf(id, { approvedOnly = false, rulebook = true, ...options } = {}) {
  const game = await requireTabletopGame(id);
  const result = await buildPrintSheetPdf({ ...options, ...tabletopPrintDescription(game, { approvedOnly, rulebook }) });
  console.log(`🖨️ tabletop print sheet "${game.name}": ${result.pages} pages${result.missingArt.length ? `, ${result.missingArt.length} without art` : ''}`);
  return { ...result, filename: `${slugifyForFilename(game.name) || 'game'}-print.pdf` };
}
