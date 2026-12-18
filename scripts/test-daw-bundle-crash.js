/** Run the destructive-to-fixture crash probe against portos_test only. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.PGTESTDATABASE && process.env.PGTESTDATABASE !== 'portos_test') throw new Error('Crash probe requires portos_test');
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = await mkdtemp(join(tmpdir(), 'portos-daw-crash-'));
const title = `Fictional crash bundle ${randomUUID()}`;
await writeFile(join(root, '.portos-bundle-crash-fixture'), 'disposable');
const run = phase => new Promise((resolve, reject) => {
  console.log(`Running disposable DAW crash fixture: ${phase}`);
  const child = spawn('npm', ['run', 'test:db', '--prefix', 'server', '--', 'routes/dawBundleCrash.db.test.js'], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PGTESTDATABASE: 'portos_test', PORTOS_REQUIRE_DB: '1',
      PORTOS_BUNDLE_CRASH_ROOT: root, PORTOS_BUNDLE_CRASH_TITLE: title, PORTOS_BUNDLE_CRASH_PHASE: phase },
  });
  let output = '';
  for (const [stream, target] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) stream.on('data', chunk => {
    target.write(chunk);
    output = (output + chunk.toString()).slice(-128 * 1024);
  });
  child.once('error', reject);
  child.once('close', (code, signal) => resolve({ code, signal, output }));
});

let failure;
try {
  const killed = await run('kill');
  if (killed.code === 0 || !killed.output.includes('signal SIGKILL') || !existsSync(join(root, 'reached-publication'))) {
    throw new Error('The worker did not die at the publication boundary');
  }
  const retried = await run('retry');
  if (retried.code !== 0) throw new Error('The restarted import failed its recovery assertions');
  console.log('Disposable DAW process-kill recovery passed');
} catch (error) {
  failure = error;
} finally {
  // A worker may have died before its test cleanup. Only the synthetic title in
  // the explicitly selected test database is touched here.
  process.env.NODE_ENV = 'test';
  process.env.PGDATABASE = 'portos_test';
  const { query, close } = await import('../server/lib/db.js');
  try {
    const records = await query('SELECT id FROM daw_sessions WHERE title = $1 UNION ALL SELECT id FROM tracks WHERE title = $1', [title]);
    await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [records.rows.map(row => row.id)]);
    await query('DELETE FROM daw_sessions WHERE title = $1', [title]);
    await query('DELETE FROM tracks WHERE title = $1', [title]);
  } finally { await close(); await rm(root, { recursive: true, force: true }); }
}
if (failure) throw failure;
