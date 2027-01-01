/**
 * Fresh-install schema guard (#16092). `server/scripts/init-db.sql` is GENERATED
 * from the per-domain modules under `server/lib/db/schema/` (the DDL
 * `ensureSchema()` runs on every boot) plus the hand-written
 * `server/scripts/init-db.base.sql`, by `scripts/generate-init-db-sql.js`. So the
 * fresh-install and upgrade paths share one source, and the old two-file
 * structural comparison is replaced by a staleness check: the committed file must
 * equal the generator's output.
 *
 * The targeted pins below guard contracts that one source can still break on
 * both paths at once — an index, CHECK value or trigger clock dropped from the
 * module reads as a valid generated file. They read the generated SQL, which
 * holds every statement ensureSchema() runs. A database built from the generated
 * file is compared with one built by ensureSchema() in
 * `server/lib/db/schema/initDbSql.db.test.js`.
 */

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';
import { REQUIRED_DB_EXTENSIONS } from './db/extensions.js';
import { RETIRED_TABLES } from './retiredFeatures.js';
import { FTS_PAYLOAD_FIELDS } from './catalog/catalogTypes.js';
import {
  INIT_DB_BASE_PATH, INIT_DB_SQL_PATH, SCHEMA_MODULES_MARKER, generateInitDbSql,
} from '../../scripts/generate-init-db-sql.js';

const INIT_SQL = readFileSync(INIT_DB_SQL_PATH, 'utf8');
const BASE_SQL = readFileSync(INIT_DB_BASE_PATH, 'utf8');
const DB_MIGRATIONS_DIR = join(import.meta.dirname, '../scripts/db-migrations');
const CUTOVER_DROP_SQL_PATH = join(DB_MIGRATIONS_DIR, '_cutover-drop-retired-tables.sql');

// Frozen inventory: every table ever shipped in init-db.sql must remain declared,
// explicitly retired, or covered by a forward migration.
const KNOWN_SCHEMA_TABLES = Object.freeze(`memories memory_links brain_memory_links brain_idea_drafts creative_sketches memory_versions app_quality_measurements memory_tombstones schema_migrations restore_receipts tribe_people tribe_touchpoints tribe_memory_links human_activity_events post_runs post_attempts creative_commissions commission_feedback user_action_events feature_usage_days review_queue_triage autonomous_job_notepads cos_pending_agent_feedback cos_tasks cos_task_lists cos_agents cos_agent_store cos_permission_requests cos_branch_completion_policies cos_branch_policy_archive ai_connections ai_harness_bindings ai_route_bindings usage_ledger_buckets usage_ledger_markers peer_execution_operations peer_execution_generation_floors catalog_commit_receipts catalog_pending_applies catalog_voice_designs catalog_idea_reviews catalog_scraps catalog_ingredients catalog_ingredient_sources catalog_ingredient_refs catalog_ingredient_relations catalog_tags catalog_ingredient_merges catalog_ingredient_revisions catalog_ingredient_media catalog_identity_operations media_prompt_examinations music_video_render_spend creative_director_projects threejs_models image_to_3d_models blender_models world_projects html_page_runs music_video_projects media_releases music_video_cuts mood_boards storyboards storyboard_recipes sprite_records games tabletop_games media_assets code_animation_jobs code_animation_projects code_animation_project_revisions code_animation_project_runs continuity_entities shot_continuity_bindings continuity_shot_settings continuity_reports catalog_user_types universes voice_profiles voice_profile_renders universe_runs authors artists albums tracks track_audio_intel daw_sessions pipeline_series pipeline_issues story_builder_sessions fableloom_stories writers_room_folders writers_room_works writers_room_draft_versions writers_room_exercises lora_training_runs privacy_subjects privacy_vault_records privacy_consents privacy_orgs privacy_org_holdings privacy_brokers privacy_broker_cases privacy_change_events stacker_news_accounts stacker_news_credentials stacker_news_territories stacker_news_items stacker_news_media stacker_news_analyses stacker_news_actions stacker_news_action_events x_accounts x_posts x_post_observations x_drafts x_follower_snapshots x_saved_posts github_notifications github_notification_sync github_notification_events github_notification_rules github_notification_mutes github_notification_audit_changes github_notification_audit_reports mind_tool_recipes mind_tool_recipe_versions decks deck_cards record_audit sync_feed deep_audit_ledgers native_usage_sources native_usage_snapshots cos_release_synchronizations cos_task_archive tribe_touchpoint_suppressions human_activity_sync_floors conversation_text research_reports research_schedules`.split(' '));

function stripMigrationComments(source, ext) {
  const withoutBlock = source.replace(/\/\*[\s\S]*?\*\//g, '');
  return ext === '.sql'
    ? withoutBlock.replace(/--[^\n]*/g, '')
    : withoutBlock.replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

function extractDroppedTables(source, ext = '.sql') {
  const stripped = stripMigrationComments(source, ext);
  const dropped = new Set();
  const re = /DROP\s+TABLE\s+(?:IF\s+EXISTS\s+)?([^;'"`]+?)(?:\s+(?:RESTRICT|CASCADE))?(?=[;'"`\n]|$)/gi;
  let match;
  while ((match = re.exec(stripped)) !== null) {
    for (const raw of match[1].split(',')) {
      const cleaned = raw.trim().replaceAll('"', '').toLowerCase();
      if (!cleaned || cleaned.startsWith('pg_temp.')) continue;
      const name = cleaned.startsWith('public.') ? cleaned.slice('public.'.length) : cleaned;
      if (/^[a-z_][a-z0-9_]*$/.test(name)) dropped.add(name);
    }
  }
  return dropped;
}

function extractCreateTable(source, table) {
  const m = new RegExp(`CREATE TABLE IF NOT EXISTS ${table}\\s*\\(([\\s\\S]*?)\\)\\s*;`, 'i').exec(source);
  return m ? m[1].replace(/--[^\n]*\n/g, '\n').replace(/\s+/g, ' ').trim() : null;
}

// Every index keyed by the table its ON clause names, as a normalized definition
// that keeps UNIQUE, the access method, the column list and a partial predicate.
function extractIndexesByTable(source) {
  const out = new Map();
  const re = /CREATE\s+(UNIQUE\s+)?INDEX\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+ON\s+(\w+)\s*(?:USING\s+(\w+)\s*)?\(([^)]*)\)(?:\s*(WHERE\s+[^;]*?))?\s*;/gi;
  let m;
  while ((m = re.exec(source)) !== null) {
    const [, unique, name, table, using, cols, where] = m;
    const def = [
      unique ? 'unique' : null,
      using ? `using ${using.toLowerCase()}` : null,
      `(${cols.replace(/\s+/g, ' ').trim().toLowerCase()})`,
      where ? where.replace(/\s+/g, ' ').trim().toLowerCase() : null,
    ].filter(Boolean).join(' ');
    if (!out.has(table)) out.set(table, new Map());
    out.get(table).set(name, def);
  }
  return out;
}

const extractCheckInSet = (source, table, column) => {
  const re = /CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\)/gi;
  let m;
  while ((m = re.exec(extractCreateTable(source, table) ?? '')) !== null) {
    if (m[1] === column) return new Set(m[2].split(',').map((s) => s.replace(/['"\s]/g, '')).filter(Boolean));
  }
  return null;
};

const asObject = (map) => Object.fromEntries(map ?? []);

describe('init-db.sql (generated from db/schema)', () => {
  const indexes = extractIndexesByTable(INIT_SQL);

  it('matches the generator output — run `node scripts/generate-init-db-sql.js` after a schema module change', () => {
    expect(INIT_SQL === generateInitDbSql(), 'server/scripts/init-db.sql is stale').toBe(true);
  });

  it('requires the same extensions as the hand-written base schema', () => {
    const declarations = BASE_SQL.matchAll(/^\s*CREATE\s+EXTENSION\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"((?:""|[^"])+)"|([\w$]+))/gim);
    const extensions = Array.from(declarations, ([, quoted, bare]) => quoted?.replaceAll('""', '"') ?? bare.toLowerCase());
    expect([...REQUIRED_DB_EXTENSIONS].sort()).toEqual(extensions.sort());
  });

  // The base file is for what ensureSchema() must not run on every boot. A table
  // declared there would reach fresh installs only, never an upgraded one.
  it('the hand-written base declares only the memory system tables', () => {
    expect(BASE_SQL.split('\n').filter((line) => line === SCHEMA_MODULES_MARKER)).toHaveLength(1);
    const tables = [...BASE_SQL.matchAll(/CREATE TABLE IF NOT EXISTS (\w+)/gi)].map((m) => m[1]).sort();
    expect(tables).toEqual(['memories', 'memory_links']);
  });

  // ── Targeted pins: contracts one source can break on both install paths ────

  // #12500: a transaction-start NOW() clock would let LWW ties lose writes.
  it('every catalog LWW trigger stamps the monotonic change clock', () => {
    expect(INIT_SQL).toMatch(/CREATE OR REPLACE FUNCTION catalog_next_change_clock\(previous TIMESTAMPTZ\)/);
    for (const fn of ['update_catalog_ingredient_timestamp', 'update_catalog_scrap_timestamp', 'update_catalog_ref_sync_seq',
      'update_catalog_relation_sync_seq', 'update_catalog_media_sync_seq', 'update_catalog_tag_timestamp']) {
      const body = new RegExp(`CREATE OR REPLACE FUNCTION ${fn}\\(\\)([\\s\\S]*?)\\$\\$ LANGUAGE plpgsql`).exec(INIT_SQL)?.[1];
      expect(body, fn).toContain('NEW.updated_at := catalog_next_change_clock(OLD.updated_at)');
      expect(body, fn).not.toMatch(/NEW\.updated_at := NOW\(\)/);
    }
  });

  // The operator-action ledger (#5594) and the human-activity timeline (#2150)
  // rely on their dedupe index as the ON CONFLICT idempotency contract, and on
  // the composites (#5715) to keep a source-scoped read off a full happened_at walk.
  it('human_activity_events keeps its dedupe and query indexes', () => {
    expect(asObject(indexes.get('human_activity_events'))).toEqual({
      idx_human_activity_account_happened: '(account_id, happened_at desc) where account_id is not null',
      idx_human_activity_dedupe: 'unique (source, dedupe_key)',
      idx_human_activity_happened: '(happened_at)',
      idx_human_activity_happened_id: '(happened_at desc, id desc)',
      idx_human_activity_participants: 'using gin (participants jsonb_path_ops)',
      idx_human_activity_source_happened: '(source, happened_at desc)',
      idx_human_activity_source_kind_happened: '(source, kind, happened_at desc)',
    });
  });

  it('user_action_events keeps its dedupe and query indexes', () => {
    expect([...(indexes.get('user_action_events') ?? new Map()).keys()].sort()).toEqual([
      'idx_user_action_actor_time',
      'idx_user_action_dedupe',
      'idx_user_action_happened',
      'idx_user_action_happened_id',
      'idx_user_action_type_time',
    ]);
    expect(indexes.get('user_action_events').get('idx_user_action_dedupe')).toMatch(/^unique /);
  });

  // Valid ingredient types are gated at the app layer (INGREDIENT_TYPES + Zod),
  // so a new type is never a constraint migration.
  it('catalog_ingredients type is app-layer-gated (no hardcoded CHECK)', () => {
    expect(extractCheckInSet(INIT_SQL, 'catalog_ingredients', 'type')).toBeNull();
    expect(extractCreateTable(INIT_SQL, 'catalog_ingredients')).toMatch(/type VARCHAR\(32\)/i);
  });

  // The registry is the single source of the payload keys the FTS column must
  // index; a type's `ftsFields` missing from the generated expression would be
  // silently unsearchable.
  it('search_tsv indexes every registry FTS payload field', () => {
    const keys = new Set([...INIT_SQL.matchAll(/payload->>'([a-zA-Z0-9_]+)'/g)].map((m) => m[1]));
    expect(FTS_PAYLOAD_FIELDS.length, 'registry declares no FTS payload fields').toBeGreaterThan(0);
    for (const required of FTS_PAYLOAD_FIELDS) expect(keys.has(required), required).toBe(true);
  });

  it('tracks every shipped schema table through declaration, retirement, or migration', () => {
    const declared = new Set([...INIT_SQL.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(\w+)/gi)].map((m) => m[1].toLowerCase()));
    const migrations = readdirSync(DB_MIGRATIONS_DIR).filter((name) => /\.(sql|js)$/.test(name) && !name.endsWith('.test.js') && !name.startsWith('_'));
    const dropped = new Set(migrations.flatMap((file) => [...extractDroppedTables(readFileSync(join(DB_MIGRATIONS_DIR, file), 'utf8'), extname(file))]));
    const known = new Set(KNOWN_SCHEMA_TABLES);
    expect([...declared].filter((table) => !known.has(table)).sort()).toEqual([]);
    const renamed = new Set([...INIT_SQL.matchAll(/ALTER TABLE (\w+) RENAME TO/g)].map((m) => m[1]));
    const unaccounted = [...known].filter((table) => !declared.has(table) && !renamed.has(table) && !RETIRED_TABLES.includes(table) && !dropped.has(table)).sort();
    expect(unaccounted, 'removed schema tables need a retirement entry, a rename or a drop migration').toEqual([]);
  });

  // Cutover imports replay `_cutover-drop-retired-tables.sql` in the same
  // transaction because `pg_dump --clean` only drops tables present in the
  // source dump. Every table dropped by a shipped DB migration and no longer
  // declared in `init-db.sql` must be listed there (#21925).
  it('cutover cleanup script drops every retired table from db-migrations and no active table', () => {
    const declaredTables = new Set(
      [...INIT_SQL.matchAll(/CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:public\.)?(\w+)/gi)]
        .map((m) => m[1].toLowerCase()),
    );
    const migrationFiles = readdirSync(DB_MIGRATIONS_DIR)
      .filter((name) => /\.(sql|js)$/.test(name) && !name.endsWith('.test.js') && !name.startsWith('_'))
      .sort();
    const retiredTables = new Set();
    for (const file of migrationFiles) {
      const source = readFileSync(join(DB_MIGRATIONS_DIR, file), 'utf8');
      for (const table of extractDroppedTables(source, extname(file))) {
        if (!declaredTables.has(table)) retiredTables.add(table);
      }
    }
    expect(retiredTables.size, 'expected at least one retired table in server/scripts/db-migrations/').toBeGreaterThan(0);

    const cutoverSql = readFileSync(CUTOVER_DROP_SQL_PATH, 'utf8');
    expect(cutoverSql).toMatch(/DROP\s+TABLE\s+IF\s+EXISTS\b/i);
    expect(cutoverSql).toMatch(/\bRESTRICT\s*;/i);
    expect(cutoverSql).not.toMatch(/\bCASCADE\b/i);

    const cutoverTables = extractDroppedTables(cutoverSql, '.sql');
    const missing = [...retiredTables].filter((t) => !cutoverTables.has(t)).sort();
    expect(missing, 'add retired tables to server/scripts/db-migrations/_cutover-drop-retired-tables.sql').toEqual([]);

    const stillActive = [...cutoverTables].filter((t) => declaredTables.has(t)).sort();
    expect(stillActive, 'cutover cleanup script must not drop tables declared in init-db.sql').toEqual([]);
  });

  it('extractDroppedTables handles SQL lists, JS queries, pg_temp exclusions, and comments', () => {
    const sql = [
      '-- DROP TABLE IF EXISTS commented_out RESTRICT;',
      'DROP TABLE IF EXISTS public.alpha_tbl, public.beta_tbl RESTRICT;',
      'DROP TABLE IF EXISTS pg_temp.scratch_tbl;',
    ].join('\n');
    expect([...extractDroppedTables(sql, '.sql')].sort()).toEqual(['alpha_tbl', 'beta_tbl']);

    const js = [
      '// await client.query("DROP TABLE ignored_comment");',
      "await client.query('DROP TABLE IF EXISTS gamma_tbl RESTRICT');",
      "await client.query('DROP TABLE delta_tbl');",
    ].join('\n');
    expect([...extractDroppedTables(js, '.js')].sort()).toEqual(['delta_tbl', 'gamma_tbl']);
  });
});
