import { defineConfig } from 'vitest/config';
import { join } from 'node:path';
import { applyRunnerSelection, vitestRunnerSelection } from '../scripts/vitestCiPool.js';
import { DB_TEST_INCLUDE } from '../scripts/lib/dbTestFiles.js';
import { bootstrapVitestTempRoot } from '../scripts/lib/vitestTempRoot.js';
import { VITEST_WATCH_OPTIONS } from '../scripts/lib/vitestWatch.js';

// This independent runner owns the same fixture/browser scratch as npm test.
const RUN_TEMP_ROOT = bootstrapVitestTempRoot();

// Same reason as vitest.config.js: an inherited NODE_ENV (PM2 exports
// 'development') is NOT overridden by vitest's own default, and the DB guards
// in lib/db.js key on it. Force it so `npm run test:db` behaves identically
// wherever it is launched from (#4554).
process.env.NODE_ENV = 'test';

/**
 * DB-backed test config — runs ONLY the suites that talk to a real Postgres
 * against the throwaway `portos_test` database.
 *
 * Why a separate config:
 *  - These suites `DELETE FROM` / truncate whole tables in setup. The default
 *    runner parallelizes test FILES, so two of them hitting the same table in
 *    one shared database would clobber each other. `fileParallelism: false`
 *    runs them one file at a time — correct, and they're fast.
 *  - `env.PGDATABASE = portos_test` points them at the test DB. isTestDatabase()
 *    recognizes the `_test` suffix, so checkHealth() lets them connect and run
 *    (against the real `portos` DB they would skip — that's the safety guard).
 *
 * The default `vitest.config.js` excludes the same inventory, so `npm test`
 * never runs them; `npm run test:db` does, after `npm run setup:db:test`.
 *
 * One run at a time: every worktree shares the single `portos_test`, and a
 * suite such as backup.db.test.js restores a whole-database dump, wiping another
 * run's fixture rows mid-case (#12371). test/dbRunExclusivity.js holds a
 * session-level advisory lock on the test database for the run's lifetime.
 *
 * Name new DB-backed suites `*.db.test.js` to register them. The inventory
 * guard flags DB-gated suites whose names miss the include patterns.
 */
const config = defineConfig({
  server: { watch: VITEST_WATCH_OPTIONS },
  // Anchor to the config, even when --root or the caller cwd differs.
  cacheDir: join(import.meta.dirname, './.cache/vitest-db'),
  test: {
    // Vitest 5's module cache is separate from Vite cacheDir; dependencies may be shared by worktrees.
    fsModuleCachePath: join(import.meta.dirname, './.cache/vitest-db/modules'),
    // Environment teardown also owns collection-only/skipped suite fixtures.
    environment: join(import.meta.dirname, './test/mediaRegistryEnvironment.js'),
    // Both values belong to the outer launcher. A fixture's nested Vitest
    // inherits its served directory but workers below clear its selection.
    provide: { memoReadDirectory: process.env.PORTOS_CI_TEST_SELECTION ? process.env.PORTOS_TEST_MEMO_SERVED_DIR : undefined },
    testTimeout: process.platform === 'win32' ? 30000 : 15000,
    // Vitest's 10 s default hook budget is below the schema rebuild, migrations
    // and pg_dump a DB fixture runs in beforeAll/beforeEach on a loaded host.
    hookTimeout: 30000,
    // Explicit 'vitest' imports only, matching vitest.config.js (#9049).
    globals: false,
    // Print worker console output directly rather than over RPC, matching vitest.config.js.
    disableConsoleIntercept: true,
    // Acquire the run lock and check PostgreSQL storage before any fixture setup.
    globalSetup: [
      join(import.meta.dirname, './test/dbRunExclusivity.js'),
      join(import.meta.dirname, '../scripts/vitestTempRootSetup.js'),
    ],
    setupFiles: ['./vitest.setup.js'],
    // One file at a time — these suites assume exclusive access to their tables.
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      PGDATABASE: process.env.PGTESTDATABASE || 'portos_test',
      NODE_DISABLE_COMPILE_CACHE: '1',
      // Throwaway data roots need no crash-durability fsyncs (#16864); see fileCore.js.
      PORTOS_TEST_FAST_WRITES: '1',
      TMPDIR: RUN_TEMP_ROOT,
      TMP: RUN_TEMP_ROOT,
      TEMP: RUN_TEMP_ROOT,
      MAC_CHROMIUM_TMPDIR: RUN_TEMP_ROOT,
      // Keeps spawned npm from writing debug logs into the developer's ~/.npm/_logs.
      npm_config_logs_max: '0',
      // The runner's selection and memo directory are for THIS Vitest process only.
      PORTOS_CI_TEST_SELECTION: '',
      // Warn-only PR temp-leak mode belongs to the outer CI runner only; worker tests stay fail-closed.
      PORTOS_TEMP_LEAK_WARN_ONLY: '',
      PORTOS_TEST_MEMO_DIR: '',
      PORTOS_TEST_MEMO_READ_DIRS: '',
    },
    include: DB_TEST_INCLUDE,
    exclude: [
      '**/node_modules/**',
      '../lib/slashdo/**',
    ],
  },
});

// The CI runner's explicit selection (files the test memo has not verified) arrives as a file.
config.test = applyRunnerSelection(config.test, vitestRunnerSelection());
export default config;
