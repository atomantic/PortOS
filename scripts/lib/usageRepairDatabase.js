/** Run a local usage repair with the install's configured PostgreSQL endpoint. */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PATHS } from '../../server/lib/fileUtils.js';
import { parseEnvFile } from './envFile.js';
import databaseSettings from './databaseSettings.cjs';
import { resolveInstallRoot } from '../../server/lib/dataRoot.js';

export async function withUsageRepairDatabase({ root, dataDir, activeDataDir }, run) {
  if (resolve(dataDir) !== resolve(activeDataDir)) return run();
  const saved = parseEnvFile(join(resolveInstallRoot(root), '.env'));
  const settings = databaseSettings.resolveDatabaseSettings({ saved });
  if (settings.mode === 'file') process.env.MEMORY_BACKEND = 'file';
  if (process.env.MEMORY_BACKEND === 'file') return run();
  Object.assign(process.env, {
    PGHOST: settings.host,
    PGPORT: String(settings.port),
    PGDATABASE: settings.database,
    PGUSER: settings.user,
    PGPASSWORD: settings.password,
  });
  try {
    return await run();
  } finally {
    const { close } = await import('../../server/lib/db.js');
    await close();
  }
}

const ROOT = fileURLToPath(new URL('../..', import.meta.url));

function argValue(argv, name) {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : null;
}

export async function runUsageRepairCli({ label, load, printPlan, describeApplied }, argv = process.argv.slice(2)) {
  const apply = argv.includes('--apply');
  const home = argValue(argv, '--home') || homedir();
  const dataDir = argValue(argv, '--data') || PATHS.data;
  if (apply && resolve(dataDir) !== resolve(PATHS.data)) {
    console.error(`❌ --apply writes the active install ledger. Re-run without --data, or pass --data ${PATHS.data}.`);
    process.exitCode = 1;
    return;
  }
  try {
    await withUsageRepairDatabase({ root: ROOT, dataDir, activeDataDir: PATHS.data }, async () => {
      const { applyRepair, planRepair } = await load();
      if (!apply) {
        printPlan(await planRepair({ home, dataDir }));
        console.log('Dry run. Reconcile now on the Usage page applies this while PortOS is running. --apply writes the ledger only after PortOS is stopped.');
        return;
      }
      const result = await applyRepair({ home, dataDir });
      console.log(`Applied ${result.added} addition(s): ${describeApplied(result)}`);
      if (result.note) console.log(`Note: ${result.note}`);
      if (result.backedUp) console.log(`Backed up the ledger to ${result.backupDir}`);
      if (result.added === 0) console.log('Nothing to apply.');
    });
  } catch (error) {
    console.error(`❌ usage repair: ${label} usage backfill failed: ${error.message}`);
    process.exitCode = 1;
  }
}
