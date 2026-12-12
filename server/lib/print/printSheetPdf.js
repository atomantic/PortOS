/**
 * Build a print-ready PDF from a print description: N-up card sheets with crop marks and duplex backs, tiled or single-sheet boards, and rulebook pages.
 *
 * Callers (the board game studio and the deck designer) map their records to
 * a description of sections and get a PDF back. Pages are laid out by
 * `printLayout.js`, so the in-app preview and the file agree. Art is scaled
 * to cover each piece's bleed box and clipped to it; a piece without art
 * prints as a labelled outline so a print-and-play test still works.
 *
 * Description:
 *   { title, paper, bleedMm, marginMm, overlapMm, cropMarks, backs, largeMode,
 *     sections: [{ label, widthMm, heightMm, items: [{ name, text, imageRef, backImageRef, copies }] }],
 *     rulebook: [{ title, body }] }
 *
 * A section whose trim fits on the paper prints N-up; a larger one prints per
 * `largeMode`. Back pages follow each front page when `backs` is on and any
 * item on that page has a back.
 */

import { createPdf, rgb } from '../pdfWriter.js';
import { readImageFromMedia, embedImageBytes } from '../pdfImageEmbed.js';
import { wrapToWidth } from '../pdfTextWrap.js';
import {
  PRINT_DEFAULTS, PRINT_LARGE_MODE, mmToPt, printBoxCropMarks, printDuplexFlip, printGridCell, printGridCropMarks,
  printGridLayout, printPaperSize, printTileLayout,
} from './printLayout.js';

const GREY = rgb(0.6, 0.6, 0.6);
const MARK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const MARK_PT = 0.3;
const READ_OPTS = { subject: 'print artwork' };
const EMBED_OPTS = { unsupportedCode: 'PRINT_PDF_UNSUPPORTED_IMAGE' };

// Copies per item are capped so a 500-token stack cannot build a
// thousand-page file by accident; the caller reports the cap.
export const PRINT_COPIES_MAX = 200;

/**
 * @returns {Promise<{ bytes: Uint8Array, pages: number, missingArt: string[], unreadableArt: string[] }>}
 */
export async function buildPrintSheetPdf(description, { readImage = (f) => readImageFromMedia(f, READ_OPTS) } = {}) {
  const opts = { ...PRINT_DEFAULTS, ...description };
  const pdf = createPdf();
  pdf.setTitle(opts.title || 'Print sheet');
  pdf.setCreator('PortOS');
  const font = pdf.embedStandardFont('Helvetica');
  const bold = pdf.embedStandardFont('Helvetica-Bold');
  const imageCache = new Map();
  const missingArt = new Set();
  const unreadableArt = new Set();

  // Each gallery file is read and embedded once, however many copies use it.
  async function image(filename) {
    if (!filename) return null;
    if (!imageCache.has(filename)) {
      imageCache.set(filename, (async () => {
        try {
          return await embedImageBytes(pdf, await readImage(filename), filename, EMBED_OPTS);
        } catch (err) {
          console.log(`🖨️ print sheet: skipped unreadable art ${filename} (${err.code || err.message})`);
          unreadableArt.add(filename);
          return null;
        }
      })());
    }
    return imageCache.get(filename);
  }

  // Page helper with a top-left millimetre origin.
  function page(widthMm, heightMm) {
    const p = pdf.addPage([mmToPt(widthMm), mmToPt(heightMm)]);
    const H = heightMm;
    const box = (b) => ({ x: mmToPt(b.x), y: mmToPt(H - b.y - b.height), width: mmToPt(b.width), height: mmToPt(b.height) });
    return {
      line(m) {
        p.drawLine({ start: { x: mmToPt(m.x1), y: mmToPt(H - m.y1) }, end: { x: mmToPt(m.x2), y: mmToPt(H - m.y2) }, thickness: MARK_PT, color: MARK });
      },
      rect(b, style) { p.drawRectangle({ ...box(b), ...style }); },
      // Cover-fit `img` to `target` (mm, may extend past the clip) and clip to `clip`.
      art(img, target, clip) {
        const scale = Math.max(target.width / img.width, target.height / img.height);
        const w = img.width * scale;
        const h = img.height * scale;
        const placed = { x: target.x + (target.width - w) / 2, y: target.y + (target.height - h) / 2, width: w, height: h };
        p.drawImage(img, { ...box(placed), clip: box(clip) });
      },
      text(str, xMm, yMm, size, face = font) {
        p.drawText(str, { x: mmToPt(xMm), y: mmToPt(H - yMm) - size, size, font: face });
      },
      widthMm: (str, size, face = font) => (face.widthOfTextAtSize(str, size) * 25.4) / 72,
    };
  }

  // Name and rules text over the bottom of a piece, or the name alone in an
  // outline when there is no art. Sized from the piece's short edge.
  function label(pg, trim, item, hasArt) {
    const size = Math.max(5, Math.min(14, Math.min(trim.width, trim.height) / 7));
    const pad = Math.max(1, size * 0.12);
    const maxPt = mmToPt(trim.width - 2 * pad);
    if (!hasArt) {
      pg.rect(trim, { borderColor: GREY, borderWidth: MARK_PT });
      wrapToWidth(item.name, bold, size, maxPt).slice(0, 4).forEach((line, i) => {
        pg.text(line, trim.x + pad, trim.y + pad + i * size * 0.45, size, bold);
      });
    }
    if (!item.text) return;
    const lines = wrapToWidth(item.text, font, size * 0.8, maxPt).slice(0, 8);
    const lineMm = size * 0.8 * 0.4;
    const bandH = Math.min(trim.height / 2, (lines.length + (hasArt ? 1 : 0)) * lineMm + 2 * pad);
    const band = { x: trim.x, y: trim.y + trim.height - bandH, width: trim.width, height: bandH };
    pg.rect(band, { color: WHITE });
    let y = band.y + pad;
    if (hasArt) {
      pg.text(item.name, band.x + pad, y, size * 0.8, bold);
      y += lineMm;
    }
    for (const line of lines) {
      if (y + lineMm > band.y + bandH + 0.01) break;
      pg.text(line, band.x + pad, y, size * 0.8);
      y += lineMm;
    }
  }

  async function piece(pg, bleed, trim, item, imageRef) {
    const img = await image(imageRef);
    if (img) pg.art(img, bleed, bleed);
    else if (imageRef === item.imageRef) missingArt.add(item.name);
    if (imageRef === item.imageRef) label(pg, trim, item, Boolean(img));
  }

  async function gridSection(section, layout) {
    const copies = section.items.flatMap((item) => Array.from({ length: Math.min(item.copies ?? 1, PRINT_COPIES_MAX) }, () => item));
    for (let start = 0; start < copies.length; start += layout.perPage) {
      const onPage = copies.slice(start, start + layout.perPage);
      const front = page(layout.pageWidthMm, layout.pageHeightMm);
      for (const [i, item] of onPage.entries()) {
        const cell = printGridCell(layout, i);
        await piece(front, cell.bleed, cell.trim, item, item.imageRef);
      }
      if (opts.cropMarks) printGridCropMarks(layout).forEach((m) => front.line(m));
      front.text(`${section.label} — sheet ${start / layout.perPage + 1} front`, layout.originXMm, 2, 7);
      if (opts.backs && onPage.some((item) => item.backImageRef)) {
        const back = page(layout.pageWidthMm, layout.pageHeightMm);
        for (const [i, item] of onPage.entries()) {
          if (!item.backImageRef) continue;
          const cell = printGridCell(layout, i, { mirror: true });
          await piece(back, cell.bleed, cell.trim, item, item.backImageRef);
        }
        if (opts.cropMarks) printGridCropMarks(layout).forEach((m) => back.line(m));
        back.text(`${section.label} — sheet ${start / layout.perPage + 1} back (print double-sided, ${printDuplexFlip(layout)})`, layout.originXMm, 2, 7);
      }
    }
  }

  async function largeSection(section) {
    for (const item of section.items) {
      const copies = Math.min(item.copies ?? 1, PRINT_COPIES_MAX);
      for (let n = 0; n < copies; n += 1) {
        if (opts.largeMode === PRINT_LARGE_MODE.SINGLE) {
          // One oversize page: trim plus bleed, nothing else — what a print shop expects.
          const pg = page(section.widthMm + 2 * opts.bleedMm, section.heightMm + 2 * opts.bleedMm);
          const bleed = { x: 0, y: 0, width: section.widthMm + 2 * opts.bleedMm, height: section.heightMm + 2 * opts.bleedMm };
          const trim = { x: opts.bleedMm, y: opts.bleedMm, width: section.widthMm, height: section.heightMm };
          await piece(pg, bleed, trim, item, item.imageRef);
          continue;
        }
        const tiling = printTileLayout({ widthMm: section.widthMm, heightMm: section.heightMm, paper: opts.paper, marginMm: opts.marginMm, overlapMm: opts.overlapMm });
        const img = await image(item.imageRef);
        if (!img) missingArt.add(item.name);
        for (const tile of tiling.tiles) {
          const pg = page(tiling.pageWidthMm, tiling.pageHeightMm);
          const area = { x: tiling.marginMm, y: tiling.marginMm, width: tile.src.width, height: tile.src.height };
          if (img) {
            // The whole piece is placed so this tile's region lands in the printable area, then clipped.
            const whole = { x: area.x - tile.src.x, y: area.y - tile.src.y, width: section.widthMm, height: section.heightMm };
            pg.art(img, whole, area);
          } else {
            pg.rect(area, { borderColor: GREY, borderWidth: MARK_PT });
          }
          if (opts.cropMarks) printBoxCropMarks(area).forEach((m) => pg.line(m));
          pg.text(`${item.name} — tile ${tile.label} of ${tiling.rows}×${tiling.cols} (overlap ${tiling.overlapMm} mm)`, tiling.marginMm, 2, 7);
        }
      }
    }
  }

  for (const section of description.sections || []) {
    if (!section.items?.length) continue;
    const layout = printGridLayout({ trimWidthMm: section.widthMm, trimHeightMm: section.heightMm, paper: opts.paper, bleedMm: opts.bleedMm, marginMm: opts.marginMm });
    if (layout) await gridSection(section, layout);
    else await largeSection(section);
  }

  const sections = (description.rulebook || []).filter((s) => s.title || s.body);
  if (sections.length) rulebookPages(sections, page, opts, { font, bold });

  if (pdf.getPageCount() === 0) page(printPaperSize(opts.paper).widthMm, printPaperSize(opts.paper).heightMm).text('Nothing to print.', 20, 20, 12);
  return { bytes: await pdf.save(), pages: pdf.getPageCount(), missingArt: [...missingArt], unreadableArt: [...unreadableArt] };
}

// Plain flowing rulebook pages on the chosen paper.
function rulebookPages(sections, page, opts, { font, bold }) {
  const { widthMm, heightMm } = printPaperSize(opts.paper);
  const margin = 18;
  const bodyPt = 10;
  const headPt = 14;
  const lineMm = (pt) => pt * 0.45;
  const maxPt = mmToPt(widthMm - 2 * margin);
  let pg = null;
  let y = 0;
  const ensure = (needMm) => {
    if (!pg || y + needMm > heightMm - margin) {
      pg = page(widthMm, heightMm);
      y = margin;
    }
  };
  if (opts.title) {
    ensure(lineMm(20));
    pg.text(opts.title, margin, y, 20, bold);
    y += lineMm(20) + 4;
  }
  for (const section of sections) {
    ensure(lineMm(headPt) + lineMm(bodyPt) * 2);
    pg.text(section.title, margin, y, headPt, bold);
    y += lineMm(headPt) + 1;
    for (const para of String(section.body || '').split(/\n{2,}/)) {
      for (const line of wrapToWidth(para, font, bodyPt, maxPt)) {
        ensure(lineMm(bodyPt));
        pg.text(line, margin, y, bodyPt);
        y += lineMm(bodyPt);
      }
      y += 1.5;
    }
    y += 3;
  }
}
