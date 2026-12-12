import { describe, expect, it } from 'vitest';
import { buildPrintSheetPdf } from './printSheetPdf.js';
import { mmToPt } from './printLayout.js';
import { summarizePdf, textRuns } from '../../test/pdfStructure.js';
import { PDF_IMAGE_FIXTURES } from '../../test/pdfImageFixtures.js';

const art = { 'front.png': PDF_IMAGE_FIXTURES['rgb8.png'], 'back.png': PDF_IMAGE_FIXTURES['rgb8.png'] };
const readImage = async (name) => {
  if (!art[name]) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  return art[name];
};
const build = (description) => buildPrintSheetPdf({ paper: 'letter', title: 'Test game', ...description }, { readImage });
const card = (over = {}) => ({ name: 'Gold', text: '', imageRef: 'front.png', backImageRef: 'back.png', copies: 1, ...over });
const letter = '0 0 612 792';

describe('print sheet PDF', () => {
  it('prints cards nine to a Letter sheet, each front followed by its back', async () => {
    const { bytes, pages, missingArt } = await build({ sections: [{ label: 'Cards', widthMm: 63, heightMm: 88, items: [card({ copies: 10 })] }] });
    const summary = summarizePdf(bytes);
    expect(pages).toBe(4); // 10 cards → 2 sheets, each with a back page
    expect(summary.pages[0].mediaBox).toBe(letter);
    expect(summary.pages[0].runs.filter((r) => r.startsWith('image'))).toHaveLength(9);
    expect(summary.pages[3].runs.filter((r) => r.startsWith('image'))).toHaveLength(1);
    expect(textRuns(summary.pages[1]).some((t) => t.text.includes('back'))).toBe(true);
    expect(missingArt).toEqual([]);
  });

  it('places the back of the first card behind it on a long-edge flip', async () => {
    const { bytes } = await build({ cropMarks: false, sections: [{ label: 'Cards', widthMm: 63, heightMm: 88, items: [card()] }] });
    const [front, back] = summarizePdf(bytes).pages;
    const x = (run) => Number(run.match(/@([^,]+),/)[1]);
    const w = (run) => Number(run.match(/^image ([^x]+)x/)[1]);
    const f = front.runs.find((r) => r.startsWith('image'));
    const b = back.runs.find((r) => r.startsWith('image'));
    const pageWidth = Number(front.mediaBox.split(' ')[2]);
    expect(x(b)).toBeCloseTo(pageWidth - x(f) - w(f), 3);
  });

  it('skips back pages when backs are off or no card has one', async () => {
    const off = await build({ backs: false, sections: [{ label: 'Cards', widthMm: 63, heightMm: 88, items: [card()] }] });
    const none = await build({ sections: [{ label: 'Cards', widthMm: 63, heightMm: 88, items: [card({ backImageRef: null })] }] });
    expect([off.pages, none.pages]).toEqual([1, 1]);
  });

  it('prints a piece without art as a labelled outline and reports it', async () => {
    const { bytes, missingArt, unreadableArt } = await build({ sections: [{ label: 'Cards', widthMm: 63, heightMm: 88, items: [card({ name: 'Storm', imageRef: 'gone.png', backImageRef: null })] }] });
    expect(missingArt).toEqual(['Storm']);
    expect(unreadableArt).toEqual(['gone.png']);
    expect(textRuns(summarizePdf(bytes).pages[0]).map((t) => t.text)).toContain('Storm');
  });

  it('tiles a board larger than the paper, or prints it on one oversize page', async () => {
    const board = { label: 'Board', widthMm: 500, heightMm: 500, items: [{ name: 'Main board', text: '', imageRef: 'front.png', copies: 1 }] };
    const tiled = await build({ sections: [board] });
    expect(tiled.pages).toBeGreaterThan(4);
    expect(textRuns(summarizePdf(tiled.bytes).pages[0]).some((t) => t.text.includes('tile A1'))).toBe(true);
    const single = await build({ largeMode: 'single', bleedMm: 3, sections: [board] });
    expect(single.pages).toBe(1);
    expect(summarizePdf(single.bytes).pages[0].mediaBox).toBe(`0 0 ${Number(mmToPt(506).toFixed(4))} ${Number(mmToPt(506).toFixed(4))}`);
  });

  it('flows the rulebook onto its own pages', async () => {
    const body = Array.from({ length: 200 }, (_, i) => `Rule sentence ${i}.`).join(' ');
    const { bytes, pages } = await build({ sections: [], rulebook: [{ title: 'Setup', body }, { title: 'Scoring', body: 'Most points wins.' }] });
    expect(pages).toBeGreaterThanOrEqual(1);
    const text = summarizePdf(bytes).pages.flatMap((p) => textRuns(p).map((t) => t.text));
    expect(text).toEqual(expect.arrayContaining(['Test game', 'Setup', 'Scoring', 'Most points wins.']));
  });
});
