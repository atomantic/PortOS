import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TEST_DATA_ROOT = mkdtempSync(join(tmpdir(), 'portos-rapid-reader-library-'));
const LIBRARY_DIR = join(TEST_DATA_ROOT, 'rapid-reader-library');

vi.mock('../lib/fileUtils.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, PATHS: { ...actual.PATHS, data: TEST_DATA_ROOT, rapidReaderLibrary: LIBRARY_DIR } };
});

vi.mock('../lib/safeUrlFetch.js', () => ({ fetchPublicText: vi.fn() }));

let fileRevisionHook = null;
vi.mock('../lib/fileRevisionCache.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    fileRevision: vi.fn((path) => (fileRevisionHook ? fileRevisionHook(path, actual.fileRevision) : actual.fileRevision(path))),
  };
});

const library = await import('./rapidReaderLibrary.js');
const { fetchPublicText } = await import('../lib/safeUrlFetch.js');

const ACCELERANDO = {
  id: 'accelerando',
  title: 'Accelerando',
  author: 'Charles Stross',
  sourceUrl: 'https://example.com/accelerando',
  text: 'A novel by Charles Stross.',
};

beforeEach(async () => {
  vi.clearAllMocks();
  fileRevisionHook = null;
  rmSync(LIBRARY_DIR, { recursive: true, force: true });
  library.rapidReaderLibraryStore.clearCache?.();
});
afterAll(() => rmSync(TEST_DATA_ROOT, { recursive: true, force: true }));

describe('rapid reader shelf store', () => {
  it('persists a pasted entry and reloads its text from disk', async () => {
    const created = await library.createPastedRapidReaderEntry({ title: '  Notes  ', text: '  alpha bravo charlie  ' });

    expect(created).toMatchObject({ title: 'Notes', sourceType: 'paste', sourceUrl: null, author: null, wordCount: 3, text: 'alpha bravo charlie' });
    expect(created.addedAt).toBe(created.updatedAt);

    const reloaded = await library.getRapidReaderLibraryEntry(created.id);
    expect(reloaded.text).toBe('alpha bravo charlie');
  });

  // The stamp is a once-per-process guard, so this needs a module instance that
  // has not already written the type index for an earlier test's (since-deleted)
  // directory.
  it('stamps the type-level schema version so the boot verifier sees the store', async () => {
    vi.resetModules();
    const fresh = await import('./rapidReaderLibrary.js');
    await fresh.createPastedRapidReaderEntry({ title: 'Notes', text: 'alpha bravo' });

    const index = JSON.parse(readFileSync(join(LIBRARY_DIR, 'index.json'), 'utf8'));
    expect(index).toMatchObject({ type: 'rapid-reader-library', schemaVersion: library.RAPID_READER_LIBRARY_SCHEMA_VERSION });
    await expect(fresh.rapidReaderLibraryStore.verifySchemaVersion()).resolves.toMatchObject({ ok: true, onDisk: fresh.RAPID_READER_LIBRARY_SCHEMA_VERSION });
  });

  it('lists metadata newest-first and never includes the text', async () => {
    const older = await library.createPastedRapidReaderEntry({ title: 'Older', text: 'alpha' });
    await new Promise((resolve) => setTimeout(resolve, 2));
    const newer = await library.createPastedRapidReaderEntry({ title: 'Newer', text: 'bravo' });

    const listed = await library.listRapidReaderLibrary();
    expect(listed.map((entry) => entry.id)).toEqual([newer.id, older.id]);
    expect(listed.every((entry) => !('text' in entry))).toBe(true);
  });

  it('rejects an empty or oversized paste without writing a record', async () => {
    await expect(library.createPastedRapidReaderEntry({ title: 'Empty', text: '   ' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
    await expect(library.createPastedRapidReaderEntry({ title: '  ', text: 'alpha' })).rejects.toMatchObject({ status: 400 });
    await expect(library.createPastedRapidReaderEntry({ title: 'Big', text: 'x'.repeat(library.MAX_RAPID_READER_TEXT_BYTES + 1) })).rejects.toMatchObject({ status: 400 });

    await expect(library.listRapidReaderLibrary()).resolves.toEqual([]);
  });

  it('404s on an unknown id, and deletes only the requested entry', async () => {
    const kept = await library.createPastedRapidReaderEntry({ title: 'Kept', text: 'alpha' });
    const doomed = await library.createPastedRapidReaderEntry({ title: 'Doomed', text: 'bravo' });

    await expect(library.getRapidReaderLibraryEntry('missing')).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

    await library.deleteRapidReaderLibraryEntry(doomed.id);
    expect((await library.listRapidReaderLibrary()).map((entry) => entry.id)).toEqual([kept.id]);
    await expect(library.deleteRapidReaderLibraryEntry(doomed.id)).rejects.toMatchObject({ status: 404 });
  });

  describe('URL import', () => {
    it('imports a hostile unclosed-<title> page quickly, falling back to the hostname', async () => {
      fetchPublicText.mockResolvedValue(`<p>alpha bravo</p>${'<title>ab'.repeat(500_000)}`);
      const start = Date.now();
      const entry = await library.fetchRapidReaderEntry({ url: 'https://example.com/a' });
      expect(Date.now() - start).toBeLessThan(3000);
      expect(entry.title).toBe('example.com');
    });

    it('derives the title from the page <title> and keeps the source URL', async () => {
      fetchPublicText.mockResolvedValue('<html><head><title>  Example Article  </title></head><body><p>alpha bravo</p></body></html>');

      const entry = await library.fetchRapidReaderEntry({ url: 'https://example.com/a' });

      expect(entry).toMatchObject({ title: 'Example Article', sourceType: 'fetch', sourceUrl: 'https://example.com/a', author: null, text: 'alpha bravo' });
      expect(fetchPublicText).toHaveBeenCalledWith('https://example.com/a', { blockPrivate: true, maxBytes: 8 * 1024 * 1024, timeoutMs: 20_000, onOversize: expect.any(Function) });
    });

    it('prefers a caller title, then falls back to the hostname when the page has none', async () => {
      fetchPublicText.mockResolvedValue('<html><head><title>Ignored</title></head><body><p>alpha</p></body></html>');
      await expect(library.fetchRapidReaderEntry({ url: 'https://example.com/a', title: 'Mine' })).resolves.toMatchObject({ title: 'Mine' });

      fetchPublicText.mockResolvedValue('alpha bravo charlie');
      await expect(library.fetchRapidReaderEntry({ url: 'https://example.com/b' })).resolves.toMatchObject({ title: 'example.com', text: 'alpha bravo charlie' });
    });

    it('writes no record when the fetch fails or converts to empty text', async () => {
      fetchPublicText.mockResolvedValue('');
      await expect(library.fetchRapidReaderEntry({ url: 'https://example.com/a' })).rejects.toMatchObject({ status: 502, code: 'FETCH_FAILED' });

      fetchPublicText.mockResolvedValue('<html><body>   </body></html>');
      await expect(library.fetchRapidReaderEntry({ url: 'https://example.com/b' })).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });

      fetchPublicText.mockRejectedValue(Object.assign(new Error('blocked'), { code: 'UNSAFE_URL' }));
      await expect(library.fetchRapidReaderEntry({ url: 'http://192.0.2.10/a' })).rejects.toMatchObject({ code: 'UNSAFE_URL' });

      await expect(library.listRapidReaderLibrary()).resolves.toEqual([]);
    });

    it('creates a new entry per fetch of the same URL — no dedup', async () => {
      fetchPublicText.mockResolvedValue('<html><body><p>alpha</p></body></html>');

      const first = await library.fetchRapidReaderEntry({ url: 'https://example.com/a' });
      const second = await library.fetchRapidReaderEntry({ url: 'https://example.com/a' });

      expect(second.id).not.toBe(first.id);
      expect(await library.listRapidReaderLibrary()).toHaveLength(2);
    });
  });

  describe('Accelerando upsert', () => {
    it('always uses the fixed id and refreshes the text', async () => {
      const created = await library.upsertAccelerandoShelfEntry(ACCELERANDO);
      expect(created).toMatchObject({ id: 'accelerando', sourceType: 'accelerando', author: 'Charles Stross' });

      const updated = await library.upsertAccelerandoShelfEntry({ ...ACCELERANDO, text: 'A revised novel.' });
      expect(updated.text).toBe('A revised novel.');
      expect(await library.listRapidReaderLibrary()).toHaveLength(1);
    });

    it('preserves the original addedAt across re-upserts', async () => {
      const created = await library.upsertAccelerandoShelfEntry(ACCELERANDO);
      await new Promise((resolve) => setTimeout(resolve, 2));
      const updated = await library.upsertAccelerandoShelfEntry({ ...ACCELERANDO, text: 'A revised novel.' });

      expect(updated.addedAt).toBe(created.addedAt);
      expect(updated.updatedAt > created.updatedAt).toBe(true);
    });
  });

  describe('type-index metadata manifest', () => {
    const readTypeIndex = () => JSON.parse(readFileSync(join(LIBRARY_DIR, 'index.json'), 'utf8'));

    it('updates config.entries on create, Accelerando upsert, and delete without storing text', async () => {
      const created = await library.createPastedRapidReaderEntry({ title: 'First', author: 'Ada', text: 'one two three' });
      let index = readTypeIndex();
      expect(index.config.entries[created.id]).toEqual({
        id: created.id,
        title: 'First',
        author: 'Ada',
        sourceUrl: null,
        sourceType: 'paste',
        wordCount: 3,
        addedAt: created.addedAt,
        updatedAt: created.updatedAt,
        recordRevision: expect.any(String),
      });
      expect('text' in index.config.entries[created.id]).toBe(false);

      const upserted = await library.upsertAccelerandoShelfEntry(ACCELERANDO);
      index = readTypeIndex();
      expect(index.config.entries.accelerando).toMatchObject({
        id: 'accelerando',
        title: 'Accelerando',
        author: 'Charles Stross',
        sourceType: 'accelerando',
        wordCount: upserted.wordCount,
        recordRevision: expect.any(String),
      });
      expect('text' in index.config.entries.accelerando).toBe(false);

      const revised = await library.upsertAccelerandoShelfEntry({ ...ACCELERANDO, text: 'one two' });
      index = readTypeIndex();
      expect(index.config.entries.accelerando.wordCount).toBe(2);
      expect(index.config.entries.accelerando.updatedAt).toBe(revised.updatedAt);

      await library.deleteRapidReaderLibraryEntry(created.id);
      index = readTypeIndex();
      expect(index.config.entries[created.id]).toBeUndefined();
      expect(index.config.entries.accelerando).toBeDefined();
    });

    it('serves steady-state listRapidReaderLibrary calls without reading per-record index.json files', async () => {
      const first = await library.createPastedRapidReaderEntry({ title: 'Alpha', text: 'word '.repeat(500).trim() });
      await new Promise((resolve) => setTimeout(resolve, 2));
      const second = await library.createPastedRapidReaderEntry({ title: 'Beta', text: 'word '.repeat(500).trim() });

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const loadAllSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadAll');

      const listed = await library.listRapidReaderLibrary();
      expect(listed.map((e) => e.id)).toEqual([second.id, first.id]);
      expect(listed.every((e) => !('text' in e) && !('recordRevision' in e))).toBe(true);
      expect(loadOneSpy).not.toHaveBeenCalled();
      expect(loadAllSpy).not.toHaveBeenCalled();

      loadOneSpy.mockRestore();
      loadAllSpy.mockRestore();
    });

    it('backfills pre-existing on-disk records when config.entries is missing and skips them on subsequent reads', async () => {
      const legacyId = 'legacy-entry-1';
      const legacyDir = join(LIBRARY_DIR, legacyId);
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, 'index.json'), JSON.stringify({
        id: legacyId,
        title: 'Legacy Note',
        author: null,
        sourceUrl: null,
        sourceType: 'paste',
        text: 'hello legacy world',
        wordCount: 3,
        addedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }));
      // Simulate an existing type index stamped before config.entries existed.
      writeFileSync(join(LIBRARY_DIR, 'index.json'), JSON.stringify({
        schemaVersion: library.RAPID_READER_LIBRARY_SCHEMA_VERSION,
        type: 'rapid-reader-library',
        config: {},
        updatedAt: '2026-01-01T00:00:00.000Z',
      }));

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const firstList = await library.listRapidReaderLibrary();
      expect(firstList).toEqual([{
        id: legacyId,
        title: 'Legacy Note',
        author: null,
        sourceUrl: null,
        sourceType: 'paste',
        wordCount: 3,
        addedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      }]);
      expect(loadOneSpy).toHaveBeenCalledTimes(1);
      expect(readTypeIndex().config.entries[legacyId]).toEqual({
        ...firstList[0],
        recordRevision: expect.any(String),
      });

      loadOneSpy.mockClear();
      const secondList = await library.listRapidReaderLibrary();
      expect(secondList).toEqual(firstList);
      expect(loadOneSpy).not.toHaveBeenCalled();

      loadOneSpy.mockRestore();
    });

    it('reconciles shelf listings after a same-ID upsert writes the record and the type-index write fails', async () => {
      await library.upsertAccelerandoShelfEntry(ACCELERANDO);
      const originalRev = readTypeIndex().config.entries.accelerando.recordRevision;

      const queueSpy = vi.spyOn(library.rapidReaderLibraryStore, 'queueTypeIndexWrite')
        .mockRejectedValueOnce(new Error('simulated type-index write failure'));

      await expect(library.upsertAccelerandoShelfEntry({
        ...ACCELERANDO,
        title: 'Accelerando (Revised Edition)',
        text: 'One two three four.',
      })).rejects.toThrow('simulated type-index write failure');
      queueSpy.mockRestore();

      // The authoritative per-record file already has the revised title while the manifest is stale.
      expect((await library.getRapidReaderLibraryEntry('accelerando')).title).toBe('Accelerando (Revised Edition)');
      expect(readTypeIndex().config.entries.accelerando.title).toBe('Accelerando');
      expect(readTypeIndex().config.entries.accelerando.recordRevision).toBe(originalRev);

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const listed = await library.listRapidReaderLibrary();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        id: 'accelerando',
        title: 'Accelerando (Revised Edition)',
        wordCount: 4,
      });
      expect('recordRevision' in listed[0]).toBe(false);
      expect(loadOneSpy).toHaveBeenCalledTimes(1);
      expect(loadOneSpy).toHaveBeenCalledWith('accelerando');
      expect(readTypeIndex().config.entries.accelerando.title).toBe('Accelerando (Revised Edition)');

      // Once reconciled, subsequent list calls return to the metadata-only hot path.
      loadOneSpy.mockClear();
      const steady = await library.listRapidReaderLibrary();
      expect(steady[0].title).toBe('Accelerando (Revised Edition)');
      expect(loadOneSpy).not.toHaveBeenCalled();
      loadOneSpy.mockRestore();
    });

    it('keeps fileRevision bound to the written record under queueRecordWrite during overlapping same-ID upserts', async () => {
      let releaseEarlierStat;
      let markEarlierStatEntered;
      const earlierStatEntered = new Promise((resolve) => { markEarlierStatEntered = resolve; });
      const earlierStatGate = new Promise((resolve) => { releaseEarlierStat = resolve; });
      let pausedFirst = false;

      fileRevisionHook = async (path, actualFileRevision) => {
        if (!pausedFirst && path.endsWith(join('accelerando', 'index.json'))) {
          pausedFirst = true;
          markEarlierStatEntered();
          await earlierStatGate;
        }
        return actualFileRevision(path);
      };

      const earlierPromise = library.upsertAccelerandoShelfEntry({
        ...ACCELERANDO,
        title: 'Earlier',
        text: 'one two',
      });
      await earlierStatEntered;

      const laterPromise = library.upsertAccelerandoShelfEntry({
        ...ACCELERANDO,
        title: 'Later',
        text: 'one two three four',
      });

      // While the earlier call is paused inside fileRevision, the per-record queue must still hold
      // so the later call cannot overwrite the record file before the earlier stat completes.
      await new Promise((resolve) => setTimeout(resolve, 20));
      const midFlightRecord = JSON.parse(readFileSync(join(LIBRARY_DIR, 'accelerando', 'index.json'), 'utf8'));
      expect(midFlightRecord.title).toBe('Earlier');

      releaseEarlierStat();
      await Promise.all([earlierPromise, laterPromise]);

      expect((await library.getRapidReaderLibraryEntry('accelerando')).title).toBe('Later');
      expect(readTypeIndex().config.entries.accelerando.title).toBe('Later');

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const listed = await library.listRapidReaderLibrary();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: 'accelerando', title: 'Later', wordCount: 4 });
      expect(loadOneSpy).not.toHaveBeenCalled();
      loadOneSpy.mockRestore();
    });

    it('does not let an earlier same-ID upsert overwrite a later manifest entry after queueRecordWrite releases', async () => {
      let releaseEarlierManifest;
      let markEarlierManifestPaused;
      const earlierManifestPaused = new Promise((resolve) => { markEarlierManifestPaused = resolve; });
      const earlierManifestGate = new Promise((resolve) => { releaseEarlierManifest = resolve; });

      const origQueueTypeIndexWrite = library.rapidReaderLibraryStore.queueTypeIndexWrite;
      let callCount = 0;
      const queueSpy = vi.spyOn(library.rapidReaderLibraryStore, 'queueTypeIndexWrite')
        .mockImplementation(async (fn) => {
          callCount += 1;
          if (callCount === 1) {
            markEarlierManifestPaused();
            await earlierManifestGate;
          }
          return origQueueTypeIndexWrite(fn);
        });

      const earlierPromise = library.upsertAccelerandoShelfEntry({
        ...ACCELERANDO,
        title: 'Earlier',
        text: 'one two',
      });
      await earlierManifestPaused;

      // Commit the later record AND its manifest while the earlier call is paused before its manifest update.
      await library.upsertAccelerandoShelfEntry({
        ...ACCELERANDO,
        title: 'Later',
        text: 'one two three four',
      });
      expect(readTypeIndex().config.entries.accelerando.title).toBe('Later');

      // Resume the earlier call's manifest update and verify it does not clobber Later.
      releaseEarlierManifest();
      await earlierPromise;
      queueSpy.mockRestore();

      expect((await library.getRapidReaderLibraryEntry('accelerando')).title).toBe('Later');
      expect(readTypeIndex().config.entries.accelerando.title).toBe('Later');

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const listed = await library.listRapidReaderLibrary();
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: 'accelerando', title: 'Later', wordCount: 4 });
      expect(loadOneSpy).not.toHaveBeenCalled();
      loadOneSpy.mockRestore();
    });

    it('hides and prunes already-manifested records when their on-disk index.json is truncated or removed', async () => {
      const kept = await library.createPastedRapidReaderEntry({ title: 'Healthy', text: 'alpha bravo' });
      const truncated = await library.createPastedRapidReaderEntry({ title: 'Truncated', text: 'charlie delta' });
      const unlinked = await library.createPastedRapidReaderEntry({ title: 'Unlinked', text: 'echo foxtrot' });

      expect(readTypeIndex().config.entries[truncated.id]).toBeDefined();
      expect(readTypeIndex().config.entries[unlinked.id]).toBeDefined();

      // Truncate one already-manifested record to 0 bytes and unlink another's index.json while leaving its dir.
      truncateSync(join(LIBRARY_DIR, truncated.id, 'index.json'), 0);
      unlinkSync(join(LIBRARY_DIR, unlinked.id, 'index.json'));

      await expect(library.getRapidReaderLibraryEntry(truncated.id)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });
      await expect(library.getRapidReaderLibraryEntry(unlinked.id)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' });

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const listed = await library.listRapidReaderLibrary();
      expect(listed.map((e) => e.id)).toEqual([kept.id]);
      expect(loadOneSpy).toHaveBeenCalledTimes(1);
      expect(loadOneSpy).toHaveBeenCalledWith(truncated.id);

      const repairedIndex = readTypeIndex();
      expect(repairedIndex.config.entries[kept.id]).toBeDefined();
      expect(repairedIndex.config.entries[truncated.id]).toBeUndefined();
      expect(repairedIndex.config.entries[unlinked.id]).toBeUndefined();

      loadOneSpy.mockRestore();
    });

    it('filters out stale manifest IDs deleted directly on disk and omits corrupt on-disk records', async () => {
      const kept = await library.createPastedRapidReaderEntry({ title: 'Kept', text: 'alpha bravo' });
      const removed = await library.createPastedRapidReaderEntry({ title: 'Removed', text: 'charlie' });

      // Delete one record directory directly on disk (bypassing deleteRapidReaderLibraryEntry).
      rmSync(join(LIBRARY_DIR, removed.id), { recursive: true, force: true });

      const loadOneSpy = vi.spyOn(library.rapidReaderLibraryStore, 'loadOne');
      const afterDiskDelete = await library.listRapidReaderLibrary();
      expect(afterDiskDelete.map((e) => e.id)).toEqual([kept.id]);
      expect(loadOneSpy).not.toHaveBeenCalled();

      // Add a corrupt on-disk record directory whose JSON fails to parse.
      const corruptDir = join(LIBRARY_DIR, 'corrupt-entry');
      mkdirSync(corruptDir, { recursive: true });
      writeFileSync(join(corruptDir, 'index.json'), '{not valid json');

      const withCorrupt = await library.listRapidReaderLibrary();
      expect(withCorrupt.map((e) => e.id)).toEqual([kept.id]);
      expect(loadOneSpy).toHaveBeenCalledTimes(1);
      expect(loadOneSpy).toHaveBeenCalledWith('corrupt-entry');
      expect(readTypeIndex().config.entries['corrupt-entry']).toBeUndefined();

      loadOneSpy.mockRestore();
    });

    it('reuses a valid stored wordCount in sanitizeRecord and falls back to countWords when missing or invalid', async () => {
      const writeRaw = (id, record) => {
        mkdirSync(join(LIBRARY_DIR, id), { recursive: true });
        writeFileSync(join(LIBRARY_DIR, id, 'index.json'), JSON.stringify(record));
      };
      const base = {
        title: 'Test',
        author: null,
        sourceUrl: null,
        sourceType: 'paste',
        text: 'one two three four',
        addedAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      writeRaw('stored-wc', { ...base, id: 'stored-wc', wordCount: 99 });
      writeRaw('zero-wc', { ...base, id: 'zero-wc', wordCount: 0 });
      writeRaw('missing-wc', { ...base, id: 'missing-wc' });
      writeRaw('negative-wc', { ...base, id: 'negative-wc', wordCount: -5 });
      writeRaw('float-wc', { ...base, id: 'float-wc', wordCount: 2.5 });

      expect((await library.getRapidReaderLibraryEntry('stored-wc')).wordCount).toBe(99);
      expect((await library.getRapidReaderLibraryEntry('zero-wc')).wordCount).toBe(0);
      expect((await library.getRapidReaderLibraryEntry('missing-wc')).wordCount).toBe(4);
      expect((await library.getRapidReaderLibraryEntry('negative-wc')).wordCount).toBe(4);
      expect((await library.getRapidReaderLibraryEntry('float-wc')).wordCount).toBe(4);
    });
  });
});
