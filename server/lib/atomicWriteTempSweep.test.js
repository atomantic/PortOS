import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sweepAtomicWriteTemps } from './atomicWriteTempSweep.js';

const OLD = 'old.txt.1234.1000.123e4567-e89b-42d3-a456-426614174000.tmp';
const CURRENT = 'current.txt.9999.1000.123e4567-e89b-42d3-a456-426614174001.tmp';
const FRESH = 'fresh.txt.1234.1000.123e4567-e89b-42d3-a456-426614174002.tmp';

describe('sweepAtomicWriteTemps', () => {
  let root;
  let outside;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'portos-atomic-temp-sweep-'));
    outside = await mkdtemp(join(tmpdir(), 'portos-atomic-temp-outside-'));
  });

  afterEach(async () => {
    await Promise.all([rm(root, { recursive: true, force: true }), rm(outside, { recursive: true, force: true })]);
  });

  const createOld = async path => {
    await writeFile(path, 'fixture');
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await utimes(path, old, old);
  };

  it('removes old atomicWrite temps recursively while keeping young, current-pid, and unrelated temp files', async () => {
    const nested = join(root, 'cos', 'agents', 'fake-date', 'fake-agent');
    await mkdir(nested, { recursive: true });
    const oldRoot = join(root, OLD);
    const oldNested = join(nested, 'output.txt.1234.1000.123e4567-e89b-42d3-a456-426614174003.tmp');
    const fresh = join(root, FRESH);
    const current = join(root, CURRENT);
    const generic = join(root, 'other.tmp');
    await createOld(oldRoot);
    await createOld(oldNested);
    await Promise.all([writeFile(fresh, 'fixture'), writeFile(current, 'fixture'), writeFile(generic, 'fixture')]);
    const recent = new Date();
    await utimes(current, recent, recent);

    const removed = await sweepAtomicWriteTemps(root, { now: Date.now(), pid: 9999 });

    expect(removed).toBe(2);
    await expect(lstat(oldRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(oldNested)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(fresh)).resolves.toBeDefined();
    await expect(lstat(current)).resolves.toBeDefined();
    await expect(lstat(generic)).resolves.toBeDefined();
  });

  it('does not enter excluded code directories or symlinked directories', async () => {
    const excluded = join(root, 'node_modules');
    const repository = join(root, 'nested', 'clone');
    const gitMetadata = join(repository, '.git');
    const worktree = join(root, 'cos', 'worktrees', 'checkout');
    const pythonEnv = join(root, '.venv', 'lib', 'python');
    await mkdir(excluded, { recursive: true });
    await Promise.all([mkdir(gitMetadata, { recursive: true }), mkdir(worktree, { recursive: true }), mkdir(pythonEnv, { recursive: true })]);
    const nodeTemp = join(excluded, OLD);
    const repoTemp = join(repository, OLD);
    const gitTemp = join(gitMetadata, OLD);
    const worktreeTemp = join(worktree, OLD);
    const pythonTemp = join(pythonEnv, OLD);
    const outsideTemp = join(outside, OLD);
    await Promise.all([createOld(nodeTemp), createOld(repoTemp), createOld(gitTemp), createOld(worktreeTemp), createOld(pythonTemp), createOld(outsideTemp)]);
    await symlink(outside, join(root, 'linked'));

    const removed = await sweepAtomicWriteTemps(root, { now: Date.now(), pid: 9999 });

    expect(removed).toBe(0);
    await expect(lstat(nodeTemp)).resolves.toBeDefined();
    await expect(lstat(repoTemp)).resolves.toBeDefined();
    await expect(lstat(gitTemp)).resolves.toBeDefined();
    await expect(lstat(worktreeTemp)).resolves.toBeDefined();
    await expect(lstat(pythonTemp)).resolves.toBeDefined();
    await expect(lstat(outsideTemp)).resolves.toBeDefined();
    expect(await readdir(outside)).toContain(OLD);
  });

  it('does not follow a symlink when the data root itself is linked', async () => {
    const link = join(root, 'root-link');
    const old = join(outside, OLD);
    await createOld(old);
    await symlink(outside, link);

    const removed = await sweepAtomicWriteTemps(link, { now: Date.now(), pid: 9999 });

    expect(removed).toBe(0);
    await expect(lstat(old)).resolves.toBeDefined();
  });

  it('supports the one-minute non-recursive CoS state sweep', async () => {
    const remaining = join(root, OLD);
    await createOld(remaining);
    const nested = join(root, 'nested');
    await mkdir(nested);
    const nestedTemp = join(nested, OLD);
    await createOld(nestedTemp);

    const removed = await sweepAtomicWriteTemps(root, {
      now: Date.now(), pid: 9999, minAgeMs: 60_000, recursive: false,
      namePattern: /^old\.txt\./,
    });

    expect(removed).toBe(1);
    await expect(lstat(remaining)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(lstat(nestedTemp)).resolves.toBeDefined();
  });

  it('continues into sibling directories when one directory cannot be read', async () => {
    const inaccessible = join(root, 'inaccessible');
    await mkdir(inaccessible);
    const remaining = join(root, OLD);
    await createOld(remaining);

    const removed = await sweepAtomicWriteTemps(root, {
      now: Date.now(), pid: 9999,
      readDirectory: (directory, options) => directory === inaccessible
        ? Promise.reject(new Error('fixture read failure'))
        : readdir(directory, options),
    });

    expect(removed).toBe(1);
    await expect(lstat(remaining)).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
