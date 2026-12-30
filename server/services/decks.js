/**
 * Decks — db-primary card-deck design projects (playing cards and tarot).
 *
 * A deck row holds the style guide (notes + embrace/avoid influences), the
 * shared layout clause and face-orientation rule, sample references (gallery
 * images the vision step analyzed), per-record render/LLM pins and an optional
 * universe link. Each
 * card is its own `deck_cards` row so a completed render attaches to exactly
 * one card, serialized by the completion hook per deck. Rendered bytes stay in
 * the shared gallery (`data/images/`) and are referenced by filename, the same
 * way universe canon entries carry `imageRefs`.
 *
 * Federated (record kind `deck`, sync category `decks`): a deck rides one push
 * carrying its own row plus the FULL card roster, merged whole-record LWW on
 * the deck's `updatedAt`. The install-capability pins (`imageMode` /
 * `imageModelId` / `promptLlm`) and each card's in-flight `render` job state
 * are machine-local and stripped from the wire (`syncWire.js`'s `deck` case) —
 * a peer may not have the pinned provider, and a jobId means nothing there.
 * Rendered gallery bytes flow through the push asset manifest, so a received
 * card's `imageRefs` resolve locally. A deck that references a universe carries
 * only that universe's id — no canon text crosses with it.
 */

import { randomUUID } from 'node:crypto';
import { query, withTransaction, ensureSchema } from '../lib/db.js';
import { ServerError } from '../lib/errorHandler.js';
import { trimTo, isNonBlankStr } from '../lib/textUtils.js';
import { sanitizeLlmRoutePin } from '../lib/llmRoutePin.js';
import { universeVisualStyleTokens } from '../lib/universe/universeVisualStyle.js';
import {
  DECK_CARD_SIZE, DECK_CARD_SIZE_BY_KIND, DEFAULT_DECK_CARD_ORIENTATION, DEFAULT_LAYOUT_PROMPT,
  cardActiveImageRef, deckCardOrientation, deckCardRoster, deckCompletion,
} from '../lib/deckTemplates.js';
import { DECK_CARD_IMAGE_REFS_MAX, DECK_SAMPLES_MAX } from '../lib/deckTemplates.js';
import { recordRenderPin } from '../lib/renderTargets.js';
import { UUID_RE } from '../lib/fileCore.js';
import { toPgJson } from '../lib/pgJson.js';
import { stampRestoredRecord } from '../lib/peer/restoredRecordStamp.js';
import {
  contentHashForRecord, setSyncBaseHash, deleteSyncBaseHash, flushBaseHashes,
  withBaseHashFlushBatch, maybeJournalBeforeOverwrite,
} from '../lib/conflictJournal.js';
import { emitRecordUpdated, emitRecordInvalidated, emitRecordDeleted, autoSubscribeRecordToAllPeers } from './sharing/recordEvents.js';

const notFound = (what = 'Deck') => new ServerError(`${what} not found`, {
  status: 404, code: what === 'Deck' ? 'DECK_NOT_FOUND' : 'DECK_CARD_NOT_FOUND',
});

const isoOrNull = (v) => (v instanceof Date ? v.toISOString() : (v || null));

// The peer-sync record kind for a deck (see the Federation section below).
export const DECK_KIND = 'deck';

const SYNC_MERGE_CHUNK_SIZE = 100;
const DECK_LOCK_NAMESPACE = 'portos:deck';

// Acquire transaction-scoped per-deck advisory locks in deterministic ascending
// hash order before any lookup or insert. `SELECT ... FOR UPDATE` only locks
// existing rows, so concurrent first-inserts of an unseen deck would otherwise
// both see no local row and let an older revision's ON CONFLICT UPDATE overwrite
// a newer one. Ordering distinct lock keys guarantees deadlock freedom across
// overlapping multi-deck batches.
async function lockDeckIds(client, ids) {
  if (!ids.length) return;
  await client.query(
    `WITH keys AS MATERIALIZED (
       SELECT DISTINCT hashtext(id::text) AS lock_key
       FROM unnest($2::uuid[]) AS id
       ORDER BY lock_key
     )
     SELECT pg_advisory_xact_lock(hashtext($1), lock_key)
     FROM keys`,
    [DECK_LOCK_NAMESPACE, ids],
  );
}

const filenames = (values) => (Array.isArray(values) ? values : []).map((v) => trimTo(v)).filter(Boolean);

// ── Projections ──────────────────────────────────────────────────────────────

const projectDeck = (row) => {
  const d = row.definition && typeof row.definition === 'object' ? row.definition : {};
  const pin = recordRenderPin(d);
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    universeId: row.universe_id || null,
    description: trimTo(d.description),
    styleNotes: trimTo(d.styleNotes),
    influences: universeVisualStyleTokens(d),
    layoutPrompt: trimTo(d.layoutPrompt) || DEFAULT_LAYOUT_PROMPT[row.kind] || '',
    cardOrientation: deckCardOrientation({ kind: row.kind, cardOrientation: d.cardOrientation }),
    cardOrientationPrompt: trimTo(d.cardOrientationPrompt) || null,
    samples: Array.isArray(d.samples) ? d.samples : [],
    imageMode: pin.mode,
    imageModelId: pin.modelId,
    cardSize: d.cardSize?.width && d.cardSize?.height ? d.cardSize : { ...(DECK_CARD_SIZE_BY_KIND[row.kind] || DECK_CARD_SIZE) },
    promptLlm: sanitizeLlmRoutePin(d.promptLlm),
    // ISO strings, not the driver's Date objects: these are the LWW clock the
    // sync merge compares and the wire form hashes, and a Date compares as
    // "not a string" (so every remote would win). JSON output is unchanged.
    createdAt: isoOrNull(row.created_at),
    updatedAt: isoOrNull(row.updated_at),
    deleted: row.deleted === true,
    deletedAt: row.deleted === true ? isoOrNull(row.deleted_at) : null,
  };
};

const projectCard = (row) => {
  const d = row.definition && typeof row.definition === 'object' ? row.definition : {};
  return {
    id: row.id,
    deckId: row.deck_id,
    key: row.key,
    position: row.position,
    name: trimTo(d.name),
    group: trimTo(d.group),
    groupLabel: trimTo(d.groupLabel),
    rank: d.rank ?? null,
    motif: trimTo(d.motif) || null,
    prompt: trimTo(d.prompt),
    negativePrompt: trimTo(d.negativePrompt),
    canonRef: d.canonRef && typeof d.canonRef === 'object' ? d.canonRef : null,
    imageRefs: filenames(d.imageRefs),
    primaryImageRef: trimTo(d.primaryImageRef) || null,
    // Present only once set, so decks nobody has reviewed keep the record
    // shape (and the federation content hash) they had before approvals existed.
    ...(Object.hasOwn(d, 'approvedImageRef') ? { approvedImageRef: trimTo(d.approvedImageRef) || null } : {}),
    render: d.render && typeof d.render === 'object' ? d.render : null,
    updatedAt: isoOrNull(row.updated_at),
  };
};

// ── Reads ────────────────────────────────────────────────────────────────────

const loadCards = async (client, deckId) => {
  const { rows } = await client.query('SELECT * FROM deck_cards WHERE deck_id = $1 ORDER BY position', [deckId]);
  return rows.map(projectCard);
};

const MISSING_RENDER_JOB_ERROR = 'Render job no longer exists — retry to render again';

// A restart-failed job reaches `markCardRenderTerminal` through the render hook.
// What remains here is a reference the queue no longer knows (pruned from the
// archive, or never stamped with a job id): fail it so the card isn't stuck
// queued. The wire strips `render`, so this must not move either clock.
function projectMissingCardRenders(cards, isKnown = () => false) {
  const updates = [];
  let changed = false;
  const next = (Array.isArray(cards) ? cards : []).map((card) => {
    const render = card?.render;
    if (!render || render.status !== 'queued') return card;
    if (render.jobId && isKnown(render.jobId)) return card;
    changed = true;
    updates.push({ id: card.id, jobId: render.jobId || '' });
    return { ...card, render: { ...render, status: 'failed', error: MISSING_RENDER_JOB_ERROR } };
  });
  return { cards: changed ? next : cards, changed, updates };
}

async function reconcileMissingCardRenders(deckId, cards) {
  if (!cards.some((card) => card.render?.status === 'queued')) return null;
  const { getJob } = await import('./mediaJobQueue/index.js');
  const projected = projectMissingCardRenders(cards, (jobId) => Boolean(getJob(jobId)));
  if (!projected.changed) return null;
  const stampedAt = new Date().toISOString();
  const { wrote, freshCards } = await withTransaction(async (client) => {
    const { rows: deckRows } = await client.query('SELECT id FROM decks WHERE id = $1 FOR UPDATE', [deckId]);
    if (!deckRows[0]) return { wrote: 0, freshCards: null };
    const { rowCount } = await client.query(
      `UPDATE deck_cards c
         SET definition = jsonb_set(
           c.definition,
           '{render}',
           (c.definition->'render') || jsonb_build_object('status', 'failed', 'error', $4::text, 'updatedAt', $5::text)
         )
        FROM unnest($2::uuid[], $3::text[]) AS v(id, job_id)
       WHERE c.deck_id = $1 AND c.id = v.id
         AND c.definition->'render'->>'status' = 'queued'
         AND COALESCE(c.definition->'render'->>'jobId', '') = v.job_id`,
      [
        deckId,
        projected.updates.map((card) => card.id),
        projected.updates.map((card) => card.jobId),
        MISSING_RENDER_JOB_ERROR,
        stampedAt,
      ],
    );
    return { wrote: rowCount, freshCards: await loadCards(client, deckId) };
  });
  if (wrote) console.log(`🃏 Deck ${deckId}: a card render's job no longer exists — marked failed`);
  return freshCards;
}

// Attach `completion` to deck rows. Completion reads three card fields; project
// just those instead of every card's prompt/history so the index page doesn't
// pull the whole deck. Scoped to the decks actually being returned — a tombstone
// keeps its roster until the GC sweep, so an unscoped scan drags every
// pending-deletion deck's cards through this query for a `byDeck` entry nothing
// ever looks up.
async function projectDecksWithCompletion(rows) {
  const { rows: cardRows } = await query(`SELECT deck_id, jsonb_build_object(
      'prompt', left(definition->>'prompt', 1), 'imageRefs', COALESCE(definition->'imageRefs', '[]'::jsonb), 'render', definition->'render'
    ) AS definition FROM deck_cards WHERE deck_id = ANY($1::uuid[])`, [rows.map((r) => r.id)]);
  const byDeck = Map.groupBy(cardRows, (r) => r.deck_id);
  return rows.map((row) => ({
    ...projectDeck(row),
    completion: deckCompletion((byDeck.get(row.id) || []).map((r) => r.definition)),
  }));
}

export async function listDecks({ includeDeleted = false } = {}) {
  await ensureSchema();
  const { rows } = await query(
    `SELECT * FROM decks ${includeDeleted ? '' : 'WHERE deleted IS NOT TRUE'} ORDER BY updated_at DESC, id`,
  );
  return projectDecksWithCompletion(rows);
}

/**
 * Live decks as `{ id, name, description }`, newest first: the palette search
 * needs labels only, so no cards or completion are read.
 */
export async function listDeckNames() {
  await ensureSchema();
  const { rows } = await query(
    `SELECT id, name, definition->>'description' AS description FROM decks WHERE deleted IS NOT TRUE ORDER BY updated_at DESC, id`,
  );
  return rows.map((row) => ({ id: row.id, name: row.name || '', description: trimTo(row.description) }));
}

/**
 * One page of the deck index, sliced in SQL so only the returned decks' rows
 * (and their cards' completion fields) are read. Same ordering and row shape as
 * `listDecks`; `total` counts every matching deck.
 */
export async function listDeckPage({ limit, offset = 0, includeDeleted = false } = {}) {
  await ensureSchema();
  const where = includeDeleted ? '' : 'WHERE deleted IS NOT TRUE';
  const { rows } = await query(
    `SELECT *, COUNT(*) OVER()::int AS total_count FROM decks ${where} ORDER BY updated_at DESC, id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  let total = rows[0]?.total_count;
  // An offset past the end returns no rows, so the window count is unavailable.
  if (total === undefined) {
    ({ rows: [{ total }] } = await query(`SELECT COUNT(*)::int AS total FROM decks ${where}`));
  }
  return { items: await projectDecksWithCompletion(rows), total, limit, offset };
}

const EMPTY_COMPLETION = Object.freeze({
  total: 0, prompted: 0, rendered: 0, inFlight: 0, failed: 0, approved: 0, percent: 0,
});

const projectDeckSummary = (row, completion) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  universeId: row.universe_id || null,
  updatedAt: isoOrNull(row.updated_at),
  completion: completion || { ...EMPTY_COMPLETION },
});

// Complete ECMAScript String.prototype.trim() whitespace + LineTerminator set
// (U+0009–U+000D, U+0020, U+00A0, U+1680, U+2000–U+200A, U+2028, U+2029,
// U+202F, U+205F, U+3000, U+FEFF) for exact SQL parity with `trimTo()`.
const PG_TRIM_WS =
  "E' \\t\\n\\r\\f\\u000B\\u00A0\\u1680\\u2000\\u2001\\u2002\\u2003\\u2004\\u2005\\u2006\\u2007\\u2008\\u2009\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF'";

// Aggregate per-deck completion counters in PostgreSQL so index reads transfer
// one summary row per deck instead of every card row. CASE-normalizes raw JSONB
// fields with strict type checks and whitespace trimming to mirror `projectCard`
// + `cardStatus` + `cardApproved` in `lib/deckTemplates.js`, including for
// legacy/restored rows with missing or malformed keys.
async function projectDeckSummariesWithCompletion(rows) {
  if (!rows.length) return [];
  const { rows: statRows } = await query(
    `SELECT
       c.deck_id,
       COUNT(*)::int AS total,
       COUNT(*) FILTER (WHERE norm.has_prompt)::int AS prompted,
       COUNT(*) FILTER (WHERE norm.render_status IN ('queued', 'running'))::int AS in_flight,
       COUNT(*) FILTER (
         WHERE norm.render_status NOT IN ('queued', 'running')
           AND norm.has_images
       )::int AS rendered,
       COUNT(*) FILTER (
         WHERE norm.render_status IN ('failed', 'canceled')
           AND NOT norm.has_images
       )::int AS failed,
       COUNT(*) FILTER (
         WHERE norm.approved_ref IS NOT NULL
           AND norm.active_ref IS NOT NULL
           AND norm.approved_ref = norm.active_ref
       )::int AS approved
     FROM deck_cards c
     CROSS JOIN LATERAL (
       SELECT
         COALESCE(
           ARRAY(
             SELECT trimmed_ref
             FROM (
               SELECT
                 CASE
                   WHEN jsonb_typeof(elem) = 'string'
                     THEN NULLIF(btrim(elem #>> '{}', ${PG_TRIM_WS}), '')
                   ELSE NULL
                 END AS trimmed_ref,
                 ord
               FROM jsonb_array_elements(
                 CASE
                   WHEN jsonb_typeof(c.definition->'imageRefs') = 'array'
                     THEN c.definition->'imageRefs'
                   ELSE '[]'::jsonb
                 END
               ) WITH ORDINALITY AS t(elem, ord)
             ) cleaned
             WHERE trimmed_ref IS NOT NULL
             ORDER BY ord
           ),
           ARRAY[]::text[]
         ) AS refs,
         CASE
           WHEN jsonb_typeof(c.definition->'primaryImageRef') = 'string'
             THEN NULLIF(btrim(c.definition->>'primaryImageRef', ${PG_TRIM_WS}), '')
           ELSE NULL
         END AS primary_ref
     ) img
     CROSS JOIN LATERAL (
       SELECT
         CASE
           WHEN jsonb_typeof(c.definition->'prompt') = 'string'
             THEN btrim(c.definition->>'prompt', ${PG_TRIM_WS}) <> ''
           ELSE FALSE
         END AS has_prompt,
         CASE
           WHEN jsonb_typeof(c.definition->'render') = 'object'
             AND jsonb_typeof(c.definition->'render'->'status') = 'string'
             THEN c.definition->'render'->>'status'
           ELSE ''
         END AS render_status,
         COALESCE(array_length(img.refs, 1), 0) > 0 AS has_images,
         CASE
           WHEN jsonb_typeof(c.definition->'approvedImageRef') = 'string'
             THEN NULLIF(btrim(c.definition->>'approvedImageRef', ${PG_TRIM_WS}), '')
           ELSE NULL
         END AS approved_ref,
         CASE
           WHEN COALESCE(array_length(img.refs, 1), 0) = 0 THEN NULL
           WHEN img.primary_ref IS NOT NULL AND img.primary_ref = ANY(img.refs) THEN img.primary_ref
           ELSE img.refs[array_length(img.refs, 1)]
         END AS active_ref
     ) norm
     WHERE c.deck_id = ANY($1::uuid[])
     GROUP BY c.deck_id`,
    [rows.map((r) => r.id)],
  );
  const byDeck = new Map(statRows.map((s) => {
    const total = Number(s.total) || 0;
    const rendered = Number(s.rendered) || 0;
    return [s.deck_id, {
      total,
      prompted: Number(s.prompted) || 0,
      rendered,
      inFlight: Number(s.in_flight) || 0,
      failed: Number(s.failed) || 0,
      approved: Number(s.approved) || 0,
      percent: total ? Math.round((rendered / total) * 100) : 0,
    }];
  }));
  return rows.map((row) => projectDeckSummary(row, byDeck.get(row.id)));
}

/**
 * Compact index summaries (`{ id, name, kind, universeId, updatedAt, completion }`),
 * newest first, without loading `decks.definition` or individual `deck_cards` rows.
 */
export async function listDeckSummaries({ includeDeleted = false } = {}) {
  await ensureSchema();
  const { rows } = await query(
    `SELECT id, name, kind, universe_id, updated_at FROM decks ${includeDeleted ? '' : 'WHERE deleted IS NOT TRUE'} ORDER BY updated_at DESC, id`,
  );
  return projectDeckSummariesWithCompletion(rows);
}

/**
 * One page of compact deck summaries, sliced in SQL with the same ordering and
 * `{ items, total, limit, offset }` envelope as `listDeckPage`.
 */
export async function listDeckSummaryPage({ limit, offset = 0, includeDeleted = false } = {}) {
  await ensureSchema();
  const where = includeDeleted ? '' : 'WHERE deleted IS NOT TRUE';
  const { rows } = await query(
    `SELECT id, name, kind, universe_id, updated_at, COUNT(*) OVER()::int AS total_count FROM decks ${where} ORDER BY updated_at DESC, id LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  let total = rows[0]?.total_count;
  if (total === undefined) {
    ({ rows: [{ total }] } = await query(`SELECT COUNT(*)::int AS total FROM decks ${where}`));
  }
  return { items: await projectDeckSummariesWithCompletion(rows), total, limit, offset };
}

export async function getDeck(id, { includeDeleted = false, reconcileRenders = true } = {}) {
  await ensureSchema();
  const { rows } = await query('SELECT * FROM decks WHERE id = $1', [id]);
  if (!rows[0] || (!includeDeleted && rows[0].deleted === true)) throw notFound();
  let cards = await loadCards({ query }, id);
  // Sync/internal reads pass reconcileRenders false to skip write transactions.
  if (reconcileRenders) {
    const reconciled = await reconcileMissingCardRenders(id, cards);
    if (reconciled) cards = reconciled;
  }
  return { ...projectDeck(rows[0]), cards, completion: deckCompletion(cards) };
}

// ── Write helpers ────────────────────────────────────────────────────────────

/**
 * Read-mutate-write one deck's definition inside a transaction. `mutate(d, row)`
 * edits the definition copy and may return `{ name, universeId }` column
 * overrides. Resolves with the fresh deck.
 */
async function patchDeck(id, mutate) {
  await ensureSchema();
  await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM decks WHERE id = $1 FOR UPDATE', [id]);
    if (!rows[0] || rows[0].deleted === true) throw notFound();
    const d = { ...(rows[0].definition || {}) };
    const columns = (await mutate(d, rows[0])) || {};
    await client.query(
      'UPDATE decks SET name = $2, universe_id = $3, definition = $4, updated_at = NOW() WHERE id = $1',
      [id, columns.name ?? rows[0].name, columns.universeId === undefined ? rows[0].universe_id : columns.universeId, d],
    );
  });
  emitRecordUpdated(DECK_KIND, id);
  return getDeck(id);
}

/**
 * Read-mutate-write one card's definition. `mutate(d)` edits the copy and
 * returns false to skip the write. Resolves with the projected card, or null
 * when the card is gone / the write was skipped and `missingOk` is set (the
 * completion hook's contract: never throw on a card that vanished).
 *
 * `touch` bumps the DECK's `updatedAt` (the LWW clock the push compares on);
 * `touchCard` bumps the CARD row's. Both default on, and both must be off for
 * a write that only edits machine-local render bookkeeping: the card's
 * `updatedAt` rides the wire and is hashed (only `id`, `deckId` and `render`
 * are stripped — `syncWire.js`), so moving it on a purely local write shifts
 * the deck's content hash and manufactures a phantom conflict on the next
 * push from a peer.
 */
async function patchCard(deckId, cardId, mutate, { missingOk = false, touch = true, touchCard = true } = {}) {
  await ensureSchema();
  return withTransaction(async (client) => {
    const { rows: deckRows } = await client.query('SELECT deleted FROM decks WHERE id = $1 FOR UPDATE', [deckId]);
    if (!deckRows[0] || deckRows[0].deleted === true) {
      if (missingOk) return null;
      throw notFound();
    }
    const { rows } = await client.query('SELECT * FROM deck_cards WHERE deck_id = $1 AND id = $2', [deckId, cardId]);
    if (!rows[0]) {
      if (missingOk) return null;
      throw notFound('Card');
    }
    const d = { ...(rows[0].definition || {}) };
    if (mutate(d) === false) return null;
    const { rows: written } = await client.query(
      `UPDATE deck_cards SET definition = $2${touchCard ? ', updated_at = NOW()' : ''} WHERE id = $1 RETURNING *`,
      [cardId, d],
    );
    if (touch) await client.query('UPDATE decks SET updated_at = NOW() WHERE id = $1', [deckId]);
    return projectCard(written[0]);
  });
}

// ── Deck CRUD ────────────────────────────────────────────────────────────────

async function requireDeckUniverse(universeId) {
  const { getUniverse } = await import('./universeBuilder.js');
  const universe = await getUniverse(universeId).catch(error => {
    if (error.code === 'NOT_FOUND') return null;
    throw error;
  });
  if (!universe) {
    throw new ServerError(`Universe not found: ${universeId}`, { status: 400, code: 'DECK_UNIVERSE_NOT_FOUND' });
  }
  return universe;
}

/**
 * Create a deck and mint its full card roster. When a universe is linked and
 * `seedStyleFromUniverse` is on, the universe's influences + style notes seed
 * the deck's style guide (the deck then evolves independently — a sample
 * analysis or manual edit never writes back to the universe).
 */
export async function createDeck({ name, kind, description = '', universeId = null, seedStyleFromUniverse = true } = {}) {
  await ensureSchema();
  let seeded = { styleNotes: '', influences: { embrace: [], avoid: [] } };
  if (universeId) {
    const universe = await requireDeckUniverse(universeId);
    if (seedStyleFromUniverse) {
      seeded = { styleNotes: trimTo(universe.styleNotes), influences: universeVisualStyleTokens(universe) };
    }
  }
  const id = randomUUID();
  const definition = {
    description: trimTo(description),
    ...seeded,
    layoutPrompt: DEFAULT_LAYOUT_PROMPT[kind],
    cardOrientation: DEFAULT_DECK_CARD_ORIENTATION[kind] || null,
    samples: [],
    cardSize: { ...(DECK_CARD_SIZE_BY_KIND[kind] || DECK_CARD_SIZE) },
  };
  const roster = deckCardRoster(kind);
  await withTransaction(async (client) => {
    await lockDeckIds(client, [id]);
    await client.query(
      'INSERT INTO decks (id, name, kind, universe_id, definition) VALUES ($1, $2, $3, $4, $5)',
      [id, trimTo(name), kind, universeId || null, definition],
    );
    await client.query(
      `INSERT INTO deck_cards (id, deck_id, position, key, definition)
       SELECT v.id, $1, v.position, v.key, v.definition
       FROM unnest($2::uuid[], $3::int[], $4::text[], $5::jsonb[]) AS v(id, position, key, definition)`,
      [
        id,
        roster.map(() => randomUUID()),
        roster.map((_, i) => i),
        roster.map((c) => c.key),
        roster.map((c) => ({
          name: c.name, group: c.group, groupLabel: c.groupLabel, rank: c.rank, motif: c.motif,
          prompt: '', negativePrompt: '', imageRefs: [],
        })),
      ],
    );
  });
  console.log(`🃏 deck created "${trimTo(name)}" kind=${kind} cards=${roster.length}${universeId ? ` universe=${universeId}` : ''}`);
  // Announce to the per-record push pipeline AND auto-subscribe every
  // decks-enabled peer, so a brand-new deck (and its later tombstone)
  // propagates without waiting for a manual subscribe. Mirrors the music-video
  // / creative-director `announceNewProject` shape.
  emitRecordUpdated(DECK_KIND, id);
  autoSubscribeRecordToAllPeers(DECK_KIND, id).catch(() => {});
  return getDeck(id);
}

/**
 * Apply the authored style-guide fields a patch carries onto a deck definition
 * copy. Absent keys preserve; a present key applies. Shared by `updateDeck` and
 * the conflict-journal `restoreDeck` (whose restorable set is exactly these) so
 * a restore can't drift from a normal edit. The install-capability pins are NOT
 * here — a restore never carries them (they're stripped from the wire).
 */
function applyDefinitionPatch(d, patch) {
  if (patch.description !== undefined) d.description = trimTo(patch.description);
  if (patch.styleNotes !== undefined) d.styleNotes = trimTo(patch.styleNotes);
  if (patch.influences !== undefined) d.influences = universeVisualStyleTokens({ influences: patch.influences });
  if (patch.layoutPrompt !== undefined) d.layoutPrompt = trimTo(patch.layoutPrompt);
  if (patch.cardOrientation !== undefined) d.cardOrientation = patch.cardOrientation;
  if (patch.cardOrientationPrompt !== undefined) d.cardOrientationPrompt = trimTo(patch.cardOrientationPrompt) || null;
  if (patch.samples !== undefined) d.samples = Array.isArray(patch.samples) ? patch.samples.slice(0, DECK_SAMPLES_MAX) : [];
  if (patch.cardSize !== undefined) d.cardSize = { width: patch.cardSize.width, height: patch.cardSize.height };
}

/**
 * Patch deck-level fields. Absent keys preserve; a present key applies (so
 * `universeId: null` unlinks and `imageMode: null` clears the pin — the
 * absent-vs-empty rule from root AGENTS.md).
 */
export async function updateDeck(id, patch = {}) {
  if (patch.universeId) await requireDeckUniverse(patch.universeId);
  return patchDeck(id, (d) => {
    applyDefinitionPatch(d, patch);
    if (patch.imageMode !== undefined) d.imageMode = patch.imageMode || null;
    if (patch.imageModelId !== undefined) d.imageModelId = patch.imageModelId || null;
    if (patch.promptLlm !== undefined) d.promptLlm = sanitizeLlmRoutePin(patch.promptLlm);
    return {
      ...(patch.name !== undefined ? { name: trimTo(patch.name) } : {}),
      ...(patch.universeId !== undefined ? { universeId: patch.universeId || null } : {}),
    };
  });
}

/**
 * Soft-delete a deck. A hard delete never reaches a peer — the tombstone is
 * what converges a subscribed instance, and the GC sweep hard-removes it once
 * every peer has had the grace window to see it (`pruneTombstonedDecks`).
 * Card rows are kept so a conflict-journal restore can un-tombstone the deck
 * with its roster intact; the sweep's ON DELETE CASCADE clears them for good.
 */
export async function deleteDeck(id) {
  await ensureSchema();
  const rowCount = await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT deleted FROM decks WHERE id = $1 FOR UPDATE', [id]);
    if (!rows[0] || rows[0].deleted === true) return 0;
    const res = await client.query(
      'UPDATE decks SET deleted = TRUE, deleted_at = NOW(), updated_at = NOW() WHERE id = $1',
      [id],
    );
    return res.rowCount;
  });
  if (!rowCount) throw notFound();
  console.log(`🃏 deck deleted ${id}`);
  emitRecordDeleted(DECK_KIND, id);
  return { ok: true };
}

// ── Cards ────────────────────────────────────────────────────────────────────

/** Patch one card's authored fields (prompt, negative, name, refs, canon link). */
export async function updateCard(deckId, cardId, patch = {}) {
  const card = await patchCard(deckId, cardId, (d) => {
    if (patch.name !== undefined) d.name = trimTo(patch.name);
    if (patch.prompt !== undefined) { d.prompt = trimTo(patch.prompt); d.promptSource = 'edited'; }
    if (patch.negativePrompt !== undefined) d.negativePrompt = trimTo(patch.negativePrompt);
    if (patch.canonRef !== undefined) d.canonRef = patch.canonRef || null;
    if (patch.imageRefs !== undefined) d.imageRefs = filenames(patch.imageRefs).slice(-DECK_CARD_IMAGE_REFS_MAX);
    if (patch.primaryImageRef !== undefined) d.primaryImageRef = patch.primaryImageRef || null;
    // A primary that no longer exists in the history falls back to the latest.
    if (d.primaryImageRef && !filenames(d.imageRefs).includes(d.primaryImageRef)) d.primaryImageRef = null;
    // Approval signs off the image the card shows after this patch.
    if (patch.approved === true) {
      const active = cardActiveImageRef({ imageRefs: filenames(d.imageRefs), primaryImageRef: d.primaryImageRef });
      if (!active) throw new ServerError('Render the card before approving it', { status: 409, code: 'DECK_CARD_NOT_RENDERED' });
      if (patch.approvalImageRef !== active) {
        throw new ServerError('The active artwork changed. Review the current image before approving.', { status: 409, code: 'DECK_CARD_APPROVAL_STALE' });
      }
      d.approvedImageRef = active;
    } else if (patch.approved === false && Object.hasOwn(d, 'approvedImageRef')) {
      d.approvedImageRef = null;
    }
  });
  emitRecordUpdated(DECK_KIND, deckId);
  return card;
}

/**
 * Bulk-apply generated prompts / canon assignments. `entries` is
 * `[{ cardId, prompt?, canonRef? }]`; a card whose id is unknown is skipped
 * (the deck may have been edited between generation and apply). Fill-only
 * prompt writes also skip cards that now have a prompt.
 */
export async function applyCardGenerations(deckId, entries = [], { overwrite = false } = {}) {
  if (!Array.isArray(entries) || !entries.length) return 0;
  const deduped = new Map();
  for (const entry of entries) {
    if (!entry?.cardId) continue;
    const item = deduped.get(entry.cardId) || {
      cardId: entry.cardId, hasPrompt: false, prompt: '', hasCanonRef: false, canonRef: null,
    };
    if (entry.prompt !== undefined) {
      const trimmed = trimTo(entry.prompt);
      if (!item.hasPrompt || overwrite || !item.prompt) {
        item.hasPrompt = true;
        item.prompt = trimmed;
      }
    }
    if (entry.canonRef !== undefined) {
      item.hasCanonRef = true;
      item.canonRef = entry.canonRef || null;
    }
    deduped.set(entry.cardId, item);
  }
  const items = [...deduped.values()];
  if (!items.length) return 0;

  await ensureSchema();
  const applied = await withTransaction(async (client) => {
    const { rows: deckRows } = await client.query('SELECT deleted FROM decks WHERE id = $1 FOR UPDATE', [deckId]);
    if (!deckRows[0] || deckRows[0].deleted === true) return 0;
    const { rowCount } = await client.query(
      `UPDATE deck_cards c
         SET definition = COALESCE(c.definition, '{}'::jsonb)
               || CASE
                    WHEN v.has_prompt THEN jsonb_build_object('prompt', v.prompt, 'promptSource', 'generated')
                    ELSE '{}'::jsonb
                  END
               || CASE
                    WHEN v.has_canon_ref THEN jsonb_build_object('canonRef', v.canon_ref)
                    ELSE '{}'::jsonb
                  END,
             updated_at = NOW()
        FROM unnest($2::uuid[], $3::boolean[], $4::text[], $5::boolean[], $6::jsonb[])
          AS v(id, has_prompt, prompt, has_canon_ref, canon_ref)
       WHERE c.deck_id = $1
         AND c.id = v.id
         AND (
           NOT v.has_prompt
           OR $7::boolean
           OR COALESCE(c.definition->>'prompt', '') = ''
         )`,
      [
        deckId,
        items.map((item) => item.cardId),
        items.map((item) => item.hasPrompt),
        items.map((item) => item.prompt),
        items.map((item) => item.hasCanonRef),
        items.map((item) => item.canonRef),
        Boolean(overwrite),
      ],
    );
    if (rowCount > 0) {
      await client.query('UPDATE decks SET updated_at = NOW() WHERE id = $1', [deckId]);
    }
    return rowCount;
  });
  if (applied > 0) emitRecordUpdated(DECK_KIND, deckId);
  return applied;
}

/**
 * Stamp freshly queued renders onto their cards in one statement:
 * `entries` is `[{ cardId, render }]`. A card the completion hook already
 * filed for the SAME job (a backend that finished before the stamp landed)
 * keeps its completed record — the queued stamp must not regress it.
 *
 * Deliberately leaves `updated_at` alone on both tables: which job a card is
 * waiting on is machine-local bookkeeping the wire strips, so bumping the
 * card's clock would move the deck's sync content hash for a state that means
 * nothing on a peer (#7364).
 */
export async function markCardsRenderQueued(deckId, entries = []) {
  if (!entries.length) return;
  await ensureSchema();
  const stampedAt = new Date().toISOString();
  const rowCount = await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT deleted FROM decks WHERE id = $1 FOR UPDATE', [deckId]);
    if (!rows[0] || rows[0].deleted === true) return 0;
    const res = await client.query(
      `UPDATE deck_cards c
         SET definition = c.definition || jsonb_build_object('render', v.render)
         FROM unnest($2::uuid[], $3::jsonb[]) AS v(id, render)
         WHERE c.deck_id = $1 AND c.id = v.id
           AND COALESCE(c.definition->'render'->>'jobId', '') <> v.render->>'jobId'`,
      [deckId, entries.map((e) => e.cardId), entries.map((e) => ({ ...e.render, updatedAt: stampedAt }))],
    );
    return res.rowCount;
  });
  // Wire-stripped bookkeeping: open tabs need to see "queued", peers need nothing.
  if (rowCount > 0) emitRecordInvalidated(DECK_KIND, deckId);
}

/**
 * Terminal state for a render that never produced a file. Only the job the
 * card is currently waiting on may flip it — a stale failure event for a
 * superseded job must not mark a newer queued render as failed. Like the
 * queued stamp above this edits only the wire-stripped `render` record, so
 * neither clock moves (#7364).
 */
export async function markCardRenderTerminal(deckId, cardId, { jobId, status, error = null }) {
  const card = await patchCard(deckId, cardId, (d) => {
    if (!d.render || d.render.jobId !== jobId) return false;
    d.render = { ...d.render, status, error: error || null, updatedAt: new Date().toISOString() };
  }, { missingOk: true, touch: false, touchCard: false });
  if (card) emitRecordInvalidated(DECK_KIND, deckId);
  return card;
}

/**
 * Attach a completed render to its card (called by the completion hook):
 * append the gallery filename, promote it to primary, clear the in-flight
 * record. Returns the card, or null when the card no longer exists.
 */
export async function attachCardRender({ deckId, cardId, filename, jobId }) {
  const card = await patchCard(deckId, cardId, (d) => {
    d.imageRefs = [...filenames(d.imageRefs).filter((f) => f !== filename), filename].slice(-DECK_CARD_IMAGE_REFS_MAX);
    d.primaryImageRef = filename;
    d.render = { ...(d.render || {}), jobId, status: 'completed', error: null, filename, updatedAt: new Date().toISOString() };
  }, { missingOk: true });
  // `imageRefs` / `primaryImageRef` are wire-visible, so a completed render is
  // a real content change peers must receive (the in-flight `render` stamps
  // above are stripped from the wire and deliberately announce nothing).
  if (card) emitRecordUpdated(DECK_KIND, deckId);
  return card;
}

// ── Samples (style references) ───────────────────────────────────────────────

/**
 * Persist an analyzed sample; with `adopt`, apply the proposed style guide in
 * the same transaction so the pair can't half-land. Idempotent on sample id.
 */
export function addSample(id, sample, { adopt } = {}) {
  return patchDeck(id, (d) => {
    const samples = (Array.isArray(d.samples) ? d.samples : []).filter((s) => s?.id !== sample.id);
    samples.push({
      id: sample.id,
      title: trimTo(sample.title),
      prompt: trimTo(sample.prompt),
      imageRef: sample.imageRef,
      createdAt: sample.createdAt || new Date().toISOString(),
    });
    if (samples.length > DECK_SAMPLES_MAX) {
      throw new ServerError(`A deck holds at most ${DECK_SAMPLES_MAX} samples`, { status: 400, code: 'DECK_SAMPLES_MAX' });
    }
    d.samples = samples;
    if (adopt) {
      d.styleNotes = trimTo(adopt.styleNotes);
      d.influences = universeVisualStyleTokens(adopt);
      if (trimTo(adopt.layoutPrompt)) d.layoutPrompt = trimTo(adopt.layoutPrompt);
    }
  });
}

export function removeSample(id, sampleId) {
  return patchDeck(id, (d) => {
    d.samples = (Array.isArray(d.samples) ? d.samples : []).filter((s) => s?.id !== sampleId);
  });
}

// ── Federation (record kind `deck`, sync category `decks`) ───────────────────
//
// A deck rides ONE push carrying the deck row plus its full card roster, merged
// whole-record LWW on the deck's `updatedAt`. Cards are addressed by their
// stable roster `key` (not by row id) so two machines that minted the same deck
// kind converge on the same 52/78 slots instead of doubling them. Card ids stay
// machine-local for the same reason: the receiver keeps its own row id for a key
// it already holds, and mints one for a key it doesn't.

/**
 * One deck's sanitized record (tombstone surfaced), or null when unknown. Only
 * a genuine miss answers null — a DB fault must NOT read as "absent," or the
 * merge would treat an existing deck as new and skip the LWW compare entirely.
 */
export async function getDeckForSync(id) {
  return getDeck(id, { includeDeleted: true, reconcileRenders: false }).catch((error) => {
    if (error?.code === 'DECK_NOT_FOUND') return null;
    throw error;
  });
}

/** Every LIVE deck as `{ id, updatedAt }` — the full-sync coverage compare set. */
export async function listDecksForSync() {
  await ensureSchema();
  const { rows } = await query('SELECT id, updated_at FROM decks WHERE deleted IS NOT TRUE');
  return rows.map((r) => ({ id: r.id, updatedAt: isoOrNull(r.updated_at) }));
}

/** Bulk inventory for on-demand integrity, including live card image references. */
export async function listDecksForIntegrity() {
  await ensureSchema();
  const { rows } = await query("SELECT id, name, updated_at, deleted, definition->'samples' AS samples FROM decks");
  const liveIds = rows.filter((row) => row.deleted !== true).map((row) => row.id);
  const cardRows = liveIds.length
    ? (await query(`SELECT deck_id, jsonb_build_object('imageRefs', definition->'imageRefs',
        'primaryImageRef', definition->'primaryImageRef') AS definition
        FROM deck_cards WHERE deck_id = ANY($1::uuid[])`, [liveIds])).rows
    : [];
  const cardsByDeck = Map.groupBy(cardRows, (row) => row.deck_id);
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    updatedAt: isoOrNull(row.updated_at),
    deleted: row.deleted === true,
    samples: row.samples,
    cards: (cardsByDeck.get(row.id) || []).map((card) => card.definition),
  }));
}

/** Deck ids — live only by default, or all (incl. tombstones) for the sweep. */
export async function listDeckIdsForSync({ includeDeleted = false } = {}) {
  await ensureSchema();
  const { rows } = await query(
    `SELECT id FROM decks ${includeDeleted ? '' : 'WHERE deleted IS NOT TRUE'}`,
  );
  return rows.map((r) => r.id);
}

// The wire-form card fields the receiver persists. `id` and `render` are
// machine-local (a row id and an in-flight jobId mean nothing on a peer), so a
// remote card never overwrites either.
const cardDefinitionFromRemote = (card) => ({
  name: trimTo(card?.name),
  group: trimTo(card?.group),
  groupLabel: trimTo(card?.groupLabel),
  rank: card?.rank ?? null,
  motif: trimTo(card?.motif) || null,
  prompt: trimTo(card?.prompt),
  negativePrompt: trimTo(card?.negativePrompt),
  canonRef: card?.canonRef && typeof card.canonRef === 'object' ? card.canonRef : null,
  imageRefs: filenames(card?.imageRefs).slice(-DECK_CARD_IMAGE_REFS_MAX),
  primaryImageRef: trimTo(card?.primaryImageRef) || null,
  ...(Object.hasOwn(card || {}, 'approvedImageRef') ? { approvedImageRef: trimTo(card.approvedImageRef) || null } : {}),
});

// The deck-level definition fields that travel. The install-capability pins
// (`imageMode` / `imageModelId` / `promptLlm`) are absent from the wire, so the
// receiver's own pins are carried forward from its local copy instead of being
// reset to null by a remote win.
const definitionFromRemote = (remote, local) => ({
  description: trimTo(remote?.description),
  styleNotes: trimTo(remote?.styleNotes),
  influences: universeVisualStyleTokens(remote),
  layoutPrompt: trimTo(remote?.layoutPrompt),
  // A pre-v2 peer has no keys to send. Preserve a receiver's authored choice
  // in that sender-behind case; a current peer's explicit null still clears a
  // prompt override as intended.
  cardOrientation: Object.hasOwn(remote || {}, 'cardOrientation')
    ? deckCardOrientation({ kind: remote?.kind, cardOrientation: remote?.cardOrientation })
    : (local?.cardOrientation || DEFAULT_DECK_CARD_ORIENTATION[remote?.kind] || null),
  cardOrientationPrompt: Object.hasOwn(remote || {}, 'cardOrientationPrompt')
    ? (trimTo(remote?.cardOrientationPrompt) || null)
    : (local?.cardOrientationPrompt || null),
  samples: Array.isArray(remote?.samples) ? remote.samples.slice(0, DECK_SAMPLES_MAX) : [],
  cardSize: remote?.cardSize?.width && remote?.cardSize?.height
    ? { width: remote.cardSize.width, height: remote.cardSize.height }
    : undefined,
  imageMode: local?.imageMode ?? null,
  imageModelId: local?.imageModelId ?? null,
  promptLlm: local?.promptLlm ?? null,
});

// Newest ISO timestamp wins; a tie keeps the local copy (no churn on equal clocks).
const remoteWinsOver = (remoteAt, localAt) => {
  if (!isNonBlankStr(remoteAt)) return false;
  if (!isNonBlankStr(localAt)) return true;
  return new Date(remoteAt).getTime() > new Date(localAt).getTime();
};

/**
 * `remote` with the local values it omitted and `writeRemoteDeck` keeps, stamped
 * later than the sender when that changes what travels. An orientation the sender
 * omitted counts only where the local one differs from the kind's default.
 */
function keepDeckFieldsSenderOmitted(remote, local) {
  if (!local || remote.deleted === true) return remote;
  const kept = definitionFromRemote(remote, local);
  const bare = definitionFromRemote(remote, null);
  const restored = { ...remote };
  for (const field of ['cardOrientation', 'cardOrientationPrompt']) {
    if (kept[field] !== bare[field]) restored[field] = kept[field];
  }
  const approvals = new Map((local.cards || [])
    .filter((card) => card.approvedImageRef)
    .map((card) => [card.key, card.approvedImageRef]));
  if (Array.isArray(remote.cards)) {
    restored.cards = remote.cards.map((card) => (Object.hasOwn(card || {}, 'approvedImageRef') || !approvals.has(String(card?.key))
      ? card
      : { ...card, approvedImageRef: approvals.get(String(card.key)) }));
  }
  return stampRestoredRecord(DECK_KIND, restored, remote);
}

function buildDeckRowDefinition(remote, local) {
  const localDefinition = local ? {
    imageMode: local.imageMode,
    imageModelId: local.imageModelId,
    promptLlm: local.promptLlm,
    cardOrientation: local.cardOrientation,
    cardOrientationPrompt: local.cardOrientationPrompt,
  } : null;
  const definition = definitionFromRemote(remote, localDefinition);
  if (definition.cardSize === undefined) {
    definition.cardSize = { ...(DECK_CARD_SIZE_BY_KIND[remote.kind] || DECK_CARD_SIZE) };
  }
  return definition;
}

function dedupeRemoteCards(cards) {
  const byKey = new Map();
  for (let i = 0; i < cards.length; i += 1) {
    const card = cards[i];
    const key = String(card?.key);
    byKey.set(key, {
      key,
      position: Number.isInteger(card?.position) ? card.position : i,
      definition: cardDefinitionFromRemote(card),
    });
  }
  return [...byKey.values()];
}

/**
 * Merge an incoming batch of deck records from a peer (LWW, tombstone-aware).
 * Processes records in 100-record chunked transactions using per-ID
 * transaction-scoped advisory locks (acquired in deterministic hash order so
 * concurrent first-inserts of unseen decks serialize) followed by
 * `SELECT ... ORDER BY id FOR UPDATE` row locks so concurrent REST writes
 * serialize safely across processes without deadlocks. Journals overwritten
 * local versions and computes conflict-journal base hashes directly from
 * `RETURNING *` rows.
 */
export async function mergeDecksFromSync(remoteRecords, { source = { via: 'sync', peerId: null } } = {}) {
  if (!Array.isArray(remoteRecords) || !remoteRecords.length) return { applied: false, count: 0 };
  await ensureSchema();
  let changed = 0;
  for (let offset = 0; offset < remoteRecords.length; offset += SYNC_MERGE_CHUNK_SIZE) {
    const chunk = remoteRecords.slice(offset, offset + SYNC_MERGE_CHUNK_SIZE);
    // Filter missing IDs, invalid UUID syntax, or unknown deck kinds before
    // querying Postgres so malformed records never abort a chunk.
    const validChunk = chunk.filter(
      (remote) => isNonBlankStr(remote?.id)
        && UUID_RE.test(remote.id)
        && isNonBlankStr(remote?.kind)
        && Boolean(DECK_CARD_SIZE_BY_KIND[remote.kind]),
    );
    if (!validChunk.length) continue;
    const ids = [...new Set(validChunk.map((r) => r.id.toLowerCase()))].sort();

    const mergedEntries = await withTransaction(async (client) => {
      await lockDeckIds(client, ids);
      const { rows: existingDeckRows } = await client.query(
        'SELECT * FROM decks WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE',
        [ids],
      );
      const existingIds = existingDeckRows.map((row) => row.id);
      const existingCardRows = existingIds.length
        ? (await client.query(
            'SELECT * FROM deck_cards WHERE deck_id = ANY($1::uuid[]) ORDER BY deck_id, position',
            [existingIds],
          )).rows
        : [];
      const cardsByDeckId = Map.groupBy(existingCardRows, (row) => row.deck_id);
      const byId = new Map();
      for (const row of existingDeckRows) {
        const cards = (cardsByDeckId.get(row.id) || []).map(projectCard);
        byId.set(row.id, { ...projectDeck(row), cards, completion: deckCompletion(cards) });
      }

      const nowIso = new Date().toISOString();
      const finalById = new Map();
      const toJournal = [];
      const seenIds = new Set();

      for (const remote of validChunk) {
        const id = remote.id.toLowerCase();
        const local = byId.get(id) ?? null;
        if (local && !remoteWinsOver(remote.updatedAt, local.updatedAt)) continue;
        // An already-tombstoned local deck re-receiving the same tombstone is a
        // no-op — writing it would restart its GC grace period every cycle.
        if (local?.deleted === true && remote.deleted === true) continue;
        const incoming = keepDeckFieldsSenderOmitted(remote, local);
        if (local && !seenIds.has(id)) {
          toJournal.push({ kind: DECK_KIND, id, local, remote: incoming, source });
        }
        seenIds.add(id);
        const definition = buildDeckRowDefinition(incoming, local);
        const isDeleted = incoming.deleted === true;
        const deletedAt = isDeleted ? (incoming.deletedAt || nowIso) : null;
        const incomingCards = !isDeleted && Array.isArray(incoming.cards) ? incoming.cards : [];
        const nextLocal = {
          ...(local || {}),
          id,
          name: trimTo(incoming.name),
          kind: incoming.kind,
          universeId: incoming.universeId || null,
          ...definition,
          updatedAt: incoming.updatedAt,
          deleted: isDeleted,
          deletedAt,
          cards: incomingCards.length ? incomingCards : (local?.cards || []),
        };
        byId.set(id, nextLocal);
        finalById.set(id, {
          id,
          name: trimTo(incoming.name),
          kind: incoming.kind,
          universeId: incoming.universeId || null,
          definition,
          updatedAt: incoming.updatedAt,
          deleted: isDeleted,
          deletedAt,
          cards: incomingCards,
          fallbackCards: local?.cards || [],
        });
      }

      if (finalById.size === 0) return [];

      for (const entry of toJournal) {
        await maybeJournalBeforeOverwrite(entry);
      }

      const ordered = [...finalById.keys()].sort().map((id) => finalById.get(id));
      const { rows: upsertedDeckRows } = await client.query(
        `INSERT INTO decks (id, name, kind, universe_id, definition, updated_at, deleted, deleted_at)
         SELECT * FROM unnest(
           $1::uuid[], $2::text[], $3::text[], $4::text[], $5::jsonb[],
           $6::timestamptz[], $7::boolean[], $8::timestamptz[]
         )
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           kind = EXCLUDED.kind,
           universe_id = EXCLUDED.universe_id,
           definition = EXCLUDED.definition,
           updated_at = EXCLUDED.updated_at,
           deleted = EXCLUDED.deleted,
           deleted_at = EXCLUDED.deleted_at
         RETURNING *`,
        [
          ordered.map((d) => d.id),
          ordered.map((d) => d.name),
          ordered.map((d) => d.kind),
          ordered.map((d) => d.universeId),
          ordered.map((d) => toPgJson(d.definition)),
          ordered.map((d) => d.updatedAt),
          ordered.map((d) => d.deleted),
          ordered.map((d) => d.deletedAt),
        ],
      );

      const decksWithCards = ordered.filter((d) => !d.deleted && d.cards.length > 0);
      const upsertedCardsByDeckId = new Map();
      if (decksWithCards.length > 0) {
        const cardNewIds = [];
        const cardDeckIds = [];
        const cardPositions = [];
        const cardKeys = [];
        const cardDefinitions = [];
        for (const deck of decksWithCards) {
          for (const card of dedupeRemoteCards(deck.cards)) {
            cardNewIds.push(randomUUID());
            cardDeckIds.push(deck.id);
            cardPositions.push(card.position);
            cardKeys.push(card.key);
            cardDefinitions.push(toPgJson(card.definition));
          }
        }
        const { rows: upsertedCardRows } = await client.query(
          `INSERT INTO deck_cards (id, deck_id, position, key, definition)
           SELECT COALESCE(existing.id, v.new_id), v.deck_id, v.position, v.key, v.definition
           FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::text[], $5::jsonb[])
             AS v(new_id, deck_id, position, key, definition)
           LEFT JOIN deck_cards existing ON existing.deck_id = v.deck_id AND existing.key = v.key
           ON CONFLICT (deck_id, key) DO UPDATE SET
             position = EXCLUDED.position,
             definition = CASE
               WHEN EXCLUDED.definition ? 'approvedImageRef' OR NOT (deck_cards.definition ? 'approvedImageRef')
                 THEN EXCLUDED.definition
               ELSE EXCLUDED.definition || jsonb_build_object('approvedImageRef', deck_cards.definition->'approvedImageRef')
             END,
             updated_at = NOW()
           RETURNING *`,
          [cardNewIds, cardDeckIds, cardPositions, cardKeys, cardDefinitions],
        );
        for (const row of upsertedCardRows) {
          const list = upsertedCardsByDeckId.get(row.deck_id) || [];
          list.push(projectCard(row));
          upsertedCardsByDeckId.set(row.deck_id, list);
        }
        await client.query(
          `DELETE FROM deck_cards c
           WHERE c.deck_id = ANY($1::uuid[])
             AND NOT EXISTS (
               SELECT 1
               FROM unnest($2::uuid[], $3::text[]) AS keep(deck_id, key)
               WHERE keep.deck_id = c.deck_id AND keep.key = c.key
             )`,
          [decksWithCards.map((d) => d.id), cardDeckIds, cardKeys],
        );
      }

      const results = [];
      for (const deckRow of upsertedDeckRows) {
        const projectedDeck = projectDeck(deckRow);
        const cards = projectedDeck.deleted
          ? []
          : (upsertedCardsByDeckId.get(deckRow.id) ?? finalById.get(deckRow.id).fallbackCards);
        const mergedRecord = { ...projectedDeck, cards };
        results.push({ id: deckRow.id, hash: contentHashForRecord(DECK_KIND, mergedRecord) });
      }
      return results;
    });

    for (const { id, hash } of mergedEntries) {
      await setSyncBaseHash(DECK_KIND, id, hash);
      // Clients only: the merge came from a peer, so it must not queue a push back.
      emitRecordInvalidated(DECK_KIND, id);
    }
    changed += mergedEntries.length;
  }
  await flushBaseHashes();
  if (changed > 0) console.log(`🃏 deck sync: merged ${changed} deck(s)`);
  return changed === 0 ? { applied: false, count: 0 } : { applied: true, count: changed };
}

/**
 * Hard-remove tombstoned decks deleted before `cutoffEpochMs`; evicts each base
 * hash. `cutoffEpochMs` is an ABSOLUTE epoch-ms instant (what `cutoffForKind`
 * produces), not a duration — matching every other `pruneTombstonedX`.
 */
export async function pruneTombstonedDecks(cutoffEpochMs) {
  if (!Number.isFinite(cutoffEpochMs)) return { pruned: 0, ids: [] };
  await ensureSchema();
  const cutoff = new Date(cutoffEpochMs).toISOString();
  const { rows } = await query(
    'DELETE FROM decks WHERE deleted IS TRUE AND deleted_at IS NOT NULL AND deleted_at < $1 RETURNING id',
    [cutoff],
  );
  const ids = rows.map((row) => row.id);
  if (ids.length) {
    await withBaseHashFlushBatch(async () => {
      for (const id of ids) {
        await deleteSyncBaseHash(DECK_KIND, id).catch(() => {});
      }
    });
    console.log(`🃏 deck tombstone GC: pruned ${ids.length} deck(s)`);
  }
  return { pruned: ids.length, ids };
}

/**
 * Restore a tombstoned/overwritten deck from a conflict-journal snapshot:
 * apply the restorable fields, un-tombstone, and bump `updatedAt` so the
 * restore wins the next LWW and re-pushes. Returns null for a deck that has
 * already been hard-pruned (→ ERR_TARGET_GONE at the route).
 */
export async function restoreDeck(id, patch = {}) {
  await ensureSchema();
  const restored = await withTransaction(async (client) => {
    const { rows } = await client.query('SELECT * FROM decks WHERE id = $1 FOR UPDATE', [id]);
    if (!rows[0]) return null;
    const d = { ...(rows[0].definition || {}) };
    applyDefinitionPatch(d, patch);
    const { rows: updated } = await client.query(
      `UPDATE decks SET name = $2, universe_id = $3, definition = $4,
         updated_at = NOW(), deleted = FALSE, deleted_at = NULL WHERE id = $1 RETURNING *`,
      [
        id,
        patch.name !== undefined ? trimTo(patch.name) : rows[0].name,
        patch.universeId !== undefined ? (patch.universeId || null) : rows[0].universe_id,
        d,
      ],
    );
    const cards = await loadCards(client, id);
    return { ...projectDeck(updated[0]), cards, completion: deckCompletion(cards) };
  });
  if (!restored) return null;
  emitRecordUpdated(DECK_KIND, id);
  return restored;
}
