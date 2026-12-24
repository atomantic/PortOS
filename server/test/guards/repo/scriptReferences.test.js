/**
 * Tree-wide guard: every top-level, ML, operator, fixture, experiment, library, performance and server script
 * (`server/scripts/`, except `db-migrations/`, which the runner loads by directory) must be
 * referenced by something live in the repo (code, a workflow, package.json or a doc),
 * so a script no one can find or run is either documented in docs/SCRIPTS.md or
 * deleted (#16089, #16909).
 *
 * A file is referenced when another tracked file contains its name as a whole
 * token, or, for a Python module, its stem (`import ltx25_reference`), or, for a platform lock, the
 * stem its installer adds the platform to (`sync_cuda_lock_venv` in scripts/setup-image-video.sh). Exempt:
 * `*.test.js`, which the server Vitest run collects through `../scripts/**` globs.
 * Sibling tests (`<stem>.test.js`, `<stem>_test.py`), migrations (`scripts/migrations/*`),
 * changelogs and decision records (ADRs) do not count:
 * a historical mention or self-test is not a pointer for the next reader.
 * No allowlist: document the script or delete it.
 */
import { basename, dirname } from 'node:path';
import { describe, expect, it } from 'vitest';
import { guardCorpus, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';

export const CANDIDATE_SCRIPT = /^(?:scripts\/(?:[^/]+|(?:ml|ops|fixtures|experiments|lib|perf)\/.+)|server\/scripts\/(?!db-migrations\/).+)$/;
export const VITEST_COLLECTED = /\.test\.js$/;
export const HISTORICAL = /^(?:\.changelog|docs\/decisions|scripts\/migrations)\//;
const PLATFORM_LOCK = /^(requirements-.+)-(?:linux|windows)\.lock\.txt$/;
const LIKELY_POINTER = /^(?:\.github\/|docs\/|scripts\/|server\/(?:AGENTS\.md$|lib\/|routes\/|services\/)|package\.json$)/;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function isSiblingTest(candidate, file) {
  if (dirname(candidate) !== dirname(file)) return false;
  const fileBase = basename(file);
  const candBase = basename(candidate);
  const candStem = candBase.replace(/\.[^.]+$/, '');
  return (
    fileBase === `${candStem}.test.js` ||
    fileBase === `${candStem}.db.test.js` ||
    fileBase === `${candBase}.test.js` ||
    fileBase === `${candStem}_test.py` ||
    fileBase === `${candBase}_test.py`
  );
}

// A whole `[\w.-]+` token equal to a key once its trailing dots are dropped.
// One scan for the known keys instead of tokenizing the corpus into per-file sets
// keeps this always-run check cheap (it also beat a linear tokenizer, #16996).
const keyPattern = (keys) => {
  const byLength = [...keys].sort((a, b) => b.length - a.length);
  // A token ending in a word character, dot or hyphen cannot double as the next token's delimiter.
  // Consuming that delimiter is cheaper than checking a lookbehind throughout the corpus.
  const boundary = byLength.every((key) => /[\w.-]/.test(key.slice(-1))) ? '(?:^|[^\\w.-])' : '(?<![\\w.-])';
  return new RegExp(`${boundary}(${byLength.map(escapeRegExp).join('|')})(?=\\.*(?:[^\\w.-]|$))`, 'g');
};

/** Map each referencing key (a file name, or the stem of a Python module or platform lock) to its owner paths. */
export function referenceKeys(candidates) {
  const keys = new Map();
  const add = (key, path) => keys.set(key, [...(keys.get(key) ?? []), path]);
  for (const path of candidates) {
    const name = basename(path);
    add(name, path);
    if (name.endsWith('.py')) add(name.slice(0, -3), path);
    const lockStem = name.match(PLATFORM_LOCK)?.[1];
    if (lockStem) add(lockStem, path);
  }
  return keys;
}

/** Candidate scripts that no other live tracked file references. */
export async function unreferencedScripts(candidates, corpus) {
  const pending = new Set(candidates);
  if (pending.size === 0) return [];
  const keys = referenceKeys(candidates);
  let pattern = keyPattern(keys.keys());
  // Only ordinary filename tokens are unambiguous. Punctuation or a trailing
  // dot can make one key's match shadow another, so keep those patterns intact.
  const canShrink = keys.keys().every((key) => /^[\w-]+(?:\.[\w-]+)*$/.test(key));
  let patternSize = pending.size;
  const repo = guardCorpus();
  // Most references come from workflows, docs, scripts and application code.
  // Search those first and retain the full fallback for any outstanding script.
  const likely = [];
  const rest = [];
  for (const path of corpus) {
    // Tracked symlinks (.claude/commands/do/*) point into lib/slashdo and hold no text of their own.
    if (!repo.lstat(path)?.isFile()) continue;
    (LIKELY_POINTER.test(path) ? likely : rest).push(path);
  }
  for await (const [path, source] of repo.readSources([...likely, ...rest], { textOnly: true })) {
    // Stop testing the common names once enough owners have a live reference.
    // Rebuild between files and at most logarithmically across the corpus.
    if (canShrink && pending.size <= patternSize / 2) {
      pattern = keyPattern(keys.keys().filter((token) => keys.get(token).some((owner) => pending.has(owner))));
      patternSize = pending.size;
    }
    for (const [, token] of source.matchAll(pattern)) {
      for (const owner of keys.get(token)) {
        if (owner !== path && !isSiblingTest(owner, path)) pending.delete(owner);
      }
      if (pending.size === 0) return [];
    }
  }
  return candidates.filter((path) => pending.has(path));
}

describe('scripts/ reference guard (#16089, #16909)', () => {
  it('finds adjacent references while excluding longer tokens and preserving punctuation in a filename', () => {
    const matches = (text, keys) => [...text.matchAll(keyPattern(keys))].map(([, token]) => token);
    expect(matches('foo.js,bar.py... not-foo.js foo.js.bak', ['foo.js', 'bar.py'])).toEqual(['foo.js', 'bar.py']);
    expect(matches('foo!?bar.py', ['foo!', '?bar.py'])).toEqual(['foo!', '?bar.py']);
  });

  it('identifies sibling tests accurately', () => {
    expect(isSiblingTest('scripts/foo.js', 'scripts/foo.test.js')).toBe(true);
    expect(isSiblingTest('scripts/foo.py', 'scripts/foo_test.py')).toBe(true);
    expect(isSiblingTest('scripts/foo.py', 'scripts/foo.test.js')).toBe(true);
    expect(isSiblingTest('scripts/setup-voice.ps1', 'scripts/setup-voice.ps1.test.js')).toBe(true);
    expect(isSiblingTest('scripts/setup-voice.ps1', 'scripts/setup-voice.test.js')).toBe(true);
    expect(isSiblingTest('scripts/fixtures/minimax_h3_history.py', 'scripts/ml/_minimax_h3_mlx_history.test.js')).toBe(false);
    expect(isSiblingTest('scripts/foo.js', 'server/foo.test.js')).toBe(false);
  });

  it('filters historical documents and migrations out of the live reference corpus', () => {
    expect(HISTORICAL.test('docs/decisions/2026-09-19-federation.md')).toBe(true);
    expect(HISTORICAL.test('scripts/migrations/444-minimax-h3-cuda-lightx2v.js')).toBe(true);
    expect(HISTORICAL.test('.changelog/RELEASE.md')).toBe(true);
    expect(HISTORICAL.test('.changelog/README.md')).toBe(true);
    expect(HISTORICAL.test('docs/SCRIPTS.md')).toBe(false);
    expect(HISTORICAL.test('server/index.js')).toBe(false);
  });

  it('catches scripts only referenced by their own sibling test or decision records, and covers the selected script trees', () => {
    // Sibling test reference is ignored by isSiblingTest
    expect(isSiblingTest('scripts/orphan.js', 'scripts/orphan.test.js')).toBe(true);
    expect(isSiblingTest('scripts/orphan.py', 'scripts/orphan_test.py')).toBe(true);
    // Historical paths and migrations are rejected by the corpus filter
    expect(HISTORICAL.test('docs/decisions/design.md')).toBe(true);
    expect(HISTORICAL.test('scripts/migrations/001-init.js')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/fixtures/minimax_h3_history.py')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/experiments/synthid_jamming_eval.py')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/ml/generate_ltx2.py')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/ml/requirements/requirements-lyric-align.lock.txt')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/ops/backfill-codex-image-usage.js')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/lib/directInvocation.js')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('scripts/perf/audit.js')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('server/scripts/orphan.js')).toBe(true);
    expect(CANDIDATE_SCRIPT.test('server/scripts/db-migrations/001-schema.sql')).toBe(false);
    expect(isSiblingTest('server/scripts/orphan.js', 'server/scripts/orphan.db.test.js')).toBe(true);
  });

  it('files Python sidecars and requirements under scripts/ml', () => {
    const rootFiles = trackedFiles(REPO_ROOT).filter((path) => /^scripts\/[^/]+$/.test(path));
    expect(rootFiles.filter((path) => path.endsWith('.py') || /^scripts\/requirements-.*\.txt$/.test(path))).toEqual([]);
  });

  it('searches fallback files for unresolved scripts and reports orphans', async () => {
    const documented = 'scripts/lib-catalog.js'; // Referenced from root AGENTS.md.
    const orphan = 'scripts/fixtures/unreferenced-example.py';
    await expect(unreferencedScripts([documented, orphan], ['docs/SCRIPTS.md', 'AGENTS.md'])).resolves.toEqual([orphan]);
  });

  it('every script is referenced by code, a workflow, package.json or a live doc', async () => {
    const files = trackedFiles(REPO_ROOT);
    expect(files.length).toBeGreaterThan(100);
    const candidates = files.filter((path) => CANDIDATE_SCRIPT.test(path) && !VITEST_COLLECTED.test(path));
    expect(candidates.length).toBeGreaterThan(100);
    // scripts/fixtures/** and scripts/experiments/** are covered
    expect(candidates.some((path) => path.startsWith('scripts/fixtures/'))).toBe(true);
    const corpus = files.filter((path) => !HISTORICAL.test(path));
    expect(await unreferencedScripts(candidates, corpus), 'document in docs/SCRIPTS.md or delete').toEqual([]);
  }, 60_000); // An orphan requires searching the whole live corpus.
});
