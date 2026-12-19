// Check first-use behavior without fetching packages or touching a saved login.
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { loadBridgeSdk, validateBridgeSdkLock } from './bridgeSdk.js';

const temp = await vi.hoisted(async () => (await import('../../lib/mockPathsDataRoot.js')).createTempDataRoot('portos-optional-sdk-'));
vi.mock('../../lib/paths.js', async importOriginal => {
  const { makePathsProxy } = await import('../../lib/mockPathsDataRoot.js');
  return makePathsProxy(await importOriginal(), { dataRoot: temp });
});
const launch = vi.hoisted(() => vi.fn());
vi.mock('../../lib/bufferedSpawn.js', async importOriginal => ({
  ...await importOriginal(), bufferedSpawn: launch,
}));

afterAll(() => rm(temp, { recursive: true, force: true }));

it('accepts both shipped locks and refuses arbitrary tarballs and local links', async () => {
  for (const type of ['telegram', 'whatsapp', 'signal-snapshot', 'remote-desktop']) {
    const lock = JSON.parse(await readFile(new URL(`../../runtimes/${type}/package-lock.json`, import.meta.url), 'utf8'));
    expect(() => validateBridgeSdkLock(lock)).not.toThrow();
    lock.packages['node_modules/unscoped'] = { resolved: 'https://example.test/other.tgz', integrity: 'sha512-example' };
    expect(() => validateBridgeSdkLock(lock)).toThrow('not pinned');
  }
  expect(() => validateBridgeSdkLock({ lockfileVersion: 3, packages: { '': {}, 'node_modules/linked': { link: true } } })).toThrow('not pinned');
});

it('does no installation on import, coalesces pairing installs, and never publishes a failed install', async () => {
  expect(launch).not.toHaveBeenCalled();
  await expect(loadBridgeSdk('slack')).rejects.toThrow('Unknown message bridge SDK');
  expect(launch).not.toHaveBeenCalled();
  launch.mockResolvedValueOnce({ success: false });
  const old = process.env.PORTOS_API_TOKEN;
  process.env.PORTOS_API_TOKEN = 'fixture-private';
  try {
    const results = await Promise.allSettled([loadBridgeSdk('telegram'), loadBridgeSdk('telegram')]);
    expect(results.map(r => r.reason?.code)).toEqual(['MESSAGE_BRIDGE_SDK_UNAVAILABLE', 'MESSAGE_BRIDGE_SDK_UNAVAILABLE']);
    expect(launch).toHaveBeenCalledOnce();
    const [, args, options] = launch.mock.calls[0];
    expect(args.join(' ')).toContain('--ignore-scripts');
    expect(options.env.PORTOS_API_TOKEN).toBeUndefined();
    expect(await readdir(join(temp, 'tools', 'message-bridges'))).toEqual([]);
  } finally {
    if (old === undefined) delete process.env.PORTOS_API_TOKEN;
    else process.env.PORTOS_API_TOKEN = old;
  }
});
