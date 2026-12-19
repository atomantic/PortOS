/**
 * Specifier discovery must find every site kind by parsing (never by text), report literal offsets so a splice leaves the rest of the file untouched,
 * and re-emit a moved specifier in the form the author wrote.
 */
import { describe, expect, it } from 'vitest';
import { applyEdits, collectSpecifierSites, emitRawSpecifier, rawTargetOf, reemitSpecifier, resolveSpecifier } from './moduleMoveSpecifiers.js';

const SOURCE = [
  "import a from './a.js';",
  'import { b } from "./b";',
  "export * from './c.js';",
  "export { d } from './d.js';",
  "const e = await import('./e.js').then((m) => m.default);",
  'const f = require("./f.cjs");',
  "vi.mock('./g.js', () => ({}));",
  "vi.doMock('./h.js');",
  "vi.unmock('./i.js');",
  "await vi.importActual('./j.js');",
  "await vi.importMock('./k.js');",
  "const l = new URL('./l.json', import.meta.url);",
  'const m = import(`./m.js`);',
  "import n from './n.json' with { type: 'json' };",
  'const view = <p>{import("./o.js")}</p>;',
].join('\n');

describe('collectSpecifierSites', () => {
  it('finds every specifier kind with offsets that bound exactly the specifier text', () => {
    const sites = collectSpecifierSites(SOURCE);
    expect(sites.map(({ kind, spec }) => [kind, spec])).toEqual([
      ['import', './a.js'], ['import', './b'], ['export-from', './c.js'], ['export-from', './d.js'], ['dynamic-import', './e.js'],
      ['require', './f.cjs'], ['vi.mock', './g.js'], ['vi.doMock', './h.js'], ['vi.unmock', './i.js'], ['vi.importActual', './j.js'],
      ['vi.importMock', './k.js'], ['new-url', './l.json'], ['dynamic-import', './m.js'], ['import', './n.json'], ['dynamic-import', './o.js'],
    ]);
    for (const site of sites) expect(SOURCE.slice(site.start, site.end)).toBe(site.spec);
  });

  it('ignores specifier-shaped text in comments, strings, regexes and computed or escaped literals', () => {
    const source = [
      "// import x from './comment.js'",
      "const a = \"import('./string.js')\";",
      "const b = /import\\('.\\/regex.js'\\)/;",
      'const c = import(`./${name}.js`);',
      "const d = import('./esc\\u0061ped.js');",
      "const e = new URL('./no-meta.json', base);",
      "other.mock('./not-vitest.js');",
    ].join('\n');
    expect(collectSpecifierSites(source)).toEqual([]);
  });

  it('keeps the rest of the file byte-identical when edits are spliced by offset', () => {
    const source = "import a from './a.js';\r\nconst x = '  ./a.js  ';\r\nimport(\"./a.js\");\n";
    const edits = collectSpecifierSites(source).map(({ start, end }) => ({ start, end, text: '../moved/a.js' }));
    expect(applyEdits(source, edits)).toBe("import a from '../moved/a.js';\r\nconst x = '  ./a.js  ';\r\nimport(\"../moved/a.js\");\n");
  });
});

describe('resolveSpecifier', () => {
  const known = new Set(['src/a.js', 'src/dir/index.js', 'src/b.json', 'top.js']);
  it('resolves exact, extensionless, directory and parent specifiers, and nothing for packages or misses', () => {
    expect(resolveSpecifier('src/x.js', './a.js', known)).toBe('src/a.js');
    expect(resolveSpecifier('src/x.js', './a', known)).toBe('src/a.js');
    expect(resolveSpecifier('src/x.js', './dir', known)).toBe('src/dir/index.js');
    expect(resolveSpecifier('src/x.js', '.', known)).toBeNull();
    expect(resolveSpecifier('src/dir/x.js', '../b.json?raw', known)).toBe('src/b.json');
    expect(resolveSpecifier('src/x.js', '../top', known)).toBe('top.js');
    expect(resolveSpecifier('src/x.js', 'zod', known)).toBeNull();
    expect(resolveSpecifier('src/x.js', './missing.js', known)).toBeNull();
  });
});

describe('reemitSpecifier', () => {
  const emit = (spec, oldFromRel, oldTarget, newFromRel, newTarget) => reemitSpecifier({ spec, oldFromRel, oldTarget, newFromRel, newTarget });

  it('keeps an exact specifier exact and an extensionless one extensionless', () => {
    expect(emit('./a.js', 'src/x.js', 'src/a.js', 'src/x.js', 'src/sub/a.js')).toBe('./sub/a.js');
    expect(emit('./a', 'src/x.js', 'src/a.js', 'src/x.js', 'src/sub/a.js')).toBe('./sub/a');
    expect(emit('../lib/a.js', 'src/app/x.js', 'src/lib/a.js', 'src/app/x.js', 'src/lib/sub/a.js')).toBe('../lib/sub/a.js');
  });

  it('uses ./ for the same directory and ../ for parents, with POSIX separators', () => {
    expect(emit('../lib/a.js', 'src/app/x.js', 'src/lib/a.js', 'src/app/x.js', 'src/app/a.js')).toBe('./a.js');
    expect(emit('./a.js', 'src/x.js', 'src/a.js', 'src/x.js', 'a.js')).toBe('../a.js');
  });

  it('re-points an importer that moved, and one that moved with its target', () => {
    expect(emit('./helper.js', 'src/a.js', 'src/helper.js', 'src/sub/a.js', 'src/helper.js')).toBe('../helper.js');
    expect(emit('./helper.js', 'src/a.js', 'src/helper.js', 'src/sub/a.js', 'src/sub/helper.js')).toBe('./helper.js');
  });

  it('keeps a directory-index specifier a directory while the target stays an index, and a query suffix', () => {
    expect(emit('./pack', 'src/x.js', 'src/pack/index.js', 'src/x.js', 'src/pack2/index.js')).toBe('./pack2');
    expect(emit('./pack/', 'src/x.js', 'src/pack/index.js', 'src/x.js', 'src/pack2/index.js')).toBe('./pack2/');
    expect(emit('./pack', 'src/x.js', 'src/pack/index.js', 'src/x.js', 'src/pack/main.js')).toBe('./pack/main.js');
    expect(emit('./data.json?raw', 'src/x.js', 'src/data.json', 'src/x.js', 'src/d/data.json')).toBe('./d/data.json?raw');
    expect(emit('.', 'src/pack/x.js', 'src/pack/index.js', 'src/pack/x.js', 'src/pack/index.js')).toBe('.');
  });

  it('re-points a specifier that resolved to nothing at the same raw path', () => {
    expect(rawTargetOf('src/a.js', './generated.js?x')).toBe('src/generated.js');
    expect(emitRawSpecifier('./generated.js?x', 'src/generated.js', 'src/sub/a.js')).toBe('../generated.js?x');
  });
});
