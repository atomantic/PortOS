import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeCallableRuntime, installCallableAssets, readVerifiedCallableAsset } from './callableRuntime.js';

let root;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'callable-runtime-test-')); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

describe('optional Callable runtime', () => {
  it('has no default install or unknown asset surface', async () => {
    expect(await describeCallableRuntime(root)).toMatchObject({ installed: false, version: '0.9.0' });
    await expect(readVerifiedCallableAsset(root, '../private.txt')).rejects.toMatchObject({ status: 404 });
    await expect(readVerifiedCallableAsset(root, 'constructor')).rejects.toMatchObject({ status: 404 });
    expect(await readdir(root)).toEqual([]);
  });
  it('verifies exact file size and digest and refuses symlink files', async () => {
    const name = 'onnxruntime-LICENSE';
    const bytes = await readFile(new URL('../../lib/voice/callableNotices/' + name, import.meta.url));
    const target = join(root, name);
    await writeFile(target, bytes);
    expect(await readVerifiedCallableAsset(root, name)).toEqual(bytes);
    const tampered = Buffer.from(bytes);
    tampered[0] ^= 1;
    await writeFile(target, tampered);
    await expect(readVerifiedCallableAsset(root, name)).rejects.toMatchObject({ status: 503 });
    await rm(target);
    await writeFile(join(root, 'actual'), bytes);
    if (process.platform !== 'win32') {
      await symlink(join(root, 'actual'), target);
      await expect(readVerifiedCallableAsset(root, name)).rejects.toMatchObject({ status: 404 });
    }
  });
  it('rejects tampered download before archive parsing and preserves any prior install', async () => {
    const base = join(root, 'runtime');
    const target = join(base, 'version');
    await mkdir(target, { recursive: true });
    await writeFile(join(target, 'marker'), 'old runtime');
    const fetchImpl = vi.fn(async () => new Response('untrusted bytes'));
    await expect(installCallableAssets({ fetchImpl, base, target })).rejects.toMatchObject({ status: 502 });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      'https://registry.npmjs.org/callable-lipsync/-/callable-lipsync-0.9.0.tgz',
      expect.objectContaining({ redirect: 'error' }),
    );
    expect(await readdir(base)).toEqual(['version']);
    expect(await readFile(join(target, 'marker'), 'utf8')).toBe('old runtime');
  });
});
