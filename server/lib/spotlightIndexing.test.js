import { describe, expect, it, vi } from 'vitest';
import { checkSpotlightIndexing, collapseNestedDirs, coveringFolder, HARNESS_STATE_DIRS, harnessStateDirs, SPOTLIGHT_SETTINGS_URL } from './spotlightIndexing.js';
import { PROVIDER_HARNESS_IDS } from './provider/providerHarnesses.js';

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
        { path: `${HOME}/.agent-tool`, label: 'Agent', kind: 'tool' },
      ],
    });
    // The tool folder sits in home, but the shared parent is still computed over code folders only.
    expect(result).toMatchObject({ supported: true, settingsUrl: SPOTLIGHT_SETTINGS_URL, coverPath: `${HOME}/code` });
    expect(result.dirs).toEqual([
      { path: `${HOME}/code/org/portos`, label: 'PortOS', kind: 'code', indexedCount: 12345 },
      { path: `${HOME}/code/org/excluded`, label: 'Excluded', kind: 'code', indexedCount: 0 },
      { path: `${HOME}/code/other/broken`, label: 'Broken', kind: 'code', indexedCount: null },
      { path: `${HOME}/.agent-tool`, label: 'Agent', kind: 'tool', indexedCount: 12345 },
    ]);
    // Name-only entries (dot-folders) and full-metadata entries each need their half of the OR.
    expect(run).toHaveBeenCalledWith('mdfind', ['-count', '-onlyin', `${HOME}/code/org/portos`, 'kMDItemFSName == "*" || kMDItemContentType == "*"'], expect.any(Object));
    expect(run).toHaveBeenCalledTimes(4);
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

describe('harnessStateDirs', () => {
  it('knows the state folders of every harness PortOS can run', () => {
    expect(Object.keys(HARNESS_STATE_DIRS).sort()).toEqual([...PROVIDER_HARNESS_IDS].sort());
  });

  it('expands each harness state folder under home with the harness label', () => {
    expect(harnessStateDirs([{ id: 'claude', label: 'Claude Code' }, { id: 'direct', label: 'Direct API' }], { home: HOME, env: {} }))
      .toEqual([{ path: `${HOME}/.claude`, label: 'Claude Code', kind: 'tool' }]);
  });

  // A configured home with no default folder must still be checked, or the panel would show an
  // all-clear for folders it never looked at.
  it('checks the folders a harness was moved to by its env overrides', async () => {
    const env = { CODEX_HOME: '/work/codex-home', CLAUDE_CONFIG_DIR: '/work/claude-home', XDG_DATA_HOME: '/work/data' };
    const dirs = harnessStateDirs([{ id: 'codex', label: 'Codex' }, { id: 'claude', label: 'Claude Code' }, { id: 'opencode', label: 'OpenCode' }], { home: HOME, env });
    expect(dirs.map((d) => d.path)).toEqual(expect.arrayContaining(['/work/codex-home', '/work/claude-home', '/work/data/opencode']));
    const result = await checkSpotlightIndexing({
      platform: 'darwin', home: HOME, dirs,
      exists: (path) => path.startsWith('/work/'),
      run: async () => ({ code: 0, stdout: '42\n', stderr: '' }),
    });
    expect(result.dirs.map((d) => [d.path, d.indexedCount])).toEqual([['/work/codex-home', 42], ['/work/claude-home', 42], ['/work/data/opencode', 42]]);
  });
});
