import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { pdfSnapshot, summarizePdf, textRuns } from '../../test/pdfStructure.js';
import { standardFont } from '../../lib/pdfStandardFonts.js';
import { PDF_IMAGE_FIXTURES } from '../../test/pdfImageFixtures.js';

const TEST_HOME = join(tmpdir(), `portos-comicpdf-test-${process.pid}-${Date.now()}`);
const FAKE_IMAGES_DIR = join(TEST_HOME, 'images');

vi.mock('../../lib/fileUtils.js', async () => {
  const actual = await vi.importActual('../../lib/fileUtils.js');
  return {
    ...actual,
    PATHS: { ...actual.PATHS, images: FAKE_IMAGES_DIR },
  };
});

// 1×1 RGBA PNG holding one fully transparent pixel.
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const mockIssue = {
  id: 'iss-test',
  seriesId: 'ser-test',
  number: 3,
  title: 'The Brass Key',
  stages: {
    comicPages: {
      cover: { filename: 'cover.png' },
      pages: [
        { filename: 'page1.png' },
        { filename: 'page2.png' },
      ],
    },
  },
};

const mockSeries = {
  id: 'ser-test',
  name: 'Bone Walker',
  logline: 'A cult, a city, a child.',
};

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

const getIssueMock = vi.fn(async () => structuredClone(mockIssue));
const getSeriesMock = vi.fn(async () => structuredClone(mockSeries));
vi.mock('./issues.js', () => ({
  getIssue: (...a) => getIssueMock(...a),
  VISUAL_STAGE_IDS: ['comicPages', 'storyboards', 'episodeVideo'],
  STAGE_IDS: ['idea', 'prose', 'comicScript', 'teleplay', 'comicPages', 'storyboards', 'episodeVideo'],
}));
vi.mock('./series.js', () => ({
  getSeries: (...a) => getSeriesMock(...a),
}));

const { buildComicPdf, PAGE_SIZES, DEFAULT_PAGE_SIZE, ERR_NO_RENDERED_PAGES } = await import('./comicPdf.js');

beforeEach(async () => {
  await mkdir(FAKE_IMAGES_DIR, { recursive: true });
  await writeFile(join(FAKE_IMAGES_DIR, 'cover.png'), TINY_PNG);
  await writeFile(join(FAKE_IMAGES_DIR, 'page1.png'), TINY_PNG);
  await writeFile(join(FAKE_IMAGES_DIR, 'page2.png'), TINY_PNG);
  getIssueMock.mockClear();
  getSeriesMock.mockClear();
});

afterEach(async () => {
  await rm(TEST_HOME, { recursive: true, force: true }).catch(() => {});
});

describe('PAGE_SIZES catalog', () => {
  it('exposes the three named paper sizes with non-zero dimensions', () => {
    expect(Object.keys(PAGE_SIZES)).toEqual(['us-letter', 'a4', 'tabloid']);
    for (const k of Object.keys(PAGE_SIZES)) {
      expect(PAGE_SIZES[k].width).toBeGreaterThan(0);
      expect(PAGE_SIZES[k].height).toBeGreaterThan(0);
    }
  });

  it('DEFAULT_PAGE_SIZE is a valid catalog key', () => {
    expect(PAGE_SIZES[DEFAULT_PAGE_SIZE]).toBeTruthy();
  });
});

describe('buildComicPdf — happy path', () => {
  it('produces a PDF with cover + 2 pages + colophon = 4 pages', async () => {
    const { bytes, pageCount, filename } = await buildComicPdf('iss-test');
    expect(pageCount).toBe(4);
    expect(filename).toBe('bone-walker-03-the-brass-key.pdf');
    expect(bytes.length).toBeGreaterThan(100);
    expect(Buffer.from(bytes).subarray(0, 4).toString()).toBe('%PDF');
  });

  it('omits the colophon when includeColophon=false', async () => {
    const { pageCount } = await buildComicPdf('iss-test', { includeColophon: false });
    expect(pageCount).toBe(3);
  });

  it('omits the cover when includeCover=false', async () => {
    const { pageCount } = await buildComicPdf('iss-test', { includeCover: false });
    expect(pageCount).toBe(3); // 2 pages + colophon
  });

  it('falls back to default size for unknown size keys', async () => {
    const a4 = await buildComicPdf('iss-test', { size: 'a4' });
    const fallback = await buildComicPdf('iss-test', { size: 'not-a-size' });
    expect(a4.pageCount).toBe(fallback.pageCount);
  });

  it('skips pages whose file is missing but still produces the PDF', async () => {
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      stages: {
        comicPages: {
          cover: { filename: 'cover.png' },
          pages: [
            { filename: 'page1.png' },
            { filename: 'does-not-exist.png' },
          ],
        },
      },
    });
    const { pageCount } = await buildComicPdf('iss-test');
    expect(pageCount).toBe(3); // cover + page1 + colophon — page2 (missing) skipped
  });

  it('uses series name + issue number in the filename when no title', async () => {
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      title: '',
    });
    const { filename } = await buildComicPdf('iss-test');
    expect(filename).toBe('bone-walker-03.pdf');
  });

  it('appends backCover after pages (cover → pages → back → colophon)', async () => {
    await writeFile(join(FAKE_IMAGES_DIR, 'back.png'), TINY_PNG);
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      stages: {
        comicPages: {
          cover: { filename: 'cover.png' },
          pages: [{ filename: 'page1.png' }, { filename: 'page2.png' }],
          backCover: { filename: 'back.png' },
        },
      },
    });
    const { pageCount } = await buildComicPdf('iss-test');
    expect(pageCount).toBe(5); // cover + 2 pages + back + colophon
  });

  it('omits the back cover when includeBackCover=false', async () => {
    await writeFile(join(FAKE_IMAGES_DIR, 'back.png'), TINY_PNG);
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      stages: {
        comicPages: {
          cover: { filename: 'cover.png' },
          pages: [{ filename: 'page1.png' }],
          backCover: { filename: 'back.png' },
        },
      },
    });
    const { pageCount } = await buildComicPdf('iss-test', { includeBackCover: false });
    expect(pageCount).toBe(3); // cover + page1 + colophon — back skipped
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
      const { pageCount } = await buildComicPdf('iss-test');
      expect(pageCount).toBe(4);
      expect(readCount).toBe(3);
      expect(peakInFlight).toBe(1);
      expect(inFlight).toBe(0);
    } finally {
      readImageSpy.hook = null;
    }
  });
});

describe('buildComicPdf — embedded-image contract', () => {
  // `drawImage` is the only API in this pipeline that carries binary payloads
  // into the PDF, so it is the one path a writer change can regress while every
  // page-count assertion above still passes. A writer that silently dropped the
  // image XObject would emit a structurally valid PDF of near-constant size.
  const coverOnlyIssue = () => ({
    ...structuredClone(mockIssue),
    stages: { comicPages: { cover: { filename: 'cover.png' }, pages: [] } },
  });

  const imageXObjects = (bytes) =>
    (Buffer.from(bytes).toString('latin1').match(/\/Subtype\s*\/Image/g) || []).length;

  it('scales embedded image XObjects with the page count and emits a byte-valid PDF', async () => {
    getIssueMock.mockResolvedValueOnce(coverOnlyIssue());
    const one = await buildComicPdf('iss-test', { includeColophon: false });
    const three = await buildComicPdf('iss-test', { includeColophon: false });

    expect(one.pageCount).toBe(1);
    expect(three.pageCount).toBe(3);
    // Counting the XObjects (not the byte length) is what separates "the image
    // data made it in" from "three blank pages were emitted". Each RGBA PNG
    // costs more than one image object (the alpha channel rides along as an
    // SMask), so assert the ratio rather than a hard-coded object count.
    const perPage = imageXObjects(one.bytes);
    expect(perPage).toBeGreaterThan(0);
    expect(imageXObjects(three.bytes)).toBe(perPage * 3);
    expect(three.bytes.length).toBeGreaterThan(one.bytes.length);
    // Container type: a Buffer/ArrayBuffer here would break every streaming
    // caller without failing a page-count assertion.
    expect(three.bytes).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(three.bytes).subarray(-1024).toString('latin1')).toContain('%%EOF');
  });
});

describe('buildComicPdf — rendered parity', () => {
  // Pins what a reader renders for every image-embed path (each PNG color
  // type, palette and key transparency, Adam7, JPEG gray/RGB/CMYK) plus the
  // colophon's text runs, through the real export. Recorded from
  // @cantoo/pdf-lib before the owned writer replaced it (#20675).
  it('matches the recorded page, image, soft-mask and text structure', async () => {
    const names = Object.keys(PDF_IMAGE_FIXTURES);
    for (const name of names) await writeFile(join(FAKE_IMAGES_DIR, name), PDF_IMAGE_FIXTURES[name]);
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      title: 'The Brass Key — “Part Two”',
      stages: {
        comicPages: {
          cover: { filename: names[0] },
          pages: names.slice(1, -1).map((filename) => ({ finalImage: { filename } })),
          backCover: { proofImage: { filename: names.at(-1) } },
        },
      },
    });
    getSeriesMock.mockResolvedValueOnce({ ...mockSeries, name: 'AVAWAY Tórrez', logline: 'A cult,\ta city —\na child 😀' });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-29T12:34:56Z') });
    try {
      const { bytes, pageCount } = await buildComicPdf('iss-test');
      expect(pageCount).toBe(names.length + 1);
      await expect(pdfSnapshot(bytes)).toMatchFileSnapshot('./__snapshots__/comicPdf.parity.json');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('buildComicPdf — colophon wrapping', () => {
  const sentence = 'A courier who cannot remember yesterday carries a sealed brass key across a drowned city.';

  it('keeps every colophon run inside the margins with strictly descending baselines', async () => {
    getIssueMock.mockResolvedValueOnce({ ...structuredClone(mockIssue), title: `${sentence} ${sentence}` });
    getSeriesMock.mockResolvedValueOnce({
      ...mockSeries,
      name: `Bone\nWalker and the ${sentence}`,
      logline: `${sentence}\n\t${sentence}\r\n\f${'unbroken'.repeat(30)}`,
    });
    const { bytes } = await buildComicPdf('iss-test');
    const colophon = summarizePdf(bytes).pages.at(-1);
    const pageW = Number(colophon.mediaBox.split(' ')[2]);
    const runs = textRuns(colophon);

    for (const run of runs) {
      expect(run.x + standardFont(run.font).widthOfTextAtSize(run.text, run.size)).toBeLessThanOrEqual(pageW - 72);
    }
    for (let i = 1; i < runs.length; i++) expect(runs[i].y).toBeLessThan(runs[i - 1].y);
    // The multi-line logline renders as one wrapped paragraph that loses nothing.
    const start = runs.findIndex((r) => r.text.startsWith('Logline:'));
    const end = runs.findIndex((r) => r.text.startsWith('Generated:'));
    const logline = runs.slice(start, end);
    expect(logline.length).toBeGreaterThan(2);
    expect(logline.map((r) => r.text).join('').replaceAll(' ', ''))
      .toBe(`Logline:${sentence}${sentence}${'unbroken'.repeat(30)}`.replaceAll(' ', ''));
    for (let i = 1; i < logline.length; i++) expect(logline[i - 1].y - logline[i].y).toBe(18);
  });
});

describe('buildComicPdf — rejection paths', () => {
  it('throws ERR_NO_RENDERED_PAGES when neither cover nor pages have filenames', async () => {
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      stages: { comicPages: { cover: null, pages: [{ filename: '' }] } },
    });
    await expect(buildComicPdf('iss-test')).rejects.toMatchObject({ code: ERR_NO_RENDERED_PAGES });
  });

  it('throws ERR_NO_RENDERED_PAGES when every page-file embed fails', async () => {
    getIssueMock.mockResolvedValueOnce({
      ...structuredClone(mockIssue),
      stages: {
        comicPages: {
          cover: null,
          pages: [
            { filename: 'missing-1.png' },
            { filename: 'missing-2.png' },
          ],
        },
      },
    });
    await expect(buildComicPdf('iss-test', { includeColophon: false }))
      .rejects.toMatchObject({ code: ERR_NO_RENDERED_PAGES });
  });
});
