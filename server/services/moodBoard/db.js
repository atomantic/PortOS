/**
 * Mood Board — PostgreSQL-backed store (issue #911).
 *
 * One row per board in `mood_boards`: id / name / created_at / updated_at as
 * columns, the full record (name/description/items[]) in `data` JSONB. Mood
 * boards are db-primary, modeled on the creativeDirector projectsDB store. As of
 * #1564 they FEDERATE across peers via the per-record peer-sync push pipeline
 * (record kind `moodBoard`, sync category `moodBoards`), so a delete is a
 * soft-delete tombstone (deleted/deleted_at + LWW updated_at) the merge keeps an
 * out-of-date peer from resurrecting — mirroring creative_director_projects.
 *
 * Concurrency: the trust model is single-user, but a board has more than one
 * write path that can touch the SAME board (board PATCH + item add/update/remove
 * fired from different UI affordances), and a read-modify-write spanning two
 * pool round-trips would lose updates. So every mutator runs inside
 * withTransaction + `SELECT … FOR UPDATE` — the row lock serializes concurrent
 * writes to one board without blocking writes to other boards.
 *
 * All mutation semantics live in logic.js so the transforms stay unit-testable
 * without a live DB; this module only does row I/O + locking.
 */

import { randomUUID } from 'crypto';
import { query, withTransaction } from '../../lib/db.js';
import { ServerError } from '../../lib/errorHandler.js';
import { mirrorTimestamp } from '../../lib/pgTimestamp.js';
import {
  buildBoardRecord,
  applyBoardPatch,
  applyBoardRestore,
  addItem,
  updateItem,
  removeItem,
  claimItemRender,
  settleItemRender,
  applyRenderedItem,
  projectQueuedNoteRenders,
  mergeBoardRecord,
  applyPinterestLink,
  healPinterestFeedRecord,
  clearPinterestLinkRecord,
  appendPinterestPins,
  appendImportedItems as appendImportedItemsRecord,
  applyLocalizedImageUrls,
  summarizeBoard,
} from './logic.js';
import {
  maybeJournalBeforeOverwrite, setSyncBaseHash, contentHashForRecord, flushBaseHashes, deleteSyncBaseHash,
  withBaseHashFlushBatch,
} from '../../lib/conflictJournal.js';
import { buildCompositeBoardRecord } from './compositeRecord.js';
import { toPgJson } from '../../lib/pgJson.js';

const SYNC_MERGE_CHUNK_SIZE = 100;

// `data` JSONB is the whole record; name/created_at/updated_at mirror into
// columns (kept in lockstep on every write) for the live-list sort. Reads
// always return `data` verbatim so consumers see the exact stored shape.
function rowToBoard(row) {
  if (!row) return null;
  return row.data;
}

function prepareBoardRow(board, now) {
  const createdAt = mirrorTimestamp(board.createdAt, now);
  return {
    id: board.id,
    name: board.name,
    data: toPgJson(board),
    createdAt,
    updatedAt: mirrorTimestamp(board.updatedAt, createdAt),
    deleted: board.deleted === true,
    deletedAt: mirrorTimestamp(board.deletedAt, null),
  };
}

async function persist(exec, board) {
  const row = prepareBoardRow(board, new Date().toISOString());
  await exec(
    `INSERT INTO mood_boards (id, name, data, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [row.id, row.name, row.data, row.createdAt, row.updatedAt, row.deleted, row.deletedAt],
  );
  return board;
}

async function persistMany(exec, boards) {
  if (boards.length === 0) return;
  const now = new Date().toISOString();
  const rows = boards.map((board) => prepareBoardRow(board, now));
  await exec(
    `INSERT INTO mood_boards (id, name, data, created_at, updated_at, deleted, deleted_at)
     SELECT * FROM UNNEST($1::text[], $2::text[], $3::jsonb[], $4::timestamptz[], $5::timestamptz[], $6::boolean[], $7::timestamptz[])
     ON CONFLICT (id) DO UPDATE SET
       name = EXCLUDED.name,
       data = EXCLUDED.data,
       updated_at = EXCLUDED.updated_at,
       deleted = EXCLUDED.deleted,
       deleted_at = EXCLUDED.deleted_at`,
    [
      rows.map((r) => r.id),
      rows.map((r) => r.name),
      rows.map((r) => r.data),
      rows.map((r) => r.createdAt),
      rows.map((r) => r.updatedAt),
      rows.map((r) => r.deleted),
      rows.map((r) => r.deletedAt),
    ],
  );
}

export async function listBoards({ includeDeleted = false } = {}) {
  const filter = includeDeleted ? '' : 'WHERE deleted = FALSE';
  // updated_at DESC — most-recently-touched first (the board grid's default).
  const result = await query(`SELECT data FROM mood_boards ${filter} ORDER BY updated_at DESC`);
  return result.rows.map(rowToBoard);
}

/**
 * Board-card rows for `GET /api/mood-boards?view=summary`. The heavy `taste`,
 * `style` and per-item `analysis` bodies stay in the database: SQL keeps a
 * five-field projection of each item (plus whether it is analyzed) and the
 * scalar columns the card prints, and `summarizeBoard` folds that into counts,
 * flags and the first few thumbnails.
 */
export async function listBoardSummaries() {
  const result = await query(
    `SELECT id, name,
            data->>'description' AS description,
            data->>'posterImageRef' AS "posterImageRef",
            COALESCE(data->>'createdAt', to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "createdAt",
            COALESCE(data->>'updatedAt', to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) AS "updatedAt",
            jsonb_typeof(data->'taste') AS "tasteType",
            data#>>'{style,prompt}' AS "stylePrompt",
            CASE WHEN jsonb_typeof(data->'items') = 'array' THEN COALESCE((
              SELECT jsonb_agg(jsonb_build_object(
                'id', item->'id', 'type', item->'type', 'imageUrl', item->'imageUrl',
                'mediaKey', item->'mediaKey', 'caption', item->'caption',
                'analyzed', COALESCE(item #>> '{analysis,prompt}', '') ~ '\\S'
              ) ORDER BY position)
              FROM jsonb_array_elements(data->'items') WITH ORDINALITY AS entries(item, position)
            ), '[]'::jsonb) ELSE '[]'::jsonb END AS items
       FROM mood_boards WHERE deleted = FALSE ORDER BY updated_at DESC, id ASC`,
  );
  return result.rows.map(summarizeBoard);
}

/**
 * Every live board as `{ id, name, pinnedItemId }` for the Pin menu: the id of
 * the item this asset is pinned as on that board, or null. Matches by media key
 * when the asset has one, else by the image URL it was pinned under — the same
 * rule the menu applied client-side when it downloaded every board's items.
 */
export async function listBoardPins({ mediaKey = '', imageUrl = '' } = {}) {
  const result = await query(
    `SELECT id, name, (
        SELECT item->>'id'
          FROM jsonb_array_elements(CASE WHEN jsonb_typeof(data->'items') = 'array' THEN data->'items' ELSE '[]'::jsonb END)
               WITH ORDINALITY AS entries(item, position)
         WHERE jsonb_typeof(item) = 'object'
           AND CASE WHEN $1::text <> '' THEN item->>'mediaKey' = $1::text
                    ELSE $2::text <> '' AND item->>'imageUrl' = $2::text END
         ORDER BY position LIMIT 1
      ) AS "pinnedItemId"
       FROM mood_boards WHERE deleted = FALSE ORDER BY updated_at DESC, id ASC`,
    [mediaKey, imageUrl],
  );
  return result.rows.map((row) => ({ id: row.id, name: row.name || '', pinnedItemId: row.pinnedItemId ?? null }));
}

/** Keep saved board ownership stable until a media retirement has settled. */
export async function withBoardMediaReferences(work) {
  return withTransaction(async client => {
    // Includes every writer, including peer merges: a prior writer commits
    // before this snapshot; later writes wait until retirement releases it.
    await client.query('LOCK TABLE mood_boards IN SHARE MODE');
    const { rows } = await client.query('SELECT data FROM mood_boards WHERE deleted = FALSE');
    return work(rows.map(rowToBoard));
  });
}

/**
 * Live boards as `{ id, name }`, newest first — for pickers that need only the
 * label, without reading and shipping every board's items (up to 500 each).
 */
export async function listBoardNames() {
  const result = await query(`SELECT id, name FROM mood_boards WHERE deleted = FALSE ORDER BY updated_at DESC, id ASC`);
  return result.rows.map((row) => ({ id: row.id, name: row.name || '' }));
}

/** Live boards with a composed style, as `{ id, name, prompt, negativePrompt }`, without items. */
export async function listStyledBoards() {
  const { rows } = await query(`SELECT id, name, data#>>'{style,prompt}' AS prompt, data#>>'{style,negativePrompt}' AS "negativePrompt"
    FROM mood_boards WHERE deleted = FALSE AND data#>>'{style,prompt}' <> '' ORDER BY id`);
  return rows;
}

/** Live boards as `{ id, name, description }`, newest first — the fields ⌘K search matches, without items. */
export async function listBoardSearchRows() {
  const result = await query(`SELECT id, name, data->>'description' AS description FROM mood_boards WHERE deleted = FALSE ORDER BY updated_at DESC, id ASC`);
  return result.rows.map((row) => ({ id: row.id, name: row.name || '', description: row.description || '' }));
}

export async function getBoard(id, { includeDeleted = false } = {}) {
  const result = await query(`SELECT data FROM mood_boards WHERE id = $1`, [id]);
  const board = rowToBoard(result.rows[0]);
  if (!board) return null;
  return includeDeleted || !board.deleted ? board : null;
}

/** Live board ids (or all when includeDeleted) — used by tombstone GC sweeps. */
export async function listBoardIds({ includeDeleted = false } = {}) {
  const result = includeDeleted
    ? await query(`SELECT id FROM mood_boards`)
    : await query(`SELECT id FROM mood_boards WHERE deleted = FALSE`);
  return result.rows.map((r) => r.id);
}

export async function createBoard(input) {
  const id = `mb-${randomUUID()}`;
  const board = buildBoardRecord(input, { id });
  await persist(query, board);
  console.log(`🎨 Created mood board: ${id}`);
  return board;
}

export async function createCompositeBoard(input, boards) {
  const board = buildCompositeBoardRecord(input, boards, { id: `mb-${randomUUID()}` });
  await persist(query, board);
  return board;
}

// Lock the row, apply `mutate(board)`, persist (unless skipPersist), and return
// the mutator's continuation. Throws NOT_FOUND when the row is absent.
async function withLockedBoard(id, mutate) {
  return withTransaction(async (client) => {
    const sel = await client.query(
      `SELECT data FROM mood_boards WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const board = rowToBoard(sel.rows[0]);
    // A tombstoned board (#1564 soft-delete) is treated as gone for every
    // user-facing mutator — without this, an item add/update/remove or a PATCH
    // after deletion would resurrect the row, bump updatedAt, and re-push a
    // modified tombstone to peers while getBoard 404s the same id.
    // mergeBoardsFromSync (peer tombstone apply) bypasses this path via its own
    // persist, so receiving a tombstone still works.
    if (!board || board.deleted) {
      throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
    }
    const { board: next, result, skipPersist } = mutate(board);
    if (!skipPersist) await persist(client.query.bind(client), next);
    return { board: next, result };
  });
}

export async function updateBoard(id, patch) {
  const { board } = await withLockedBoard(id, (b) => ({ board: applyBoardPatch(b, patch) }));
  return board;
}

// Compare and attach under the same row lock so an edited style keeps its poster.
export async function attachBoardPoster(id, style, filename) {
  const { board } = await withLockedBoard(id, (b) => {
    if (b.style?.prompt !== style.prompt || (b.style?.negativePrompt || '') !== (style.negativePrompt || '')) {
      throw new ServerError('Board style changed while the image rendered. Retry Make complete.', { status: 409, code: 'MOOD_BOARD_STYLE_CHANGED' });
    }
    return { board: applyBoardPatch(b, { posterImageRef: filename }) };
  });
  return board;
}

/**
 * Faithful conflict-restore (RESTORABLE_FIELDS.moodBoard = name/description/items/style/posterImageRef)
 * wired into conflictJournalResolver. Goes through the row lock + tombstone guard
 * like every other mutator, but uses applyBoardRestore so a "restore my whole
 * version" also brings back items[] (applyBoardPatch only touches name/description).
 */
export async function restoreBoard(id, patch) {
  const { board } = await withLockedBoard(id, (b) => ({ board: applyBoardRestore(b, patch) }));
  return board;
}

export async function deleteBoard(id) {
  // Soft-delete tombstone (#1564) so the deletion federates and an out-of-date
  // peer can't resurrect the board via the LWW merge. The row stays; `deleted`
  // flips and `updatedAt`/`deletedAt` stamp now so the tombstone wins on merge.
  return withTransaction(async (client) => {
    const sel = await client.query(
      `SELECT data FROM mood_boards WHERE id = $1 FOR UPDATE`,
      [id],
    );
    const current = rowToBoard(sel.rows[0]);
    if (!current || current.deleted) throw new ServerError('Mood board not found', { status: 404, code: 'NOT_FOUND' });
    const now = new Date().toISOString();
    const next = { ...current, deleted: true, deletedAt: now, updatedAt: now };
    await persist(client.query.bind(client), next);
    return { ok: true };
  });
}

/**
 * Merge an incoming batch of board records from a peer (per-record push). Each
 * record's read-modify-write runs inside `withTransaction` + `SELECT … FOR
 * UPDATE` so a concurrent local edit can't lose to (or clobber) the merge. LWW
 * on `updatedAt` (tombstone-aware) via the shared `mergeBoardRecord` decision —
 * identical contract to mergeProjectsFromSync: seeds/advances the conflict-journal
 * base hash and journals the about-to-be-overwritten local version when remote
 * wins (best-effort, never throws into the merge). `senderSchemaVersions` is the
 * peer's advertised wire versions; a moodBoards sender below v2 cannot carry
 * video pins, so the merge keeps the receiver's. Returns `{ applied, count }`.
 */
export async function mergeBoardsFromSync(remoteBoards, { source = { via: 'sync', peerId: null }, senderSchemaVersions = null } = {}) {
  if (!Array.isArray(remoteBoards)) return { applied: false, count: 0 };
  let changed = 0;
  for (let offset = 0; offset < remoteBoards.length; offset += SYNC_MERGE_CHUNK_SIZE) {
    const chunk = remoteBoards.slice(offset, offset + SYNC_MERGE_CHUNK_SIZE);
    const ids = [...new Set(chunk.map((r) => (typeof r?.id === 'string' && r.id ? r.id : null)).filter(Boolean))].sort();
    if (ids.length === 0) continue;
    const chunkChanged = await withTransaction(async (client) => {
      const sel = await client.query(
        `SELECT id, data FROM mood_boards WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`,
        [ids],
      );
      const byId = new Map();
      for (const row of sel.rows) {
        const board = rowToBoard(row);
        if (board) byId.set(row.id, board);
      }
      const finalById = new Map();
      const toJournal = [];
      const seenIds = new Set();
      let appliedCount = 0;
      for (const remote of chunk) {
        const local = typeof remote?.id === 'string' ? (byId.get(remote.id) ?? null) : null;
        const { next, inserted, remoteWins, changed: didChange } = mergeBoardRecord(local, remote, { senderSchemaVersions });
        if (!next) continue; // malformed remote → dropped
        // local wins, OR remote won but is byte-identical to local (already agree).
        if (!inserted && (!remoteWins || !didChange)) continue;
        if (!inserted && !seenIds.has(next.id)) {
          toJournal.push({ kind: 'moodBoard', id: next.id, local, remote: next, source });
        }
        seenIds.add(next.id);
        byId.set(next.id, next);
        finalById.set(next.id, next);
        appliedCount += 1;
      }
      if (finalById.size === 0) return 0;
      for (const entry of toJournal) {
        await maybeJournalBeforeOverwrite(entry);
      }
      const ordered = [...finalById.keys()].sort().map((id) => finalById.get(id));
      await persistMany(client.query.bind(client), ordered);
      for (const board of ordered) {
        await setSyncBaseHash('moodBoard', board.id, contentHashForRecord('moodBoard', board));
      }
      return appliedCount;
    });
    changed += chunkChanged;
  }
  await flushBaseHashes();
  if (changed === 0) return { applied: false, count: 0 };
  return { applied: true, count: changed };
}

/**
 * Hard-remove tombstoned boards whose deletedAt is older than the cutoff. Called
 * by tombstoneGc once every subscribed peer has acked the deletion. Evicts each
 * pruned board's conflict-journal base hash (mirrors pruneTombstonedProjects).
 */
export async function pruneTombstonedBoards(olderThanMs) {
  if (!Number.isFinite(olderThanMs)) return { pruned: 0 };
  const cutoffIso = new Date(olderThanMs).toISOString();
  const { rows } = await query(
    `DELETE FROM mood_boards
     WHERE deleted = TRUE AND deleted_at IS NOT NULL AND deleted_at < $1
     RETURNING id`,
    [cutoffIso],
  );
  await withBaseHashFlushBatch(async () => {
    for (const r of rows) await deleteSyncBaseHash('moodBoard', r.id);
  });
  return { pruned: rows.length };
}

export async function addBoardItem(id, itemInput) {
  const { result } = await withLockedBoard(id, (b) => {
    const { board, item } = addItem(b, itemInput);
    return { board, result: item, skipPersist: board === b };
  });
  return result;
}

export async function updateBoardItem(id, itemId, patch) {
  const { result } = await withLockedBoard(id, (b) => {
    const { board, item } = updateItem(b, itemId, patch);
    return { board, result: item };
  });
  return result;
}

// Text note render lifecycle (#10531) — see the logic.js transforms. The two
// settle steps skip the write when the note moved on (stale job).
// Re-check liveness under the row lock. A pre-lock snapshot can mark a render
// that was claimed while this read was in flight. Returns null when the board
// was deleted between the read and the lock.
export async function healQueuedNoteRenders(id, { getJob, now } = {}) {
  try {
    let changed = false;
    const locked = await withLockedBoard(id, (board) => {
      const projected = projectQueuedNoteRenders(board, { getJob, now });
      changed = projected.changed;
      return { board: projected.board, skipPersist: !projected.changed };
    });
    return { board: locked.board, changed };
  } catch (err) {
    if (err?.code === 'NOT_FOUND') return null;
    throw err;
  }
}

export async function claimBoardItemRender(id, itemId, opts) {
  const { result } = await withLockedBoard(id, (b) => {
    const { board, item } = claimItemRender(b, itemId, opts);
    return { board, result: item };
  });
  return result;
}

export async function settleBoardItemRender(id, itemId, patch) {
  const { result } = await withLockedBoard(id, (b) => {
    const { board, item, changed } = settleItemRender(b, itemId, patch);
    return { board, result: { item, changed }, skipPersist: !changed };
  });
  return result;
}

export async function applyBoardItemRender(id, itemId, rendered) {
  const { result } = await withLockedBoard(id, (b) => {
    const { board, item, changed } = applyRenderedItem(b, itemId, rendered);
    return { board, result: changed ? item : null, skipPersist: !changed };
  });
  return result;
}

// ─── Pinterest board link (mood-board importer) ──────────────────────────────

// Link (or re-link) the board to a Pinterest RSS feed.
export async function setPinterestLink(id, link) {
  const { board } = await withLockedBoard(id, (b) => ({ board: applyPinterestLink(b, link) }));
  return board;
}

// Self-heal a stale feed URL under lock, skipping the write (and peer push) when
// the user unlinked/repointed concurrently or it's already corrected (see
// healPinterestFeedRecord). Returns { board, changed }.
export async function healPinterestFeed(id, link) {
  let changed = false;
  const { board } = await withLockedBoard(id, (b) => {
    const { board: next, changed: didChange } = healPinterestFeedRecord(b, link);
    changed = didChange;
    return { board: next, skipPersist: !didChange };
  });
  return { board, changed };
}

// Unlink. Skips the write (and peer push) when the board wasn't linked.
export async function clearPinterestLink(id) {
  const { board } = await withLockedBoard(id, (b) => {
    const { board: next, changed } = clearPinterestLinkRecord(b);
    return { board: next, skipPersist: !changed };
  });
  return board;
}

// Append the freshly-downloaded pins in ONE locked write (rather than N
// addBoardItem round-trips) and stamp lastSyncedAt. Persists on every real sync
// so a zero-new sync still records the check — but skips the write entirely when
// appendPinterestPins aborts (the link changed mid-sync, see opts.expectedFeedUrl).
// Returns { board, added, aborted }.
export async function appendPinterestItems(id, imported, opts = {}) {
  const { board, result } = await withLockedBoard(id, (b) => {
    const { board: next, added, aborted } = appendPinterestPins(b, imported, opts);
    return { board: next, result: { added, aborted }, skipPersist: aborted };
  });
  return { board, ...result };
}

// Append already-downloaded one-shot import items (X post importer) in ONE
// locked write. Unlike appendPinterestItems, there's no persisted link to
// stamp or race against — skips the write entirely when nothing new landed.
export async function appendImportedItems(id, imported) {
  const { board, result } = await withLockedBoard(id, (b) => {
    const { board: next, added } = appendImportedItemsRecord(b, imported);
    return { board: next, result: { added }, skipPersist: added === 0 };
  });
  return { board, ...result };
}

// Swap external image URLs for their re-hosted local copies in ONE locked write.
// Skips the write when nothing still matches. Returns { board, changed }.
export async function applyLocalizedItemImages(id, replacements) {
  const { board, result } = await withLockedBoard(id, (b) => {
    const { board: next, changed } = applyLocalizedImageUrls(b, replacements);
    return { board: next, result: changed, skipPersist: changed === 0 };
  });
  return { board, changed: result };
}

export async function removeBoardItem(id, itemId) {
  // Unknown itemId → skip the write entirely (no-op, no updated_at bump). The
  // route still 200s — removing an already-gone item is idempotent.
  const { board } = await withLockedBoard(id, (b) => {
    const { board: next, removed } = removeItem(b, itemId);
    return { board: next, skipPersist: !removed };
  });
  return board;
}
