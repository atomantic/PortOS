import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pdfSnapshot, summarizePdf, textRuns } from '../../test/pdfStructure.js';
import { standardFont } from '../../lib/pdfStandardFonts.js';
import { PDF_IMAGE_FIXTURES } from '../../test/pdfImageFixtures.js';

const TEST_HOME = join(tmpdir(), `portos-volumepdf-test-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_HOME, 'images');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return { ...actual, PATHS: { ...actual.PATHS, images: FAKE_IMAGES_DIR } };
});

const readImageSpy = vi.hoisted(() => ({ hook: null }));
vi.mock('../../lib/pdfImageEmbed.js', async () => {
  const actual = await vi.importActual('../../lib/pdfImageEmbed.js');
  return {
    ...actual,
    readImageFromMedia: (filename, opts) => {
      const invoke = () => actual.readImageFromMedia(filename, opts);
      return readImageSpy.hook ? readImageSpy.hook(filename, invoke) : invoke();
    },
  };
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

  it('wraps long colophon entries and continues a long contents list on another page', async () => {
    const sentence = 'A lighthouse keeper charts the storms that took the fleet and answers every signal.';
    store.series.name = `Wayfarer\nYarns ${sentence}`;
    store.season.logline = `${sentence}\n${sentence}\t${sentence}`;
    store.issues.push(...Array.from({ length: 40 }, (_, i) => issue({
      id: `x${i}`, number: 10 + i, arcPosition: 10 + i, title: `${sentence} ${sentence}`,
    })));

    const { bytes, pageCount } = await buildVolumePdf('ser-1', 'vol-1');
    const { pages } = summarizePdf(bytes);
    expect(pageCount).toBe(pages.length);
    const colophon = pages.filter((p) => textRuns(p).length > 0);
    expect(colophon.length).toBeGreaterThan(1);

    for (const page of colophon) {
      const [, , pageW, pageH] = page.mediaBox.split(' ').map(Number);
      const runs = textRuns(page);
      for (const run of runs) {
        expect(run.x + standardFont(run.font).widthOfTextAtSize(run.text, run.size)).toBeLessThanOrEqual(pageW - 72);
        expect(run.y).toBeGreaterThanOrEqual(72);
        expect(run.y).toBeLessThan(pageH);
      }
      for (let i = 1; i < runs.length; i++) expect(runs[i].y).toBeLessThan(runs[i - 1].y);
    }
    // Contents entries keep their indent on wrapped lines too.
    const all = colophon.flatMap(textRuns);
    const first = all.findIndex((r) => r.text.startsWith('  #10 '));
    expect(all[first + 1].text).toMatch(/^ {2}\S/);
  });

  it('reads page images sequentially with peak concurrency of 1', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    let readCount = 0;
    readImageSpy.hook = async (_filename, invoke) => {
      inFlight += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      readCount += 1;
      try {
        await delay(5);
        return await invoke();
      } finally {
        inFlight -= 1;
      }
    };
    try {
      const { pageCount } = await buildVolumePdf('ser-1', 'vol-1');
      expect(pageCount).toBe(9);
      expect(readCount).toBe(8);
      expect(peakInFlight).toBe(1);
      expect(inFlight).toBe(0);
    } finally {
      readImageSpy.hook = null;
    }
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
