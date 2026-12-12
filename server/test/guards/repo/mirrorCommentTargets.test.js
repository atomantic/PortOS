import { describe, expect, it } from 'vitest';
import { guardCorpus } from '../../../../scripts/lib/guardCorpus.js';
import { posix } from 'node:path';

// "mirrors X in <file>" / "<file>#X" comments tell a reader where a copied
// symbol's source of truth lives. Fail when the named file is gone or no
// longer defines the symbol, so a move updates its pointers.
const PATH = '((?:[\\w.-]+/)*[\\w.-]+\\.(?:jsx?|mjs|cjs))';
const IN_RE = new RegExp(`mirror(?:s|ed|ing)?\\s+\`?([A-Za-z_$][\\w$]*)\`?\\s+in\\s+\`?${PATH}`, 'g');
const HASH_RE = new RegExp(`${PATH}#([A-Za-z_$][\\w$]*)`, 'g');
const isTest = (f) => /(^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[jt]sx?$/.test(f);

// A declaration, export specifier or object/class member, not a bare mention.
const definesSymbol = (source, id) => {
  const e = id.replace(/\$/g, '\\$');
  return new RegExp(
    `(?:\\b(?:function\\*?|const|let|var|class)\\s+${e}(?![\\w$]))|(?:export\\s*\\{[^}]*(?<![\\w$])${e}(?![\\w$])[^}]*\\})|(?:^\\s*(?:async\\s+|static\\s+|get\\s+|set\\s+)*${e}\\s*(?:\\(|[:=]))`,
    'm',
  ).test(source);
};

describe('mirror comment targets', () => {
  it('every "mirrors X in <path>" pointer names a tracked file that defines X', async () => {
    const corpus = guardCorpus();
    const files = corpus.tracked([':(glob)**/*.js', ':(glob)**/*.jsx']).filter((f) => !isTest(f));
    const all = new Set(corpus.tracked());
    const pathsByBasename = new Map();
    for (const file of all) {
      const name = posix.basename(file);
      const paths = pathsByBasename.get(name);
      if (paths) paths.push(file);
      else pathsByBasename.set(name, [file]);
    }
    // Repo-relative first, then a unique tracked file whose path ends in the
    // named path. An ambiguous bare name (several local.js) is unverifiable
    // and skipped; URLs and illustrative names (foo.js) name no checked file.
    const unverifiable = (p) => /^[\w-]+\.[a-z]{2,}\//.test(p) || p === 'foo.js' || p.startsWith('lib/slashdo/');
    const resolvePath = (p) => {
      if (unverifiable(p)) return null;
      if (all.has(p)) return [p];
      if (p.startsWith('.')) return null; // relative to the commenting file; not resolved here
      const hits = (pathsByBasename.get(posix.basename(p)) ?? []).filter((f) => f.endsWith(`/${p}`));
      return hits.length > 1 ? null : hits;
    };
    const problems = [];
    for await (const [file, source] of corpus.readSources(files)) {
      // Joining wrapped comments adds whitespace, so the literal pointer
      // markers must already appear somewhere in the source.
      if (!source.includes('mirror') && !source.includes('#')) continue;
      // Comment text only (a `//` tail or a block-comment line), with
      // consecutive comment lines joined so a wrapped pointer still matches.
      const chunks = [];
      let prev = -2;
      source.split('\n').forEach((raw, i) => {
        if (!raw.includes('//') && !raw.includes('/*') && !raw.trimStart().startsWith('*')) return;
        const m = raw.match(/^\s*(?:\/\*+|\*\/?|\/\/+)\s?(.*)$/) || raw.match(/\s\/\/+\s?(.*)$/) || raw.match(/\/\*+\s?(.*?)(?:\*\/)?\s*$/);
        if (!m) return;
        if (prev === i - 1 && chunks.length) chunks[chunks.length - 1].text += ` ${m[1].trim()}`;
        else chunks.push({ line: i + 1, text: m[1].trim() });
        prev = i;
      });
      chunks.forEach(({ line: lineNo, text: line }) => {
        const refs = [];
        if (line.includes('mirror')) {
          for (const m of line.matchAll(IN_RE)) refs.push([m[1], m[2]]);
        }
        if (line.includes('#')) {
          for (const m of line.matchAll(HASH_RE)) refs.push([m[2], m[1]]);
        }
        for (const [id, path] of refs) {
          const targets = resolvePath(path);
          if (targets === null) continue;
          if (!targets.length) problems.push(`${file}:${lineNo} ${path} resolves to no tracked file`);
          else if (!targets.some((t) => definesSymbol(corpus.read(t), id))) {
            problems.push(`${file}:${lineNo} ${path} does not define ${id}`);
          }
        }
      });
    }
    expect(problems).toEqual([]);
  });
});
