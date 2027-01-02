import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, writeFileSync, utimesSync } from 'node:fs';
import { join } from 'node:path';
import { cleanupTempDataRoots, lazyTempDataRoot, makePathsProxy } from '../../lib/mockPathsDataRoot.js';

const ROOT = () => lazyTempDataRoot('mv-shot-code-stamp-test-');
vi.mock('../../lib/paths.js', async (importOriginal) => makePathsProxy(await importOriginal(), { dataRoot: ROOT }));

const spies = vi.hoisted(() => ({}));
vi.mock('../../lib/musicVideo/musicVideoShotCode.js', async (importOriginal) => {
  const actual = await importOriginal();
  spies.indexShotCodeFiles = vi.fn((arg) => actual.indexShotCodeFiles(arg));
  spies.resolveShotCode = vi.fn((code, files) => actual.resolveShotCode(code, files));
  spies.shotCodeFiles = vi.fn((code, files) => actual.shotCodeFiles(code, files));
  spies.shotCodeUses = vi.fn((scenes, files) => actual.shotCodeUses(scenes, files));
  return {
    ...actual,
    indexShotCodeFiles: spies.indexShotCodeFiles,
    resolveShotCode: spies.resolveShotCode,
    shotCodeFiles: spies.shotCodeFiles,
    shotCodeUses: spies.shotCodeUses,
  };
});

const { readShotCodeStamps } = await import('./shotCodeStamp.js');
const { requireShotCodeFiles } = await import('./shotCodeStore.js');

afterAll(() => cleanupTempDataRoots());

describe('shot-code service path index reuse', () => {
  let projectId;

  beforeEach(() => {
    vi.clearAllMocks();
    projectId = `mv-index-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const root = join(ROOT(), 'music-video', projectId, 'code');
    mkdirSync(join(root, 'engine'), { recursive: true });
    mkdirSync(join(root, 'scenes', 's1'), { recursive: true });
    mkdirSync(join(root, 'scenes', 's2'), { recursive: true });
    writeFileSync(join(root, 'engine', 'draw.py'), 'def draw(): pass\n');
    writeFileSync(join(root, 'scenes', 's1', 'shot.py'), 'print(1)\n');
    writeFileSync(join(root, 'scenes', 's2', 'shot.py'), 'print(2)\n');
  });

  it('fresh retirement stamp detects same-size external rewrites with restored mtime', async () => {
    const file = join(ROOT(), 'music-video', projectId, 'code', 'scenes', 's1', 'shot.py');
    const fixed = new Date('2025-01-01T00:00:00.000Z');
    utimesSync(file, fixed, fixed);
    const code = { files: ['scenes/s1/shot.py'], run: 'python scenes/s1/shot.py' };
    const project = { id: projectId, scenes: [{ sceneId: 'a', code }] };
    const input = { code, startSec: 0, endSec: 1 };
    const before = (await readShotCodeStamps(project))(input);
    writeFileSync(file, 'print(9)\n');
    utimesSync(file, fixed, fixed);
    expect((await readShotCodeStamps(project))(input)).toEqual(before);
    expect((await readShotCodeStamps(project, { fresh: true }))(input).files).not.toBe(before.files);
  });

  it('readShotCodeStamps builds one path index and reuses it across shotCodeUses and every stampOf call', async () => {
    const project = {
      id: projectId,
      scenes: [
        { sceneId: 's1', code: { files: ['scenes/s1/'], run: 'python scenes/s1/shot.py {out}' } },
        { sceneId: 's2', code: { files: ['scenes/s2/'], run: 'python scenes/s2/shot.py {out}' } },
      ],
    };

    const stampOf = await readShotCodeStamps(project);
    const first = stampOf({ code: project.scenes[0].code, startSec: 0, endSec: 2 });
    const second = stampOf({ code: project.scenes[1].code, startSec: 2, endSec: 4 });
    const repeat = stampOf({ code: project.scenes[0].code, startSec: 0, endSec: 2 });

    expect(first).toEqual(repeat);
    expect(first.shared).toBe(second.shared);
    expect(first.files).not.toBe(second.files);

    // Built once in readShotCodeStamps and passed as the prebuilt index into shotCodeUses and each stampOf call.
    expect(spies.indexShotCodeFiles).toHaveBeenCalledTimes(1);
    const builtIndex = spies.indexShotCodeFiles.mock.results[0].value;
    expect(spies.shotCodeUses).toHaveBeenCalledTimes(1);
    expect(spies.shotCodeUses.mock.calls[0][1]).toBe(builtIndex);
    expect(spies.shotCodeFiles).toHaveBeenCalledTimes(3);
    for (const [, arg] of spies.shotCodeFiles.mock.calls) expect(arg).toBe(builtIndex);
  });

  it('requireShotCodeFiles builds one path index and reuses it for resolveShotCode and shotCodeFiles', async () => {
    const found = await requireShotCodeFiles(projectId, { files: ['scenes/s1/', 'engine/draw.py'] });
    expect(found.map((file) => file.path)).toEqual(['engine/draw.py', 'scenes/s1/shot.py']);

    expect(spies.indexShotCodeFiles).toHaveBeenCalledTimes(1);
    const builtIndex = spies.indexShotCodeFiles.mock.results[0].value;
    expect(spies.resolveShotCode).toHaveBeenCalledTimes(1);
    expect(spies.resolveShotCode.mock.calls[0][1]).toBe(builtIndex);
    expect(spies.shotCodeFiles).toHaveBeenCalledTimes(1);
    expect(spies.shotCodeFiles.mock.calls[0][1]).toBe(builtIndex);
  });
});
