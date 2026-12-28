/**
 * Rapid Reader shelf: user-curated prose entries, one record directory each.
 *
 * Storage: `file-primary` — `data/rapid-reader-library/{id}/index.json`,
 * machine-local, never federated, included in filesystem backups. No relationship
 * graph or full-text search requirement justifies Postgres.
 */
import { atomicWrite, ensureDir, PATHS } from '../lib/fileUtils.js';
import { createCollectionStore } from '../lib/collectionStore.js';
import { ServerError } from '../lib/errorHandler.js';
import { fileRevision } from '../lib/fileRevisionCache.js';
import { createRecordWriteQueue } from '../lib/fileWriteQueue.js';
import { htmlToText } from '../lib/htmlToText.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import { isPlainObject, ownRecord } from '../lib/objects.js';
import { fetchPublicText } from '../lib/safeUrlFetch.js';
import { countWords } from '../lib/textUtils.js';
import { v4 as uuidv4 } from '../lib/uuid.js';

export const RAPID_READER_LIBRARY_SCHEMA_VERSION = 1;
export const MAX_RAPID_READER_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_RAPID_READER_PAGE_BYTES = 8 * 1024 * 1024;
const MAX_TITLE_LENGTH = 200;
const BACKFILL_CONCURRENCY = 16;
const VALID_SOURCE_TYPES = new Set(['paste', 'fetch', 'accelerando']);
const queueShelfRecordWrite = createRecordWriteQueue();
const now = () => new Date().toISOString();
const textBytes = (text) => Buffer.byteLength(text, 'utf8');
const normalizeText = (text) => typeof text === 'string' ? text.trim() : '';
const normalizeTitle = (title) => typeof title === 'string' ? title.trim().slice(0, MAX_TITLE_LENGTH) : '';
const isValidWordCount = (value) => Number.isInteger(value) && value >= 0;

export const rapidReaderLibraryStore = createCollectionStore({
  dir: PATHS.rapidReaderLibrary,
  type: 'rapid-reader-library',
  schemaVersion: RAPID_READER_LIBRARY_SCHEMA_VERSION,
  sanitizeRecord: (record) => {
    const text = normalizeText(record?.text);
    const title = normalizeTitle(record?.title);
    if (!record?.id || !text || !title || !VALID_SOURCE_TYPES.has(record.sourceType)) return null;
    const wordCount = isValidWordCount(record.wordCount) ? record.wordCount : countWords(text);
    return { ...record, title, text, author: typeof record.author === 'string' ? record.author : null, sourceUrl: typeof record.sourceUrl === 'string' ? record.sourceUrl : null, wordCount };
  },
});

function assertText(text) {
  if (!text) throw new ServerError('Text is required', { status: 400, code: 'VALIDATION_ERROR' });
  if (textBytes(text) > MAX_RAPID_READER_TEXT_BYTES) throw new ServerError('Text exceeds the 2 MiB limit', { status: 400, code: 'VALIDATION_ERROR' });
}
function metadata(record) { const { text, ...entry } = record; return entry; }
function manifestEntry(record, recordRevision) { return { ...metadata(record), recordRevision }; }
function shelfEntry(entry) { const { recordRevision, text, ...publicEntry } = entry; return publicEntry; }
function isValidManifestEntry(id, entry) {
  return isPlainObject(entry)
    && entry.id === id
    && !('text' in entry)
    && Boolean(normalizeTitle(entry.title))
    && VALID_SOURCE_TYPES.has(entry.sourceType)
    && typeof entry.updatedAt === 'string'
    && isValidWordCount(entry.wordCount)
    && typeof entry.recordRevision === 'string'
    && entry.recordRevision.length > 0;
}
function sortByUpdatedDesc(entries) {
  return entries.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
}
async function writeTypeIndexEntries(mutate) {
  return rapidReaderLibraryStore.queueTypeIndexWrite(async () => {
    await ensureDir(rapidReaderLibraryStore.dir);
    const index = await rapidReaderLibraryStore.loadTypeIndex();
    const entries = isPlainObject(index.config?.entries) ? { ...index.config.entries } : {};
    if (await mutate(entries, index) === false) return entries;
    await atomicWrite(rapidReaderLibraryStore.typeIndexPath(), {
      schemaVersion: index.schemaVersion,
      type: index.type,
      config: { ...index.config, entries },
      updatedAt: now(),
    });
    return entries;
  });
}
function titleFromHtml(source) {
  // The title lives in <head>; bounding the scan keeps a hostile page of repeated
  // unclosed <title> tags from making the lazy match quadratic.
  const match = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(source.slice(0, 64 * 1024));
  return match ? htmlToText(match[1]).trim() : '';
}
function hostnameFor(url) { return new URL(url).hostname; }
export async function listRapidReaderLibrary() {
  const [index, ids] = await Promise.all([
    rapidReaderLibraryStore.loadTypeIndex(),
    rapidReaderLibraryStore.listIds(),
  ]);
  const rawEntries = isPlainObject(index.config?.entries) ? index.config.entries : null;
  const revisions = await mapWithConcurrency(
    ids,
    BACKFILL_CONCURRENCY,
    (id) => fileRevision(rapidReaderLibraryStore.recordPath(id)),
  );
  const staleIds = [];
  const observedRevisions = new Map();
  const listed = [];
  let hasMissingFileManifestEntry = false;
  ids.forEach((id, i) => {
    const rev = revisions[i];
    const entry = ownRecord(rawEntries, id);
    if (!rev) {
      if (entry !== undefined) hasMissingFileManifestEntry = true;
      return;
    }
    observedRevisions.set(id, rev);
    if (isValidManifestEntry(id, entry) && entry.recordRevision === rev) {
      listed.push(shelfEntry(entry));
    } else {
      staleIds.push(id);
    }
  });
  if (staleIds.length === 0 && !hasMissingFileManifestEntry) return sortByUpdatedDesc(listed);

  const loaded = staleIds.length > 0
    ? await mapWithConcurrency(staleIds, BACKFILL_CONCURRENCY, (id) => rapidReaderLibraryStore.loadOne(id))
    : [];
  const backfilled = new Map();
  staleIds.forEach((id, i) => {
    if (loaded[i]) backfilled.set(id, manifestEntry(loaded[i], observedRevisions.get(id)));
  });

  const staleSet = new Set(staleIds);
  const reconciled = await rapidReaderLibraryStore.queueTypeIndexWrite(async () => {
    const [current, currentIds] = await Promise.all([
      rapidReaderLibraryStore.loadTypeIndex(),
      rapidReaderLibraryStore.listIds(),
    ]);
    const currentEntries = isPlainObject(current.config?.entries) ? current.config.entries : null;
    const currentRevisions = await mapWithConcurrency(
      currentIds,
      BACKFILL_CONCURRENCY,
      (id) => fileRevision(rapidReaderLibraryStore.recordPath(id)),
    );
    const nextEntries = {};
    currentIds.forEach((id, i) => {
      const latestRev = currentRevisions[i];
      if (!latestRev) return;
      const existing = ownRecord(currentEntries, id);
      if (isValidManifestEntry(id, existing) && existing.recordRevision === latestRev) {
        nextEntries[id] = existing;
      } else if (backfilled.has(id)) {
        nextEntries[id] = backfilled.get(id);
      } else if (!staleSet.has(id) && isValidManifestEntry(id, existing)) {
        nextEntries[id] = existing;
      }
    });
    const needsWrite = currentEntries === null
      || Object.keys(nextEntries).length !== Object.keys(currentEntries).length
      || Object.keys(nextEntries).some((id) => ownRecord(currentEntries, id) !== nextEntries[id]);
    if (needsWrite) {
      await ensureDir(rapidReaderLibraryStore.dir);
      await atomicWrite(rapidReaderLibraryStore.typeIndexPath(), {
        schemaVersion: current.schemaVersion,
        type: current.type,
        config: { ...current.config, entries: nextEntries },
        updatedAt: now(),
      });
    }
    return Object.values(nextEntries).map(shelfEntry);
  });
  return sortByUpdatedDesc(reconciled);
}
export async function getRapidReaderLibraryEntry(id) {
  const entry = await rapidReaderLibraryStore.loadOne(id);
  if (!entry) throw new ServerError('Shelf entry not found', { status: 404, code: 'NOT_FOUND' });
  return entry;
}
async function saveEntry(entry) {
  // Bind the file revision to the written record bytes under a per-record
  // write queue (wrapping saveOne so spies/callers of saveOne still observe it)
  // so an overlapping same-ID save cannot stat a newer write's file, while
  // keeping per-record and type-index queues unnested.
  const recordRevision = await queueShelfRecordWrite(entry.id, async () => {
    await rapidReaderLibraryStore.saveOne(entry.id, entry);
    return fileRevision(rapidReaderLibraryStore.recordPath(entry.id));
  });
  await writeTypeIndexEntries(async (entries) => {
    const currentRevision = await fileRevision(rapidReaderLibraryStore.recordPath(entry.id));
    if (!currentRevision) {
      if (!(entry.id in entries)) return false;
      delete entries[entry.id];
      return;
    }
    if (currentRevision !== recordRevision) return false;
    entries[entry.id] = manifestEntry(entry, recordRevision);
  });
  return entry;
}
export async function createPastedRapidReaderEntry({ title, author, text }) {
  const cleanText = normalizeText(text); const cleanTitle = normalizeTitle(title); assertText(cleanText);
  if (!cleanTitle) throw new ServerError('Title is required', { status: 400, code: 'VALIDATION_ERROR' });
  const timestamp = now();
  return saveEntry({ id: uuidv4(), title: cleanTitle, author: normalizeTitle(author) || null, sourceUrl: null, sourceType: 'paste', text: cleanText, wordCount: countWords(cleanText), addedAt: timestamp, updatedAt: timestamp });
}
export async function fetchRapidReaderEntry({ url, title }) {
  // The raw HTML cap is looser than the text cap: markup is most of a page, and
  // assertText judges the extracted text against the real limit.
  const source = await fetchPublicText(url, {
    blockPrivate: true, maxBytes: MAX_RAPID_READER_PAGE_BYTES, timeoutMs: 20_000,
    onOversize: () => { throw new ServerError('Page is larger than 8 MiB', { status: 400, code: 'VALIDATION_ERROR' }); },
  });
  if (!source) throw new ServerError('Could not fetch the requested URL', { status: 502, code: 'FETCH_FAILED' });
  const text = normalizeText(htmlToText(source)); assertText(text);
  const timestamp = now(); const derivedTitle = normalizeTitle(title) || normalizeTitle(titleFromHtml(source)) || hostnameFor(url);
  return saveEntry({ id: uuidv4(), title: derivedTitle, author: null, sourceUrl: url, sourceType: 'fetch', text, wordCount: countWords(text), addedAt: timestamp, updatedAt: timestamp });
}
export async function deleteRapidReaderLibraryEntry(id) {
  await getRapidReaderLibraryEntry(id);
  await queueShelfRecordWrite(id, () => rapidReaderLibraryStore.deleteOne(id));
  await writeTypeIndexEntries(async (entries) => {
    if (await fileRevision(rapidReaderLibraryStore.recordPath(id))) return false;
    if (!(id in entries)) return false;
    delete entries[id];
  });
}
export async function upsertAccelerandoShelfEntry(book) {
  const current = await rapidReaderLibraryStore.loadOne('accelerando'); const timestamp = now(); const text = normalizeText(book.text); assertText(text);
  return saveEntry({ id: 'accelerando', title: book.title, author: book.author, sourceUrl: book.sourceUrl, sourceType: 'accelerando', text, wordCount: countWords(text), addedAt: current?.addedAt || timestamp, updatedAt: timestamp });
}
