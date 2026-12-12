/**
 * Query schema for the print-ready PDF downloads (`GET …/print.pdf`): paper, bleed, margins, crop marks, backs, large-piece mode and what to include.
 *
 * Every field is optional and falls back to `PRINT_DEFAULTS`, so a bare
 * download link prints a sensible US Letter sheet. Flags are "1"/"0" query
 * strings.
 */

import { z } from '../schema/index.js';
import { PRINT_CARD_TRIM_IDS, PRINT_LARGE_MODES, PRINT_LIMITS, PRINT_PAPER_IDS } from './printLayout.js';

const flag = z.enum(['0', '1']).optional();

export const printPdfQuerySchema = z.object({
  paper: z.enum(PRINT_PAPER_IDS).optional(),
  bleed: z.coerce.number().min(0).max(PRINT_LIMITS.BLEED_MAX_MM).optional(),
  margin: z.coerce.number().min(PRINT_LIMITS.MARGIN_MIN_MM).max(PRINT_LIMITS.MARGIN_MAX_MM).optional(),
  overlap: z.coerce.number().min(0).max(PRINT_LIMITS.OVERLAP_MAX_MM).optional(),
  cropMarks: flag,
  backs: flag,
  large: z.enum(PRINT_LARGE_MODES).optional(),
  approvedOnly: flag,
  rulebook: flag,
  // Deck designer only: the card trim to print at (defaults to the deck kind's).
  trim: z.enum(PRINT_CARD_TRIM_IDS).optional(),
}).strict();

/** Turn a parsed query into builder options (undefined fields keep the defaults). */
export function printOptionsFromQuery(query = {}) {
  const on = (v) => (v === undefined ? undefined : v === '1');
  const options = {
    paper: query.paper,
    bleedMm: query.bleed,
    marginMm: query.margin,
    overlapMm: query.overlap,
    cropMarks: on(query.cropMarks),
    backs: on(query.backs),
    largeMode: query.large,
  };
  return Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
}
