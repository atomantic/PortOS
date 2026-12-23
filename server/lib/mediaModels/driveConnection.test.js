import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { isOnMissingDrive } from './driveConnection.js';

let root;
beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'portos-drive-'));
  await mkdir(join(root, 'connected'));
  // 'junction' needs no extra rights on Windows and is ignored elsewhere.
  await symlink(join(root, 'connected'), join(root, 'link'), 'junction');
  await symlink(join(root, 'unplugged'), join(root, 'broken-link'), 'junction');
});
afterAll(() => rm(root, { recursive: true, force: true }));

it('tells a folder nobody created from one whose drive is away', async () => {
  await expect(isOnMissingDrive(join(root, 'connected'))).resolves.toBe(false);
  await expect(isOnMissingDrive(join(root, 'never-created', 'hub'))).resolves.toBe(false);
  await expect(isOnMissingDrive(join(root, 'link', 'never-created'))).resolves.toBe(false);
  await expect(isOnMissingDrive(join(root, 'broken-link', 'hub'))).resolves.toBe(true);
});

it.runIf(process.platform === 'darwin')('recognizes a volume that is not attached', async () => {
  await expect(isOnMissingDrive('/Volumes/Example drive that is away/hub')).resolves.toBe(true);
});
