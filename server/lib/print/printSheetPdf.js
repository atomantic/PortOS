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
 * `largeMode`. If there is any printed back, piece sheets have a reverse
 * page (with art where available), including standalone pieces and tiles.
 */

import { ServerError } from '../errorHandler.js';
import { createPdf, rgb } from '../pdfWriter.js';
import { IMAGE_EXTS, readImageFromMedia, embedImageBytes } from '../pdfImageEmbed.js';
import { createWinAnsiTextPreparation } from '../pdfStandardFonts.js';
import { wrapToWidth } from '../pdfTextWrap.js';
import {
  PRINT_DEFAULTS, PRINT_LARGE_MODE, PRINT_PAGES_MAX, PRINT_PIECES_MAX, clampPrintMark, mmToPt, printBoxCropMarks,
  printCopyCount, printDuplexFlip, printGridCell, printGridCropMarks, printGridLayout, printHasBacks, printPaperSize, printRunCount,
  printRunSlots, printTileLayout,
} from './printLayout.js';

const GREY = rgb(0.6, 0.6, 0.6);
const MARK = rgb(0, 0, 0);
const WHITE = rgb(1, 1, 1);
const MARK_PT = 0.3;
const READ_OPTS = { subject: 'print artwork', extensions: [...IMAGE_EXTS, '.webp'] };
const EMBED_OPTS = { unsupportedCode: 'PRINT_PDF_UNSUPPORTED_IMAGE' };
// One image, and the whole sheet, stay bounded. A PNG bomb is a small file
// with a huge header; a real card render is a few megabytes.
const IMAGE_BYTES_MAX = 32 * 1024 * 1024;
const IMAGE_PIXELS_MAX = 80_000_000;
const IMAGE_TOTAL_BYTES_MAX = 256 * 1024 * 1024;

const asBuffer = (bytes) => (Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));

// PNG width and height sit in IHDR, 16 bytes into a well-formed file.
function pngPixels(bytes) {
  const buf = asBuffer(bytes);
  if (buf.length < 24 || buf[0] !== 0x89 || buf.toString('latin1', 1, 4) !== 'PNG') return null;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (!width || !height || width > 100_000 || height > 100_000) return IMAGE_PIXELS_MAX + 1;
  return width * height;
}

function assertPrintBudget(description, opts, duplex) {
  let pieces = 0;
  let pages = 0;
  for (const section of description.sections || []) {
    if (!section.items?.length) continue;
    const count = printRunCount(section.items);
    pieces += count;
    const layout = printGridLayout({
      trimWidthMm: section.widthMm, trimHeightMm: section.heightMm, paper: opts.paper, bleedMm: opts.bleedMm, marginMm: opts.marginMm,
    });
    if (!layout && duplex && printHasBacks(section)) {
      throw new ServerError(
        `"${section.label}" does not fit on the selected paper with card backs. Choose larger paper or turn Card backs off.`,
        { status: 400, code: 'PRINT_OVERSIZE_BACKS' },
      );
    }
    if (layout) {
      pages += Math.ceil(count / layout.perPage);
    } else if (opts.largeMode === PRINT_LARGE_MODE.SINGLE) {
      pages += count;
    } else {
      const tiling = printTileLayout({
        widthMm: section.widthMm, heightMm: section.heightMm, paper: opts.paper, marginMm: opts.marginMm, overlapMm: opts.overlapMm,
      });
      if (tiling.tooMany) {
        throw new ServerError(
          'A piece is too large to tile onto this paper. Choose a larger sheet or one oversize page.',
          { status: 400, code: 'PRINT_TOO_LARGE' },
        );
      }
      pages += count * tiling.tiles.length;
    }
  }
  if (duplex) pages *= 2;
  if (pieces > PRINT_PIECES_MAX || pages > PRINT_PAGES_MAX) {
    throw new ServerError(
      `This print is ${pieces} pieces (${pages} pages), over the limit of ${PRINT_PIECES_MAX} pieces and ${PRINT_PAGES_MAX} pages.`,
      { status: 400, code: 'PRINT_TOO_LARGE' },
    );
  }
}

/**
 * @returns {Promise<{ bytes: Uint8Array, pages: number, missingArt: string[], unreadableArt: string[] }>}
 */
export async function buildPrintSheetPdf(description, { readImage = (f) => readImageFromMedia(f, READ_OPTS) } = {}) {
  const opts = { ...PRINT_DEFAULTS, ...description };
  const duplex = opts.backs && (description.sections || []).some(printHasBacks);
  assertPrintBudget(description, opts, duplex);
  const pdf = createPdf();
  pdf.setTitle(opts.title || 'Print sheet');
  pdf.setCreator('PortOS');
  const font = pdf.embedStandardFont('Helvetica');
  const bold = pdf.embedStandardFont('Helvetica-Bold');
  const imageCache = new Map();
  const missingArt = new Set();
  const unreadableArt = new Set();
  const shortenedText = new Set();
  const preparation = createWinAnsiTextPreparation();
  const prepared = new Map();
  const printable = (raw) => {
    const value = String(raw ?? '');
    if (!prepared.has(value)) prepared.set(value, preparation.prepare(value));
    return prepared.get(value);
  };
  let embeddedBytes = 0;
  let budgetNoted = false;
  let pagesBuilt = 0;

  // Each gallery file is read and embedded once, however many copies use it.
  async function image(filename) {
    if (!filename) return null;
    if (!imageCache.has(filename)) {
      imageCache.set(filename, (async () => {
        try {
          let bytes = asBuffer(await readImage(filename));
          const pixels = pngPixels(bytes);
          if (bytes.length > IMAGE_BYTES_MAX || (pixels != null && pixels > IMAGE_PIXELS_MAX)) {
            throw Object.assign(new Error('image is too large to print'), { code: 'PRINT_IMAGE_TOO_LARGE' });
          }
          if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
            const { default: sharp } = await import('sharp');
            bytes = await sharp(bytes, { limitInputPixels: IMAGE_PIXELS_MAX }).png().toBuffer();
            if (bytes.length > IMAGE_BYTES_MAX) {
              throw Object.assign(new Error('converted art is too large to print'), { code: 'PRINT_IMAGE_TOO_LARGE' });
            }
          }
          if (embeddedBytes + bytes.length > IMAGE_TOTAL_BYTES_MAX) {
            if (!budgetNoted) {
              budgetNoted = true;
              console.log('🖨️ print sheet: skipped further art after the embed budget');
            }
            throw Object.assign(new Error('print image budget reached'), { code: 'PRINT_IMAGE_BUDGET' });
          }
          const embedded = await embedImageBytes(pdf, bytes, filename, EMBED_OPTS);
          embeddedBytes += bytes.length;
          return embedded;
        } catch (err) {
          if (err.code !== 'PRINT_IMAGE_BUDGET') {
            console.log(`🖨️ print sheet: skipped unreadable art ${filename} (${err.code || err.message})`);
          }
          unreadableArt.add(filename);
          return null;
        }
      })());
    }
    return imageCache.get(filename);
  }

  let lastPageSize;
  function blankReverse() {
    page(...lastPageSize);
  }

  // Page helper with a top-left millimetre origin.
  function page(widthMm, heightMm) {
    pagesBuilt += 1;
    if (pagesBuilt > PRINT_PAGES_MAX) {
      throw new ServerError(
        `This print runs past ${PRINT_PAGES_MAX} pages. Print fewer copies or a smaller piece.`,
        { status: 400, code: 'PRINT_TOO_LARGE' },
      );
    }
    lastPageSize = [widthMm, heightMm];
    const p = pdf.addPage([mmToPt(widthMm), mmToPt(heightMm)]);
    const H = heightMm;
    const box = (b) => ({ x: mmToPt(b.x), y: mmToPt(H - b.y - b.height), width: mmToPt(b.width), height: mmToPt(b.height) });
    return {
      line(m) {
        p.drawLine({ start: { x: mmToPt(m.x1), y: mmToPt(H - m.y1) }, end: { x: mmToPt(m.x2), y: mmToPt(H - m.y2) }, thickness: MARK_PT, color: MARK });
      },
      rect(b, style) { p.drawRectangle({ ...box(b), ...style }); },
      clip(b, draw) { p.withClip(box(b), draw); },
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

  // Sheet caption in the top margin. A white band keeps it readable where a
  // tight grid's crop marks reach the top, and a long name is shortened so
  // it stays on the page.
  function paintCaption(pg, pageWidthMm, text, insetMm = 0) {
    const maxMm = Math.max(8, pageWidthMm - 2 * insetMm - 4);
    let size = 7;
    let shown = printable(text);
    while (size > 5 && pg.widthMm(shown, size) > maxMm) size -= 0.5;
    if (pg.widthMm(shown, size) > maxMm) {
      while (shown.length > 1 && pg.widthMm(`${shown}...`, size) > maxMm) shown = shown.slice(0, -1);
      shown = `${shown}...`;
    }
    const width = Math.min(pg.widthMm(shown, size) + 1.2, pageWidthMm - 2 * insetMm - 3);
    const height = (size * 25.4) / 72 + 1;
    pg.rect({ x: insetMm + 1.4, y: insetMm + 0.5, width, height }, { color: WHITE });
    pg.text(shown, insetMm + 2, insetMm + 0.7, size);
  }

  function paintMarks(pg, marks, pageWidthMm, pageHeightMm) {
    for (const mark of marks) {
      const clipped = clampPrintMark(mark, pageWidthMm, pageHeightMm);
      if (clipped) pg.line(clipped);
    }
  }

  // Name and rules text over the bottom of a piece, or the name alone in an
  // outline when there is no art. Sized from the piece's short edge.
  function label(pg, trim, item, hasArt) {
    const size = Math.max(5, Math.min(14, Math.min(trim.width, trim.height) / 7));
    const pad = Math.max(1, size * 0.12);
    const maxPt = mmToPt(trim.width - 2 * pad);
    if (!hasArt) {
      pg.rect(trim, { borderColor: GREY, borderWidth: MARK_PT });
      const titleLines = wrapToWidth(printable(item.name), bold, size, maxPt);
      if (titleLines.length > 4) shortenedText.add(item.name);
      titleLines.slice(0, 4).forEach((line, i) => {
        pg.text(line, trim.x + pad, trim.y + pad + i * size * 0.45, size, bold);
      });
    }
    if (!item.text) return;
    const lines = wrapToWidth(printable(item.text), font, size * 0.8, maxPt);
    const title = hasArt ? wrapToWidth(printable(item.name), bold, size * 0.8, maxPt) : [];
    const lineMm = size * 0.8 * 0.4;
    const lineCount = Math.min(lines.length, 8) + Math.min(title.length, 2);
    const bandH = Math.min(trim.height / 2, lineCount * lineMm + 2 * pad);
    const band = { x: trim.x, y: trim.y + trim.height - bandH, width: trim.width, height: bandH };
    pg.rect(band, { color: WHITE });
    let y = band.y + pad;
    const writeLine = (line, face) => {
      if (y + lineMm > band.y + bandH - pad + 0.01) {
        shortenedText.add(item.name);
        return;
      }
      pg.text(line, band.x + pad, y, size * 0.8, face);
      y += lineMm;
    };
    if (title.length > 2 || lines.length > 8) shortenedText.add(item.name);
    for (const line of title.slice(0, 2)) writeLine(line, bold);
    for (const line of lines.slice(0, 8)) writeLine(line, font);
  }

  async function piece(pg, bleed, trim, item, imageRef) {
    const img = await image(imageRef);
    if (img) pg.art(img, bleed, bleed);
    else if (imageRef === item.imageRef) missingArt.add(item.name);
    if (imageRef === item.imageRef) label(pg, trim, item, Boolean(img));
  }

  async function gridSection(section, layout) {
    const total = printRunCount(section.items);
    const sheets = total > 0 ? Math.ceil(total / layout.perPage) : 0;
    for (let sheet = 0; sheet < sheets; sheet += 1) {
      const onPage = printRunSlots(section.items, (sheet + 1) * layout.perPage).slice(sheet * layout.perPage);
      const front = page(layout.pageWidthMm, layout.pageHeightMm);
      for (const [i, item] of onPage.entries()) {
        const cell = printGridCell(layout, i);
        await piece(front, cell.bleed, cell.trim, item, item.imageRef);
      }
      if (opts.cropMarks) paintMarks(front, printGridCropMarks(layout), layout.pageWidthMm, layout.pageHeightMm);
      paintCaption(front, layout.pageWidthMm, `${section.label} — sheet ${sheet + 1} front`);
      if (duplex && onPage.some((item) => item.backImageRef)) {
        const back = page(layout.pageWidthMm, layout.pageHeightMm);
        for (const [i, item] of onPage.entries()) {
          if (!item.backImageRef) continue;
          const cell = printGridCell(layout, i, { mirror: true });
          await piece(back, cell.bleed, cell.trim, item, item.backImageRef);
        }
        if (opts.cropMarks) paintMarks(back, printGridCropMarks(layout), layout.pageWidthMm, layout.pageHeightMm);
        paintCaption(back, layout.pageWidthMm, `${section.label} — sheet ${sheet + 1} back (print double-sided, ${printDuplexFlip(layout)})`);
      } else if (duplex) blankReverse();
    }
  }

  async function largeSection(section) {
    for (const item of section.items) {
      const copies = printCopyCount(item.copies);
      for (let n = 0; n < copies; n += 1) {
        if (opts.largeMode === PRINT_LARGE_MODE.SINGLE) {
          // One oversize page: trim plus bleed, nothing else — what a print shop expects.
          const pg = page(section.widthMm + 2 * opts.bleedMm, section.heightMm + 2 * opts.bleedMm);
          const bleed = { x: 0, y: 0, width: section.widthMm + 2 * opts.bleedMm, height: section.heightMm + 2 * opts.bleedMm };
          const trim = { x: opts.bleedMm, y: opts.bleedMm, width: section.widthMm, height: section.heightMm };
          await piece(pg, bleed, trim, item, item.imageRef);
          if (duplex) blankReverse();
          continue;
        }
        const tiling = printTileLayout({ widthMm: section.widthMm, heightMm: section.heightMm, paper: opts.paper, marginMm: opts.marginMm, overlapMm: opts.overlapMm });
        if (tiling.tooMany) {
          throw new ServerError(
            `"${item.name}" is too large to tile onto this paper. Choose a larger sheet or one oversize page.`,
            { status: 400, code: 'PRINT_TOO_LARGE' },
          );
        }
        const img = await image(item.imageRef);
        if (!img) missingArt.add(item.name);
        for (const tile of tiling.tiles) {
          const pg = page(tiling.pageWidthMm, tiling.pageHeightMm);
          const area = { x: tiling.tileInsetMm, y: tiling.tileInsetMm, width: tile.src.width, height: tile.src.height };
          // Draw the same sign-off text and artwork as a whole-piece print,
          // clipping both to this tile so assembly restores their positions.
          const whole = { x: area.x - tile.src.x, y: area.y - tile.src.y, width: section.widthMm, height: section.heightMm };
          if (img) pg.art(img, whole, area);
          pg.clip(area, () => label(pg, whole, item, Boolean(img)));
          if (opts.cropMarks) paintMarks(pg, printBoxCropMarks(area), tiling.pageWidthMm, tiling.pageHeightMm);
          paintCaption(pg, tiling.pageWidthMm, `${item.name} — tile ${tile.label} of ${tiling.rows}×${tiling.cols} (overlap ${tiling.overlapMm} mm)`, tiling.marginMm);
          if (duplex) blankReverse();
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
  if (sections.length) {
    rulebookPages(
      sections.map((s) => ({ title: printable(s.title), body: printable(s.body) })),
      page, { ...opts, title: printable(opts.title) }, { font, bold },
    );
  }

  if (pdf.getPageCount() === 0) page(printPaperSize(opts.paper).widthMm, printPaperSize(opts.paper).heightMm).text('Nothing to print.', 20, 20, 12);
  return {
    bytes: await pdf.save(), pages: pdf.getPageCount(), missingArt: [...missingArt], unreadableArt: [...unreadableArt],
    textSubstitutions: preparation.summarize(), shortenedText: [...shortenedText],
  };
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
