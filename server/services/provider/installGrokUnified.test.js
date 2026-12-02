import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installGrokUnified } from './installGrokUnified.js';
import { GROK_UNIFIED_FEED, grokUnifiedTarget } from '../../lib/grokUnifiedRuntime.js';

const TARGET = 'macos-aarch64';
const OBJECT = 'agent-host-2.0.5-macos-aarch64';
const BANNER = 'grok 2.0.5 (d7d7ffad0170, public 1.0.96) [unified]';
const BIN = Buffer.from('native binary fixture');
const SHA = createHash('sha256').update(BIN).digest('hex');

describe('Grok Unified binary installation', () => {
  let dir;
  let destination;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'portos-grok-unified-'));
    destination = join(dir, 'grok');
  });
  afterEach(async () => rm(dir, { recursive: true, force: true }));

  const feed = ({ binary = BIN, version = '2.0.5', checksum = `${SHA}  ${OBJECT}` } = {}) =>
    vi.fn(async (url) => new Response(url.endsWith('/latest') ? version : url.endsWith('.sha256') ? checksum : binary));
  const install = (options) => installGrokUnified({ destination, target: TARGET, log: () => {}, ...options });

  it('publishes a verified executable atomically and does not redownload it on repeat', async () => {
    const fetchImpl = feed();
    const probe = vi.fn(async (path, args) => {
      expect(await readFile(path)).toEqual(BIN);
      expect(args).toEqual(['--version']);
      return BANNER;
    });
    await expect(install({ fetchImpl, probe })).resolves.toBe('2.0.5');
    expect(await readFile(destination)).toEqual(BIN);
    expect(await readdir(dir)).toEqual(['grok']);
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual(['latest', `${OBJECT}.sha256`, OBJECT].map(path => `${GROK_UNIFIED_FEED}/${path}`));
    fetchImpl.mockClear();
    await expect(install({ fetchImpl, probe })).resolves.toBe('2.0.5');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['bad checksum', { binary: Buffer.from('wrong') }, BANNER, /SHA-256/, false],
    ['bad version metadata', { version: '../../install.sh' }, BANNER, /release version/, false],
    ['checksum for a different binary', { checksum: `${SHA}  wrong-file` }, BANNER, /release checksum/, false],
    ['wrong executable version', {}, 'grok 2.0.6 (abc) [unified]', /expected unified version/, true],
  ])('keeps the existing install on %s', async (_name, fixture, banner, error, shouldRun) => {
    await writeFile(destination, 'old unchanged');
    const probe = vi.fn(async () => banner);
    await expect(install({ fetchImpl: feed(fixture), probe })).rejects.toThrow(error);
    expect(probe.mock.calls.length).toBe(shouldRun ? 1 : 0);
    expect(await readFile(destination, 'utf8')).toBe('old unchanged');
    expect(await readdir(dir)).toEqual(['grok']);
  });

  it('refuses to download a release that changed since review', async () => {
    await writeFile(destination, 'old unchanged');
    const fetchImpl = feed();
    await expect(install({ fetchImpl, expectedVersion: '2.0.4' })).rejects.toThrow('release changed');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(await readFile(destination, 'utf8')).toBe('old unchanged');
  });

  it('cancels during verification without publishing', async () => {
    const controller = new AbortController();
    const probe = async () => { controller.abort(); return BANNER; };
    await expect(install({ fetchImpl: feed(), probe, signal: controller.signal })).rejects.toThrow();
    expect(await readdir(dir)).toEqual([]);
  });

  it('selects only documented native targets', () => {
    expect(grokUnifiedTarget('darwin', 'arm64')).toBe(TARGET);
    expect(grokUnifiedTarget('linux', 'x64')).toBe('linux-x86_64');
    expect(grokUnifiedTarget('win32', 'x64')).toBeNull();
  });
});
