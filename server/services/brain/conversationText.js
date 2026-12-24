/**
 * Full-text search of imported ChatGPT conversations. The Memory entry of a long one holds only its beginning.
 *
 * Storage: `db-primary` (`conversation_text`), a derived index of the `file-primary` archives. Machine-local like the archives and never synced. The database dump keeps no rows of it: the fill rebuilds them.
 *
 * Under the file backend there is no table, and nothing here reads an archive. No model call.
 */

import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { sleep } from '../../lib/fileUtils.js';
import { createKeyedFileWriteQueue } from '../../lib/fileWriteQueue.js';
import { isHostShuttingDown } from '../../lib/hostShutdown.js';
import { registerDbRestoreCacheReset } from '../backup/dbRestoreCacheResets.js';
import { chatgptArchiveRoot, isArchiveName } from '../chatgptArchive.js';
import { getEntityPage } from './brainStorage.js';
import { queryTerms } from '../../lib/brain/conversationTextIndex.js';

const MIN_QUERY_CHARS = 3;
// Parsing a larger archive takes longer than a search may wait, so the reader finds its message when it opens.
const MAX_LOCATE_BYTES = 1024 * 1024;
const FILL_PAUSE_MS = 100;
// More than this many in a row means the database or the disk is out, not one bad archive.
const MAX_FAILURES_IN_A_ROW = 3;
const REFILL_DELAY_MS = 5000;

// Loaded on first use: under the file backend, and in every suite that reaches the importer, the database stays unimported.
async function loadDb() {
  const { isFileBackend } = await import('../../lib/pgFileFacade.js');
  return isFileBackend() ? null : import('./conversationTextDb.js');
}

let reader = null;

function archiveReader() {
  if (reader) return reader;
  const worker = new Worker(new URL('./conversationTextWorker.js', import.meta.url));
  const waiting = new Map();
  let lastId = 0;
  const stop = (err) => {
    if (reader?.worker === worker) reader = null;
    for (const { reject } of waiting.values()) reject(err);
    waiting.clear();
  };
  worker.on('message', ({ id, error, ...reply }) => {
    const call = waiting.get(id);
    waiting.delete(id);
    if (!waiting.size) worker.unref();
    if (error) call?.reject(Object.assign(new Error(error.message), { code: error.code }));
    else call?.resolve(reply);
  });
  worker.on('error', stop);
  worker.on('exit', () => stop(new Error('The conversation archive reader stopped')));
  const read = (op, name, terms) => new Promise((resolve, reject) => {
    lastId += 1;
    waiting.set(lastId, { resolve, reject });
    worker.ref();
    worker.postMessage({ id: lastId, op, path: join(chatgptArchiveRoot(), name), terms });
  });
  reader = { worker, read };
  return reader;
}

const stampOf = (info) => `${info.mtimeMs}:${info.size}`;
// A stamp without a readable size does not count as small.
const isSmallStamp = (stamp) => {
  const size = /:(\d+)$/.exec(stamp)?.[1];
  return size !== undefined && Number(size) <= MAX_LOCATE_BYTES;
};
const statArchive = (name) => stat(join(chatgptArchiveRoot(), name)).catch((err) => {
  if (err.code === 'ENOENT') return null;
  throw err;
});

// One at a time per archive, so an import, a delete and the fill cannot leave each other's older rows.
const queueArchive = createKeyedFileWriteQueue();

/** Makes the rows of one archive match the file on disk: indexed again, or removed when the file is gone. */
function syncArchive(db, name) {
  return queueArchive(name, async () => {
    const info = await statArchive(name);
    if (!info) return db.removeArchive(name);
    const { result, unreadable } = await archiveReader().read('index', name);
    // Rows without words keep the stamp, so a damaged archive is not read again until the file changes.
    if (unreadable) console.warn(`⚠️ Imported conversation archive ${name} is not readable JSON; full-text search skips it`);
    return db.replaceArchive(name, stampOf(info), result?.title ?? '', result?.chunks ?? ['']);
  });
}

async function syncArchives(db, names, pauseMs) {
  let failures = 0;
  let done = 0;
  for (const name of names) {
    if (isHostShuttingDown() || failures > MAX_FAILURES_IN_A_ROW) break;
    const failed = await syncArchive(db, name).then(() => null, (err) => err);
    failures = failed ? failures + 1 : 0;
    if (failed) console.warn(`⚠️ Full-text index of ${name} not updated: ${failed.code ?? failed.message}`);
    else done += 1;
    if (pauseMs) await sleep(pauseMs);
  }
  return done;
}

/** After an import wrote or a delete removed these archives. Never rejects: neither may fail because of the index. */
export async function updateConversationText(names) {
  const work = async () => {
    const db = await loadDb();
    if (db) await syncArchives(db, [...names].filter(isArchiveName), 0);
  };
  await work().catch((err) => console.warn(`⚠️ Full-text index not updated: ${err.code ?? err.message}`));
}

async function fillOnce(pauseMs) {
  const db = await loadDb();
  if (!db) return;
  // Rows first, then the directory, so a row written meanwhile is not taken for a leftover.
  const indexed = await db.listStamps();
  const names = await readdir(chatgptArchiveRoot()).catch((err) => {
    if (err.code === 'ENOENT') return [];
    throw err;
  });
  const present = new Set(names.filter(isArchiveName));
  const changed = [...indexed.keys()].filter((name) => !present.has(name));
  for (const name of present) {
    const info = await statArchive(name);
    if (!info || indexed.get(name) !== stampOf(info)) changed.push(name);
  }
  if (!changed.length) return;
  const done = await syncArchives(db, changed, pauseMs);
  console.log(`🔎 Full-text search index updated for ${done} of ${changed.length} imported conversations`);
}

let filling = null;
let fillAgain = false;

/**
 * Indexes every archive whose file stamp differs from its rows and drops the rows of removed ones,
 * one archive at a time. A call during a run asks for one more pass instead of a second run.
 */
export function fillConversationText({ pauseMs = FILL_PAUSE_MS } = {}) {
  if (filling) {
    fillAgain = true;
    return filling;
  }
  const run = async () => {
    do {
      fillAgain = false;
      await fillOnce(pauseMs);
    } while (fillAgain);
  };
  filling = run().finally(() => { filling = null; });
  return filling;
}

// A live database restore empties the table: the dump holds none of its rows. Restored archives are filled at the next start.
function refillLater() {
  setTimeout(() => {
    fillConversationText().catch((err) => console.warn(`⚠️ Full-text index refill failed: ${err.code ?? err.message}`));
  }, REFILL_DELAY_MS).unref();
}
registerDbRestoreCacheReset(refillLater);

/**
 * The archives whose whole text holds the query's words, and `locate(name)` for where a result opens:
 * `{ messageId, snippet }` of the first message that does, or `{ find }` with the query for a large archive,
 * which is not read here. Null when the search is not offered: under three characters, no word, or no database.
 */
export async function findConversationMatches(query) {
  const text = String(query ?? '').trim();
  const terms = text.length >= MIN_QUERY_CHARS ? queryTerms(text) : null;
  const db = terms && await loadDb();
  if (!db) return null;
  const stamps = await db.matchArchiveNames(terms);
  // An archive that is gone or unreadable by now leaves its result without a message to open at.
  const locate = async (name) => (isSmallStamp(stamps.get(name))
    ? archiveReader().read('locate', name, terms).then((reply) => reply.result ?? null, () => null)
    : { find: text });
  return { names: new Set(stamps.keys()), locate };
}

/**
 * One page of the Brain memory list for a search: entries that match by their preview or by the whole
 * archived conversation, each conversation once. Only the small archives of the returned page are read.
 */
export async function searchMemoryPage(options) {
  let fullTextUnavailable = false;
  const matches = await findConversationMatches(options.search).catch((err) => {
    console.error(`❌ Full-text conversation search failed: ${err.code ?? err.name}`);
    fullTextUnavailable = true;
    return null;
  });
  const page = await getEntityPage('memories', { ...options, textMatchRefs: matches?.names });
  const items = !matches ? page.items : await Promise.all(page.items.map(async (item) => {
    const textMatch = matches.names.has(item.sourceRef) ? await matches.locate(item.sourceRef) : null;
    return textMatch ? { ...item, textMatch } : item;
  }));
  return { ...page, items, ...(fullTextUnavailable && { fullTextUnavailable }) };
}
