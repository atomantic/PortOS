import { describe, expect, it, vi } from 'vitest';
import { checkSpotlightIndexing, collapseNestedDirs, coveringFolder, SPOTLIGHT_SETTINGS_URL } from './spotlightIndexing.js';

const HOME = '/Users/example';

describe('checkSpotlightIndexing', () => {
  it('reports nothing off macOS without running mdfind', async () => {
    const run = vi.fn();
    expect(await checkSpotlightIndexing({ dirs: [{ path: `${HOME}/code/a`, label: 'A' }], platform: 'linux', run })).toEqual({ supported: false });
    expect(run).not.toHaveBeenCalled();
  });

  it('counts indexed items per top-level folder, keeps failures unknown and suggests one covering folder', async () => {
    const run = vi.fn(async (_cmd, args) => {
      const dir = args[2];
      if (dir.endsWith('/broken')) return { code: -1, stdout: '', stderr: 'timed out' };
      if (dir.endsWith('/excluded')) return { code: 0, stdout: '0\n', stderr: '' };
      return { code: 0, stdout: '12345\n', stderr: '' };
    });
    const result = await checkSpotlightIndexing({
      platform: 'darwin',
      home: HOME,
      run,
      exists: (path) => !path.endsWith('/missing'),
      dirs: [
        { path: `${HOME}/code/org/missing`, label: 'Missing' },
        { path: `${HOME}/code/org/portos`, label: 'PortOS' },
        { path: `${HOME}/code/org/portos/data`, label: 'PortOS data' },
        { path: `${HOME}/code/org/excluded`, label: 'Excluded' },
        { path: `${HOME}/code/other/broken`, label: 'Broken' },
      ],
    });
    expect(result).toMatchObject({ supported: true, settingsUrl: SPOTLIGHT_SETTINGS_URL, coverPath: `${HOME}/code` });
    expect(result.dirs).toEqual([
      { path: `${HOME}/code/org/portos`, label: 'PortOS', indexedCount: 12345 },
      { path: `${HOME}/code/org/excluded`, label: 'Excluded', indexedCount: 0 },
      { path: `${HOME}/code/other/broken`, label: 'Broken', indexedCount: null },
    ]);
    expect(run).toHaveBeenCalledWith('mdfind', ['-count', '-onlyin', `${HOME}/code/org/portos`, 'kMDItemContentType == "*"'], expect.any(Object));
    expect(run).toHaveBeenCalledTimes(3);
  });
});

describe('collapseNestedDirs', () => {
  it('keeps the outer folder whichever order the nested one arrives in', () => {
    expect(collapseNestedDirs([{ path: '/a/b/c', label: 'inner' }, { path: '/a/b', label: 'outer' }, { path: '/a/bc', label: 'sibling' }]))
      .toEqual([{ path: '/a/b', label: 'outer' }, { path: '/a/bc', label: 'sibling' }]);
  });
});

describe('coveringFolder', () => {
  it('never suggests the home folder or anything above it', () => {
    expect(coveringFolder([`${HOME}/code/a`, `${HOME}/projects/b`], HOME)).toBeNull();
    expect(coveringFolder(['/opt/a', `${HOME}/code/b`], HOME)).toBeNull();
    expect(coveringFolder([`${HOME}/code/a`], HOME)).toBe(`${HOME}/code/a`);
  });

  // Below home is not the same as "only code": the panel offers this as an optional shortcut with a
  // warning, never as the recommended fix.
  it('can land on a general folder like Documents, which is why it stays optional', () => {
    expect(coveringFolder([`${HOME}/Documents/work/portos`, `${HOME}/Documents/client/app`], HOME)).toBe(`${HOME}/Documents`);
  });
});
