import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseFileEventDaemonUsage, probeNativeFileNotifications, readFileEventDaemonUsage } from './nativeWatchProbe.js';

// A stand-in for fs.watch: the real one depends on the host's notification
// service, which is exactly what this probe exists to doubt.
const fakeWatch = ({ fire }) => {
  const handles = [];
  const watch = (dir, options, listener) => {
    const handle = new EventEmitter();
    handle.dir = dir;
    handle.closed = false;
    handle.close = () => { handle.closed = true; };
    if (fire) setTimeout(() => listener('rename', 'probe-0'), 5);
    handles.push(handle);
    return handle;
  };
  return { watch, handles };
};

const withRoot = async (run) => {
  const root = mkdtempSync(join(tmpdir(), 'watch-probe-test-'));
  try { return await run(root); } finally { rmSync(root, { recursive: true, force: true }); }
};

const fast = { writes: 3, intervalMs: 10, settleMs: 20 };

describe('probeNativeFileNotifications', () => {
  it('reports the host available once the watcher delivers an event, and cleans up', () => withRoot(async (root) => {
    const { watch, handles } = fakeWatch({ fire: true });
    const result = await probeNativeFileNotifications({ root, watch, ...fast });
    expect(result).toMatchObject({ available: true });
    expect(result.events).toBeGreaterThan(0);
    expect(handles[0].closed).toBe(true);
    expect(readdirSync(root)).toEqual([]);
  }));

  it('reports a watcher that opens without error but stays silent as unavailable', () => withRoot(async (root) => {
    const { watch, handles } = fakeWatch({ fire: false });
    await expect(probeNativeFileNotifications({ root, watch, ...fast })).resolves.toEqual({ available: false, writes: 3, events: 0 });
    expect(handles[0].closed).toBe(true);
    expect(existsSync(handles[0].dir)).toBe(false);
  }));

  it('reports a watch that cannot open with its error code', () => withRoot(async (root) => {
    const watch = () => { throw Object.assign(new Error('too many watchers'), { code: 'EMFILE' }); };
    await expect(probeNativeFileNotifications({ root, watch, ...fast })).resolves.toMatchObject({ available: false, error: 'EMFILE' });
    expect(readdirSync(root)).toEqual([]);
  }));
});

describe('file-event daemon usage', () => {
  it('reads CPU and resident memory of the daemon from ps output', () => {
    const stdout = ' 0.0   1024 /sbin/launchd\n82.8 5765104 /System/Library/Frameworks/CoreServices.framework/Support/fseventsd\n';
    expect(parseFileEventDaemonUsage(stdout)).toEqual({ cpuPercent: 82.8, rssBytes: 5765104 * 1024 });
  });

  it('returns null when the daemon is absent, ps fails, or the platform has none', async () => {
    expect(parseFileEventDaemonUsage(' 1.0 10 /usr/bin/not-fseventsd-helper\n')).toBeNull();
    expect(parseFileEventDaemonUsage(undefined)).toBeNull();
    await expect(readFileEventDaemonUsage({ platform: 'darwin', exec: async () => { throw new Error('no ps'); } })).resolves.toBeNull();
    await expect(readFileEventDaemonUsage({ platform: 'linux', exec: async () => { throw new Error('unreached'); } })).resolves.toBeNull();
  });
});
