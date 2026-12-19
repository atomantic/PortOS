/**
 * Companion discovery and repo-path text rewriting decide what travels with a module and which strings follow it; a wrong boundary either leaves
 * a stale path in a rule table or corrupts a longer path that merely shares a prefix.
 */
import { describe, expect, it } from 'vitest';
import { applyEdits } from './moduleMoveSpecifiers.js';
import { companionMoves, leftoverLines, outgrownGlobs, pathTextEdits, workspaceRelativeMoves, workspaceStringEdits } from './moduleMovePaths.js';

describe('companionMoves', () => {
  const tracked = [
    'lib/film.js', 'lib/film.test.js', 'lib/film.scene.test.js', 'lib/film.browser.test.jsx', 'lib/film.snap', 'lib/film.fixture.json',
    'lib/filmLook.js', 'lib/filmLook.test.js', 'lib/film.json', 'lib/film.md',
    'lib/__snapshots__/film.test.js.snap', 'lib/__snapshots__/filmLook.test.js.snap', 'lib/__fixtures__/film/input.json', 'lib/fixtures/film.sample.json',
    'other/film.test.js',
  ];

  it('collects sibling tests, snapshots and fixtures for the stem and leaves look-alike modules and plain data alone', () => {
    expect([...companionMoves('lib/film.js', 'lib/video/film.js', tracked)]).toEqual([
      ['lib/film.test.js', 'lib/video/film.test.js'],
      ['lib/film.scene.test.js', 'lib/video/film.scene.test.js'],
      ['lib/film.browser.test.jsx', 'lib/video/film.browser.test.jsx'],
      ['lib/film.snap', 'lib/video/film.snap'],
      ['lib/film.fixture.json', 'lib/video/film.fixture.json'],
      ['lib/__snapshots__/film.test.js.snap', 'lib/video/__snapshots__/film.test.js.snap'],
      ['lib/__fixtures__/film/input.json', 'lib/video/__fixtures__/film/input.json'],
      ['lib/fixtures/film.sample.json', 'lib/video/fixtures/film.sample.json'],
    ]);
  });

  it('renames the stem of a companion when the module is renamed', () => {
    expect([...companionMoves('lib/film.js', 'lib/movie.js', tracked)].slice(0, 2)).toEqual([
      ['lib/film.test.js', 'lib/movie.test.js'], ['lib/film.scene.test.js', 'lib/movie.scene.test.js'],
    ]);
  });
});

describe('pathTextEdits', () => {
  const moves = new Map([['server/lib/film.js', 'server/lib/film/film.js'], ['server/lib/film.test.js', 'server/lib/film/film.test.js']]);
  const rewrite = (source, file = 'docs/x.md') => applyEdits(source, pathTextEdits(source, file, moves));

  it('rewrites whole-token paths in prose, quotes and comments but not longer paths or other files sharing the prefix', () => {
    const source = "see `server/lib/film.js`, 'server/lib/film.test.js'. // server/lib/film.js\nserver/lib/film.json server/lib/film.jsx a/server/lib/film.js server/lib/film.js-old";
    expect(rewrite(source)).toBe("see `server/lib/film/film.js`, 'server/lib/film/film.test.js'. // server/lib/film/film.js\nserver/lib/film.json server/lib/film.jsx a/server/lib/film.js server/lib/film.js-old");
  });

  it('re-points relative Markdown links from the document location', () => {
    expect(rewrite('[film](../server/lib/film.js) and [t](../server/lib/film.test.js#L3)', 'docs/guide.md'))
      .toBe('[film](../server/lib/film/film.js) and [t](../server/lib/film/film.test.js#L3)');
    expect(rewrite('[film](./film.js)', 'server/lib/README.md')).toBe('[film](./film/film.js)');
    expect(rewrite('[film](../server/lib/film.js)', 'notes.txt')).toBe('[film](../server/lib/film.js)');
  });
});

describe('leftoverLines and outgrownGlobs', () => {
  const moves = new Map([['server/lib/film.js', 'server/lib/film/film.js']]);

  it('reports every surviving spelling of an old path, with or without its extension, by line', () => {
    expect(leftoverLines('ok\nsee ../server/lib/film.js\n${ROOT}/server/lib/film\nserver/lib/film/film.js\nserver/lib/filmLook.js', ['server/lib/film.js'])).toEqual([2, 3]);
  });

  it('reports a glob that matched the old path but not the new one, and keeps a glob that still matches', () => {
    const source = "globs: ['server/lib/film*', 'server/lib/**', 'server/lib/{film,video}*.js', 'client/film*']";
    expect(outgrownGlobs(source, moves).map(({ glob }) => glob)).toEqual(['server/lib/film*', 'server/lib/{film,video}*.js']);
  });
});

describe('workspace-relative path strings', () => {
  const tracked = ['server/lib/a.test.js', 'server/lib/shared.js', 'client/lib/shared.js', 'server/lib/b.js', 'client/lib/x/b.js', 'server/lib/c.js', 'scripts/c.js'];
  const moves = new Map([
    ['server/lib/a.test.js', 'server/lib/x/a.test.js'], ['server/lib/shared.js', 'server/lib/x/shared.js'],
    ['server/lib/b.js', 'server/lib/x/b.js'], ['server/lib/c.js', 'client/lib/c.js'], ['scripts/c.js', 'scripts/x/c.js'],
  ]);
  const { rewrite, mentions } = workspaceRelativeMoves(moves, tracked);

  it('rewrites only a module that stays in its workspace and whose old and new spellings name no file of another workspace', () => {
    expect([...rewrite]).toEqual([['lib/a.test.js', 'lib/x/a.test.js']]);
    expect(mentions).toEqual(['lib/a.test.js', 'lib/shared.js', 'lib/b.js', 'lib/c.js']);
  });

  it('treats one relative path moved out of two workspaces as ambiguous', () => {
    const both = new Map([['server/lib/d.js', 'server/x/d.js'], ['client/lib/d.js', 'client/x/d.js']]);
    expect(workspaceRelativeMoves(both, [...both.keys()]).rewrite.size).toBe(0);
  });

  it('rewrites an exactly quoted string in JS and JSON, never a longer path, an unquoted mention or another file type', () => {
    const source = "const list = ['lib/a.test.js', \"lib/a.test.js\", `lib/a.test.js`, 'server/lib/a.test.js', './lib/a.test.js', 'lib/a.test.jsx'];\n// (lib/a.test.js)";
    expect(applyEdits(source, workspaceStringEdits(source, 'scripts/pool.js', rewrite)))
      .toBe("const list = ['lib/x/a.test.js', \"lib/x/a.test.js\", `lib/x/a.test.js`, 'server/lib/a.test.js', './lib/a.test.js', 'lib/a.test.jsx'];\n// (lib/a.test.js)");
    expect(workspaceStringEdits('{"tests": ["lib/a.test.js"]}', 'scripts/list.json', rewrite)).toHaveLength(1);
    expect(workspaceStringEdits("`lib/a.test.js`", 'docs/notes.md', rewrite)).toEqual([]);
  });

  it('reports a standalone workspace-relative mention but not the tail of a longer path', () => {
    const source = "// (lib/a.test.js)\nconst p = `${SERVER}/lib/a.test.js`;\nserver/lib/x/a.test.js\nsee ./lib/a.test.js\nclient/lib/a.test.js\n'lib/a.test'\nlib/a.test.json";
    expect(leftoverLines(source, [], mentions)).toEqual([1, 2, 6]);
  });
});
