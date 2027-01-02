/**
 * Thread ref RESOLUTION — `(kind, id)` → `{ label, url, state }` (#7664).
 *
 * A Brain *thread* is a tracked topic or commitment (an open loop), NOT a
 * message thread — see server/lib/threadRefKinds.js for that distinction.
 *
 * This is the service half of the ref registry: `threadRefKinds.js` owns the
 * pure vocabulary and route table (and is re-exported to the client), this file
 * owns the existence/title lookups that need a store. The split is forced —
 * `server/lib` may not import upward into `server/services`.
 *
 * Modelled on `catalogRefResolver.resolveRefs`: batch, dedupe by a
 * JSON-stringified `(kind, id)` cache key, and DEGRADE an unresolvable ref to
 * `{ resolved: false, reason }` rather than throwing or dropping it — a ref can
 * name a kind this build does not know (a peer on newer code synced the thread)
 * or a target that was deleted, and a thread must still render.
 *
 * Sentinel discipline (AGENTS.md): `resolved: false` means this build genuinely
 * established the target is unknown or gone. A store that is unreachable is NOT
 * that — its error bubbles, so "the database was down" can never be recorded as
 * "the target was deleted".
 *
 * Import scoping: only the two stores most refs land in (the Brain collection
 * stores and Postgres) are static imports. The single-kind resolvers reach their
 * service through a lazy `await import()` so a thread list that references no
 * goal never instantiates the goals module — see "Import scoping" in
 * server/AGENTS.md.
 */

import { query } from '../lib/db.js';
import * as brainStorage from './brain/brainStorage.js';
import {
  THREAD_REF_KINDS,
  canonicalThreadRefKind,
  threadRefLabel,
  threadRefUrl,
} from '../lib/threadRefKinds.js';

// ─── Brain-backed kinds ──────────────────────────────────────────────────────
// kind → the BRAIN_ENTITY_TYPES store its id lives in. People and projects key
// their display string off `name`; everything else off `title`.
const BRAIN_REF_TYPES = Object.freeze({
  'brain.idea': 'ideas',
  'brain.project': 'projects',
  'brain.person': 'people',
  'brain.admin': 'admin',
  'brain.memory': 'memories',
  'brain.link': 'links',
  'brain.journal': 'journals',
  'brain.song': 'songs',
});

// ─── Postgres-backed kinds ───────────────────────────────────────────────────
// kind → `{ table, titleExpr, liveClause }`. `titleExpr` is a SQL expression,
// not a bare column, because several of these keep their display name inside
// the record's `data` JSONB rather than in a column of its own. Every one of
// these tables soft-deletes, so a live target is `deleted = FALSE` throughout —
// the same predicate catalogRefResolver's REF_TARGET_TABLES uses.
const DB_REF_TABLES = Object.freeze({
  universe: { table: 'universes', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  series: { table: 'pipeline_series', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  issue: { table: 'pipeline_issues', titleExpr: "COALESCE(NULLIF(data->>'title', ''), 'Issue ' || COALESCE(number::text, id))", liveClause: 'deleted = FALSE' },
  'writers-room': { table: 'writers_room_works', titleExpr: 'title', liveClause: 'deleted = FALSE' },
  work: { table: 'writers_room_works', titleExpr: 'title', liveClause: 'deleted = FALSE', contextExpr: 'kind' },
  fableloom: { table: 'fableloom_stories', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  storyboard: { table: 'storyboards', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  'creative-commission': { table: 'creative_commissions', titleExpr: "NULLIF(name, '')", liveClause: 'deleted = FALSE' },
  'world-project': { table: 'world_projects', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  'mood-board': { table: 'mood_boards', titleExpr: 'name', liveClause: 'deleted = FALSE' },
  track: { table: 'tracks', titleExpr: 'title', liveClause: 'deleted = FALSE' },
  'creative.sketch': { table: 'creative_sketches', idExpr: 'id::text', titleExpr: 'title', liveClause: "status <> 'deleted'" },
  // Code Animation keeps films and source-package projects in one table; only a film is a creative project here, and the table hard-deletes.
  'code-animation-film': { table: 'code_animation_projects', titleExpr: "NULLIF(title, '')", liveClause: "COALESCE(data->>'kind', 'package') = 'film'" },
  'story-builder': { table: 'story_builder_sessions', titleExpr: "NULLIF(data->>'title', '')", liveClause: 'deleted = FALSE' },
  'voice-profile': { table: 'voice_profiles', titleExpr: "data->>'name'", liveClause: "approval_status <> 'retired'" },
  'creative-director': { table: 'creative_director_projects', titleExpr: "COALESCE(NULLIF(data->>'name', ''), NULLIF(data->>'title', ''))", liveClause: 'deleted = FALSE' },
  'music-video': { table: 'music_video_projects', titleExpr: "NULLIF(data->>'name', '')", liveClause: 'deleted = FALSE' },
  'catalog.ingredient': { table: 'catalog_ingredients', identityExpr: 'catalog_canonical_ingredient_id(requested.id)', titleExpr: 'name', liveClause: 'deleted = FALSE', contextExpr: 'type' },
  'catalog.scrap': { table: 'catalog_scraps', titleExpr: "NULLIF(title, '')", liveClause: 'deleted = FALSE' },
});

// ─── Batched service resolvers ───────────────────────────────────────────────
// Each accepts an array of distinct IDs and returns a Map<id, { title, context? }>
// for live targets. Lazily imported so a batch without that kind loads nothing.
const SERVICE_BATCH_LOOKUPS = Object.freeze({
  goal: async (ids) => {
    const { getGoals } = await import('./identity/goals.js');
    const { goals } = await getGoals();
    const byId = new Map();
    for (const goal of goals || []) {
      if (goal?.id && !byId.has(goal.id)) byId.set(goal.id, { title: goal.title });
    }
    const found = new Map();
    for (const id of ids) {
      if (byId.has(id)) found.set(id, byId.get(id));
    }
    return found;
  },
});

// ─── Single-kind resolvers ───────────────────────────────────────────────────
// Each returns `{ title }` for a live target, or `null` when it is gone. Lazily
// imported so a thread set that never references one costs nothing.
const SERVICE_REF_LOOKUPS = Object.freeze({
  app: async (id) => {
    const { getAppById } = await import('./apps.js');
    const app = await getAppById(id);
    return app ? { title: app.name || app.id } : null;
  },
  message: async (id) => {
    const { getMessage } = await import('./messageSync.js');
    // A message is addressed by (accountId, messageId); the ref packs both as
    // `<accountId>:<messageId>`. Split on the FIRST colon only — a provider
    // message id may itself contain one.
    const separator = id.indexOf(':');
    if (separator <= 0) return null;
    const message = await getMessage(id.slice(0, separator), id.slice(separator + 1));
    return message ? { title: message.subject } : null;
  },
  'cos.task': async (id) => {
    const { getTaskById, firstLine } = await import('./cos/cosTaskStore.js');
    const task = await getTaskById(id);
    // A task's text lives in `description`, which is MULTI-LINE (the body a
    // generator folds in below line 1) — a chip gets the first line only.
    return task ? { title: firstLine(task.description) } : null;
  },
});

// Every kind THREAD_REF_KINDS calls internal must appear in exactly one of the
// lookup groups. `threadRefs.drift.test.js` asserts that; this derived set
// is what it checks against.
export const RESOLVABLE_THREAD_REF_KINDS = Object.freeze([
  ...Object.keys(BRAIN_REF_TYPES),
  ...Object.keys(DB_REF_TABLES),
  ...Object.keys(SERVICE_BATCH_LOOKUPS),
  ...Object.keys(SERVICE_REF_LOOKUPS),
]);

// Cache key for one (kind, id) pair. JSON-stringify so the two fields join on an
// unambiguous printable delimiter no id can forge — catalogRefResolver's rule.
const cacheKey = (kind, id) => JSON.stringify([kind, id]);

// The display string for a resolved target, preferring what the target actually
// says over the ref's cached copy (which can be stale) over the kind's label
// (which is at least never empty).
const displayLabel = (targetTitle, cachedLabel, kind) => {
  if (typeof targetTitle === 'string' && targetTitle.trim()) return targetTitle.trim();
  if (typeof cachedLabel === 'string' && cachedLabel.trim()) return cachedLabel.trim();
  return threadRefLabel(kind);
};

async function lookupBrainTarget(brainType, id) {
  const record = await brainStorage.getById(brainType, id);
  if (!record) return null;
  // A journal record is keyed by its date and carries no title of its own.
  return { title: record.title || record.name || (brainType === 'journals' ? id : '') };
}

async function lookupDbKindBatch(kind, ids) {
  const table = DB_REF_TABLES[kind];
  const context = table.contextExpr ? `, ${table.contextExpr} AS context` : '';
  // A ref id is free text, so a UUID column is compared as text: a wrong one finds nothing instead of failing.
  const idExpr = table.idExpr || 'id';
  const sql = table.identityExpr
    ? `SELECT requested.id AS id, ${table.titleExpr} AS title${context} FROM unnest($1::text[]) AS requested(id) JOIN ${table.table} ON ${table.table}.id = ${table.identityExpr} AND ${table.liveClause}`
    : `SELECT ${idExpr} AS id, ${table.titleExpr} AS title${context} FROM ${table.table} WHERE ${idExpr} = ANY($1::text[]) AND ${table.liveClause}`;
  const { rows } = await query(sql, [ids]);
  const found = new Map();
  for (const row of rows) {
    found.set(row.id, { title: row.title, context: row.context });
  }
  return found;
}

const toLiveHit = (kind, id, target) => ({
  resolved: true,
  state: 'live',
  url: threadRefUrl(kind, id, { catalogType: target.context, workKind: target.context }),
  title: target.title,
});

const addToBucket = (map, kind, id) => {
  let ids = map.get(kind);
  if (!ids) {
    ids = new Set();
    map.set(kind, ids);
  }
  ids.add(id);
};

/**
 * Hydrate multiple threads' `refs` arrays in one deduplicated, batched pass.
 *
 * Returns one hydrated array per input ref list, in matching order, preserving
 * every input ref in order:
 *
 *   `{ kind, id, label, url, state: 'live', resolved: true }`      internal, found
 *   `{ kind, id, label, url, state: 'unknown', resolved: true }`   external (not probed)
 *   `{ kind, id, label, url: null, resolved: false, reason }`      unknown-kind /
 *                                                                  missing-ref-id /
 *                                                                  missing-target /
 *                                                                  unsafe-url
 *
 * Distinct `(kind, id)` pairs are deduplicated across all threads after kind
 * canonicalization. Postgres-backed kinds issue one `ANY($1::text[])` (or
 * `unnest($1::text[])` for alias-resolved ingredients) query per present kind,
 * batched services (goals) load once per batch, and all distinct DB, Brain, and
 * service probes execute in parallel. Store or DB failures reject the batch.
 */
export async function resolveThreadRefsBatch(refLists) {
  if (!Array.isArray(refLists) || refLists.length === 0) return [];

  const cache = new Map();
  const dbIdsByKind = new Map();
  const serviceBatchIdsByKind = new Map();
  const brainTuples = [];
  const serviceTuples = [];

  for (const refs of refLists) {
    if (!Array.isArray(refs)) continue;
    for (const ref of refs) {
      const kind = canonicalThreadRefKind(ref?.kind);
      const id = ref?.id;
      const key = cacheKey(kind, id);
      if (cache.has(key)) continue;

      const spec = THREAD_REF_KINDS[kind];
      if (!spec) {
        cache.set(key, { resolved: false, reason: 'unknown-kind', url: null });
      } else if (typeof id !== 'string' || !id) {
        cache.set(key, { resolved: false, reason: 'missing-ref-id', url: null });
      } else if (spec.external) {
        // Nothing local to probe. The id IS the URL, so the only failure mode is
        // an id that must never become an href.
        const url = threadRefUrl(kind, id);
        cache.set(key, url
          ? { resolved: true, state: 'unknown', url, title: '' }
          : { resolved: false, reason: 'unsafe-url', url: null });
      } else {
        cache.set(key, { resolved: false, reason: 'missing-target', url: null });
        if (DB_REF_TABLES[kind]) {
          addToBucket(dbIdsByKind, kind, id);
        } else if (SERVICE_BATCH_LOOKUPS[kind]) {
          addToBucket(serviceBatchIdsByKind, kind, id);
        } else if (BRAIN_REF_TYPES[kind]) {
          brainTuples.push([kind, id]);
        } else if (SERVICE_REF_LOOKUPS[kind]) {
          serviceTuples.push([kind, id]);
        }
      }
    }
  }

  const tasks = [
    ...[...dbIdsByKind].map(async ([kind, ids]) => {
      const found = await lookupDbKindBatch(kind, [...ids]);
      for (const [id, target] of found) {
        cache.set(cacheKey(kind, id), toLiveHit(kind, id, target));
      }
    }),
    ...[...serviceBatchIdsByKind].map(async ([kind, ids]) => {
      const found = await SERVICE_BATCH_LOOKUPS[kind]([...ids]);
      for (const [id, target] of found) {
        cache.set(cacheKey(kind, id), toLiveHit(kind, id, target));
      }
    }),
    ...brainTuples.map(async ([kind, id]) => {
      const target = await lookupBrainTarget(BRAIN_REF_TYPES[kind], id);
      if (target) cache.set(cacheKey(kind, id), toLiveHit(kind, id, target));
    }),
    ...serviceTuples.map(async ([kind, id]) => {
      const target = await SERVICE_REF_LOOKUPS[kind](id);
      if (target) cache.set(cacheKey(kind, id), toLiveHit(kind, id, target));
    }),
  ];

  await Promise.all(tasks);

  return refLists.map((refs) => {
    if (!Array.isArray(refs) || refs.length === 0) return [];
    return refs.map((ref) => {
      const kind = canonicalThreadRefKind(ref?.kind);
      const id = ref?.id;
      const hit = cache.get(cacheKey(kind, id));
      return {
        kind,
        id,
        label: displayLabel(hit.title, ref?.label, kind),
        kindLabel: threadRefLabel(kind),
        ...(hit.resolved
          ? { url: hit.url, state: hit.state, resolved: true }
          : { url: null, resolved: false, reason: hit.reason }),
      };
    });
  });
}

/**
 * Hydrate a single thread's `refs` array for display.
 *
 * Delegates to `resolveThreadRefsBatch` so single-thread hydration gets the
 * same per-kind SQL batching, goal deduplication, and parallel probes.
 */
export async function resolveThreadRefs(refs) {
  if (!Array.isArray(refs) || refs.length === 0) return [];
  const [resolved] = await resolveThreadRefsBatch([refs]);
  return resolved;
}
