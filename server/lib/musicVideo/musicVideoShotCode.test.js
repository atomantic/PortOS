import { describe, expect, it } from 'vitest';
import { SHOT_CODE_LIMITS, isShotCodePath, isShotCodeRef, joinShotCode, normalizeShotCode, resolveShotCode, shotCodeUses } from './musicVideoShotCode.js';

const files = ['engine/draw.py', 'scenes/s1/shot.py', 'scenes/s1/data/fish.npz', 'scenes/s10/shot.py'].map((path) => ({ path }));

describe('paths the code folder can hold', () => {
  it.each(['shot.py', 'scenes/s1/shot.py', 'scenes/s1/a file (2).txt', 'data/wal-größe.npz', 'Makefile'])('accepts %s', (path) => {
    expect(isShotCodePath(path)).toBe(true);
  });

  it.each([
    '', '/etc/hosts', '../shot.py', 'scenes/../../shot.py', './shot.py', 'scenes//shot.py', 'scenes/', 'a\\b.py', 'C:/shot.py',
    '.env', 'scenes/.git/config', 'node_modules/x/index.js', 'scenes/__pycache__/shot.cpython-312.pyc', 'shot.pyc',
    'con', 'scenes/NUL.txt', 'shot.py.', 'shot.py ', ' shot.py', 'a\u0000b', 'a\nb', 'what?.py',
    'x'.repeat(SHOT_CODE_LIMITS.nameChars + 1), Array.from({ length: SHOT_CODE_LIMITS.depth + 1 }, () => 'a').join('/'), null, 7,
  ])('refuses %j', (path) => {
    expect(isShotCodePath(path)).toBe(false);
  });

  it('lets a shot name a folder, but not the whole code folder', () => {
    expect(isShotCodeRef('scenes/s1/')).toBe(true);
    expect(isShotCodeRef('scenes/s1/shot.py')).toBe(true);
    expect(isShotCodeRef('/')).toBe(false);
    expect(isShotCodeRef('scenes//')).toBe(false);
  });
});

describe("a shot's code", () => {
  it('stores each reference once with trimmed text, and nothing at all when it is empty', () => {
    expect(normalizeShotCode({ files: ['shot.py', 'shot.py', '../out.py'], run: '  python shot.py \n', note: ' ' }))
      .toEqual({ files: ['shot.py'], run: 'python shot.py', note: null });
    expect(normalizeShotCode({ files: [], run: ' ', note: null })).toBeNull();
    expect(normalizeShotCode(null)).toBeNull();
  });

  it('keeps the code of both shots when two are joined, without repeating what they share', () => {
    const first = { files: ['engine/', 'scenes/s1/'], run: 'python s1.py', note: null };
    const second = { files: ['engine/', 'scenes/s2/'], run: 'python s2.py', note: 'Wide shot' };
    expect(joinShotCode(first, second)).toEqual({ files: ['engine/', 'scenes/s1/', 'scenes/s2/'], run: 'python s1.py\npython s2.py', note: 'Wide shot' });
    expect(joinShotCode(first, { ...first })).toEqual(first);
    expect(joinShotCode(undefined, second)).toEqual(second);
    expect(joinShotCode(null, undefined)).toBeNull();
  });

  it('finds the files behind each reference, and none for one that is missing', () => {
    const found = resolveShotCode({ files: ['scenes/s1/', 'engine/draw.py', 'gone.py'] }, files);
    expect(found.map(({ ref, files: matches }) => [ref, matches.map((file) => file.path)])).toEqual([
      ['scenes/s1/', ['scenes/s1/shot.py', 'scenes/s1/data/fish.npz']], ['engine/draw.py', ['engine/draw.py']], ['gone.py', []],
    ]);
  });

  it('says which shots use a file, once per shot, and leaves out the shared ones', () => {
    const scenes = [{ sceneId: 'a', code: { files: ['scenes/s1/', 'scenes/s1/shot.py'] } }, { sceneId: 'b', code: { files: ['scenes/s1/shot.py'] } }, { sceneId: 'c' }];
    expect(Object.fromEntries(shotCodeUses(scenes, files))).toEqual({ 'scenes/s1/shot.py': ['a', 'b'], 'scenes/s1/data/fish.npz': ['a'] });
  });
});
