/**
 * Colophon line writer shared by the comic and volume PDF exports: wraps each entry inside the side margins and continues on a new page at the bottom one.
 */

import { wrapToWidth } from '../../lib/pdfTextWrap.js';

const MARGIN = 72;

/**
 * Appends the colophon page to `pdf`; `top` is the first baseline's distance
 * below the page edge. `rgb` is passed in so the PDF writer stays deferred.
 * `indent` prefixes every wrapped line of an entry.
 *
 * @returns {{ line: (text: string, style?: object) => void, gap: (points: number) => void }}
 */
export function startColophon(pdf, { rgb, pageSize: [pageW, pageH], top }) {
  const font = pdf.embedStandardFont('Helvetica');
  const fontBold = pdf.embedStandardFont('Helvetica-Bold');
  let page = pdf.addPage([pageW, pageH]);
  let cursor = pageH - top;

  return {
    line(text, { size = 11, bold = false, color = rgb(0.2, 0.2, 0.2), indent = '' } = {}) {
      const face = bold ? fontBold : font;
      const maxWidth = pageW - 2 * MARGIN - face.widthOfTextAtSize(indent, size);
      for (const wrapped of wrapToWidth(text, face, size, maxWidth)) {
        if (cursor < MARGIN) {
          page = pdf.addPage([pageW, pageH]);
          cursor = pageH - MARGIN - size;
        }
        page.drawText(`${indent}${wrapped}`, { x: MARGIN, y: cursor, size, font: face, color });
        cursor -= size + 8;
      }
    },
    gap(points) {
      cursor -= points;
    },
  };
}
