import { describe, expect, it } from 'vitest';
import { readText, REPO_ROOT, trackedFiles } from '../../../../scripts/lib/guardCorpus.js';
import { join } from 'node:path';

// "mirrors X in <file>" / "<file>#X" comments tell a reader where a copied
// symbol's source of truth lives. Fail when the named file is gone or no
// longer defines the symbol, so a move updates its pointers.
const PATH = '((?:[\\w.-]+/)*[\\w.-]+\\.(?:jsx?|mjs|cjs))';
const IN_RE = new RegExp(`mirror(?:s|ed|ing)?\\s+\`?([A-Za-z_$][\\w$]*)\`?\\s+in\\s+\`?${PATH}`, 'g');
const HASH_RE = new RegExp(`${PATH}#([A-Za-z_$][\\w$]*)`, 'g');
const isTest = (f) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[jt]sx?$/.test(f);

describe('mirror comment targets', () => {
  it('every "mirrors X in <path>" pointer names a tracked file that defines X', () => {
    const files = trackedFiles(REPO_ROOT, [':(glob)**/*.js', ':(glob)**/*.jsx']).filter((f) => !isTest(f));
    const all = new Set(trackedFiles(REPO_ROOT));
    // Repo-relative first, then a unique tracked file whose path ends in the
    // named path. An ambiguous bare name (several local.js) is unverifiable
    // and skipped; URLs and illustrative names (foo.js) name no checked file.
    const unverifiable = (p) => /^[\w-]+\.[a-z]{2,}\//.test(p) || p === 'foo.js' || p.startsWith('lib/slashdo/');
    const resolvePath = (p) => {
      if (unverifiable(p)) return null;
      if (all.has(p)) return [p];
      const hits = [...all].filter((f) => f.endsWith(`/${p}`));
      return hits.length > 1 ? null : hits;
    };
    const problems = [];
    for (const file of files) {
      const lines = readText(join(REPO_ROOT, file)).split('\n');
      lines.forEach((line, i) => {
        if (!/^\s*(\/\/|\/?\*)/.test(line) && !/\/\/|\/\*/.test(line)) return;
        const refs = [];
        for (const m of line.matchAll(IN_RE)) refs.push([m[1], m[2]]);
        for (const m of line.matchAll(HASH_RE)) refs.push([m[2], m[1]]);
        for (const [id, path] of refs) {
          const targets = resolvePath(path);
          if (targets === null) continue;
          if (!targets.length) problems.push(`${file}:${i + 1} ${path} resolves to no tracked file`);
          else if (!targets.some((t) => new RegExp(`(?<![\\w$])${id.replace(/\$/g, '\\$')}(?![\\w$])`).test(readText(join(REPO_ROOT, t))))) {
            problems.push(`${file}:${i + 1} ${path} does not define ${id}`);
          }
        }
      });
    }
    expect(problems).toEqual([]);
  });
});
