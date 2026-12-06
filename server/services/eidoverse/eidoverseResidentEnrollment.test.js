import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_RESIDENT_REGISTRY, digestResidentValue } from '../../lib/eidoverse/eidoverseManagedResident.js';
import { provisionManagedResident } from './eidoverseResidentEnrollment.js';

describe('managed resident enrollment transaction', () => {
  let root;
  let localPath;
  let registryPath;
  let fixture;
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'eido-resident-test-'));
    localPath = join(root, 'private.json');
    registryPath = join(root, MANAGED_RESIDENT_REGISTRY);
    fixture = { root, localPath, world: 'fixture-yard', name: 'Orchard', verifyIdentity: vi.fn(async () => ({ actor: 'u-aaaaaaaaaaaaaaaaaaaa', name: 'Orchard' })) };
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));
  const read = async (path) => JSON.parse(await readFile(path, 'utf8'));

  it('publishes a single scoped digest and returns no secret or role', async () => {
    const result = await provisionManagedResident(fixture);
    expect(result).toEqual({ success: true, world: 'fixture-yard', name: 'Orchard', actor: 'u-aaaaaaaaaaaaaaaaaaaa', roleGranted: false });
    const local = await read(localPath);
    const record = await read(registryPath);
    expect(local.active).toBe(true);
    expect(record).toEqual({ v: 1, name: 'Orchard', world: 'fixture-yard', id: local.id, sha256: digestResidentValue(local.token) });
    expect(JSON.stringify(record)).not.toContain(local.token);
    expect(await provisionManagedResident(fixture)).toEqual(result);
    expect(await read(localPath)).toEqual(local);
    await expect(provisionManagedResident({ ...fixture, world: 'unrelated-world' })).rejects.toMatchObject({ code: 'EIDOVERSE_RESIDENT_CONNECT_REFUSED' });
  });

  it('never overwrites an independent enrollment', async () => {
    const prior = { v: 1, id: 'existing', world: 'already-enabled', name: 'Other', sha256: 'fixture-digest' };
    await writeFile(registryPath, JSON.stringify(prior), { mode: 0o600 });
    await expect(provisionManagedResident(fixture)).rejects.toMatchObject({ code: 'EIDOVERSE_RESIDENT_CONNECT_REFUSED' });
    expect(await read(registryPath)).toEqual(prior);
    await expect(readFile(localPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('resumes an incomplete activation but never undoes a revocation', async () => {
    fixture.verifyIdentity.mockRejectedValueOnce(new Error('runtime unavailable'));
    await expect(provisionManagedResident(fixture)).rejects.toThrow('runtime unavailable');
    const { active, ...pending } = await read(localPath);
    expect(active).toBe(false);
    await provisionManagedResident(fixture);
    expect(await read(localPath)).toEqual({ ...pending, active: true });
    await rm(registryPath);
    await expect(provisionManagedResident(fixture)).rejects.toMatchObject({ code: 'EIDOVERSE_RESIDENT_CONNECT_REFUSED' });
    await expect(readFile(registryPath)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
