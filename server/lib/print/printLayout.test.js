import { describe, expect, it } from 'vitest';
import {
  PRINT_CARD_TRIMS, PRINT_COPIES_MAX, clampPrintMark, printCopyCount, printDpi, printGridCell, printReadiness, printGridCropMarks,
  printGridLayout, printGridPages, printRunCount, printTileLayout,
} from './printLayout.js';

const poker = { trimWidthMm: PRINT_CARD_TRIMS.poker.widthMm, trimHeightMm: PRINT_CARD_TRIMS.poker.heightMm };

describe('card imposition', () => {
  it('fits nine poker cards on a Letter sheet at the home defaults, centered', () => {
    const layout = printGridLayout({ ...poker, paper: 'letter' });
    expect([layout.cols, layout.rows, layout.perPage, layout.landscape]).toEqual([3, 3, 9, false]);
    const left = layout.originXMm;
    const right = layout.pageWidthMm - (layout.originXMm + layout.cols * layout.cellWidthMm);
    expect(left).toBeCloseTo(right, 6);
    expect(printGridPages(layout, 54)).toBe(6);
  });

  it('turns the sheet when more pieces fit landscape', () => {
    // 120 × 70 on Letter: 1 × 3 portrait, 2 × 2 landscape.
    const layout = printGridLayout({ trimWidthMm: 120, trimHeightMm: 70, paper: 'letter', bleedMm: 0, marginMm: 10 });
    expect([layout.landscape, layout.perPage]).toEqual([true, 4]);
  });

  it('print-shop bleed fits fewer cards and keeps each cell at trim plus bleed', () => {
    const layout = printGridLayout({ ...poker, paper: 'a4', bleedMm: 3, marginMm: 10 });
    expect(layout.perPage).toBeLessThan(9);
    expect([layout.cellWidthMm, layout.cellHeightMm]).toEqual([69, 94]);
  });

  it('mirrors columns on the back so each back lands behind its front', () => {
    const layout = printGridLayout({ ...poker, paper: 'letter' });
    const front = printGridCell(layout, 0);
    const back = printGridCell(layout, 0, { mirror: true });
    // Flipping the sheet on its long edge maps x to (page width - x - width).
    expect(back.trim.x).toBeCloseTo(layout.pageWidthMm - front.trim.x - front.trim.width, 6);
    expect(back.trim.y).toBe(front.trim.y);
  });

  it('puts crop marks at every trim edge, outside the art', () => {
    const layout = printGridLayout({ ...poker, paper: 'letter', bleedMm: 3 });
    const marks = printGridCropMarks(layout);
    const blockTop = layout.originYMm;
    const verticalsAbove = marks.filter((m) => m.x1 === m.x2 && m.y2 <= blockTop);
    expect(verticalsAbove).toHaveLength(layout.cols * 2);
    const cell = printGridCell(layout, 0);
    expect(verticalsAbove.map((m) => m.x1)).toContain(cell.trim.x);
  });

  it('returns no grid for a piece larger than the paper', () => {
    expect(printGridLayout({ trimWidthMm: 500, trimHeightMm: 500, paper: 'letter' })).toBeNull();
  });
});

describe('board tiling', () => {
  it('covers the whole board with overlapping tiles', () => {
    const tiling = printTileLayout({ widthMm: 500, heightMm: 500, paper: 'letter', marginMm: 10, overlapMm: 10 });
    expect(tiling.tiles.length).toBe(tiling.rows * tiling.cols);
    const last = tiling.tiles.at(-1);
    expect(last.src.x + last.src.width).toBeCloseTo(500, 6);
    expect(last.src.y + last.src.height).toBeCloseTo(500, 6);
    const [a, b] = tiling.tiles;
    expect(a.src.x + a.src.width - b.src.x).toBeCloseTo(10, 6);
    expect(tiling.tiles.map((t) => t.label).slice(0, 2)).toEqual(['A1', 'A2']);
    expect(tiling.tooMany).toBe(false);
  });

  it('refuses to build a tile list that would not fit in memory', () => {
    const tiling = printTileLayout({ widthMm: 100_000, heightMm: 100_000, paper: 'letter' });
    expect(tiling.tooMany).toBe(true);
    expect(tiling.tiles).toEqual([]);
  });
});

describe('print copy counts', () => {
  it('caps a stack and ignores a negative count', () => {
    expect(printCopyCount(undefined)).toBe(1);
    expect(printCopyCount(PRINT_COPIES_MAX + 50)).toBe(PRINT_COPIES_MAX);
    expect(printCopyCount(-3)).toBe(0);
    expect(printRunCount([{ copies: 2 }, { copies: -1 }, {}])).toBe(3);
  });
});

describe('crop marks on a tight sheet', () => {
  it('clamps a mark that runs off the page back onto it', () => {
    expect(clampPrintMark({ x1: 10, y1: -2, x2: 10, y2: 4 }, 200, 280)).toEqual({ x1: 10, x2: 10, y1: 0, y2: 4 });
    expect(clampPrintMark({ x1: -8, y1: 3, x2: -1, y2: 3 }, 200, 280)).toBeNull();
    const layout = printGridLayout({ ...poker, paper: 'letter', bleedMm: 2.8, marginMm: 5 });
    const offPage = printGridCropMarks(layout).some((mark) => mark.x1 < 0 || mark.y1 < 0 || mark.x2 < 0 || mark.y2 < 0);
    expect(offPage).toBe(true);
    const clamped = printGridCropMarks(layout).map((mark) => clampPrintMark(mark, layout.pageWidthMm, layout.pageHeightMm)).filter(Boolean);
    expect(clamped.length).toBeGreaterThan(0);
    expect(clamped.every((mark) => mark.x1 >= 0 && mark.y1 >= 0 && mark.x2 <= layout.pageWidthMm && mark.y2 <= layout.pageHeightMm)).toBe(true);
  });
});

describe('print resolution', () => {
  it('reports the lower axis dpi at printed size', () => {
    expect(printDpi({ pixelWidth: 1102, pixelHeight: 1536, widthMm: 63, heightMm: 88 })).toBe(443);
    expect(printDpi({ pixelWidth: 1536, pixelHeight: 1536, widthMm: 500, heightMm: 500 })).toBe(78);
    expect(printDpi({ pixelWidth: 0, pixelHeight: 10, widthMm: 1, heightMm: 1 })).toBeNull();
  });
});

describe('print readiness', () => {
  it('names pieces with no art, soft art and missing backs', () => {
    const readiness = printReadiness({
      sections: [
        { widthMm: 63, heightMm: 88, items: [
          { name: 'Gold', imageRef: 'g.png', backImageRef: 'b.png', pixelWidth: 1104, pixelHeight: 1536 },
          { name: 'Storm', imageRef: 's.png', backImageRef: null, pixelWidth: 1104, pixelHeight: 1536 },
          { name: 'Calm', imageRef: null, backImageRef: 'b.png' },
        ] },
        { widthMm: 500, heightMm: 500, items: [{ name: 'Board', imageRef: 'board.png', pixelWidth: 1536, pixelHeight: 1536 }] },
      ],
    });
    expect(readiness).toEqual({ missingArt: ['Calm'], lowRes: [{ name: 'Board', dpi: 78 }], missingBacks: ['Storm'], cappedCopies: [] });
  });

  it('warns about a backless roster and truncated copies independently of face art', () => {
    const readiness = printReadiness({ sections: [{ kind: 'card', items: [{ name: 'Storm', copies: PRINT_COPIES_MAX + 1 }] }] });
    expect(readiness).toMatchObject({ missingBacks: ['Storm'], cappedCopies: ['Storm'], missingArt: ['Storm'] });
  });
});
