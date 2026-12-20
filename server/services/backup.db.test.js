/** Real clean-dump restore regressions. Only guarded test databases. */
import { afterAll, beforeAll, beforeEach, describe, expect, it as vitestIt, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import * as database from '../lib/db.js';
import { checkHealth, ensureSchema, query, close, getServerMajorVersion, isTestDatabase, POOL_CONFIG, databaseRestoreRecovery } from '../lib/db.js';
import { withBackupAssetPublication } from '../lib/backupSnapshotBoundary.js';
import { REQUIRED_DB_EXTENSIONS } from '../lib/db/extensions.js';
import { requireDbOrSkip } from '../lib/dbTestGate.js';
import { ownTestBodies } from '../lib/mockPathsDataRoot.js';
import { resolvePgDumpBinary } from '../lib/pgTools.js';
import { toPgJson } from '../lib/pgJson.js';
import { runDbMigrations } from '../scripts/run-db-migrations.js';
import { listFolders } from './writersRoom/db.js';
import { buildCatalogIdentityViewsDdl } from '../lib/db/schema/catalogIdentityViews.js';
import { syncFeedTables, syncFeedSequenceName } from '../lib/db/schema/syncFeed.js';

// The real rewind rewrites this install's data/instances_sync_cursors.json.
const rewindPostgresSyncCursors = vi.hoisted(() => vi.fn(async () => 0));
vi.mock('./syncCursors.js', () => ({ rewindPostgresSyncCursors }));
// Restore schema fixtures own no gallery files; never scan the live install.
vi.mock('./imageGen/local.js', () => ({ listGallery: async () => [] }));
// The restore recovery journal (#9725) lives in data/ and fences the pool; keep
// it in a disposable data root, never the install's live tree.
const dataRoot = vi.hoisted(() => ({ path: null }));
vi.mock('../lib/paths.js', async (importOriginal) => {
  const actual = await importOriginal();
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir: osTmp } = await import('node:os');
  dataRoot.path = mkdtempSync(join(osTmp(), 'portos-restore-db-data-'));
  return { ...actual, PATHS: { ...actual.PATHS, data: dataRoot.path, cos: join(dataRoot.path, 'cos') } };
});
const runDbMigrationsFault = vi.hoisted(() => ({ next: null }));
vi.mock('../scripts/run-db-migrations.js', async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    runDbMigrations: async (...args) => {
      const fault = runDbMigrationsFault.next;
      runDbMigrationsFault.next = null;
      if (fault) throw fault;
      return actual.runDbMigrations(...args);
    },
  };
});

// Load the service before timing restore assertions, as other integration
// suites do. A cold module graph is setup, not database replay time.
const { runBackup } = await import('./backup.js');
const { restorePostgres } = await import('./backup/dbRestore.js');
// Vitest's timeout settles a case while its body keeps running: it can still be
// between queries and start its next restore (or arm the migration fault)
// after the following case began. Own each WHOLE body, not just its restore
// promises, so case boundaries and teardown wait for every continuation (#10272).
const owned = ownTestBodies(vitestIt);
const it = owned.it;
let fixtureSetup;
const FIXTURE_SETUP_BUDGET_MS = 60000;
// Every case replays a real pg_dump into a schema reset plus ordered migrations
// (about 11 s each when idle; 101 s for the file), so the DB config default of
// 15 s has under 2x headroom and times out when pregate runs share the host
// (#12453). Matches the fixture hook budget; a real hang still fails.
const RESTORE_CASE_TIMEOUT_MS = 60000;

const feedSequenceValues = async () => Object.fromEntries((await query(
  'SELECT sequencename, last_value::text AS v FROM pg_sequences WHERE sequencename = ANY($1::text[])',
  [syncFeedTables.map(syncFeedSequenceName)],
)).rows.map(({ sequencename, v }) => [sequencename, v]));

const extensionIds = async () => (await query(
  'SELECT extname, oid::text AS oid FROM pg_extension WHERE extname = ANY($1::text[]) ORDER BY extname', [REQUIRED_DB_EXTENSIONS],
)).rows;

// The application role cannot CREATE EXTENSION (needs a superuser), so a
// fixture that drops them (DROP SCHEMA public CASCADE) cannot rebuild itself
// (#13120). Remove only application objects, atomically in one DO block, and
// leave extension members (types, operators, functions) and the namespace.
// The run-wide DB advisory lock gives this suite exclusive ownership.
const DROP_APPLICATION_OBJECTS = `DO $portos_fixture_reset$
DECLARE r record;
BEGIN
  FOR r IN SELECT c.oid::regclass::text AS name, c.relkind FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('v', 'm', 'r', 'p', 'f', 'c')
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
      AND d.objid = c.oid AND d.deptype = 'e')
    ORDER BY CASE WHEN c.relkind IN ('v', 'm') THEN 0 ELSE 1 END
  LOOP
    EXECUTE format('DROP %s IF EXISTS %s CASCADE',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'f' THEN 'FOREIGN TABLE' WHEN 'c' THEN 'TYPE' ELSE 'TABLE' END, r.name);
  END LOOP;
  FOR r IN SELECT c.oid::regclass::text AS name FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'S'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass
      AND d.objid = c.oid AND d.deptype = 'e')
  LOOP EXECUTE format('DROP SEQUENCE IF EXISTS %s CASCADE', r.name); END LOOP;
  FOR r IN SELECT p.oid::regprocedure::text AS name FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_proc'::regclass
      AND d.objid = p.oid AND d.deptype = 'e')
  LOOP EXECUTE format('DROP ROUTINE IF EXISTS %s CASCADE', r.name); END LOOP;
  FOR r IN SELECT t.oid::regtype::text AS name FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
    WHERE n.nspname = 'public' AND t.typtype IN ('d', 'e', 'r', 'm') AND t.typcategory <> 'A'
    AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_type'::regclass
      AND d.objid = t.oid AND d.deptype = 'e')
  LOOP EXECUTE format('DROP TYPE IF EXISTS %s CASCADE', r.name); END LOOP;
END
$portos_fixture_reset$`;

// Refuse before touching anything when provisioning is missing, and prove the
// extensions survived the reset by identity (an unchanged oid was not recreated).
async function resetApplicationObjects() {
  const before = await extensionIds();
  if (before.length !== REQUIRED_DB_EXTENSIONS.length) {
    throw new Error(`${REQUIRED_DB_EXTENSIONS.join(' and ')} must be provisioned by an administrator first `
      + `(see CONTRIBUTING.md "Repairing a test database whose extensions were dropped"); found ${before.map(e => e.extname).join(', ') || 'none'}`);
  }
  await query(DROP_APPLICATION_OBJECTS);
  expect(await extensionIds()).toEqual(before);
}

const health = await checkHealth();
const ready = requireDbOrSkip('services/backup.db.test',
  health.connected && spawnSync('psql', ['--version']).status === 0,
  'test database or PostgreSQL client tools unavailable');
// Every restore replaces the whole database; vitest.config.db.js holds a run-wide
// advisory lock (test/dbRunExclusivity.js) so no other run overlaps this one.
let dest;
let dumpPath;
// Per-run identifiers: a row an earlier or overlapping run left behind can
// never collide with this run's inserts, and teardown deletes only its own.
const runId = randomUUID();
const folderId = `restore-schema-folder-${runId}`;
const issueId = `restore-schema-issue-${runId}`;
const seriesId = `restore-schema-series-${runId}`;
const probeAppId = `restore-probe-${runId}`;
const personId = randomUUID();
const postSnapshotPersonId = randomUUID();
const executionHostId = randomUUID();
const forkUniverseId = `restore-fork-universe-${runId}`;
const forkSourceId = `restore-fork-source-${runId}`;
const forkIngredientId = `restore-fork-item-${runId}`;
const usageDays = ['1999-12-30', '1999-12-31'];
const pendingMigrations = [
  '007-storyboard-scene-durable-ids.js',
  '043-fork-canon-membership.js',
  '044-merge-decision-classifier-usage.js',
];
const connectionArgs = ['-h', POOL_CONFIG.host, '-p', String(POOL_CONFIG.port), '-U', POOL_CONFIG.user, '-d', POOL_CONFIG.database];
const childEnv = { ...process.env, PGPASSWORD: POOL_CONFIG.password };
const DUMP_COMPLETE = '\n--\n-- PostgreSQL database dump complete';

afterAll(async () => {
  // Vitest timing out a case or hook does not cancel its real restore or
  // queries. Drain them before cleanup queries, which otherwise race the
  // restore's maintenance fence; a late body failure is rethrown afterwards.
  await Promise.allSettled([fixtureSetup]);
  const drained = owned.drain();
  await drained.catch(() => {});
  runDbMigrationsFault.next = null;
  try {
    if (ready) {
      await query('DROP SCHEMA IF EXISTS restore_external CASCADE');
      await query('DROP TABLE IF EXISTS public.unexpected_restore_record');
      await ensureSchema({ force: true });
      await query('DELETE FROM peer_execution_operations WHERE host_instance_id = $1', [executionHostId]);
      await query('DELETE FROM peer_execution_generation_floors WHERE host_instance_id = $1', [executionHostId]);
      await query('DELETE FROM writers_room_folders WHERE id = $1', [folderId]);
      await query('DELETE FROM pipeline_issues WHERE id = $1', [issueId]);
      await query('DELETE FROM tribe_people WHERE id = ANY($1::uuid[])', [[personId, postSnapshotPersonId]]);
      await query('DELETE FROM app_quality_measurements WHERE app_id = $1', [probeAppId]);
      await query('DELETE FROM catalog_ingredients WHERE id = ANY($1)', [[forkSourceId, forkIngredientId]]);
      await query('DELETE FROM universes WHERE id = $1', [forkUniverseId]);
      await query('DELETE FROM feature_usage_days WHERE day = ANY($1::date[])', [usageDays]);
      await runDbMigrations();
    }
  } finally {
    // Resource release must survive an earlier replay/repair/cleanup failure.
    await Promise.all([
      close(),
      dest && rm(dest, { recursive: true, force: true }),
      dataRoot.path && rm(dataRoot.path, { recursive: true, force: true }),
    ]);
  }
  await drained;
});

function restore(dryRun = false, snapshotId = 'old-schema') {
  return restorePostgres(dest, snapshotId, { source: 'fixture-source', dryRun });
}

// toMatchObject prints only the asserted keys of a mismatch, which hides why a
// restore failed; carry the failure reason and error into the assertion message.
function expectRestoreOk(result, dryRun) {
  expect(result.status, `restore ${result.status}: ${result.reason ?? ''} ${result.error ?? ''}`).toBe('ok');
  expect(result.dryRun).toBe(dryRun);
}

describe.skipIf(!ready)('backup exported PostgreSQL snapshot', () => {
  it('includes the admitted file and row and excludes a row committed before pg_dump starts but after release', async context => {
    if (process.platform === 'win32' && spawnSync('rsync', ['--version']).error?.code === 'ENOENT') {
      context.skip('Windows runner has no rsync executable');
      return;
    }
    expect(POOL_CONFIG.database).toBe('portos_test');
    await ensureSchema();
    const destination = await mkdtemp(join(tmpdir(), 'portos-exported-backup-'));
    const capturedId = randomUUID();
    const laterId = randomUUID();
    const readyToDump = Promise.withResolvers();
    const startDump = Promise.withResolvers();
    const serverVersion = database.getServerMajorVersion;
    const versionProbe = vi.spyOn(database, 'getServerMajorVersion').mockImplementationOnce(async () => {
      readyToDump.resolve();
      await startDump.promise;
      return serverVersion();
    });
    vi.stubEnv('MEMORY_BACKEND', 'postgres');
    let pending;
    try {
      const assetName = 'snapshot-example.txt';
      await withBackupAssetPublication(async () => {
        await writeFile(join(dataRoot.path, assetName), 'captured file');
        await query("INSERT INTO tribe_people (id, name) VALUES ($1, 'Captured marker')", [capturedId]);
      });
      const { MACHINE_HOST } = await import('./backup/snapshots.js');
      pending = runBackup(destination);
      await Promise.race([readyToDump.promise, pending]);
      await withBackupAssetPublication(() =>
        query("INSERT INTO tribe_people (id, name) VALUES ($1, 'Later marker')", [laterId]), { timeoutMs: 3000 });
      startDump.resolve();
      const result = await pending;
      expect(result).toMatchObject({ status: 'ok', pgBackup: { status: 'ok' } });
      const snapshot = join(destination, 'snapshots', MACHINE_HOST, result.snapshotId);
      expect(await readFile(join(snapshot, 'data', assetName), 'utf8')).toBe('captured file');
      const dump = await readFile(join(snapshot, 'portos-db.sql'), 'utf8');
      expect(dump).toContain(capturedId);
      expect(dump).not.toContain(laterId);
      const { rows } = await query("SELECT count(*)::int AS connections FROM pg_stat_activity WHERE application_name = 'portos-backup-snapshot'");
      expect(rows[0].connections).toBe(0);
    } finally {
      startDump.resolve();
      await pending?.catch(() => {});
      versionProbe.mockRestore();
      vi.unstubAllEnvs();
      await query('DELETE FROM tribe_people WHERE id = ANY($1::uuid[])', [[capturedId, laterId]]);
      await rm(destination, { recursive: true, force: true });
    }
  });
});

describe.skipIf(!ready)('restore older database schema', { timeout: RESTORE_CASE_TIMEOUT_MS }, () => {
  let appliedBefore;
  let feedBefore;
  const folder = { id: folderId, name: 'Recovered folder' };

  // A timed-out test keeps running. Gate every following case on the previous
  // body's full settlement before it can query the shared database or arm the
  // fault; a failed or timed-out drain hook skips that case's body, and a body
  // that failed after its timeout is reported here rather than dropped.
  beforeEach(async () => {
    try {
      await owned.drain();
    } finally {
      runDbMigrationsFault.next = null;
    }
  });

  // Prepare the shared snapshot in a hook so setup failures stop dependent
  // cases and the first test's budget measures restore and its assertions.
  // Teardown drains it too: a timed-out hook keeps running like a case does.
  // The runner's default hook budget can be too short for the schema rebuild,
  // two migration runs and pg_dump on a loaded host.
  // fixtureSetup stays the real work so teardown drains it even after the
  // hook has been failed for running over budget.
  beforeAll(() => {
    fixtureSetup = prepareFixture();
    return failWithinBudget(fixtureSetup);
  }, FIXTURE_SETUP_BUDGET_MS);

  // Fail a little before the hook's own timeout so the message names how long
  // the fixture actually ran, not only the budget it exceeded.
  async function failWithinBudget(work) {
    const started = Date.now();
    let timer;
    const overBudget = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(
        `restore fixture setup still running after ${Date.now() - started}ms (budget ${FIXTURE_SETUP_BUDGET_MS}ms)`,
      )), FIXTURE_SETUP_BUDGET_MS - 5000);
    });
    try {
      await Promise.race([work, overBudget]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Fixture setup failure must never leave later DB suites on a half-built
  // schema: rebuild the base schema, then surface the original failure.
  async function prepareFixture() {
    try {
      await buildFixture();
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      try {
        await resetApplicationObjects();
        await query(await readFile(new URL('../scripts/init-db.sql', import.meta.url), 'utf8'));
        await ensureSchema({ force: true });
        await runDbMigrations();
      } catch (recoveryError) {
        error.message += ` (schema recovery also failed: ${recoveryError.message})`;
      }
      throw error;
    }
  }

  async function buildFixture() {
    // Other branches can leave entirely retired functions, not just overloads
    // of names current DDL still owns. Model that residue before rebuilding the
    // disposable fixture; production restore must continue refusing it (#12526).
    if (!isTestDatabase()) throw new Error('Restore fixture requires a test database');
    await query('CREATE OR REPLACE FUNCTION public.restore_retired_fixture_function() RETURNS integer LANGUAGE sql AS $$ SELECT 1 $$');
    // The run-wide DB lock grants this whole-database restore suite exclusive
    // ownership. Start from a clean schema instead of dumping another branch's
    // objects into every snapshot. Reapply base DDL before its additive upgrades.
    await resetApplicationObjects();
    expect((await query("SELECT 1 FROM pg_proc WHERE proname = 'restore_retired_fixture_function'")).rowCount).toBe(0);
    await query(await readFile(new URL('../scripts/init-db.sql', import.meta.url), 'utf8'));
    await ensureSchema({ force: true });
    await runDbMigrations();
    appliedBefore = await query('SELECT id, applied_at FROM schema_migrations WHERE NOT (id = ANY($1)) ORDER BY id', [pendingMigrations]);
    await query('INSERT INTO writers_room_folders (id, name, data) VALUES ($1, $2, $3)', [folderId, folder.name, folder]);
    await query('INSERT INTO pipeline_issues (id, series_id, data) VALUES ($1, $2, $3)', [
      issueId, seriesId, { stages: { storyboards: { scenes: [{ description: 'Synthetic scene' }] } } },
    ]);
    await query("INSERT INTO tribe_people (id, name) VALUES ($1, 'Snapshot person')", [personId]);
    // Model a pre-043 / pre-044 dump: an owner-only legacy fork and retired classifier usage rows.
    await query('INSERT INTO universes (id, name, data) VALUES ($1, $2, $3::jsonb)', [
      forkUniverseId,
      'Restore Fork Universe',
      toPgJson({ id: forkUniverseId, name: 'Restore Fork Universe', characters: [], updatedAt: '2026-01-01T00:00:00.000Z' }),
    ]);
    await query("INSERT INTO catalog_ingredients (id, type, name, payload) VALUES ($1, 'character', 'Fork Source', '{}'::jsonb), ($2, 'character', 'Legacy Fork', '{\"locked\":false}'::jsonb)", [
      forkSourceId, forkIngredientId,
    ]);
    await query("INSERT INTO catalog_ingredient_refs (ingredient_id, ref_kind, ref_id, role) VALUES ($1, 'universe', $2, 'owner')", [
      forkIngredientId, forkUniverseId,
    ]);
    await query("INSERT INTO catalog_ingredient_relations (from_id, to_id, kind) VALUES ($1, $2, 'forked-from')", [
      forkIngredientId, forkSourceId,
    ]);
    await query(
      "INSERT INTO feature_usage_days (area_id, day, visits) VALUES ('jev', $1::date, 2), ('laya-mlx', $1::date, 3), ('jev', $2::date, 1), ('decision-classifiers', $2::date, 4)",
      usageDays,
    );
    // The snapshot predates this table and its inbound FK to tribe_people.
    await query('DROP TABLE tribe_memory_links, app_quality_measurements');
    await query('ALTER TABLE writers_room_folders DROP COLUMN deleted, DROP COLUMN deleted_at');
    await query('DELETE FROM schema_migrations WHERE id = ANY($1)', [pendingMigrations]);
    dest = await mkdtemp(join(tmpdir(), 'portos-restore-schema-'));
    const snapshotDir = join(dest, 'snapshots', 'fixture-source', 'old-schema');
    await mkdir(snapshotDir, { recursive: true });
    dumpPath = join(snapshotDir, 'portos-db.sql');
    const { binary } = await resolvePgDumpBinary(await getServerMajorVersion());
    const dump = spawnSync(binary, [...connectionArgs, '--no-owner', '--no-acl', '--clean', '--if-exists',
      '--exclude-table=peer_execution_operations', '--exclude-table=peer_execution_generation_floors', '-f', dumpPath], { env: childEnv, encoding: 'utf8' });
    expect(dump.status, dump.stderr).toBe(0);
    expect(await readFile(dumpPath, 'utf8')).toContain('COMMENT ON EXTENSION');

    // Boot current schema, including its new inbound foreign key. An empty
    // newer table is sufficient to break the old direct-replay implementation.
    await ensureSchema({ force: true });
    await runDbMigrations();
    await query("UPDATE tribe_people SET name = 'After backup' WHERE id = $1", [personId]);
    await query("INSERT INTO tribe_people (id, name) VALUES ($1, 'Post-snapshot person')", [postSnapshotPersonId]);
    // A simpler approved additive table holds post-snapshot rows to prove a
    // full replacement, independently of the tribe_people FK graph.
    await query("INSERT INTO app_quality_measurements VALUES ($1, 'test', 'agent', NOW(), '{}')", [probeAppId]);
    // Feed positions handed out after the dump must never be reissued (#8710).
    await query("SELECT nextval('memories_sync_feed_seq') FROM generate_series(1, 5)");
    feedBefore = await feedSequenceValues();
  }

  it('refuses restore before writing a journal when an admitted query is blocked by PostgreSQL', async () => {
    const lockKey = 16694;
    const holder = new pg.Client(POOL_CONFIG);
    const begin = vi.spyOn(databaseRestoreRecovery, 'begin');
    let queryOutcome;
    let restoreOutcome;
    let held;
    let attempted;
    try {
      await holder.connect();
      await holder.query('SELECT pg_advisory_lock($1)', [lockKey]);
      held = Promise.allSettled([query('SELECT pg_advisory_xact_lock($1)', [lockKey])]).then(([result]) => { queryOutcome = result; });
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      attempted = Promise.allSettled([restore()]).then(([result]) => { restoreOutcome = result; });
      await vi.waitFor(() => expect(query('SELECT 1')).rejects.toMatchObject({ code: 'DATABASE_MAINTENANCE' }), { timeout: 5000 });
      await vi.advanceTimersByTimeAsync(120_000);
      vi.useRealTimers();
      await vi.waitFor(() => expect(restoreOutcome).toBeDefined(), { timeout: 5000 });
      expect(restoreOutcome).toMatchObject({
        status: 'fulfilled',
        value: { status: 'failed', reason: 'database_restore_busy', error: expect.stringContaining('then retry') },
      });
      expect(begin).not.toHaveBeenCalled();
      expect(databaseRestoreRecovery.read()).toBeNull();
      await expect(withBackupAssetPublication(async () => (await query('SELECT 1')).rowCount, { timeoutMs: 100 })).resolves.toBe(1);
      expect(queryOutcome).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await holder.end();
      await Promise.allSettled([held, attempted]);
      begin.mockRestore();
    }
    expect(queryOutcome).toMatchObject({ status: 'fulfilled', value: { rowCount: 1 } });
  });

  it('restores a real pre-FK dump, discards newer rows, and runs schema repair and ordered migrations', async () => {
    const { CHANGE_TOKEN_DOMAINS, getChangeToken } = await import('./changeToken.js');
    const beforeTokens = Object.fromEntries(CHANGE_TOKEN_DOMAINS.map((domain) => [domain, getChangeToken(domain)]));
    expectRestoreOk(await restore(), false);
    for (const domain of CHANGE_TOKEN_DOMAINS) expect(getChangeToken(domain)).toBeGreaterThan(beforeTokens[domain]);
    expect(rewindPostgresSyncCursors).toHaveBeenCalledOnce();
    const feedAfter = await feedSequenceValues();
    for (const [name, value] of Object.entries(feedBefore)) {
      if (value !== null) expect(BigInt(feedAfter[name])).toBeGreaterThanOrEqual(BigInt(value));
    }
    const next = (await query("SELECT nextval('memories_sync_feed_seq')::text AS v")).rows[0].v;
    expect(BigInt(next)).toBeGreaterThan(BigInt(feedBefore.memories_sync_feed_seq));
    expect(await listFolders()).toContainEqual(folder);
    expect((await query('SELECT name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual([{ name: 'Snapshot person' }]);
    expect((await query('SELECT id FROM tribe_people WHERE id = $1', [postSnapshotPersonId])).rowCount).toBe(0);
    expect((await query('SELECT * FROM app_quality_measurements WHERE app_id = $1', [probeAppId])).rowCount).toBe(0);
    expect((await query('SELECT * FROM tribe_memory_links')).rowCount).toBe(0);
    expect((await query("SELECT 1 FROM pg_constraint WHERE conrelid = 'tribe_memory_links'::regclass AND confrelid = 'tribe_people'::regclass")).rowCount).toBe(1);
    const issue = await query('SELECT data FROM pipeline_issues WHERE id = $1', [issueId]);
    expect(issue.rows[0].data.stages.storyboards.scenes[0].id).toBeTruthy();
    const forkUniverse = await query('SELECT data FROM universes WHERE id = $1', [forkUniverseId]);
    expect(forkUniverse.rows[0].data.characters.filter((entry) => entry.ingredientId === forkIngredientId)).toMatchObject([{
      ingredientId: forkIngredientId,
      name: 'Legacy Fork',
      locked: false,
    }]);
    expect((await query(
      `SELECT role FROM catalog_ingredient_refs WHERE ingredient_id = $1 AND ref_kind = 'universe' AND ref_id = $2 AND deleted = false ORDER BY role`,
      [forkIngredientId, forkUniverseId],
    )).rows.map((r) => r.role)).toEqual(['canon-character', 'owner']);
    expect((await query(
      `SELECT area_id, to_char(day, 'YYYY-MM-DD') AS day, visits FROM feature_usage_days WHERE day = ANY($1::date[]) ORDER BY day, area_id`,
      [usageDays],
    )).rows).toEqual([
      { area_id: 'decision-classifiers', day: '1999-12-30', visits: 5 },
      { area_id: 'decision-classifiers', day: '1999-12-31', visits: 5 },
    ]);
    expect((await query('SELECT id, applied_at FROM schema_migrations WHERE NOT (id = ANY($1)) ORDER BY id', [pendingMigrations])).rows).toEqual(appliedBefore.rows);
    expect((await query('SELECT id FROM schema_migrations WHERE id = ANY($1) ORDER BY id', [pendingMigrations])).rows.map((r) => r.id)).toEqual(pendingMigrations);
    expect(await runDbMigrations()).toBe(0);
  });

  // #9925: replay a complete real dump with the exact newer-client header
  // against the guarded test target. On PG16 this previously rolled back.
  it('restores a newer-client transaction_timeout header without changing its source or receipt identity', async () => {
    const dir = join(dest, 'snapshots', 'fixture-source', 'newer-client');
    await mkdir(dir);
    const original = await readFile(dumpPath, 'utf8');
    const sql = original.includes('SET transaction_timeout = 0;')
      ? original : original.replace('SET statement_timeout = 0;', 'SET statement_timeout = 0;\nSET transaction_timeout = 0;');
    const path = join(dir, 'portos-db.sql');
    await writeFile(path, sql);
    await query("UPDATE tribe_people SET name = 'Changed after newer-client backup' WHERE id = $1", [personId]);
    expectRestoreOk(await restore(true, 'newer-client'), true);
    expectRestoreOk(await restore(false, 'newer-client'), false);
    expect((await query('SELECT name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual([{ name: 'Snapshot person' }]);
    expect(await readFile(path, 'utf8')).toBe(sql);
  });

  it('preserves execution consumption and generation floors through a real dump without ledger tables', async () => {
    const { createPeerExecutionLedger } = await import('./peer/peerExecutionLedger.js');
    const { withTransaction } = await import('../lib/db.js');
    const ledger = createPeerExecutionLedger({ db: { query, withTransaction }, dataDir: dataRoot.path });
    const epoch = (await ledger.initialize()).epoch;
    const input = { hostInstanceId: executionHostId, peerInstanceId: randomUUID(), requestId: randomUUID(), grantId: randomUUID(),
      grantGeneration: 1, scope: 'execution-v1', pairBinding: 'a'.repeat(64), intent: { action: 'portos.restart' },
      receiverVersion: 'fixture-1.0', evidenceDigest: 'b'.repeat(64), executionEpoch: epoch };
    const saved = (await ledger.consume(input)).operation;
    await ledger.advanceGenerationFloor({ hostInstanceId: executionHostId, peerInstanceId: input.peerInstanceId,
      action: input.intent.action, generation: 3, executionEpoch: epoch });
    expectRestoreOk(await restore(), false);
    expect(await ledger.read(saved.operationId)).toMatchObject({ state: 'uncertain', fingerprint: saved.fingerprint });
    const current = ledger.authority.read();
    expect(current.epoch).not.toBe(epoch);
    await expect(ledger.consume(input)).rejects.toMatchObject({ code: 'PEER_EXECUTION_AUTHORITY_UNAVAILABLE' });
    await expect(ledger.consume({ ...input, executionEpoch: current.epoch })).rejects.toMatchObject({ code: 'PEER_EXECUTION_REPLAY_CONFLICT' });
    const { rows: [floor] } = await query('SELECT generation FROM peer_execution_generation_floors WHERE host_instance_id = $1', [executionHostId]);
    expect(Number(floor.generation)).toBe(3);
  });

  // #9725: a committed replay whose repair fails keeps ordinary work fenced
  // with its receipt and ORIGINAL floors, and recovery repairs without replay.
  it('fences a committed replay whose migrations fail, then recovers from the receipt and original floors', async () => {
    const { resumeDatabaseRestore } = await import('./backupRestoreRecovery.js');
    await query("SELECT nextval('memories_sync_feed_seq') FROM generate_series(1, 3)");
    const floorBefore = BigInt((await feedSequenceValues()).memories_sync_feed_seq);
    runDbMigrationsFault.next = new Error('injected migration fault');
    const failed = await restore();
    expect(failed).toMatchObject({ status: 'failed', reason: 'restore_schema_reconciliation', recovery: { stage: 'repairing' } });
    const journal = databaseRestoreRecovery.read();
    expect(journal.id).toBe(failed.recovery.id);
    expect(BigInt(journal.feedPositions.find(p => p.sequencename === 'memories_sync_feed_seq').last_value)).toBe(floorBefore);
    await expect(query('SELECT 1')).rejects.toMatchObject({ code: 'DATABASE_RESTORE_RECOVERY' });
    expect(await restore(true)).toMatchObject({ status: 'failed', reason: 'restore_recovery_pending' });

    // Recovery owns the same maintenance fence and pool as replay. If this
    // assertion times out, later cases and teardown drain it with the body.
    expect(await resumeDatabaseRestore(journal.id)).toMatchObject({ status: 'ok', outcome: 'repaired' });
    expect(databaseRestoreRecovery.read()).toBeNull();
    // The receipt committed with the replay, inside its transaction.
    expect((await query('SELECT dump_sha256 FROM restore_receipts WHERE operation_id = $1', [journal.id])).rows)
      .toEqual([{ dump_sha256: journal.dumpSha256 }]);
    const next = (await query("SELECT nextval('memories_sync_feed_seq')::text AS v")).rows[0].v;
    expect(BigInt(next)).toBeGreaterThan(floorBefore);
  });

  it('rolls back the reset and preserves rows and constraints when replay fails', async () => {
    const invalidDir = join(dest, 'snapshots', 'fixture-source', 'invalid-sql');
    await mkdir(invalidDir);
    // Inside the complete envelope, so admission passes and psql itself fails.
    const dumpSql = await readFile(dumpPath, 'utf8');
    const trailerAt = dumpSql.lastIndexOf(DUMP_COMPLETE);
    await writeFile(join(invalidDir, 'portos-db.sql'), `${dumpSql.slice(0, trailerAt)}\nTHIS IS INVALID SQL;\n${dumpSql.slice(trailerAt)}`);
    await query("UPDATE tribe_people SET name = 'Must survive failure' WHERE id = $1", [personId]);
    const before = (await query("SELECT oid FROM pg_constraint WHERE conrelid = 'tribe_memory_links'::regclass ORDER BY oid")).rows;
    const rewindsBefore = rewindPostgresSyncCursors.mock.calls.length;
    expect(await restore(false, 'invalid-sql')).toMatchObject({ status: 'failed', reason: 'restore_error' });
    expect(rewindPostgresSyncCursors).toHaveBeenCalledTimes(rewindsBefore);
    expect((await query('SELECT name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual([{ name: 'Must survive failure' }]);
    expect((await query("SELECT oid FROM pg_constraint WHERE conrelid = 'tribe_memory_links'::regclass ORDER BY oid")).rows).toEqual(before);
    // The maintenance gate must have released on the replay error.
    await query("UPDATE tribe_people SET name = 'After failed restore' WHERE id = $1", [personId]);
  });

  // #8782: a legacy dump without a checksum that parses cleanly but stops early
  // must be refused before the full reset, or it commits an empty database.
  for (const [name, truncate] of [
    ['header-only', sql => sql.slice(0, sql.indexOf('SET '))],
    ['truncated between complete statements', sql => sql.slice(0, sql.indexOf('\nCOPY ') + 1)],
  ]) it(`refuses a ${name} legacy dump in preview and execution and keeps existing rows`, async () => {
    const dir = join(dest, 'snapshots', 'fixture-source', `truncated-${name.split(' ')[0]}`);
    await mkdir(dir);
    await writeFile(join(dir, 'portos-db.sql'), truncate(await readFile(dumpPath, 'utf8')));
    await query("UPDATE tribe_people SET name = 'Must survive refusal' WHERE id = $1", [personId]);
    const rewindsBefore = rewindPostgresSyncCursors.mock.calls.length;
    for (const dryRun of [true, false]) {
      expect(await restore(dryRun, basename(dir))).toMatchObject({ status: 'failed', reason: 'dump_incomplete' });
    }
    expect(rewindPostgresSyncCursors).toHaveBeenCalledTimes(rewindsBefore);
    expect((await query('SELECT name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual([{ name: 'Must survive refusal' }]);
    expect((await query('SELECT 1 FROM writers_room_folders WHERE id = $1', [folderId])).rowCount).toBe(1);
  });

  it('refuses unknown functions and wrong overloads even when a shipped function is absent', async () => {
    // Missing signatures resolve to NULL: they must not admit an unrelated
    // function through nullable NOT IN comparisons during an older restore.
    // Current identity read views depend on this resolver. Model an older
    // install lacking both views and function; never CASCADE unknown objects.
    const identityViews = buildCatalogIdentityViewsDdl().map(sql => /^CREATE OR REPLACE VIEW ([a-z_]+)/.exec(sql)[1]);
    await query(`DROP VIEW IF EXISTS ${identityViews.map(name => `public.${name}`).join(', ')} RESTRICT`);
    await query('DROP FUNCTION public.catalog_resolve_ingredient_id(text) RESTRICT');
    try {
      for (const signature of ['unexpected_restore_function()', 'catalog_resolve_ingredient_id(integer)']) {
        await query(`CREATE FUNCTION public.${signature} RETURNS text LANGUAGE SQL AS $$ SELECT 'unapproved'::text $$`);
        try {
          const before = (await query('SELECT tableoid, xmin, name FROM tribe_people WHERE id = $1', [personId])).rows;
          for (const dryRun of [true, false]) {
            expect(await restore(dryRun)).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
          }
          expect((await query('SELECT tableoid, xmin, name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual(before);
          expect((await query('SELECT to_regprocedure($1) IS NOT NULL AS present', [`public.${signature}`])).rows[0].present).toBe(true);
        } finally {
          await query(`DROP FUNCTION IF EXISTS public.${signature} RESTRICT`);
        }
      }
    } finally {
      await ensureSchema({ force: true });
    }
  });

  it('preflights unknown objects and external dependencies without mutations, including preview', async () => {
    await query('CREATE VIEW public.unexpected_restore_view AS SELECT 42 AS value');
    try {
      for (const dryRun of [true, false]) expect(await restore(dryRun)).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
      expect((await query('SELECT value FROM public.unexpected_restore_view')).rows).toEqual([{ value: 42 }]);
    } finally { await query('DROP VIEW public.unexpected_restore_view RESTRICT'); }
    await query('CREATE TABLE public.unexpected_restore_record (id integer PRIMARY KEY)');
    await query('INSERT INTO public.unexpected_restore_record VALUES (42)');
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const refused = await restore();
    expect(refused).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
    expect(refused.error).toContain('unexpected_restore_record');
    expect(errSpy.mock.calls.some(([line]) => /❌ restore: preflight refused .*unexpected_restore_record/.test(line))).toBe(true);
    errSpy.mockRestore();
    expect((await query('SELECT * FROM public.unexpected_restore_record')).rows).toEqual([{ id: 42 }]);
    await query('DROP TABLE public.unexpected_restore_record');
    await query('CREATE SCHEMA restore_external');
    await query('CREATE TABLE restore_external.link (person_id uuid REFERENCES public.tribe_people(id))');
    await query('INSERT INTO restore_external.link VALUES ($1)', [personId]);
    expect(await restore(true)).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
    expect(await restore()).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
    expect((await query('SELECT * FROM restore_external.link')).rows).toEqual([{ person_id: personId }]);
    await query('DROP SCHEMA restore_external CASCADE');
    const before = (await query('SELECT tableoid, xmin, name FROM tribe_people WHERE id = $1', [personId])).rows;
    expectRestoreOk(await restore(true), true);
    expect((await query('SELECT tableoid, xmin, name FROM tribe_people WHERE id = $1', [personId])).rows).toEqual(before);
  });

  it('drops the retired deep-audit table and restores successfully (#22753)', async () => {
    const id = '046-drop-retired-deep-audit-ledgers.sql';
    await query('CREATE TABLE public.deep_audit_ledgers (id integer PRIMARY KEY)');
    expect(await restore(true)).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
    await query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await runDbMigrations();
    expect((await query("SELECT to_regclass('public.deep_audit_ledgers') AS name")).rows[0].name).toBeNull();
    expectRestoreOk(await restore(true), true);
  });

  it('accepts restore once the retired native-usage tables are dropped by migration 030 (#15363)', async () => {
    const id = '030-drop-retired-native-usage-tables.sql';
    await query('CREATE TABLE native_usage_sources (id integer PRIMARY KEY)');
    await query('CREATE TABLE native_usage_snapshots (id integer PRIMARY KEY)');
    expect(await restore(true)).toMatchObject({ status: 'failed', reason: 'restore_preflight' });
    await query('DELETE FROM schema_migrations WHERE id = $1', [id]);
    await runDbMigrations();
    expect((await query("SELECT 1 FROM pg_class WHERE relname LIKE 'native_usage_%'")).rowCount).toBe(0);
    expectRestoreOk(await restore(true), true);
    expectRestoreOk(await restore(true), true);
  });
});
