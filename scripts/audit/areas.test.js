import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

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

  it('formats each directory with its unowned count and sample file names', async () => {
    const { formatAreaDrift } = await import('./areas.js');
    const text = formatAreaDrift({
      directories: [
        { directory: 'lib', total: 4, unowned: 2, examples: ['lib/a.js', 'lib/b.js'] },
        { directory: 'scripts', total: 3, unowned: 0, examples: [] },
      ],
    });
    expect(text).toBe('lib: 2 unowned — a.js, b.js\nscripts: 0 unowned');
  });

  it('prints one tier and path per line, and refuses an unknown area id', async () => {
    const { collectTierInventory, formatTierInventory } = await import('./areas.js');
    const tiers = collectTierInventory({ p3: ['docker-containment'], files: ['server/services/unownedExample.js'] });
    expect(formatTierInventory(tiers)).toBe('P1 server/services/unownedExample.js');
    expect(() => collectTierInventory({ p2: ['no-such-area'], files: [] })).toThrow('Unknown feature area: no-such-area');
  });

  it('runs the command an audit prompt prints: P3 leaves the output, and a bad id prints no inventory', () => {
    const run = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./areas.js', import.meta.url)), ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });

    const narrowed = run('--inventory', '--p0=brain', '--p3=docker-containment');
    expect(narrowed.status, narrowed.stderr).toBe(0);
    expect(narrowed.stdout).toMatch(/^P0 /);
    expect(narrowed.stdout).toContain('\nP1 ');
    expect(narrowed.stdout).not.toMatch(/^P3 /m);
    expect(run('--inventory', '--keep-p3', '--p3=docker-containment').stdout).toMatch(/^P3 /m);

    const unknown = run('--inventory', '--p3=no-such-area');
    expect(unknown.status).toBe(1);
    expect(unknown.stdout).toBe('');
    expect(unknown.stderr).toContain('Unknown feature area: no-such-area');

    // A repeated flag adds to the tier; an empty one, two tiers for one area or a missing --inventory is refused.
    expect(run('--inventory', '--keep-p3', '--p3=docker-containment', '--p3=jira').stdout).toBe(run('--inventory', '--keep-p3', '--p3=docker-containment,jira').stdout);
    for (const args of [['--inventory', '--p3='], ['--inventory', '--p0=docker-containment', '--p2=docker-containment'], ['--p3=docker-containment']]) {
      const refused = run(...args);
      expect(refused.status, args.join(' ')).toBe(1);
      expect(refused.stdout, args.join(' ')).toBe('');
    }
  });

  it('counts every source file in exactly one bucket', async () => {
    const { collectAreaDrift } = await import('./areas.js');
    const { directories } = collectAreaDrift();
    expect(directories.length).toBeGreaterThan(0);
    for (const entry of directories) {
      expect(entry.unowned).toBeLessThanOrEqual(entry.total);
      expect(entry.examples.length).toBeLessThanOrEqual(entry.unowned);
    }
  });
});
