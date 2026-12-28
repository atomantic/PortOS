import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describeCallableRuntime, installCallableAssets, readVerifiedCallableAsset, removeCallableAssets } from './callableRuntime.js';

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
  it('removes only the target directory inside allowedRoot and returns uninstalled status', async () => {
    const toolsDir = join(root, 'tools');
    const siblingDir = join(root, 'tools-sibling');
    const target = join(toolsDir, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1');
    const keepFile = join(toolsDir, 'keep.txt');
    await mkdir(target, { recursive: true });
    await mkdir(siblingDir, { recursive: true });
    await writeFile(join(target, 'marker'), 'installed');
    await writeFile(keepFile, 'keep');
    await writeFile(join(siblingDir, 'outside'), 'safe');

    await expect(removeCallableAssets({ target: toolsDir, allowedRoot: toolsDir })).rejects.toMatchObject({ status: 400 });
    await expect(removeCallableAssets({ target: join(toolsDir, 'callable-lipsync'), allowedRoot: toolsDir })).rejects.toMatchObject({ status: 400 });
    await expect(removeCallableAssets({ target: join(toolsDir, 'other-tool'), allowedRoot: toolsDir })).rejects.toMatchObject({ status: 400 });
    await expect(removeCallableAssets({ target: siblingDir, allowedRoot: toolsDir })).rejects.toMatchObject({ status: 400 });
    await expect(removeCallableAssets({ target: join(toolsDir, '..', 'tools-sibling'), allowedRoot: toolsDir })).rejects.toMatchObject({ status: 400 });
    expect(await readFile(join(siblingDir, 'outside'), 'utf8')).toBe('safe');

    const result = await removeCallableAssets({ target, allowedRoot: toolsDir });
    expect(result).toMatchObject({ installed: false, version: '0.9.0' });
    expect(await readdir(join(toolsDir, 'callable-lipsync'))).toEqual([]);
    expect(await readFile(keepFile, 'utf8')).toBe('keep');
    // Removing an already-absent target stays idempotent.
    expect(await removeCallableAssets({ target, allowedRoot: toolsDir })).toMatchObject({ installed: false, version: '0.9.0' });
  });
  it('refuses symlinked parent, symlinked target, dangling symlink, and symlinked tools root without deleting outside', async () => {
    if (process.platform === 'win32') return;
    const outside = join(root, 'outside');
    const outsideVersion = join(outside, 'tiny-0.9.0-ort-1.31.1');
    const sentinel = join(outsideVersion, 'sentinel.txt');
    await mkdir(outsideVersion, { recursive: true });
    await writeFile(sentinel, 'do-not-delete');

    // 1. Symlinked parent below tools: tools/callable-lipsync -> outside
    const toolsWithLinkParent = join(root, 'tools-link-parent');
    await mkdir(toolsWithLinkParent, { recursive: true });
    await symlink(outside, join(toolsWithLinkParent, 'callable-lipsync'));
    const linkedParentTarget = join(toolsWithLinkParent, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1');
    await expect(removeCallableAssets({ target: linkedParentTarget, allowedRoot: toolsWithLinkParent })).rejects.toMatchObject({ status: 400 });
    expect(await readFile(sentinel, 'utf8')).toBe('do-not-delete');

    // 2. Symlinked version target: tools/callable-lipsync/tiny-0.9.0-ort-1.31.1 -> outsideVersion
    const toolsWithLinkTarget = join(root, 'tools-link-target');
    await mkdir(join(toolsWithLinkTarget, 'callable-lipsync'), { recursive: true });
    const linkedTarget = join(toolsWithLinkTarget, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1');
    await symlink(outsideVersion, linkedTarget);
    await expect(removeCallableAssets({ target: linkedTarget, allowedRoot: toolsWithLinkTarget })).rejects.toMatchObject({ status: 400 });
    expect(await readFile(sentinel, 'utf8')).toBe('do-not-delete');

    // 3. Dangling symlink parent
    const toolsWithDanglingParent = join(root, 'tools-dangling-parent');
    await mkdir(toolsWithDanglingParent, { recursive: true });
    await symlink(join(root, 'does-not-exist'), join(toolsWithDanglingParent, 'callable-lipsync'));
    const danglingTarget = join(toolsWithDanglingParent, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1');
    await expect(removeCallableAssets({ target: danglingTarget, allowedRoot: toolsWithDanglingParent })).rejects.toMatchObject({ status: 400 });

    // 4. Symlinked tools root
    const realTools = join(root, 'real-tools');
    await mkdir(join(realTools, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1'), { recursive: true });
    await writeFile(join(realTools, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1', 'keep.txt'), 'safe');
    const linkedToolsRoot = join(root, 'linked-tools');
    await symlink(realTools, linkedToolsRoot);
    const targetUnderLinkedRoot = join(linkedToolsRoot, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1');
    await expect(removeCallableAssets({ target: targetUnderLinkedRoot, allowedRoot: linkedToolsRoot })).rejects.toMatchObject({ status: 400 });
    expect(await readFile(join(realTools, 'callable-lipsync', 'tiny-0.9.0-ort-1.31.1', 'keep.txt'), 'utf8')).toBe('safe');
  });
});
