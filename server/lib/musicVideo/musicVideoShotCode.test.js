import { describe, expect, it } from 'vitest';
import {
  SHOT_CODE_LIMITS, dropShotCodeVersion, forkShotCode, isShotCodePath, isShotCodeRef, joinShotCode, normalizeShotCode, resolveShotCode, selectShotCodeVersion,
  sharedShotCodeFiles, shotCodeClip, shotCodeOriginalPath, shotCodeUses, shotCodeVersionId, shotCodeVersions,
} from './musicVideoShotCode.js';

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

describe('versions', () => {
  const first = { files: ['scenes/s1/'], run: 'draw s1 {out}', note: 'Wide shot' };
  const second = forkShotCode(first, { id: 'one-v2-aaaa', from: 'v1', files: ['shot-versions/one-v2-aaaa/'] });

  it('puts a fork in use, with the same command and files of its own, and keeps the version it was made from', () => {
    expect(second).toEqual({ files: ['shot-versions/one-v2-aaaa/'], run: 'draw s1 {out}', note: 'Wide shot', version: { id: 'one-v2-aaaa', number: 2, from: 'v1' }, versions: [first] });
    expect(shotCodeVersions(second).map(({ id, number, inUse }) => [id, number, inUse])).toEqual([['v1', 1, false], ['one-v2-aaaa', 2, true]]);
    expect(shotCodeVersions(null)).toEqual([]);
  });

  it('switches back and forth without losing what each version holds', () => {
    const changed = normalizeShotCode({ ...second, run: 'draw s1 --bright {out}' });
    const back = selectShotCodeVersion(changed, 'v1');
    expect([shotCodeVersionId(back), back.run, back.files]).toEqual(['v1', 'draw s1 {out}', ['scenes/s1/']]);
    expect(back).not.toHaveProperty('version');
    expect(selectShotCodeVersion(back, 'one-v2-aaaa')).toEqual(changed);
    expect(selectShotCodeVersion(back, 'gone')).toBe(back);
  });

  it('never gives two versions one number, and is the plain code again once the last fork is gone', () => {
    const back = selectShotCodeVersion(second, 'v1');
    const third = forkShotCode(back, { id: 'one-v3-bbbb', from: 'one-v2-aaaa', files: [] });
    expect([third.version, third.run]).toEqual([{ id: 'one-v3-bbbb', number: 3, from: 'one-v2-aaaa' }, 'draw s1 {out}']);
    const withoutSecond = dropShotCodeVersion(third, 'one-v2-aaaa');
    expect(shotCodeVersions(withoutSecond).map(({ number }) => number)).toEqual([1, 3]);
    expect(dropShotCodeVersion(back, 'one-v2-aaaa')).toEqual(first);
  });

  it('keeps a version that holds nothing yet, and drops one that is not a version', () => {
    const empty = { files: [], run: null, note: null, version: { id: 'one-v2-aaaa', number: 2, from: 'v1' } };
    expect(normalizeShotCode(empty)).toEqual(empty);
    expect(normalizeShotCode({ ...first, version: { id: '../up', number: 2 }, versions: [null, { version: { id: 'x', number: 1 } }, 7] })).toEqual(first);
  });

  it('keeps the forks of both shots when two are joined, each under a number of its own', () => {
    const other = forkShotCode({ files: ['scenes/s10/'], run: 'draw s10 {out}', note: null }, { id: 'ten-v2-cccc', from: 'v1', files: ['shot-versions/ten-v2-cccc/'] });
    const joined = joinShotCode(selectShotCodeVersion(second, 'v1'), selectShotCodeVersion(other, 'v1'));
    expect(joined).toMatchObject({ files: ['scenes/s1/', 'scenes/s10/'], run: 'draw s1 {out}\ndraw s10 {out}' });
    expect(shotCodeVersions(joined).map(({ id, number, inUse }) => [id, number, inUse])).toEqual([['v1', 1, true], ['one-v2-aaaa', 2, false], ['ten-v2-cccc', 3, false]]);
    // With both forks in use, what draws the shot is still the code of both.
    expect(joinShotCode(second, other).files).toEqual(['shot-versions/one-v2-aaaa/', 'shot-versions/ten-v2-cccc/']);
  });

  it('counts the files of every version as the shot\'s own, and what a deleted shot left as no one\'s', () => {
    const all = [...files, { path: 'shot-versions/one-v2-aaaa/scenes/s1/shot.py' }, { path: 'shot-versions/gone-v2-dddd/engine/draw.py' }];
    const uses = shotCodeUses([{ sceneId: 'a', code: second }], all);
    expect([...uses.keys()]).toEqual(['scenes/s1/shot.py', 'scenes/s1/data/fish.npz', 'shot-versions/one-v2-aaaa/scenes/s1/shot.py']);
    expect(sharedShotCodeFiles(all, uses).map((file) => file.path)).toEqual(['engine/draw.py', 'scenes/s10/shot.py']);
    expect(shotCodeOriginalPath('shot-versions/one-v2-aaaa/scenes/s1/shot.py')).toBe('scenes/s1/shot.py');
    expect(shotCodeOriginalPath('scenes/s1/shot.py')).toBeNull();
  });

  it('finds the clip a version drew', () => {
    const clip = (assetId, version, more) => ({ kind: 'video', assetId, status: 'candidate', ...(version ? { code: { version } } : {}), ...more });
    const scene = { code: second, videoHistoryId: 'b', takes: [clip('a', 'v1'), clip('b', 'v1'), clip('c', 'v1'), clip('d', 'one-v2-aaaa', { status: 'rejected' }), { kind: 'image', assetId: 'e' }] };
    expect(shotCodeClip(scene, 'v1').assetId).toBe('b');
    expect(shotCodeClip({ ...scene, videoHistoryId: null }, 'v1').assetId).toBe('c');
    // Rejected while in use, that version needs a new one. Rejected with the other unused takes, it is only put aside.
    expect(shotCodeClip(scene, 'one-v2-aaaa')).toBeNull();
    expect(shotCodeClip({ ...scene, code: selectShotCodeVersion(second, 'v1') }, 'one-v2-aaaa').assetId).toBe('d');
    // Drawn from code before clips said which version: the version in use drew it.
    const older = { code: first, codeClip: true, videoHistoryId: 'a', takes: [clip('a', null)] };
    expect(shotCodeClip(older, 'v1').assetId).toBe('a');
    expect(shotCodeClip({ ...older, codeClip: undefined }, 'v1')).toBeNull();
    expect(shotCodeClip({ ...older, code: second }, 'v1')).toBeNull();
  });
});
