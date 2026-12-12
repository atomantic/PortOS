import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import sharp from 'sharp';

const files = vi.hoisted(() => ({ dir: '' }));
vi.mock('../../lib/pathSafety.js', async (importOriginal) => ({
  ...(await importOriginal()),
  resolveImageInputPath: (path) => (basename(path).startsWith('sheet-') ? join(files.dir, basename(path)) : null),
}));

const { COMPARISON_HALF_ROLE, COMPARISON_SHEET_ROLE, publishComparisonSheet, buildCharacterComparisonSheetPrompt } = await import('./catalogComparisonSheet.js');

// A catalog that accepts every attach, for the cases that only watch the cut.
const openDb = { getIngredient: async (id) => ({ id }), listMediaForIngredient: async () => [], attachGeneratedMedia: async () => ({ attached: true }) };

// Left half red, right half blue, so a cut one column off shows in the pixels.
async function writeSheet(name, width, height = 8) {
  const centre = Math.floor(width / 2);
  const half = (w, background) => sharp({ create: { width: w, height, channels: 3, background } }).png().toBuffer();
  await sharp({ create: { width, height, channels: 3, background: '#000000' } })
    .composite([{ input: await half(centre, '#ff0000'), left: 0, top: 0 }, { input: await half(width - centre, '#0000ff'), left: centre, top: 0 }])
    .png().toFile(join(files.dir, name));
}

const describeHalf = async (base64) => {
  const buffer = Buffer.from(base64, 'base64');
  const { width, height } = await sharp(buffer).metadata();
  const { data } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const pixel = (x) => [...data.subarray(x * 3, x * 3 + 3)];
  return { width, height, first: pixel(0), last: pixel(width - 1) };
};

describe('comparison sheet', () => {
  beforeAll(async () => { files.dir = await mkdtemp(join(tmpdir(), 'comparison-sheet-')); });
  afterAll(async () => { await rm(files.dir, { recursive: true, force: true }); });

  // The halves are the solo references: a cut off the centre column would put
  // a sliver of the other character on one of them.
  it('cuts a sheet at its exact vertical centre, giving an odd column to the right half', async () => {
    const saved = [];
    const saveImage = async (base64) => { saved.push(await describeHalf(base64)); return { filename: `half-${saved.length}.png` }; };
    const cut = (filename) => publishComparisonSheet({ ingredientId: 'a', partnerId: 'b', filename }, { db: openDb, saveImage });
    await writeSheet('sheet-even.png', 20);
    expect(await cut('sheet-even.png')).toEqual({ partner: 'b', left: 'half-1.png', right: 'half-2.png' });
    expect(saved[0]).toEqual({ width: 10, height: 8, first: [255, 0, 0], last: [255, 0, 0] });
    expect(saved[1]).toEqual({ width: 10, height: 8, first: [0, 0, 255], last: [0, 0, 255] });
    await writeSheet('sheet-odd.png', 21);
    await cut('sheet-odd.png');
    expect(saved.slice(2).map((half) => half.width)).toEqual([10, 11]);
    await expect(cut('missing.png')).rejects.toMatchObject({ status: 404 });
  });

  it('keeps both ruler columns and their floor marks when splitting at the blank gutter', async () => {
    const width = 200;
    const height = 100;
    // Two synthetic standing views, a shared floor y=90, and a blank 8px seam.
    // The blue bars beside the ticks represent the labels extending toward it.
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect width="200" height="100" fill="#ffffff"/>
      <path fill="#444444" d="M62 35h12v55H62z M126 45h12v45h-12z"/>
      <path fill="#000000" d="M82 10h2v81h-2z M116 10h2v81h-2z M82 90h8v2h-8z M110 90h8v2h-8z"/>
      <path fill="#0000ff" d="M88 12h8v2h-8z M88 35h8v2h-8z M104 12h8v2h-8z M104 45h8v2h-8z"/>
    </svg>`;
    await sharp(Buffer.from(svg)).png().toFile(join(files.dir, 'sheet-rulers.png'));
    const saved = [];
    const saveImage = async (base64) => {
      saved.push(await sharp(Buffer.from(base64, 'base64')).removeAlpha().raw().toBuffer({ resolveWithObject: true }));
      return { filename: `ruler-half-${saved.length}.png` };
    };
    await publishComparisonSheet({ ingredientId: 'a', partnerId: 'b', filename: 'sheet-rulers.png' }, { db: openDb, saveImage });
    expect(saved.map(({ info }) => [info.width, info.height])).toEqual([[100, 100], [100, 100]]);
    const pixel = (half, x, y) => [...half.data.subarray((y * half.info.width + x) * 3, (y * half.info.width + x) * 3 + 3)];
    const [left, right] = saved;
    for (const [half, body, label, floor, seam, y] of [[left, 65, 95, 83, 99, 35], [right, 30, 4, 16, 0, 45]]) {
      expect(pixel(half, body, 70)).toEqual([68, 68, 68]);
      expect(pixel(half, label, 12)).toEqual([0, 0, 255]);
      expect(pixel(half, label, y)).toEqual([0, 0, 255]);
      expect(pixel(half, floor, 90)).toEqual([0, 0, 0]);
      expect(pixel(half, seam, 90)).toEqual([255, 255, 255]);
    }
  });

  // Three images from one render: the whole sheet on the partner too, and each
  // record's own half. A repeated completion must not cut and file them twice.
  it('files the shared sheet on the partner and one half on each record, once', async () => {
    await writeSheet('sheet-pair.png', 20);
    const rows = [];
    const db = {
      getIngredient: async (id) => (id === 'gone' ? null : { id }),
      listMediaForIngredient: async (id) => rows.filter((row) => row.ingredientId === id)
        .map((row) => ({ ...row, library: { derivedFrom: { mediaKey: row.derivedFrom } } })),
      attachGeneratedMedia: async (ingredientId, mediaKey, options) => {
        if (rows.some((row) => row.ingredientId === ingredientId && row.mediaKey === mediaKey)) return { attached: false };
        rows.push({ ingredientId, mediaKey, role: options.role, kind: options.kind, derivedFrom: options.library?.derivedFrom?.mediaKey ?? null, comparedWith: options.library?.comparedWith ?? null });
        return { attached: true };
      },
    };
    let n = 0;
    const saveImage = async () => ({ filename: `half-${++n}.png` });
    const input = { ingredientId: 'a', partnerId: 'b', filename: 'sheet-pair.png' };
    expect(await publishComparisonSheet(input, { db, saveImage })).toEqual({ partner: 'b', left: 'half-1.png', right: 'half-2.png' });
    expect(rows).toEqual([
      { ingredientId: 'b', mediaKey: 'sheet-pair.png', role: COMPARISON_SHEET_ROLE, kind: 'reference', derivedFrom: null, comparedWith: null },
      { ingredientId: 'a', mediaKey: 'half-1.png', role: COMPARISON_HALF_ROLE, kind: 'reference', derivedFrom: 'sheet-pair.png', comparedWith: null },
      { ingredientId: 'b', mediaKey: 'half-2.png', role: COMPARISON_HALF_ROLE, kind: 'reference', derivedFrom: 'sheet-pair.png', comparedWith: null },
    ]);
    expect(await publishComparisonSheet(input, { db, saveImage })).toBeNull();
    expect(await publishComparisonSheet({ ...input, partnerId: 'gone' }, { db, saveImage })).toBeNull();
    expect(await publishComparisonSheet({ ...input, partnerId: 'a' }, { db, saveImage })).toBeNull();
    expect(rows).toHaveLength(3);

    // An edited sheet keeps its lineage on the partner's copy, and its halves come from the edit.
    await writeSheet('sheet-edit.png', 20);
    await publishComparisonSheet({ ...input, filename: 'sheet-edit.png', derivedFrom: { mediaKey: 'sheet-pair.png', kind: 'reference' } }, { db, saveImage });
    expect(rows.slice(3).map((row) => [row.ingredientId, row.mediaKey, row.derivedFrom])).toEqual([
      ['b', 'sheet-edit.png', 'sheet-pair.png'], ['a', 'half-3.png', 'sheet-edit.png'], ['b', 'half-4.png', 'sheet-edit.png'],
    ]);
  });

  it.each(['split', 'right-save', 'right-attach', 'right-attach-committed'])('finishes missing halves after a failed %s without duplicating the completed half', async (failure) => {
    await writeSheet('sheet-retry.png', 20);
    const rows = [];
    let fail = true;
    const db = {
      getIngredient: async (id) => ({ id }),
      listMediaForIngredient: async (id) => rows.filter((row) => row.ingredientId === id),
      attachGeneratedMedia: async (ingredientId, mediaKey, options) => {
        if (fail && failure === 'right-attach' && ingredientId === 'b' && options.role === COMPARISON_HALF_ROLE) throw new Error('attach failed');
        if (rows.some((row) => row.ingredientId === ingredientId && row.mediaKey === mediaKey)) return { attached: false };
        rows.push({ ingredientId, mediaKey, ...options });
        if (fail && failure === 'right-attach-committed' && ingredientId === 'b' && options.role === COMPARISON_HALF_ROLE) throw new Error('attach acknowledgement failed');
        return { attached: true };
      },
    };
    let n = 0;
    const gallery = new Set();
    const saveImage = async () => {
      if (fail && (failure === 'split' || (failure === 'right-save' && n === 1))) throw new Error('split failed');
      const filename = `retry-half-${++n}.png`;
      gallery.add(filename);
      return { filename };
    };
    const deleteImage = async (filename) => { gallery.delete(filename); };
    const input = { ingredientId: 'a', partnerId: 'b', filename: 'sheet-retry.png' };
    await expect(publishComparisonSheet(input, { db, saveImage, deleteImage })).rejects.toThrow('failed');
    const completedLeft = rows.find((row) => row.ingredientId === 'a');
    if (failure !== 'split') expect(completedLeft?.mediaKey).toBe('retry-half-1.png');
    expect([...gallery].sort()).toEqual(rows.filter((row) => row.role === COMPARISON_HALF_ROLE).map((row) => row.mediaKey).sort());
    fail = false;
    await publishComparisonSheet(input, { db, saveImage, deleteImage });
    expect(rows).toHaveLength(3);
    expect(rows.filter((row) => row.role === COMPARISON_HALF_ROLE).map((row) => row.ingredientId).sort()).toEqual(['a', 'b']);
    if (completedLeft) expect(rows.find((row) => row.ingredientId === 'a')).toBe(completedLeft);
    expect([...gallery].sort()).toEqual(rows.filter((row) => row.role === COMPARISON_HALF_ROLE).map((row) => row.mediaKey).sort());
    const saved = n;
    expect(await publishComparisonSheet(input, { db, saveImage, deleteImage })).toBeNull();
    expect(n).toBe(saved);
  });

  // An image model told only "even ticks, a little above the taller person"
  // drew uneven marks and heads above their stated heights; the rulers' range
  // and the standing height labels stay on the same imperial scale.
  it('states each ruler as whole equal intervals reaching past the taller person', () => {
    const person = (name, height) => ({ name, ...(height ? { stats: [{ label: 'Height', value: height }] } : {}) });
    const sheet = (a, b) => buildCharacterComparisonSheetPrompt(null, a, b).prompt;
    const feet = sheet(person('Example Lead', '5 ft 6 in'), person('Example Partner', '6 ft'));
    expect(feet).toContain('from 0 ft at the shared floor line to 7 ft');
    expect(feet).toContain('7 equal one-foot intervals');
    expect(feet).toContain('"Example Lead: 5 ft 6 in" label at 5.5 of the 7 intervals');
    expect(feet).toContain('"Example Partner: 6 ft" label at 6 of the 7 intervals');
    const metric = sheet(person('Example Lead', '180 cm'), person('Example Partner', '165 cm'));
    expect(metric).toContain('from 0 ft at the shared floor line to 7 ft');
    expect(metric).toContain('"Example Lead: 5 ft 11 in"');
    expect(metric).toContain('"Example Partner: 5 ft 5 in"');
    expect(sheet(person('Example Lead'), person('Example Partner'))).not.toContain('Standing height labels:');
  });
});
