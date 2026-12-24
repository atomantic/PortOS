/** Synchronous Git subprocesses scoped to a caller-supplied working directory. */
import { execFileSync, spawnSync } from 'node:child_process';

export function readWorktreeGit(cwd, args, options) {
  return execFileSync('git', args, { ...options, cwd });
}

export function runWorktreeGit(cwd, args, options) {
  return spawnSync('git', args, { ...options, cwd });
}

/**
 * The objects `specs` name (`<commit>:<path>`, or `:<path>` for the index), read in one process: a Map from each
 * spec to its text, or with `check` to its `<sha> <type> <size>` header. Null where Git has no such object.
 */
export function readGitObjects(cwd, specs, { check = false } = {}) {
  const found = new Map(specs.map((spec) => [spec, null]));
  // Git takes one name a line, so a path that holds a line break cannot be asked for.
  const asked = [...found.keys()].filter((spec) => !/[\n\0]/.test(spec));
  if (asked.length === 0) return found;
  const out = readWorktreeGit(cwd, ['cat-file', check ? '--batch-check' : '--batch'], {
    input: `${asked.join('\n')}\n`, maxBuffer: 256 * 1024 * 1024,
  });
  let at = 0;
  for (const spec of asked) {
    const eol = out.indexOf(10, at);
    const header = out.toString('utf8', at, eol);
    at = eol + 1;
    const size = /^[0-9a-f]+ [a-z]+ (\d+)$/.exec(header)?.[1];
    if (size === undefined) continue;
    if (check) { found.set(spec, header); continue; }
    found.set(spec, out.toString('utf8', at, at + Number(size)));
    at += Number(size) + 1;
  }
  return found;
}
