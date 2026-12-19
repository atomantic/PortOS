/**
 * Seed the shipped `Reality` universe (#7616, #21923).
 *
 * Deterministic id `universe-reality` so federated machines converge under LWW
 * instead of each minting a separate Reality record. Text fields start blank to
 * respect "No cold-bootstrap LLM calls"; 041/042 fill untouched defaults.
 *
 * TOMBSTONE CONTRACT: checks whether ANY row exists with this id (`deleted`
 * true or false), so a deleted Reality is never resurrected on upgrade or restore.
 */

import { toPgJson } from '../../lib/pgJson.js';
import { WORLD_CATEGORIES, WORLD_CATEGORY_DEFAULT_KINDS } from '../../lib/universe/universeWorldCategories.js';

export const REALITY_UNIVERSE_ID = 'universe-reality';
const REALITY_UNIVERSE_NAME = 'Reality';
const REALITY_SCHEMA_VERSION = 5;

function buildInitialCategories() {
  return Object.fromEntries(
    WORLD_CATEGORIES.map((key) => [key, { kind: WORLD_CATEGORY_DEFAULT_KINDS[key] || 'other', variations: [] }]),
  );
}

export async function up(client) {
  const { rows } = await client.query(
    'SELECT deleted, data FROM universes WHERE id = $1 FOR UPDATE',
    [REALITY_UNIVERSE_ID],
  );
  const existing = rows[0];
  if (existing) {
    const deleted = Boolean(existing.deleted || existing.data?.deleted);
    const why = deleted ? 'deleted by the user' : 'already present';
    console.log(`🌍 DB migration 040: Reality universe ${why} — leaving it alone`);
    return { updated: 0, reason: deleted ? 'tombstoned' : 'already-seeded' };
  }

  const now = new Date().toISOString();
  const record = {
    id: REALITY_UNIVERSE_ID,
    name: REALITY_UNIVERSE_NAME,
    starterPrompt: '',
    logline: '',
    premise: '',
    styleNotes: '',
    categories: buildInitialCategories(),
    compositeSheets: [],
    influences: { embrace: [], avoid: [] },
    styleReferences: [],
    factual: true,
    styleImageRefs: [],
    locked: {},
    characters: [],
    places: [],
    objects: [],
    schemaVersion: REALITY_SCHEMA_VERSION,
    llm: { provider: null, model: null },
    origin: null,
    createdAt: now,
    updatedAt: now,
    deleted: false,
    deletedAt: null,
  };

  const { rowCount } = await client.query(
    `INSERT INTO universes (id, name, data, schema_version, ephemeral, created_at, updated_at, deleted, deleted_at)
     VALUES ($1, $2, $3::jsonb, $4, false, $5, $5, false, NULL)
     ON CONFLICT (id) DO NOTHING`,
    [REALITY_UNIVERSE_ID, REALITY_UNIVERSE_NAME, toPgJson(record), REALITY_SCHEMA_VERSION, now],
  );
  if (!rowCount) return { updated: 0, reason: 'already-seeded' };

  console.log(`🌍 DB migration 040: seeded the factual "${REALITY_UNIVERSE_NAME}" universe (${REALITY_UNIVERSE_ID})`);
  return { updated: 1 };
}
