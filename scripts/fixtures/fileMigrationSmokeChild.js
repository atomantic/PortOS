import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { isDisposableRoot } from '../../server/lib/dataRoot.js';
import { isDirectlyInvoked } from '../lib/directInvocation.js';
import { scanMigrationFiles } from '../lib/migrationFiles.js';
import { DEFAULT_MIGRATIONS_DIR } from '../lib/migrationLedger.js';
import { runMigrations } from '../run-migrations.js';
import { seedSmokeRoot } from '../smoke-boot.js';

const SLOW_MIGRATION_MS = 500;

export const FILE_MIGRATION_SMOKE_CHILD = fileURLToPath(import.meta.url);

async function runMigrationSmoke() {
  const rootDir = process.env.PORTOS_DATA_ROOT;
  const fresh = process.env.NODE_ENV === 'test';
  const retiredBody = '# retired test prompt body\n';
  const fixturePath = join(rootDir, 'fixture.json');
  const providersPath = join(rootDir, 'data', 'providers.json');
  const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));
  const writeJson = (path, doc) => writeFileSync(path, JSON.stringify(doc, null, 2));
  const report = (stage, elapsedMs) => console.log(`migration-smoke: ${stage} (${elapsedMs}ms)`);

  const seedStarted = performance.now();
  if (process.env.PGDATABASE !== 'portos_test') throw new Error('Migration smoke requires the portos_test database name');
  if (fresh) seedSmokeRoot({ root: rootDir });
  if (!isDisposableRoot(rootDir)) throw new Error('Migration smoke requires a disposable root');

  const providers = readJson(providersPath);
  let fixture;
  if (fresh) {
    // Plant one retired shipped prompt body and drop one shipped model.
    const hashesPath = join(rootDir, 'data.reference', 'prompts', 'shipped-hashes.json');
    const hashes = readJson(hashesPath);
    const [promptRel, promptEntry] = Object.entries(hashes)[0];
    promptEntry.retired = [...(promptEntry.retired || []), createHash('md5').update(retiredBody).digest('hex')];
    writeJson(hashesPath, hashes);

    const [providerId, provider] = Object.entries(providers.providers).find(([, entry]) => Array.isArray(entry.models) && entry.models.length > 0);
    fixture = { promptRel, providerId, removedModel: provider.models.at(-1) };
    writeJson(fixturePath, fixture);
  } else {
    // Replay the post-476 pure file migrations in production mode on the existing install.
    fixture = readJson(fixturePath);
    const shipped = await scanMigrationFiles(DEFAULT_MIGRATIONS_DIR);
    const upgradeIndex = shipped.indexOf('484-approve-only-public-action.js');
    if (upgradeIndex === -1) throw new Error('Migration smoke upgrade boundary is missing');
    writeJson(join(rootDir, 'data', 'migrations.applied.json'), shipped.slice(0, upgradeIndex));
  }

  const { promptRel, providerId, removedModel } = fixture;
  const installedPrompt = join(rootDir, 'data', 'prompts', promptRel);
  mkdirSync(dirname(installedPrompt), { recursive: true });
  writeFileSync(installedPrompt, retiredBody);
  const provider = providers.providers[providerId];
  provider.models = provider.models.filter((model) => model !== removedModel);
  writeJson(providersPath, providers);
  report(fresh ? 'scratch seed' : 'upgrade seed', Math.round(performance.now() - seedStarted));

  // A killed child cannot report, so the loop totals go to a file the parent reads after a timeout.
  const progressPath = join(rootDir, 'migration-progress.json');
  const progress = { applied: 0, loopMs: 0, slowest: null };
  await runMigrations({
    rootDir,
    onPhaseComplete: report,
    onMigrationApplied: (file, ms) => {
      progress.applied += 1;
      progress.loopMs += ms;
      if (!progress.slowest || ms > progress.slowest.ms) progress.slowest = { file, ms };
      if (ms >= SLOW_MIGRATION_MS) report(`slow migration ${file}`, ms);
      writeJson(progressPath, progress);
    },
    scratchFastWrites: fresh,
  });
}

if (isDirectlyInvoked(import.meta.url)) await runMigrationSmoke();
