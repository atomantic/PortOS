/** Run a disposable DAW, Film, Production or Music Video crash probe against portos_test only. */
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.env.PGTESTDATABASE && process.env.PGTESTDATABASE !== 'portos_test') throw new Error('Crash probe requires portos_test');
const mode = process.argv[2] || 'daw';
if (!['daw', 'film', 'production', 'music-video'].includes(mode)) throw new Error('Choose daw, film, production or music-video');
const boundary = process.argv[3] || 'before-commit';
if (!['before-commit', 'after-commit'].includes(boundary)) throw new Error('Choose before-commit or after-commit');
const variant = process.argv[4] || 'code';
if (mode !== 'music-video' && process.argv[4]) throw new Error('A variant applies only to music-video');
if (!['code', 'document'].includes(variant)) throw new Error('Choose code or document');
const repo = join(dirname(fileURLToPath(import.meta.url)), '..');
const root = await mkdtemp(join(tmpdir(), `portos-${mode}-crash-`));
const title = mode === 'daw' ? `Fictional crash bundle ${randomUUID()}` : mode === 'film' ? `Fictional film crash ${randomUUID()}` : mode === 'music-video' ? `Fictional music video crash ${randomUUID()}` : `Fictional production crash ${randomUUID()}`;
const testFile = mode === 'production' ? 'productionFilm' : mode === 'music-video' ? 'musicVideo' : mode;
await writeFile(join(root, '.portos-bundle-crash-fixture'), 'disposable');
const run = phase => new Promise((resolve, reject) => {
  console.log(`Running disposable ${mode} crash fixture: ${phase}`);
  const child = spawn('npm', ['run', 'test:db', '--prefix', 'server', '--', `routes/${testFile}BundleCrash.db.test.js`], {
    cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PGTESTDATABASE: 'portos_test', PORTOS_REQUIRE_DB: '1',
      PORTOS_BUNDLE_CRASH_ROOT: root, PORTOS_BUNDLE_CRASH_TITLE: title, PORTOS_BUNDLE_CRASH_PHASE: phase,
      PORTOS_BUNDLE_CRASH_BOUNDARY: boundary, PORTOS_BUNDLE_CRASH_VARIANT: variant },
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
  console.log(`Disposable ${mode}${mode === 'music-video' ? ` ${variant}` : ''} ${boundary} process-kill recovery passed`);
} catch (error) {
  failure = error;
} finally {
  // A worker may have died before its test cleanup. Only the synthetic title in
  // the explicitly selected test database is touched here.
  process.env.NODE_ENV = 'test';
  process.env.PGDATABASE = 'portos_test';
  const { query, close } = await import('../server/lib/db.js');
  try {
    if (mode === 'daw') {
      const records = await query('SELECT id FROM daw_sessions WHERE title = $1 UNION ALL SELECT id FROM tracks WHERE title = $1', [title]);
      await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [records.rows.map(row => row.id)]);
      await query('DELETE FROM daw_sessions WHERE title = $1', [title]);
      await query('DELETE FROM tracks WHERE title = $1', [title]);
    } else if (mode === 'music-video') {
      const projects = (await query("SELECT id FROM music_video_projects WHERE data->>'name' = $1", [title])).rows.map(row => row.id);
      await query('DELETE FROM record_audit WHERE record_id = ANY($1)', [projects]);
      await query("DELETE FROM media_assets WHERE data->>'musicVideoImportProjectId' = ANY($1)", [projects]);
      await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'music-video' AND ref_id = ANY($1)", [projects]);
      await query('DELETE FROM music_video_projects WHERE id = ANY($1)', [projects]);
    } else if (mode === 'production') {
      const projects = (await query('SELECT id FROM code_animation_projects WHERE title = $1', [title])).rows.map(row => row.id);
      await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'production-film' AND ref_id = ANY($1)", [projects]);
      await query('DELETE FROM code_animation_projects WHERE title = $1', [title]);
    } else {
      const works = (await query('SELECT id FROM writers_room_works WHERE title = $1', [title])).rows.map(row => row.id);
      await query('DELETE FROM writers_room_draft_versions WHERE work_id = ANY($1)', [works]);
      await query('DELETE FROM writers_room_works WHERE id = ANY($1)', [works]);
      await query("DELETE FROM catalog_ingredient_refs WHERE ref_kind = 'work' AND ref_id = ANY($1)", [works]);
    }
  } finally { await close(); await rm(root, { recursive: true, force: true }); }
}
if (failure) throw failure;
