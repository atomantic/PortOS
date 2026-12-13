// test-memo: never — the child executes shipped migrations and reads the full seed tree.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';

import { FILE_MIGRATION_SMOKE_CHILD } from './fixtures/fileMigrationSmokeChild.js';
import { scanMigrationFiles } from './lib/migrationFiles.js';

const execFileAsync = promisify(execFile);
const DIR = dirname(fileURLToPath(import.meta.url));
const CHILD_TIMEOUT_MS = 30_000;

const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
const lines = (output, prefix) => (output || '').split(/\r?\n/)
  .filter((line) => line.startsWith(prefix))
  .map((line) => line.slice(prefix.length));

async function withScratchRoot(run) {
  const rootDir = realpathSync(mkdtempSync(join(tmpdir(), 'portos-migrations-smoke-')));
  try {
    await run(rootDir);
  } finally {
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function reserveClosedPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function runScratchChild({ rootDir, mode, closedPort, args = [FILE_MIGRATION_SMOKE_CHILD], timeoutMs = CHILD_TIMEOUT_MS }) {
  const started = performance.now();
  try {
    const { stdout } = await execFileAsync(process.execPath, args, {
      cwd: join(DIR, '..'),
      env: {
        PATH: process.env.PATH,
        HOME: join(rootDir, 'home'),
        USERPROFILE: join(rootDir, 'home'),
        TMPDIR: join(rootDir, 'tmp'),
        TMP: join(rootDir, 'tmp'),
        TEMP: join(rootDir, 'tmp'),
        NODE_ENV: mode,
        PORTOS_DATA_ROOT: rootDir,
        PGHOST: '127.0.0.1',
        PGPORT: String(closedPort),
        PGDATABASE: 'portos_test',
      },
      timeout: timeoutMs,
      // A smoke child owns only disposable state and must stop at the deadline.
      killSignal: 'SIGKILL',
    });
    console.log(`migration smoke (${mode}) completed in ${Math.round(performance.now() - started)}ms. ${lines(stdout, 'migration-smoke: ').join(', ')}`);
  } catch (error) {
    const elapsedMs = Math.round(performance.now() - started);
    const failed = error.killed && error.signal === 'SIGKILL'
      ? `timed out after ${elapsedMs}ms (deadline ${timeoutMs}ms, signal ${error.signal})`
      : `failed after ${elapsedMs}ms (exit ${error.code ?? 'none'}, signal ${error.signal ?? 'none'})`;
    const lastStage = lines(error.stdout, 'migration-smoke: ').at(-1) ?? 'none';
    const lastMigration = lines(error.stdout, '✅ Migration applied: ').at(-1) ?? 'none';
    // A migration that started and never finished is the one holding the deadline.
    const lastStarted = lines(error.stdout, '🔄 Running migration: ').at(-1) ?? 'none';
    const startedCount = lines(error.stdout, '🔄 Running migration: ').length;
    let totals = 'no loop totals recorded';
    try {
      const { applied, loopMs, slowest } = readJson(join(rootDir, 'migration-progress.json'));
      totals = `${startedCount} started, ${applied} applied in ${loopMs}ms of migration time, slowest ${slowest ? `${slowest.file} (${slowest.ms}ms)` : 'none'}`;
    } catch { /* the child died before its first migration finished */ }
    throw new Error(
      `migration smoke (${mode}) ${failed}. Last completed stage: ${lastStage}. Last applied migration: ${lastMigration}. Last started migration: ${lastStarted}. Migration loop: ${totals}.\n`
        + (error.stderr?.trim().slice(-4000) || error.message),
    );
  }
}

function expectReconciled(rootDir) {
  const { promptRel, providerId, removedModel } = readJson(join(rootDir, 'fixture.json'));
  expect(readFileSync(join(rootDir, 'data', 'prompts', promptRel), 'utf8'))
    .toBe(readFileSync(join(rootDir, 'data.reference', 'prompts', promptRel), 'utf8'));
  expect(readJson(join(rootDir, 'data', 'providers.json')).providers[providerId].models).toContain(removedModel);
}

it('runs pending file migrations and shipped reconcilers on a scratch root with PostgreSQL unreachable', async () => {
  await withScratchRoot(async (rootDir) => {
    const closedPort = await reserveClosedPort();
    const shipped = await scanMigrationFiles(join(DIR, 'migrations'));
    const appliedFile = join(rootDir, 'data', 'migrations.applied.json');

    await runScratchChild({ rootDir, mode: 'test', closedPort });
    expect(readJson(appliedFile)).toEqual(expect.arrayContaining(shipped));
    expectReconciled(rootDir);

    await runScratchChild({ rootDir, mode: 'production', closedPort });
    expect(readJson(appliedFile)).toEqual(shipped);
    expectReconciled(rootDir);
  });
}, 60_000);

it('reports a slow child timeout and removes its scratch root', async () => {
  let scratch;
  await withScratchRoot(async (rootDir) => {
    scratch = rootDir;
    await expect(runScratchChild({
      rootDir,
      mode: 'test',
      closedPort: await reserveClosedPort(),
      timeoutMs: 5_000,
      args: ['-e', [
        "require('node:fs').writeFileSync(process.env.PORTOS_DATA_ROOT + '/in-progress', 'started')",
        "console.log('migration-smoke: scratch seed (1ms)')",
        "require('node:fs').writeFileSync(process.env.PORTOS_DATA_ROOT + '/migration-progress.json', JSON.stringify({ applied: 3, loopMs: 900, slowest: { file: '002-a.js', ms: 400 } }))",
        "console.log('🔄 Running migration: 999-slow.js')",
        'setInterval(() => {}, 1000)',
      ].join('\n')],
    })).rejects.toThrow(/timed out after \d+ms \(deadline 5000ms, signal SIGKILL\).*Last completed stage: scratch seed.*Last started migration: 999-slow\.js\. Migration loop: 1 started, 3 applied in 900ms of migration time, slowest 002-a\.js \(400ms\)/);
    expect(existsSync(join(rootDir, 'in-progress'))).toBe(true);
  });
  expect(existsSync(scratch)).toBe(false);
});

it('reports a child error separately from timeout', async () => {
  await withScratchRoot(async (rootDir) => {
    await expect(runScratchChild({
      rootDir,
      mode: 'production',
      closedPort: await reserveClosedPort(),
      args: ['-e', "throw new Error('synthetic migration failure')"],
    })).rejects.toThrow(/failed after \d+ms \(exit 1, signal none\).*Last completed stage: none[\s\S]*synthetic migration failure/);
  });
});
