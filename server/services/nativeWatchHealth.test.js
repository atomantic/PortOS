import { describe, it, expect, vi } from 'vitest';
import { buildHostEnvironmentSection, createNativeWatchHealth, nativeFileNotificationsUnavailable, nativeWatchRepairHint } from './nativeWatchHealth.js';

const silent = { available: false, writes: 12, events: 0 };
const live = { available: true, writes: 1, events: 1 };

function harness(results) {
  let clock = Date.parse('2026-12-01T00:00:00Z');
  const probe = vi.fn(async () => results.shift());
  const daemonUsage = vi.fn(async () => ({ cpuPercent: 90, rssBytes: 5 * 1024 ** 3 }));
  const health = createNativeWatchHealth({ probe, daemonUsage, now: () => clock, log: () => {}, warn: () => {} });
  return { health, probe, daemonUsage, advance: (ms) => { clock += ms; } };
}

describe('native watch health', () => {
  it('needs consecutive silent probes before reporting an outage, and one delivered event to clear it', async () => {
    const { health, daemonUsage } = harness([silent, silent, live]);
    expect(health.get().available).toBeNull();
    expect((await health.refresh()).available).toBeNull();
    const down = await health.refresh();
    expect(down).toMatchObject({ available: false, consecutiveFailures: 2, daemon: { cpuPercent: 90 } });
    expect(daemonUsage).toHaveBeenCalledOnce();
    const outageStart = down.changedAt;
    expect(await health.refresh()).toMatchObject({ available: true, consecutiveFailures: 0, daemon: null });
    expect(health.get().changedAt).toBeGreaterThanOrEqual(outageStart);
  });

  it('serves the cached verdict and re-probes in the background only when stale', async () => {
    const { health, probe, advance } = harness([live, live]);
    await health.refresh();
    health.get();
    expect(probe).toHaveBeenCalledOnce();
    advance(10 * 60 * 1000);
    expect(health.get().available).toBe(true);
    await vi.waitFor(() => expect(probe).toHaveBeenCalledTimes(2));
  });

  it('counts a throwing probe as silent', async () => {
    const { health } = harness([]);
    const probeError = new Error('boom');
    const failing = createNativeWatchHealth({ probe: async () => { throw probeError; }, daemonUsage: async () => null, log: () => {}, warn: () => {} });
    await failing.refresh();
    expect(await failing.refresh()).toMatchObject({ available: false, error: 'boom' });
    expect(health.get().available).toBeNull();
  });
});

describe('host environment prompt section', () => {
  const down = { available: false, checkedAt: Date.parse('2026-12-01T00:00:00Z') };

  it('is empty unless an outage is confirmed', () => {
    expect(buildHostEnvironmentSection({ available: null })).toBe('');
    expect(buildHostEnvironmentSection({ available: true, checkedAt: 1 })).toBe('');
    expect(nativeFileNotificationsUnavailable({ available: null })).toBe(false);
  });

  it('tells the agent the failures are the host and how to hand the task back', () => {
    const section = buildHostEnvironmentSection(down);
    expect(section).toContain('file-change notifications unavailable');
    expect(section).toContain('rely on CI');
    expect(section).toContain('"mode": "host", "capability": "native-file-notifications"');
  });

  it('names a platform-specific repair', () => {
    expect(nativeWatchRepairHint('darwin')).toContain('fseventsd');
    expect(nativeWatchRepairHint('linux')).toContain('inotify');
  });
});
