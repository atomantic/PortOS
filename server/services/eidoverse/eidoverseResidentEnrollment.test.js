import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MANAGED_RESIDENT_REGISTRY, digestResidentValue } from '../../lib/eidoverse/eidoverseManagedResident.js';
import { ensureManagedResidentEnrolled, provisionManagedResident, selectedWorldSave } from './eidoverseResidentEnrollment.js';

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
  it('founds an absent world for the resident account before verifying it', async () => {
    const order = [];
    const foundWorld = vi.fn(async (account) => {
      order.push('found');
      // The runtime resolves the account from the published digest when it restarts.
      expect((await read(registryPath)).world).toBe('fixture-yard');
      expect((await read(localPath)).active).toBe(false);
      return account;
    });
    fixture.verifyIdentity.mockImplementation(async () => { order.push('verify'); return { actor: 'u-aaaaaaaaaaaaaaaaaaaa', name: 'Orchard' }; });
    await provisionManagedResident({ ...fixture, foundWorld });
    const local = await read(localPath);
    expect(foundWorld).toHaveBeenCalledWith(`agent:token:portos-resident/${local.id}`);
    expect(order).toEqual(['found', 'verify']);
    expect(local.active).toBe(true);
  });

  it('leaves the resident inactive when founding fails, and resumes without refounding', async () => {
    const foundWorld = vi.fn(async () => { throw new Error('found refused'); });
    await expect(provisionManagedResident({ ...fixture, foundWorld })).rejects.toThrow('found refused');
    expect((await read(localPath)).active).toBe(false);
    expect(fixture.verifyIdentity).not.toHaveBeenCalled();
    await provisionManagedResident(fixture);
    expect((await read(localPath)).active).toBe(true);
  });
});

describe('automatic resident enrollment', () => {
  let root, localPath;
  const readConfig = async () => ({ world: 'fixture-yard' });
  const refused = (message, retryable = false) => Object.assign(new Error(message), { code: 'EIDOVERSE_RESIDENT_CONNECT_REFUSED', ...(retryable && { retryable }) });
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'eido-auto-enroll-test-'));
    localPath = join(root, 'private.json');
  });
  afterEach(async () => rm(root, { recursive: true, force: true }));

  it('reports an active enrollment for the selected world without reconnecting', async () => {
    await writeFile(localPath, JSON.stringify({ v: 1, world: 'fixture-yard', name: 'Orchard', id: 'a'.repeat(32), token: `portos-resident-1.${'b'.repeat(64)}`, active: true }), { mode: 0o600 });
    const connect = vi.fn();
    expect(await ensureManagedResidentEnrolled({ connect, readConfig, localPath })).toEqual({ status: 'already' });
    expect(connect).not.toHaveBeenCalled();
  });

  it('enrolls the configured world', async () => {
    const connect = vi.fn(async () => ({ success: true }));
    expect(await ensureManagedResidentEnrolled({ connect, readConfig, localPath })).toEqual({ status: 'enrolled' });
    expect(connect).toHaveBeenCalledWith('fixture-yard');
  });

  it('turns a refusal into a quiet not-ready result', async () => {
    const connect = vi.fn(async () => { throw refused('Update the managed Eidoverse runtime first.'); });
    expect(await ensureManagedResidentEnrolled({ connect, readConfig, localPath, waitMs: 1000, intervalMs: 1 }))
      .toEqual({ status: 'not-ready', reason: 'Update the managed Eidoverse runtime first.' });
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it('waits a bounded time for a runtime that is still starting', async () => {
    const connect = vi.fn()
      .mockRejectedValueOnce(refused('Start the runtime.', true))
      .mockResolvedValueOnce({ success: true });
    expect(await ensureManagedResidentEnrolled({ connect, readConfig, localPath, waitMs: 1000, intervalMs: 1 })).toEqual({ status: 'enrolled' });
    const stuck = vi.fn(async () => { throw refused('Start the runtime.', true); });
    expect(await ensureManagedResidentEnrolled({ connect: stuck, readConfig, localPath, waitMs: 0, intervalMs: 1 }))
      .toMatchObject({ status: 'not-ready' });
  });

  it('rethrows unexpected failures', async () => {
    const connect = vi.fn(async () => { throw new Error('disk failure'); });
    await expect(ensureManagedResidentEnrolled({ connect, readConfig, localPath })).rejects.toThrow('disk failure');
  });
});

describe('selected world save', () => {
  let root;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'eido-save-test-')); });
  afterEach(async () => rm(root, { recursive: true, force: true }));
  const world = async (files) => {
    const dir = join(root, 'fixture-yard');
    await mkdir(dir);
    for (const name of files) await writeFile(join(dir, name), '{}');
    return dir;
  };

  it('founds only a world with nothing to convert or keep', async () => {
    expect(await selectedWorldSave(join(root, 'fixture-yard'))).toBe('absent');
    expect(await selectedWorldSave(await world([]))).toBe('absent');
  });

  it('uses a current save', async () => {
    expect(await selectedWorldSave(await world(['world.jsonl']))).toBe('current');
  });

  it.each([
    ['a legacy save', ['log.jsonl', 'snapshot.json']],
    ['an interrupted conversion', ['world.jsonl', 'translation.lock']],
    ['a conversion lock alone', ['translation.lock']],
  ])('never founds over %s', async (_label, files) => {
    expect(await selectedWorldSave(await world(files))).toBe('other');
  });

  it('refuses a file where the world folder belongs', async () => {
    await writeFile(join(root, 'fixture-yard'), 'not a world');
    expect(await selectedWorldSave(join(root, 'fixture-yard'))).toBe('other');
  });
});
