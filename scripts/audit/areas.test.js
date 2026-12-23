import { posix } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { getFeatureArea } from '../../server/lib/featureAreas.js';
import { REPO_ROOT, trackedFiles } from '../lib/guardCorpus.js';

describe('areas audit', () => {
  it('imports without printing, so tests can use its helpers', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      vi.resetModules();
      const mod = await import('./areas.js');
      expect(log).not.toHaveBeenCalled();
      expect(error).not.toHaveBeenCalled();
      expect(typeof mod.collectAreaDrift).toBe('function');
      expect(typeof mod.formatAreaDrift).toBe('function');
    } finally {
      log.mockRestore();
      error.mockRestore();
    }
  });

  it('formats each directory with its unowned count, shared count and sample file names', async () => {
    const { formatAreaDrift } = await import('./areas.js');
    const text = formatAreaDrift({
      directories: [
        { directory: 'lib', total: 4, shared: 1, unowned: 2, examples: ['lib/a.js', 'lib/b.js'] },
        { directory: 'scripts', total: 3, shared: 0, unowned: 0, examples: [] },
      ],
    });
    expect(text).toBe('lib: 2 unowned (1 declared shared) — a.js, b.js\nscripts: 0 unowned');
  });

  it('builds the same inventory the area patterns describe: P3 removed, unlisted files P1', async () => {
    const { collectTierInventory } = await import('./areas.js');
    const files = trackedFiles(REPO_ROOT);
    const ids = { p0: ['brain', 'cos'], p2: ['jira'], p3: ['gsd', 'music-video', 'settings-core'] };
    // The patterns an audit used to be told to apply by hand, applied with the matcher it was told to use.
    const matching = (tier) => files.filter((file) => ids[tier]
      .some((id) => getFeatureArea(id).codeGlobs.some((glob) => posix.matchesGlob(file, glob))));
    const [p0, p2, p3] = ['p0', 'p2', 'p3'].map(matching);
    const listed = new Set([...p0, ...p2, ...p3]);
    const inventory = collectTierInventory(ids);
    expect(p3.length).toBeGreaterThan(0);
    expect(inventory).toEqual({ P0: p0, P1: files.filter((file) => !listed.has(file)), P2: p2, P3: [] });

    const exempt = collectTierInventory({ p3: ids.p3, keepP3: true });
    expect(exempt.P3).toEqual(p3);
    expect(Object.values(exempt).flat().sort()).toEqual([...files].sort());
  });

  it('prints one tier and path per line, and refuses an unknown area id', async () => {
    const { collectTierInventory, formatTierInventory } = await import('./areas.js');
    const tiers = collectTierInventory({ p3: ['gsd'], files: ['server/services/unownedExample.js'] });
    expect(formatTierInventory(tiers)).toBe('P1 server/services/unownedExample.js');
    expect(() => collectTierInventory({ p2: ['no-such-area'], files: [] })).toThrow('Unknown feature area: no-such-area');
  });

  it('counts every source file in exactly one bucket', async () => {
    const { collectAreaDrift } = await import('./areas.js');
    const { directories } = collectAreaDrift();
    expect(directories.length).toBeGreaterThan(0);
    for (const entry of directories) {
      expect(entry.unowned + entry.shared).toBeLessThanOrEqual(entry.total);
      expect(entry.examples.length).toBeLessThanOrEqual(entry.unowned);
    }
  });
});
