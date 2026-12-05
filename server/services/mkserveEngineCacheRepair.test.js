import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { restorePinnedMkserveEngineCache } from './mkserveEngineCacheRepair.js';

const bytes = 'verified source';
const recipe = {
  sourcePath: 'fixture-source', workspaceName: 'fixture-workspace',
  digest: createHash('sha256').update('engine/api.py\0' + bytes + '\0').digest('hex'),
  coreFiles: [['api.py', bytes.length]],
};
let dataRoot, paths, request, cached, original, receipt;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), 'mkserve-repair-test-'));
  const work = join(dataRoot, 'bundle');
  paths = { work, build: join(work, 'cache'), source: join(work, 'source'), bundle: 'pinned', version: '1', revision: 'checkpoint' };
  const source = join(paths.source, recipe.sourcePath, 'engine');
  const cache = join(paths.build, recipe.workspaceName, 'engine');
  await Promise.all([mkdir(source, { recursive: true }), mkdir(cache, { recursive: true })]);
  cached = join(cache, 'api.py');
  original = join(work, 'portos-mind-engine-repair', 'original', 'engine', 'api.py');
  receipt = join(work, 'portos-mind-engine-repair', 'receipt.json');
  await Promise.all([writeFile(join(source, 'api.py'), bytes), writeFile(cached, 'broken')]);
  request = { dataRoot, paths, authorize: vi.fn(), operationId: 'receipt-1' };
});
afterEach(async () => { await rm(dataRoot, { recursive: true, force: true }); });

it('restores only verified engine files, preserves the original, and writes an exact receipt', async () => {
  const result = await restorePinnedMkserveEngineCache(request, recipe);
  expect(result).toMatchObject({ changed: true, runtimeVerified: false, originalPreserved: true, operationId: 'receipt-1' });
  expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual(result);
  expect(request.authorize).toHaveBeenCalledTimes(2);
  expect(await readFile(original, 'utf8')).toBe('broken');
  expect(await readFile(cached, 'utf8')).toBe(bytes);
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_ALREADY_ATTEMPTED' });
  await writeFile(cached, 'broken-again');
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_ALREADY_ATTEMPTED' });
  expect(await readFile(cached, 'utf8')).toBe('broken-again');
});

it('refuses changed source bytes or extra source files without creating its repair record', async () => {
  const source = join(paths.source, recipe.sourcePath, 'engine');
  await writeFile(join(source, 'api.py'), bytes.replace('v', 'x'));
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_UNVERIFIED' });
  await writeFile(join(source, 'api.py'), bytes);
  await writeFile(join(source, 'extra.py'), 'extra');
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_UNVERIFIED' });
  expect(request.authorize).not.toHaveBeenCalled();
  await expect(readFile(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('does not follow an outside workspace or replace a healthy cache', async () => {
  await writeFile(cached, bytes);
  await expect(restorePinnedMkserveEngineCache(request, recipe)).resolves.toMatchObject({ changed: false });
  await expect(readFile(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
  const workspace = join(paths.build, recipe.workspaceName);
  await rm(workspace, { recursive: true });
  await symlink(join(paths.source, recipe.sourcePath), workspace, 'dir');
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toMatchObject({ code: 'MKSERVE_REPAIR_UNVERIFIED' });
  expect(request.authorize).not.toHaveBeenCalled();
});

it('leaves the live cache untouched if the grant or runtime state changes before publication', async () => {
  request.authorize.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('grant revoked'));
  await expect(restorePinnedMkserveEngineCache(request, recipe)).rejects.toThrow('grant revoked');
  expect(await readFile(cached, 'utf8')).toBe('broken');
  await expect(readFile(receipt)).rejects.toMatchObject({ code: 'ENOENT' });
});
