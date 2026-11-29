import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'fs/promises';
import { join } from 'path';
import { tmpdir } from 'os';
import { pdfSnapshot, summarizePdf } from '../../test/pdfStructure.js';
import { PDF_IMAGE_FIXTURES } from '../../test/pdfImageFixtures.js';

const TEST_HOME = join(tmpdir(), `portos-volumepdf-test-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_HOME, 'images');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return { ...actual, PATHS: { ...actual.PATHS, images: FAKE_IMAGES_DIR } };
});

// Capture-only (#20675): the parity snapshot below is recorded from
// @cantoo/pdf-lib, saved with a classic xref table so test/pdfStructure.js can
// read it. Removed when the owned writer replaces the library.
vi.mock('@cantoo/pdf-lib', async (importOriginal) => {
  const lib = await importOriginal();
  const { save } = lib.PDFDocument.prototype;
  lib.PDFDocument.prototype.save = function saveClassic(options = {}) {
    return save.call(this, { ...options, useObjectStreams: false });
  };
  return lib;
});

const store = vi.hoisted(() => ({ series: null, season: null, issues: [] }));
vi.mock('./series.js', () => ({ getSeries: async () => structuredClone(store.series) }));
vi.mock('./seasons.js', () => ({ getSeason: async () => structuredClone(store.season) }));
vi.mock('./issues.js', () => ({ listIssues: async () => structuredClone(store.issues) }));

const { buildVolumePdf, ERR_NO_VOLUME_COVER, ERR_NO_RENDERED_ISSUES } = await import('./volumePdf.js');

const NAMES = Object.keys(PDF_IMAGE_FIXTURES);
const issue = (over) => ({ id: 'i', seriesId: 'ser-1', seasonId: 'vol-1', number: 1, title: 'Untitled', stages: {}, ...over });

beforeEach(async () => {
  await mkdir(FAKE_IMAGES_DIR, { recursive: true });
  for (const name of NAMES) await writeFile(join(FAKE_IMAGES_DIR, name), PDF_IMAGE_FIXTURES[name]);
  store.series = { id: 'ser-1', name: 'Wayfarer Yarns', logline: 'Tales “told” twice.' };
  store.season = {
    id: 'vol-1', number: 2, title: 'Avalon — Away',
    logline: 'Ships, storms\tand a lighthouse.',
    cover: { finalImage: { filename: 'rgb8.png' } },
    backCover: { filename: 'cmyk.jpg' },
  };
  store.issues = [
    issue({
      id: 'b', number: 2, arcPosition: 1, title: 'Second, placed first',
      stages: { comicPages: { cover: { filename: 'rgb.jpg' }, pages: [{ filename: 'rgba8-alpha.png' }, { filename: '' }] } },
    }),
    issue({
      id: 'a', number: 1, arcPosition: 2, title: 'Complete',
      stages: {
        comicPages: {
          cover: { proofImage: { filename: 'palette4-trns.png' } },
          pages: [{ finalImage: { filename: 'rgb16-interlaced.png' } }, { filename: 'gray-alpha8.png' }],
          backCover: { filename: 'gray-progressive.jpg' },
        },
      },
    }),
    issue({ id: 'c', number: 3, title: 'Unplaced and empty' }),
    issue({ id: 'z', seasonId: 'vol-9', number: 9, title: 'Another volume', stages: { comicPages: { pages: [{ filename: 'gray1.png' }] } } }),
  ];
});

afterEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true }).catch(() => {});
});

describe('buildVolumePdf', () => {
  it('assembles the volume cover, issues in arc order, the volume back cover and a colophon', async () => {
    const { pageCount, filename, issueManifest } = await buildVolumePdf('ser-1', 'vol-1');
    // vol cover + issue b (cover + 1 page) + issue a (cover + 2 pages + back) + vol back + colophon
    expect(pageCount).toBe(9);
    expect(filename).toBe('wayfarer-yarns-vol-02-avalon-away.pdf');
    expect(issueManifest.map((m) => [m.number, m.renderedSlots, m.totalSlots])).toEqual([[2, 2, 3], [1, 4, 4], [3, 0, 0]]);
  });

  it('omits the colophon on request', async () => {
    const { bytes, pageCount } = await buildVolumePdf('ser-1', 'vol-1', { includeColophon: false, size: 'tabloid' });
    expect(pageCount).toBe(8);
    const { pages } = summarizePdf(bytes);
    expect(pages).toHaveLength(8);
    expect(new Set(pages.map((p) => p.mediaBox))).toEqual(new Set(['0 0 792 1224']));
  });

  it('refuses a volume without a rendered front cover', async () => {
    store.season.cover = null;
    await expect(buildVolumePdf('ser-1', 'vol-1')).rejects.toMatchObject({ code: ERR_NO_VOLUME_COVER });
  });

  it('refuses a volume whose only rendered art is the front cover', async () => {
    store.season.backCover = null;
    store.issues = [];
    await expect(buildVolumePdf('ser-1', 'vol-1')).rejects.toMatchObject({ code: ERR_NO_RENDERED_ISSUES });
  });

  it('skips art that fails to load or embed and still ships the rest', async () => {
    await writeFile(join(FAKE_IMAGES_DIR, 'rgb.jpg'), Buffer.from('not a jpeg at all'));
    await rm(join(FAKE_IMAGES_DIR, 'gray-alpha8.png'));
    const { pageCount } = await buildVolumePdf('ser-1', 'vol-1');
    expect(pageCount).toBe(7);
  });

  // Recorded from @cantoo/pdf-lib before the owned writer replaced it (#20675).
  it('matches the recorded page, image, soft-mask and text structure', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-29T08:09:10Z') });
    try {
      const { bytes } = await buildVolumePdf('ser-1', 'vol-1', { size: 'a4' });
      await expect(pdfSnapshot(bytes)).toMatchFileSnapshot('./__snapshots__/volumePdf.parity.json');
    } finally {
      vi.useRealTimers();
    }
  });
});
