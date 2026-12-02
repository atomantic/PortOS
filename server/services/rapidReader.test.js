import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'portos-rapid-reader-'));

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT, rapidReaderLibrary: join(TEST_DATA_ROOT, 'rapid-reader-library') },
    tryReadFileStrict: vi.fn(actual.tryReadFileStrict),
  };
});

vi.mock('../lib/safeUrlFetch.js', () => ({ fetchPublicText: vi.fn() }));
vi.mock('../lib/htmlToText.js', async importOriginal => {
  const actual = await importOriginal();
  return { ...actual, htmlToText: vi.fn(actual.htmlToText) };
});

const service = await import('./rapidReader.js');
const { tryReadFileStrict } = await import('../lib/fileUtils.js');
const { htmlToText } = await import('../lib/htmlToText.js');
const { fetchPublicText } = await import('../lib/safeUrlFetch.js');
const libraryStore = (await import('./rapidReaderLibrary.js')).rapidReaderLibraryStore;
const listShelf = (await import('./rapidReaderLibrary.js')).listRapidReaderLibrary;

const CACHE_FILE = join(TEST_DATA_ROOT, 'cache', 'accelerando.html');
const SOURCE_HTML = `<!doctype html>
<html><body>
  <h1>Accelerando</h1>
  <div id="book">
    <p>A novel by Charles Stross</p>
    <p>Creative Commons Attribution-NonCommercial-NoDerivs 2.5</p>
    <h3>Chapter 1: Example</h3>
    <p>Café &ndash; déjà vu. &copy; Charles Stross.</p>
    <!-- this comment must not become reader text -->
  </div>
</body></html>`;

const NESTED_SOURCE_HTML = SOURCE_HTML.replace(
  '  </div>\n</body>',
  '    <div class="nested"><p>Chapter 9: Finale</p></div>\n  </div>\n</body>',
);

beforeEach(() => {
  vi.clearAllMocks();
  rmSync(CACHE_FILE, { force: true });
});

afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe('extractAccelerandoText', () => {
  it('extracts readable text and decodes the official HTML entities', () => {
    const text = service.extractAccelerandoText(SOURCE_HTML);

    expect(text).toContain('A novel by Charles Stross');
    expect(text).toContain('Café – déjà vu. © Charles Stross.');
    expect(text).not.toContain('this comment must not become reader text');
  });

  it('rejects a page that does not contain the recognized book body', () => {
    expect(service.extractAccelerandoText('<html><body>Temporary error</body></html>')).toBe('');
    expect(service.extractAccelerandoText(null)).toBe('');
  });

  it('keeps the full book body when the source contains nested divs', () => {
    expect(service.extractAccelerandoText(NESTED_SOURCE_HTML)).toContain('Chapter 9: Finale');
  });
});

describe('extractAccelerandoSections', () => {
  it('extracts Parts and Chapters with reader word offsets', () => {
    const html = `<div id="book">
      <p>A novel by Charles Stross</p>
      <h2><a name="PART1">PART 1: Start</a></h2>
      <p>Opening text.</p>
      <h3><a name="ChapterOne">Chapter 1: Alpha</a></h3>
      <p>Chapter text.</p>
      <h3>Interlude</h3>
      <p>Three words here. &mdash;</p>
      <h2>Part 2: Next</h2>
      <p>One &nbsp; two.</p><h3>Chapter 2: Beta</h3><p>Fin.</p>
    </div>`;
    const text = 'A novel by Charles Stross PART 1: Start Opening text. Chapter 1: Alpha Chapter text. Interlude Three words here. — Part 2: Next One two. Chapter 2: Beta Fin.';
    const sections = service.extractAccelerandoSections(html, text);

    expect(sections).toEqual([
      { id: 'part-1-start-1', title: 'PART 1: Start', kind: 'part', wordIndex: 5 },
      { id: 'chapter-1-alpha-2', title: 'Chapter 1: Alpha', kind: 'chapter', wordIndex: 10 },
      { id: 'part-2-next-3', title: 'Part 2: Next', kind: 'part', wordIndex: 19 },
      { id: 'chapter-2-beta-4', title: 'Chapter 2: Beta', kind: 'chapter', wordIndex: 24 },
    ]);
  });

  it('preserves prefix offsets when a heading immediately follows inline text', () => {
    const html = '<div id="book">Opening<h2>Part 1: Start</h2>Some <em>prefix</em><h3>Chapter 1: Alpha</h3><h3>Chapter 2: Beta</h3><p>End.</p></div>';
    const text = 'OpeningPart 1: Start Some prefixChapter 1: Alpha Chapter 2: Beta End.';
    expect(service.extractAccelerandoSections(html, text).map(section => section.wordIndex)).toEqual([1, 5, 7]);
  });
});

describe('getAccelerandoBook', () => {
  it('fetches the fixed official source and caches the raw edition', async () => {
    fetchPublicText.mockResolvedValue(SOURCE_HTML);

    const book = await service.getAccelerandoBook();

    expect(book).toMatchObject({
      id: 'accelerando',
      title: 'Accelerando',
      author: 'Charles Stross',
      sourceUrl: 'http://www.antipope.org/charlie/blog-static/fiction/accelerando/accelerando.html',
      licenseName: 'CC BY-NC-ND 2.5',
      licenseUrl: 'https://creativecommons.org/licenses/by-nc-nd/2.5/',
      cached: false,
      wordCount: expect.any(Number),
      sections: expect.arrayContaining([
        expect.objectContaining({ title: 'Chapter 1: Example', kind: 'chapter' }),
      ]),
    });
    expect(fetchPublicText).toHaveBeenCalledWith(
      service.ACCELERANDO_BOOK.sourceUrl,
      expect.objectContaining({
        blockPrivate: true,
        maxBytes: 2 * 1024 * 1024,
        throwOnUnsafe: false,
      }),
    );
    expect(readFileSync(CACHE_FILE, 'utf8')).toBe(SOURCE_HTML);
  });

  it('reopens an unchanged book without reading or converting its source or rewriting the shelf', async () => {
    fetchPublicText.mockResolvedValue(SOURCE_HTML);
    const first = await service.getAccelerandoBook();
    const saveOne = vi.spyOn(libraryStore, 'saveOne');
    vi.clearAllMocks();
    try {
      const book = await service.getAccelerandoBook();

      expect(book).toEqual({ ...first, cached: true });
      expect(fetchPublicText).not.toHaveBeenCalled();
      expect(tryReadFileStrict).not.toHaveBeenCalled();
      expect(htmlToText).not.toHaveBeenCalled();
      expect(saveOne).not.toHaveBeenCalled();
    } finally {
      saveOne.mockRestore();
    }
  });

  it('rebuilds when either the cache modification time or its size changes', async () => {
    fetchPublicText.mockResolvedValue(SOURCE_HTML);
    await service.getAccelerandoBook();
    fetchPublicText.mockClear();
    const timestamp = new Date('2024-01-01T00:00:00Z');
    const replacement = SOURCE_HTML.replace('Example', 'Renamed');
    writeFileSync(CACHE_FILE, replacement);
    utimesSync(CACHE_FILE, timestamp, timestamp);

    const modified = await service.getAccelerandoBook();
    expect(modified).toMatchObject({ cached: true, shelfStored: true, text: expect.stringContaining('Chapter 1: Renamed') });

    writeFileSync(CACHE_FILE, SOURCE_HTML.replace('Example', 'New chapter title'));
    utimesSync(CACHE_FILE, timestamp, timestamp);
    const resized = await service.getAccelerandoBook();
    expect(resized).toMatchObject({ cached: true, shelfStored: true, text: expect.stringContaining('Chapter 1: New chapter title') });
    expect(fetchPublicText).not.toHaveBeenCalled();
  });

  it('does not trust an invalid cached source', async () => {
    mkdirSync(join(TEST_DATA_ROOT, 'cache'), { recursive: true });
    writeFileSync(CACHE_FILE, '<html><body>not a book</body></html>');
    fetchPublicText.mockResolvedValue(SOURCE_HTML);

    const book = await service.getAccelerandoBook();

    expect(book.cached).toBe(false);
    expect(fetchPublicText).toHaveBeenCalledOnce();
  });

  it('upserts one stable shelf entry after a successful load', async () => {
    fetchPublicText.mockResolvedValue(SOURCE_HTML);

    const book = await service.getAccelerandoBook();
    await service.getAccelerandoBook();

    expect(book.shelfStored).toBe(true);
    const shelf = await listShelf();
    expect(shelf).toHaveLength(1);
    expect(shelf[0]).toMatchObject({ id: 'accelerando', sourceType: 'accelerando', title: 'Accelerando' });
  });

  // The shelf is a convenience on top of the book, so an unwritable store
  // degrades the same way an unwritable cache does: the book still returns.
  it('still returns the book with shelfStored:false when the shelf write fails', async () => {
    fetchPublicText.mockResolvedValue(SOURCE_HTML);
    const saveOne = vi.spyOn(libraryStore, 'saveOne').mockRejectedValue(new Error('disk full'));
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const book = await service.getAccelerandoBook();

    expect(book.shelfStored).toBe(false);
    expect(book.text).toContain('Chapter 1');
    saveOne.mockRestore();
    consoleError.mockRestore();
  });

  it('fails closed when the remote source is unavailable or unrecognized', async () => {
    fetchPublicText.mockResolvedValueOnce(null);
    await expect(service.getAccelerandoBook()).rejects.toMatchObject({
      code: 'ACCELERANDO_FETCH_FAILED',
      status: 502,
    });

    fetchPublicText.mockResolvedValueOnce('<html><body>not a book</body></html>');
    await expect(service.getAccelerandoBook()).rejects.toMatchObject({
      code: 'ACCELERANDO_SOURCE_INVALID',
      status: 502,
    });
  });
});
