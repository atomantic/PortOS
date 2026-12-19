#!/usr/bin/env node
/**
 * Move JavaScript modules and rewrite everything that names them.
 *
 *   node scripts/move-module.js <from> <to> [--dry-run]
 *   node scripts/move-module.js --map moves.json [--dry-run]
 *
 * `git mv`s each module with its colocated tests, snapshots and fixtures, rewrites every static import, `export … from`, `import()`, `require()`,
 * `vi.mock`/`doMock`/`unmock`/`importActual`/`importMock` and `new URL('…', import.meta.url)` specifier that resolves to a moved file (located by
 * parsing, spliced by offset), then rewrites the repo-relative path in rule tables, docs, skills and comments, and a quoted string equal to the
 * path relative to its workspace (`'lib/a.test.js'` for `server/lib/a.test.js`) in JS and JSON files unless another workspace has that file too.
 * Afterwards it resolves every relative specifier in every touched file and exits non-zero when one dangles; surviving textual mentions of
 * the old path, ambiguous workspace-relative strings included, are listed for review.
 *
 * `--map` takes a JSON object `{ "from": "to" }` or an array of `{ "from", "to" }`. A `to` ending in `/` keeps the file name.
 * It refuses when a destination exists or a file it would rewrite has unstaged changes. `--dry-run` prints the same summary and a diff stat
 * and writes nothing.
 */

import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { applyModuleMoves, planModuleMoves, summarizePlan } from './lib/moduleMove.js';

const USAGE = 'usage: node scripts/move-module.js <from> <to> [--dry-run] | --map <moves.json> [--dry-run]';

/** `{ dryRun, requested: [[from, to], ...] }` from argv, reading a `--map` file with `readMap`. */
export function parseArgs(argv, readMap = (file) => JSON.parse(readFileSync(file, 'utf8'))) {
  const positional = [];
  let dryRun = false;
  let mapFile = null;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--map') mapFile = argv[++index];
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}. ${USAGE}`);
    else positional.push(arg);
  }
  const requested = [];
  if (mapFile) {
    const map = readMap(mapFile);
    const entries = Array.isArray(map) ? map.map((entry) => [entry?.from, entry?.to]) : Object.entries(map ?? {});
    if (entries.length === 0 || entries.some(([from, to]) => typeof from !== 'string' || typeof to !== 'string')) throw new Error(`${mapFile} must map source paths to destination paths`);
    requested.push(...entries);
  }
  if (positional.length > 0) {
    if (positional.length !== 2) throw new Error(USAGE);
    requested.push(positional);
  }
  if (requested.length === 0) throw new Error(USAGE);
  return { dryRun, requested };
}

/** The report lines for a plan, one emoji-prefixed line per fact. */
export function formatReport(plan, { dryRun, verification = plan.verification }) {
  const summary = summarizePlan(plan);
  const lines = [`${dryRun ? '🔎' : '📦'} ${dryRun ? 'Dry run: would move' : 'Moved'} ${summary.moved.length} file(s)`];
  for (const [from, to] of summary.moved) lines.push(`   ${from} -> ${to}`);
  const kinds = summary.specifiersByKind.map(([kind, count]) => `${kind} ${count}`).join(', ');
  lines.push(`🧭 Specifiers rewritten: ${summary.specifierCount}${kinds ? ` (${kinds})` : ''}`);
  lines.push(`📝 Path strings rewritten: ${summary.pathCount} in ${summary.pathFiles} file(s)`);
  if (dryRun) {
    lines.push('📊 Diff stat');
    for (const { file, lines: changed } of summary.diffStat) lines.push(`   ${file} | ${changed} line(s)`);
  }
  if (verification.dangling.length === 0) {
    lines.push(`✅ Verification passed: ${verification.checked} relative specifier(s) resolve`);
  } else {
    for (const site of verification.dangling) {
      lines.push(`❌ Dangling ${site.kind} specifier '${site.specifier}' in ${site.file} resolves to ${site.resolved ?? 'nothing'}${site.expected ? `, expected ${site.expected}` : ''}`);
    }
  }
  const { leftovers, outgrownGlobs, locationRelative } = plan.review;
  for (const { file, lines: where } of leftovers) lines.push(`🔍 Review: old path still mentioned in ${file}:${where.join(',')}`);
  for (const { file, glob, path } of outgrownGlobs) lines.push(`🔍 Review: glob '${glob}' in ${file} matched ${path} but not its new location`);
  for (const file of locationRelative) lines.push(`🔍 Review: ${file} builds paths from its own location (__dirname or import.meta); check them by hand`);
  return lines;
}

export function main(argv, root) {
  const { dryRun, requested } = parseArgs(argv);
  const plan = planModuleMoves({ root, requested });
  const verification = dryRun ? plan.verification : applyModuleMoves(plan);
  for (const line of formatReport(plan, { dryRun, verification })) console.log(line);
  return verification.dangling.length === 0 ? 0 : 1;
}

if (isDirectlyInvoked(import.meta.url)) {
  try {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
    process.exitCode = main(process.argv.slice(2), root);
  } catch (error) {
    console.log(`🚫 ${error.message}`);
    process.exitCode = 1;
  }
}
