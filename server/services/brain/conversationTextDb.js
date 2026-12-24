/** PostgreSQL leaf I/O for `conversation_text` (see conversationText.js, which owns it). */

import { query, withTransaction } from '../../lib/db.js';

/** Archive name → the file stamp its rows were made from. */
export async function listStamps() {
  const { rows } = await query('SELECT DISTINCT archive_name, file_stamp FROM conversation_text');
  return new Map(rows.map((row) => [row.archive_name, row.file_stamp]));
}

export async function replaceArchive(name, stamp, title, chunks) {
  await withTransaction(async (client) => {
    await client.query('DELETE FROM conversation_text WHERE archive_name = $1', [name]);
    for (const [chunk, words] of chunks.entries()) {
      await client.query(
        `INSERT INTO conversation_text (archive_name, chunk, file_stamp, title, tsv)
         VALUES ($1, $2, $3, $4, to_tsvector('simple', $5))`,
        [name, chunk, stamp, title, words],
      );
    }
  });
}

export async function removeArchive(name) {
  await query('DELETE FROM conversation_text WHERE archive_name = $1', [name]);
}

/** Name → file stamp of the archives that hold every whole word and a word that starts with the prefix. */
export async function matchArchiveNames({ words, prefix }) {
  // Words hold only letters, marks and digits (queryTerms), so quoting them cannot produce an operator.
  const terms = [...words.map((word) => `'${word}'`), `'${prefix}':*`];
  // A long conversation has several rows, so each word is looked up on its own.
  const sql = terms
    .map((_, index) => `SELECT archive_name, file_stamp FROM conversation_text WHERE tsv @@ to_tsquery('simple', $${index + 1})`)
    .join(' INTERSECT ');
  const { rows } = await withTransaction(async (client) => {
    // A long tsvector is stored out of line, which the planner does not cost: it reads every row rather
    // than the GIN index, hundreds of times slower at a few thousand archives.
    await client.query('SET LOCAL enable_seqscan = off');
    return client.query(sql, terms);
  });
  return new Map(rows.map((row) => [row.archive_name, row.file_stamp]));
}
