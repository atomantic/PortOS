// Check a server verdict against the tracked files and directories its Vitest worker read.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { SKIP_TREE_DIRS } from './constants.js';
import { isPunct, isWord, matchBrackets, tokenizeModule } from './tokens.js';

export function readMemoReads(dir) {
  const reads = new Map();
  let names;
  try { names = readdirSync(dir); } catch { return reads; }
  for (const name of names) {
    if (!name.endsWith('.reads')) continue;
    try {
      const { test, files, directories } = JSON.parse(readFileSync(join(dir, name), 'utf8'));
      if (typeof test === 'string' && [files, directories].every(list => Array.isArray(list) && list.every(path => typeof path === 'string'))) {
        reads.set(test, { files, directories });
      }
    } catch { /* Missing evidence refuses the verdict. */ }
  }
  return reads;
}

function trackedPaths(repoRoot) {
  const result = spawnSync('git', ['ls-files', '--cached', '--recurse-submodules', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) return null;
  const files = new Set(result.stdout.split('\0').filter(Boolean));
  const directories = new Set();
  for (const path of files) {
    for (let dir = posix.dirname(path); !directories.has(dir); dir = posix.dirname(dir)) directories.add(dir);
  }
  return { files, directories };
}

// A missing record may be explained by a whole-module mock. Accept a hoisted
// automock or a literal replacement, never a spy, importOriginal or spread.
function hasWholeFsMock(repoRoot, test) {
  try {
    const source = readFileSync(join(repoRoot, test), 'utf8');
    if (!source.includes('mock')) return false;
    const tokens = tokenizeModule(source, test);
    const brackets = matchBrackets(tokens);
    if (tokens.some(token => isWord(token, 'importActual', 'unmock', 'doUnmock', 'require', 'getBuiltinModule'))) return false;
    return tokens.some((token, i) => {
      if (!isWord(token, 'vi') || !isPunct(tokens[i + 1], '.') || !isWord(tokens[i + 2], 'mock') || !isPunct(tokens[i + 3], '(')) return false;
      const spec = tokens[i + 4];
      if (spec?.t !== 's' || !['fs', 'node:fs'].includes(spec.v)) return false;
      const end = brackets[i + 3];
      if (end === i + 5) return true;
      // () => ({ ... }), with no imports, arguments or spreads.
      const factory = tokens.slice(i + 5, end);
      if (factory[1]?.v === 'async') factory.splice(1, 1);
      return factory.slice(0, 6).map(t => t.v).join('') === ',()=>({'
        && factory.at(-2)?.v === '}' && factory.at(-1)?.v === ')'
        && !factory.some((t, n) => isWord(t, 'import', 'arguments') || isPunct(t, '.') && isPunct(factory[n + 1], '.'));
    });
  } catch { return false; }
}

function insideKeyedDirectory(path, roots) {
  for (let dir = path; ; dir = posix.dirname(dir)) {
    if (roots.has(dir)) return true;
    if (dir === '.' || dir === 'data' || SKIP_TREE_DIRS.has(posix.basename(dir))) return false;
  }
}

/** Return the first reason an otherwise writable key misses a worker read. */
export function createReadCoverageCheck(repoRoot, reads) {
  let tracked;
  return (test, verdict) => {
    const record = reads?.get(test);
    if (!record) return hasWholeFsMock(repoRoot, test) ? null : 'missing worker read record';
    if (!record.files.length && !record.directories.length) return null;
    if (tracked === undefined) tracked = trackedPaths(repoRoot);
    if (!tracked) return 'cannot list tracked repository inputs';
    for (const path of record.files) {
      if (tracked.files.has(path) && !verdict.files.has(path)) return `read outside key: ${path}`;
    }
    for (const dir of record.directories) {
      if (tracked.directories.has(dir) && !insideKeyedDirectory(dir, verdict.directories)) return `read outside key: ${dir}`;
    }
    return null;
  };
}
