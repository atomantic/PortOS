/**
 * Print layout for cards, boards and other printed pieces: paper sizes, card trims, bleed, N-up imposition, duplex backs, board tiling, crop marks and print resolution.
 *
 * All measurements are millimetres with a top-left page origin; the PDF
 * builder converts to points. The module is import-free so the client's print
 * preview (`client/src/lib/printLayout.js`) draws exactly the pages the
 * server's PDF will contain.
 *
 * Imposition: every piece prints at its trim plus a bleed on each side, so
 * art runs past the cut line and a slightly-off cut leaves no white edge.
 * Cells butt together (a shared bleed would mix two cards' art), and crop
 * marks sit in the page margin, outside the art, at every trim edge.
 */

export const PRINT_PAPER = Object.freeze({ LETTER: 'letter', A4: 'a4', TABLOID: 'tabloid', A3: 'a3' });
export const PRINT_PAPERS = Object.freeze({
  [PRINT_PAPER.LETTER]: Object.freeze({ label: 'US Letter', widthMm: 215.9, heightMm: 279.4 }),
  [PRINT_PAPER.A4]: Object.freeze({ label: 'A4', widthMm: 210, heightMm: 297 }),
  [PRINT_PAPER.TABLOID]: Object.freeze({ label: 'Tabloid', widthMm: 279.4, heightMm: 431.8 }),
  [PRINT_PAPER.A3]: Object.freeze({ label: 'A3', widthMm: 297, heightMm: 420 }),
});
export const PRINT_PAPER_IDS = Object.freeze(Object.keys(PRINT_PAPERS));

// Common card trims. Poker is the board game default; tarot runs taller.
export const PRINT_CARD_TRIMS = Object.freeze({
  poker: Object.freeze({ label: 'Poker (63 × 88 mm)', widthMm: 63, heightMm: 88 }),
  bridge: Object.freeze({ label: 'Bridge (57 × 89 mm)', widthMm: 57, heightMm: 89 }),
  tarot: Object.freeze({ label: 'Tarot (70 × 120 mm)', widthMm: 70, heightMm: 120 }),
  mini: Object.freeze({ label: 'Mini (44 × 63 mm)', widthMm: 44, heightMm: 63 }),
  square: Object.freeze({ label: 'Square (70 × 70 mm)', widthMm: 70, heightMm: 70 }),
});
export const PRINT_CARD_TRIM_IDS = Object.freeze(Object.keys(PRINT_CARD_TRIMS));

// How a piece larger than the paper prints: split across sheets to tape
// together at home, or one oversize page for a print shop.
export const PRINT_LARGE_MODE = Object.freeze({ TILE: 'tile', SINGLE: 'single' });
export const PRINT_LARGE_MODES = Object.freeze(Object.values(PRINT_LARGE_MODE));

// Defaults suit a home printer: poker cards 9-up on Letter or A4 leave no
// room for bleed, so bleed is off and the margin is the usual unprintable
// edge. `PRINT_PRESETS.shop` is the print-shop setting.
export const PRINT_DEFAULTS = Object.freeze({
  paper: PRINT_PAPER.LETTER,
  bleedMm: 0,
  marginMm: 5,
  overlapMm: 10,
  cropMarks: true,
  backs: true,
  largeMode: PRINT_LARGE_MODE.TILE,
});

export const PRINT_PRESETS = Object.freeze({
  home: Object.freeze({ label: 'Home printer', bleedMm: 0, marginMm: 5 }),
  shop: Object.freeze({ label: 'Print shop (3 mm bleed)', bleedMm: 3, marginMm: 10 }),
});

export const PRINT_LIMITS = Object.freeze({ BLEED_MAX_MM: 6, MARGIN_MIN_MM: 5, MARGIN_MAX_MM: 30, OVERLAP_MAX_MM: 30 });

// A stack of tokens and a whole deck both print, but a request cannot
// materialise every copy of every component into one file. Per-item copies,
// total pieces and pages, and tiles of one oversized piece are all capped.
export const PRINT_COPIES_MAX = 200;
export const PRINT_PIECES_MAX = 8000;
export const PRINT_PAGES_MAX = 2000;
export const PRINT_TILES_MAX = 64;

// Print resolution at the piece's printed size. 300 dpi is print-shop
// quality; under 150 the art visibly softens.
export const PRINT_DPI_GOOD = 300;
export const PRINT_DPI_MIN = 150;

const CROP_MARK_MM = 5;
const CROP_MARK_GAP_MM = 1;
const MM_PER_INCH = 25.4;

export const mmToPt = (mm) => (mm * 72) / MM_PER_INCH;

/** Paper dimensions for an id (unknown ids fall back to the default), optionally turned landscape. */
export function printPaperSize(paper, landscape = false) {
  const { widthMm, heightMm } = PRINT_PAPERS[paper] || PRINT_PAPERS[PRINT_DEFAULTS.paper];
  return landscape ? { widthMm: heightMm, heightMm: widthMm } : { widthMm, heightMm };
}

function gridOn(page, cellW, cellH, marginMm) {
  const cols = Math.floor((page.widthMm - 2 * marginMm + 1e-6) / cellW);
  const rows = Math.floor((page.heightMm - 2 * marginMm + 1e-6) / cellH);
  return { cols, rows, perPage: cols * rows };
}

/**
 * N-up grid for pieces of one trim. Tries the paper both ways round and keeps
 * whichever fits more. Returns null when not even one fits on the sheet (the
 * piece is "large" and tiles or prints alone instead).
 */
export function printGridLayout({ trimWidthMm, trimHeightMm, paper = PRINT_DEFAULTS.paper, bleedMm = PRINT_DEFAULTS.bleedMm, marginMm = PRINT_DEFAULTS.marginMm }) {
  const cellWidthMm = trimWidthMm + 2 * bleedMm;
  const cellHeightMm = trimHeightMm + 2 * bleedMm;
  if (!(cellWidthMm > 0 && cellHeightMm > 0) || !Number.isFinite(cellWidthMm) || !Number.isFinite(cellHeightMm)) return null;
  let best = null;
  for (const landscape of [false, true]) {
    const page = printPaperSize(paper, landscape);
    const grid = gridOn(page, cellWidthMm, cellHeightMm, marginMm);
    if (grid.perPage > 0 && (!best || grid.perPage > best.perPage)) best = { ...grid, landscape, page };
  }
  if (!best) return null;
  const blockW = best.cols * cellWidthMm;
  const blockH = best.rows * cellHeightMm;
  return {
    pageWidthMm: best.page.widthMm,
    pageHeightMm: best.page.heightMm,
    landscape: best.landscape,
    cols: best.cols,
    rows: best.rows,
    perPage: best.perPage,
    trimWidthMm,
    trimHeightMm,
    bleedMm,
    cellWidthMm,
    cellHeightMm,
    // The block is centered so a duplex back page lines up from either edge.
    originXMm: (best.page.widthMm - blockW) / 2,
    originYMm: (best.page.heightMm - blockH) / 2,
  };
}

/**
 * Where cell `index` on a page sits. `mirror` flips columns for the back of a
 * long-edge duplex sheet, so each back lands behind its own front.
 * Returns the bleed box (`x`, `y`, `width`, `height`) and the trim box inside it.
 */
export function printGridCell(layout, index, { mirror = false } = {}) {
  const row = Math.floor(index / layout.cols);
  const col = index % layout.cols;
  const placedCol = mirror ? layout.cols - 1 - col : col;
  const x = layout.originXMm + placedCol * layout.cellWidthMm;
  const y = layout.originYMm + row * layout.cellHeightMm;
  return {
    bleed: { x, y, width: layout.cellWidthMm, height: layout.cellHeightMm },
    trim: { x: x + layout.bleedMm, y: y + layout.bleedMm, width: layout.trimWidthMm, height: layout.trimHeightMm },
  };
}

/**
 * The duplex setting that lands mirrored backs behind their fronts. Backs are
 * mirrored left-to-right on the page as laid out, which is a flip about the
 * page's vertical axis: the long edge of a portrait sheet, the short edge of
 * a landscape one.
 */
export const printDuplexFlip = (layout) => (layout.landscape ? 'flip on short edge' : 'flip on long edge');

/**
 * Crop marks for a full grid: short lines in the margin around the block,
 * one at every trim edge, kept clear of the bleed. Each is `{x1, y1, x2, y2}` in mm.
 */
export function printGridCropMarks(layout) {
  const marks = [];
  const top = layout.originYMm;
  const bottom = layout.originYMm + layout.rows * layout.cellHeightMm;
  const left = layout.originXMm;
  const right = layout.originXMm + layout.cols * layout.cellWidthMm;
  const xs = new Set();
  const ys = new Set();
  for (let c = 0; c < layout.cols; c += 1) {
    const x = left + c * layout.cellWidthMm + layout.bleedMm;
    xs.add(x);
    xs.add(x + layout.trimWidthMm);
  }
  for (let r = 0; r < layout.rows; r += 1) {
    const y = top + r * layout.cellHeightMm + layout.bleedMm;
    ys.add(y);
    ys.add(y + layout.trimHeightMm);
  }
  for (const x of xs) {
    marks.push({ x1: x, y1: top - CROP_MARK_GAP_MM - CROP_MARK_MM, x2: x, y2: top - CROP_MARK_GAP_MM });
    marks.push({ x1: x, y1: bottom + CROP_MARK_GAP_MM, x2: x, y2: bottom + CROP_MARK_GAP_MM + CROP_MARK_MM });
  }
  for (const y of ys) {
    marks.push({ x1: left - CROP_MARK_GAP_MM - CROP_MARK_MM, y1: y, x2: left - CROP_MARK_GAP_MM, y2: y });
    marks.push({ x1: right + CROP_MARK_GAP_MM, y1: y, x2: right + CROP_MARK_GAP_MM + CROP_MARK_MM, y2: y });
  }
  return marks;
}

/** Crop marks at the four corners of one trim box (tiles and single pieces). */
export function printBoxCropMarks(trim) {
  const marks = [];
  const g = CROP_MARK_GAP_MM;
  const m = CROP_MARK_MM;
  for (const x of [trim.x, trim.x + trim.width]) {
    marks.push({ x1: x, y1: trim.y - g - m, x2: x, y2: trim.y - g });
    marks.push({ x1: x, y1: trim.y + trim.height + g, x2: x, y2: trim.y + trim.height + g + m });
  }
  for (const y of [trim.y, trim.y + trim.height]) {
    marks.push({ x1: trim.x - g - m, y1: y, x2: trim.x - g, y2: y });
    marks.push({ x1: trim.x + trim.width + g, y1: y, x2: trim.x + trim.width + g + m, y2: y });
  }
  return marks;
}

/**
 * Split a piece larger than the paper across sheets. Each tile shows the
 * region `src` of the piece (mm from its top-left); neighbouring tiles share
 * `overlapMm` so they can be trimmed and taped edge to edge. Picks the paper
 * orientation that needs fewer sheets.
 */
export function printTileLayout({ widthMm, heightMm, paper = PRINT_DEFAULTS.paper, marginMm = PRINT_DEFAULTS.marginMm, overlapMm = PRINT_DEFAULTS.overlapMm }) {
  // Leave room for crop guides and the tile ID inside the printable area.
  const tileInsetMm = marginMm + CROP_MARK_GAP_MM + CROP_MARK_MM + 1;
  let best = null;
  for (const landscape of [false, true]) {
    const page = printPaperSize(paper, landscape);
    const areaW = page.widthMm - 2 * tileInsetMm;
    const areaH = page.heightMm - 2 * tileInsetMm;
    const stepW = Math.max(1, areaW - overlapMm);
    const stepH = Math.max(1, areaH - overlapMm);
    const cols = Math.max(1, Math.ceil((widthMm - overlapMm) / stepW - 1e-9));
    const rows = Math.max(1, Math.ceil((heightMm - overlapMm) / stepH - 1e-9));
    if (!best || cols * rows < best.cols * best.rows) best = { page, landscape, areaW, areaH, stepW, stepH, cols, rows };
  }
  const base = {
    pageWidthMm: best.page.widthMm,
    pageHeightMm: best.page.heightMm,
    landscape: best.landscape,
    marginMm,
    tileInsetMm,
    overlapMm,
  };
  // Computed before the tile loop: a huge piece with a 1 mm step would
  // otherwise allocate millions of tile records.
  if (!Number.isFinite(best.cols) || !Number.isFinite(best.rows) || best.cols * best.rows > PRINT_TILES_MAX) {
    return { ...base, cols: Number.isFinite(best.cols) ? best.cols : 0, rows: Number.isFinite(best.rows) ? best.rows : 0, tiles: [], tooMany: true };
  }
  const tiles = [];
  for (let row = 0; row < best.rows; row += 1) {
    for (let col = 0; col < best.cols; col += 1) {
      const x = Math.min(col * best.stepW, Math.max(0, widthMm - best.areaW));
      const y = Math.min(row * best.stepH, Math.max(0, heightMm - best.areaH));
      tiles.push({
        row,
        col,
        label: `${String.fromCharCode(65 + (row % 26))}${col + 1}`,
        src: { x, y, width: Math.min(best.areaW, widthMm - x), height: Math.min(best.areaH, heightMm - y) },
      });
    }
  }
  return { ...base, cols: best.cols, rows: best.rows, tiles, tooMany: false };
}

/** Copies of one piece that actually print: missing means one, nonsense means none, and a stack stops at `PRINT_COPIES_MAX`. */
export function printCopyCount(copies) {
  if (copies == null || copies === '') return 1;
  const n = Math.floor(Number(copies));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, PRINT_COPIES_MAX);
}

/** Whether the document needs to reserve the reverse of every piece sheet. */
export const printHasBacks = (section) =>
  section.items.some((item) => item.backImageRef && printCopyCount(item.copies) > 0);

/** Total printed copies across items. */
export function printRunCount(items) {
  return (Array.isArray(items) ? items : []).reduce((n, item) => n + printCopyCount(item?.copies), 0);
}

/** The first `limit` printed copies, in order, without building the copies past the limit. */
export function printRunSlots(items, limit) {
  const slots = [];
  const cap = limit == null ? Infinity : limit;
  for (const item of Array.isArray(items) ? items : []) {
    const n = printCopyCount(item?.copies);
    for (let i = 0; i < n && slots.length < cap; i += 1) slots.push(item);
    if (slots.length >= cap) break;
  }
  return slots;
}

/**
 * Keep an axis-aligned crop mark inside the page. Marks are born in the
 * margin and a tight grid can push them past the edge; the part that remains
 * is returned, or null when nothing visible is left.
 */
export function clampPrintMark(mark, pageWidthMm, pageHeightMm) {
  if (!mark || !(pageWidthMm > 0 && pageHeightMm > 0)) return null;
  const span = (a, b, lo, hi) => {
    const start = Math.min(a, b);
    const end = Math.max(a, b);
    const c0 = Math.max(start, lo);
    const c1 = Math.min(end, hi);
    return c1 - c0 >= 0.4 ? [c0, c1] : null;
  };
  if (mark.x1 === mark.x2) {
    if (!(mark.x1 >= 0 && mark.x1 <= pageWidthMm)) return null;
    const ys = span(mark.y1, mark.y2, 0, pageHeightMm);
    if (!ys) return null;
    return { x1: mark.x1, x2: mark.x1, y1: ys[0], y2: ys[1] };
  }
  if (mark.y1 === mark.y2) {
    if (!(mark.y1 >= 0 && mark.y1 <= pageHeightMm)) return null;
    const xs = span(mark.x1, mark.x2, 0, pageWidthMm);
    if (!xs) return null;
    return { y1: mark.y1, y2: mark.y1, x1: xs[0], x2: xs[1] };
  }
  return null;
}

/** Effective dots per inch of an image printed at `widthMm × heightMm` (the lower of the two axes). */
export function printDpi({ pixelWidth, pixelHeight, widthMm, heightMm }) {
  if (!(pixelWidth > 0 && pixelHeight > 0 && widthMm > 0 && heightMm > 0)) return null;
  return Math.floor(Math.min(pixelWidth / (widthMm / MM_PER_INCH), pixelHeight / (heightMm / MM_PER_INCH)));
}

/** Pages a run of `copies` takes in a grid layout. */
export const printGridPages = (layout, copies) => (layout && copies > 0 ? Math.ceil(copies / layout.perPage) : 0);

/**
 * What stands between a print description and a good print: pieces with no
 * art (they print as outlines), art that will print soft at its size, and
 * cards with no back, and items above the maximum print quantity. Each list names
 * the pieces so the checklist can point at them.
 */
export function printReadiness(description) {
  const missingArt = [];
  const lowRes = [];
  const missingBacks = [];
  const cappedCopies = [];
  for (const section of description?.sections || []) {
    const isCardRun = section.kind === 'card' || printHasBacks(section);
    for (const item of section.items) {
      if (item.copies > PRINT_COPIES_MAX) cappedCopies.push(item.name);
      if (isCardRun && !item.backImageRef) missingBacks.push(item.name);
      if (!item.imageRef) {
        missingArt.push(item.name);
        continue;
      }
      const dpi = printDpi({ pixelWidth: item.pixelWidth, pixelHeight: item.pixelHeight, widthMm: section.widthMm, heightMm: section.heightMm });
      if (dpi != null && dpi < PRINT_DPI_MIN) lowRes.push({ name: item.name, dpi });
    }
  }
  return { missingArt, lowRes, missingBacks, cappedCopies };
}
