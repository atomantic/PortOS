// Check first-use behavior without fetching packages or touching a saved login.
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import { loadBridgeSdk } from './bridgeSdk.js';
import { loadReadyOptionalNpmRuntime, OPTIONAL_RUNTIME_NAMES, validateOptionalRuntimeLock } from '../optionalRuntimes/npmRuntime.js';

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

it('discovers every shipped runtime lock, matches registered runtimes, and refuses arbitrary tarballs and local links', async () => {
  const runtimesDir = new URL('../../runtimes/', import.meta.url);
  const discovered = (await readdir(runtimesDir, { withFileTypes: true }))
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  expect(discovered.length).toBeGreaterThan(0);
  expect(discovered).toEqual([...OPTIONAL_RUNTIME_NAMES].sort());
  for (const type of discovered) {
    const lock = JSON.parse(await readFile(new URL(`../../runtimes/${type}/package-lock.json`, import.meta.url), 'utf8'));
    expect(() => validateOptionalRuntimeLock(lock), `${type} lockfile should pass validation`).not.toThrow();
    lock.packages['node_modules/unscoped'] = { resolved: 'https://example.test/other.tgz', integrity: 'sha512-example' };
    expect(() => validateOptionalRuntimeLock(lock), `${type} unpinned tarball should fail`).toThrow('not pinned');
  }
  expect(() => validateOptionalRuntimeLock({ lockfileVersion: 3, packages: { '': {}, 'node_modules/linked': { link: true } } })).toThrow('not pinned');
});

it('loads only an existing ready runtime and never provisions a removed one', async () => {
  expect(await loadReadyOptionalNpmRuntime('stitch')).toBeNull();
  expect(launch).not.toHaveBeenCalled();
  const { createHash } = await import('node:crypto');
  const { mkdir, writeFile } = await import('node:fs/promises');
  const files = await Promise.all(['package.json', 'package-lock.json', 'sdk.mjs.template', '.npmrc'].map(name => readFile(new URL(`../../runtimes/stitch/${name}`, import.meta.url), 'utf8')));
  const digest = createHash('sha256').update(JSON.stringify(files)).digest('hex');
  const dir = join(temp, 'tools', 'optional-runtimes', `stitch-${digest}`);
  await mkdir(join(dir, 'node_modules'), { recursive: true });
  await writeFile(join(dir, '.ready'), digest);
  await writeFile(join(dir, 'sdk.mjs'), 'export const stitchCliPath = "/fixture/stitch.js";');
  expect(await loadReadyOptionalNpmRuntime('stitch')).toMatchObject({ stitchCliPath: '/fixture/stitch.js' });
  await rm(dir, { recursive: true, force: true });
  expect(await loadReadyOptionalNpmRuntime('stitch')).toBeNull();
  expect(launch).not.toHaveBeenCalled();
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

const sdkDir = join(temp, 'tools', 'message-bridges');
const runSdk = async (type = 'telegram') => (await Promise.allSettled([loadBridgeSdk(type)]))[0].reason;

it('logs one redacted stderr line with the exit code and carries the cause on a failed npm install', async () => {
  const home = (await import('node:os')).homedir();
  launch.mockResolvedValueOnce({ success: false, code: 7, signal: null, timedOut: false, stderr: `npm error log at ${home}/.npm/_logs/x.log\nnpm error 404` });
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const reason = await runSdk();
    expect(error).toHaveBeenCalledOnce();
    const line = error.mock.calls[0][0];
    expect(line).toContain('exit=7');
    expect(line).not.toContain(home);
    expect(line).not.toContain('\n');
    expect(reason.context.cause).toBe('npm-failed');
    expect(reason.message).toContain('registry.npmjs.org');
  } finally { error.mockRestore(); }
});

it('reports a timeout and a full disk without blaming the registry', async () => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    launch.mockResolvedValueOnce({ success: false, code: null, signal: 'SIGTERM', timedOut: true, stderr: '' });
    const timeout = await runSdk();
    expect(timeout.context.cause).toBe('timeout');
    launch.mockResolvedValueOnce({ success: false, code: 228, stderr: 'npm error code ENOSPC' });
    const disk = await runSdk('whatsapp');
    expect(disk.context.cause).toBe('filesystem');
    expect(disk.message).not.toContain('registry');
    expect(error).toHaveBeenCalledTimes(2);
  } finally { error.mockRestore(); }
});

it('prunes only superseded copies of the same type after a successful install', async () => {
  const { mkdir, writeFile, symlink, utimes } = await import('node:fs/promises');
  const stale = `telegram-${'a'.repeat(64)}`;
  const otherType = `whatsapp-${'b'.repeat(64)}`;
  const oldStaging = '.staging-old';
  await Promise.all([stale, otherType, oldStaging, '.staging-fresh', 'telegram-notadigest'].map(name => mkdir(join(sdkDir, name), { recursive: true })));
  await symlink(join(sdkDir, otherType), join(sdkDir, `telegram-${'c'.repeat(64)}`));
  const past = new Date(Date.now() - 600_000);
  await utimes(join(sdkDir, oldStaging), past, past);
  launch.mockImplementationOnce(async (_cmd, _args, { cwd }) => {
    await mkdir(join(cwd, 'node_modules'));
    await writeFile(join(cwd, 'node_modules', 'sdk-marker'), '');
    return { success: true };
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await Promise.allSettled([loadBridgeSdk('telegram')]);
  } finally { log.mockRestore(); }
  const remaining = await readdir(sdkDir);
  expect(remaining).not.toContain(stale);
  expect(remaining).not.toContain(oldStaging);
  expect(remaining).toEqual(expect.arrayContaining([otherType, '.staging-fresh', 'telegram-notadigest', `telegram-${'c'.repeat(64)}`]));
  expect(remaining.filter(name => /^telegram-[0-9a-f]{64}$/.test(name))).toHaveLength(2);
  expect(await readdir(join(sdkDir, otherType))).toEqual([]);
});
