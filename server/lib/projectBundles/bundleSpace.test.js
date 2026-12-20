import { expect, it } from 'vitest';
import { assertBundleSpace, bundleSpaceReserve } from './bundleSpace.js';
import { stableImportId } from './stableImportId.js';
import { tmpdir } from 'node:os';

const MIB = 1024 * 1024;

it('reserves the larger of 256 MiB and 5% of free space', () => {
  expect(bundleSpaceReserve(0)).toBe(256 * MIB);
  expect(bundleSpaceReserve(1024 ** 3)).toBe(256 * MIB);
  expect(bundleSpaceReserve(100 * 1024 ** 3)).toBe(Math.floor(100 * 1024 ** 3 * 0.05));
});

it('refuses a size no volume can hold with BUNDLE_NO_SPACE and accepts a trivial one', async () => {
  await expect(assertBundleSpace(tmpdir(), Number.MAX_SAFE_INTEGER, 'No room')).rejects.toMatchObject({ code: 'BUNDLE_NO_SPACE', status: 507, message: 'No room' });
  await expect(assertBundleSpace(tmpdir(), 0, 'No room')).resolves.toBeUndefined();
});

it('derives stable UUIDv5-shaped ids that vary with every input', () => {
  const id = stableImportId('portos-fictional-v1', 'install-a', 'hash-a');
  expect(id('project')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(id('project')).toBe(stableImportId('portos-fictional-v1', 'install-a', 'hash-a')('project'));
  expect(id('project')).toBe(id('project', ''));
  const variants = [id('video'), id('project', 'source'), stableImportId('portos-other-v1', 'install-a', 'hash-a')('project'),
    stableImportId('portos-fictional-v1', 'install-b', 'hash-a')('project'), stableImportId('portos-fictional-v1', 'install-a', 'hash-b')('project')];
  expect(new Set([id('project'), ...variants]).size).toBe(6);
});
