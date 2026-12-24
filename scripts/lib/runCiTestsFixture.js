/** Isolated Git sandbox and worker read-report fixtures for CI launcher contracts. */

import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { staticImportClosure } from '../../server/lib/staticImportGraph.js';
import { destroyGitSandbox, makeGitSandbox } from '../../server/lib/gitTestRepo.js';

// The fake npm process stands in for the Vitest worker and reports its empty
// repository read set when dependency recording is active.
export const FAKE_WORKER_READS = `
  if (process.argv.includes('--experimental.recordDependencies')) selection.include.forEach((file, index) => {
    const path = require('node:path');
    const test = path.posix.join('server', file);
    fs.writeFileSync(path.join(process.env.PORTOS_TEST_MEMO_SERVED_DIR, index + '.reads'), JSON.stringify({ test, files: [], directories: [] }));
  });
`;

// Guard admission hashes tree/index/status/refs. Keep synthetic proofs off
// the shared checkout, where other real suites may create source fixtures.
export async function createRunnerSandbox(files) {
  const sandbox = await makeGitSandbox({ prefix: 'portos-runner-proof-' });
  const { scratch, repo } = sandbox;
  try {
    const sourceRoot = join(import.meta.dirname, '../..');
    for (const source of staticImportClosure(join(sourceRoot, 'scripts/run-ci-tests.js')).files) {
      const destination = join(repo, relative(sourceRoot, source));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
    writeFileSync(join(repo, 'package.json'), '{"type":"module"}');
    for (const path of files) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), '// synthetic runner selection fixture\n');
    }
    const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    git('config', 'core.hooksPath', join(scratch, 'empty-hooks'));
    git('add', '--all');
    git('commit', '-qm', 'runner selection fixture');
    // The nested CLI calls block this worker's event loop. Observe the idle
    // broker's exit first so a delayed IPC event cannot exceed its close budget.
    await globalThis.__portosGitSupervisorCleanup?.();
    return sandbox;
  } catch (error) {
    await destroyGitSandbox(scratch);
    throw error;
  }
}
