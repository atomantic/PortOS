import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rename, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addTimeMachineExclusions, checkTimeMachineExclusions } from './timeMachineQuickExclusions.js';

describe('Time Machine quick exclusions', () => {
  let root;
  let config;
  let excluded;
  let run;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-exclude-'));
    excluded = new Set();
    run = vi.fn(async (_bin, [verb, ...paths]) => {
      if (verb === 'addexclusion') {
        for (const path of paths) excluded.add(path);
        return { code: 0, stdout: '' };
      }
      return { code: 0, stdout: `${excluded.has(paths[0]) ? '[Excluded]' : '[Included]'}  ${paths[0]}\n` };
    });
    config = { installRoot: join(root, 'install'), home: join(root, 'home'), env: {}, platform: 'darwin', run };
    await Promise.all([
      mkdir(join(config.home, '.codex', 'plugins', 'cache'), { recursive: true }),
      mkdir(join(config.home, '.codex', 'sessions'), { recursive: true }),
      mkdir(join(config.installRoot, 'data', 'image-covers'), { recursive: true }),
      // Holds cover art and posters that nothing can rebuild, so it is never offered.
      mkdir(join(config.installRoot, 'data', 'video-thumbnails'), { recursive: true }),
      mkdir(join(config.installRoot, 'data', 'cos', 'worktrees'), { recursive: true }),
    ]);
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it('checks only existing rebuildable paths and stays read-only', async () => {
    const { folders } = await checkTimeMachineExclusions(config);
    expect(folders.map(folder => [folder.label, folder.status])).toEqual([
      ['Image covers', 'included'], ['Codex plugin cache', 'included'],
    ]);
    expect(run.mock.calls.map(([, [verb]]) => verb)).toEqual(['isexcluded', 'isexcluded']);
    await expect(checkTimeMachineExclusions({ ...config, platform: 'win32' })).resolves.toEqual({ supported: false, folders: [] });
  });

  it('adds only selected included folders and verifies the native result', async () => {
    const before = await checkTimeMachineExclusions(config);
    const folder = before.folders.find(candidate => candidate.label === 'Codex plugin cache');
    const after = await addTimeMachineExclusions([folder.id], config);
    expect(run.mock.calls.filter(([, [verb]]) => verb === 'addexclusion')).toEqual([
      ['/usr/bin/tmutil', ['addexclusion', folder.path], { timeoutMs: 25000 }],
    ]);
    expect(after.folders).toEqual([
      before.folders[0], { ...folder, status: 'excluded' },
    ]);
    await addTimeMachineExclusions([folder.id], config);
    expect(run.mock.calls.filter(([, [verb]]) => verb === 'addexclusion')).toHaveLength(1);
  });

  it('refuses a symlinked path or stale selection without running a write', async () => {
    const folder = (await checkTimeMachineExclusions(config)).folders[0];
    await rename(folder.path, `${folder.path}-old`);
    if (process.platform === 'win32') {
      await mkdir(folder.path);
    } else {
      await symlink(`${folder.path}-old`, folder.path, 'dir');
    }
    await expect(addTimeMachineExclusions([folder.id], config)).rejects.toMatchObject({ code: 'TIME_MACHINE_SELECTION_CHANGED' });
    expect(run.mock.calls.filter(([, [verb]]) => verb === 'addexclusion')).toEqual([]);
  });

  it('keeps denied and ambiguous reads distinct from a verified exclusion', async () => {
    const { folders } = await checkTimeMachineExclusions(config);
    const [included, unknown] = folders;
    const ordinary = run.getMockImplementation();
    run.mockImplementation(async (bin, [verb, ...paths]) => {
      if (verb === 'addexclusion') return { code: 1, stdout: '', stderr: 'Permission denied' };
      if (paths[0] === unknown.path) return { code: 0, stdout: 'Something unexpected' };
      return ordinary(bin, [verb, ...paths]);
    });
    const result = await addTimeMachineExclusions(folders.map(f => f.id), config);
    expect(run.mock.calls.filter(([, [verb]]) => verb === 'addexclusion').map(([, args]) => args)).toEqual([
      ['addexclusion', included.path],
    ]);
    expect(result.folders.map(folder => folder.status)).toEqual(['included', 'unknown']);
  });
});
