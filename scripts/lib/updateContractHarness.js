/** Create disposable repositories and trace update steps for updater contract tests. */

import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { installUpdateTestSupervisor } from './updateTestSupervisor.js';

const sourceRoot = join(import.meta.dirname, '../../');

/** Use the actual POSIX launch shim with an updater that reports fixture effects. */
export function installAdmittedUpdateFixture(root, effect) {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(join(sourceRoot, 'update.sh'), join(root, 'update.sh'));
  writeFileSync(join(root, 'scripts', 'update.mjs'), `
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const id = process.env.PORTOS_DEFERRED_UPDATE_ID;
const command = (...args) => execFileSync(process.execPath, ['scripts/deferred-update.mjs', ...args], { stdio: 'inherit' });
command('--enter', id, String(process.pid));
${effect}
command('--terminal', id, String(process.pid), '0');
`);
}

/** Use the actual updater and its builtin-only imports in an offline test checkout. */
export function installUpdateContract(root) {
  installUpdateTestSupervisor(root, { standalone: true });
  for (const path of ['update.sh', 'update.ps1', 'scripts/update.mjs', 'scripts/lib/dependencyReceipts.js', 'scripts/lib/dependencyReconcile.js',
    'scripts/lib/nodePinRestore.js', 'scripts/lib/envFile.js', 'scripts/lib/envFile.cjs',
    'scripts/lib/workspaceDependencies.js', 'scripts/lib/pm2Resolve.js', 'server/lib/pm2Privacy.js', 'server/lib/gitStaleLock.js',
    'server/lib/homePath.js', 'server/lib/aiToolkit/internal/windowsSafeSpawn.js']) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(sourceRoot, path), target);
  }
  // This fixture stops at the native rebuild. Its host setup steps do nothing, so no downloaded
  // dependencies or platform-specific tooling is required beyond Git + Node.
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '0.0.0' }));
  writeFileSync(join(root, '.gitignore'), 'data/\nnode_modules/\n');
  for (const script of ['setup-browser', 'setup-cert', 'ensure-ffmpeg']) writeFileSync(join(root, `scripts/${script}.js`), '');
  writeFileSync(join(root, 'scripts/trusted-rebuilds.js'), 'process.exit(19);\n');
  for (const dir of ['client', 'server']) {
    mkdirSync(join(root, dir), { recursive: true });
    writeFileSync(join(root, dir, 'package.json'), '{}');
  }
}

export function recordedSteps(result) {
  return result.stdout.split(/\r?\n/).filter(line => line.startsWith('STEP:')).map(line => line.split(':').slice(1, 3).join(':'));
}

export function readUpdateLog(repo) {
  try { return readFileSync(join(repo, 'data', 'update.log'), 'utf8'); }
  catch { return ''; }
}
