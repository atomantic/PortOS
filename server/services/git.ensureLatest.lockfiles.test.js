import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdir, writeFile } from 'node:fs/promises';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { makePathsProxy } from '../lib/mockPathsDataRoot.js';
import { isDependencyReconcilePending } from '../../scripts/lib/dependencyReconcile.js';

const injected = vi.hoisted(() => ({ repo: null, data: `${process.env.TMPDIR || '/tmp'}/portos-reconcile-${process.pid}-${Date.now()}` }));
vi.mock('../lib/fileUtils.js', async (importOriginal) =>
  makePathsProxy(await importOriginal(), { dataRoot: () => injected.data, extraOverrides: () => ({ root: injected.repo }) }));

const ci = vi.hoisted(() => ({ origin: null, runs: null }));
vi.mock('../lib/gitRemote.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, getOriginInfo: (...args) => (ci.origin ? Promise.resolve(ci.origin) : actual.getOriginInfo(...args)) };
});
vi.mock('./github/github.js', async (importOriginal) => ({ ...await importOriginal(), execGh: async () => JSON.stringify(ci.runs) }));

const { ensureLatest } = await import('./git.js');

// A fast-forward of the PortOS source checkout onto new lockfiles must queue a
// dependency reconcile (#17511); a fast-forward that leaves them alone must not.
describe.skipIf(SKIP_HEAVY_INTEGRATION)('ensureLatest on the PortOS checkout', () => {
  let sandbox;
  afterEach(async () => {
    if (sandbox) await destroyGitSandbox(sandbox.scratch);
    sandbox = null;
    rmSync(injected.data, { recursive: true, force: true });
    ci.origin = null;
  });

  const advanceOrigin = async (file, body) => {
    sandbox = await makeGitSandbox({ origin: true });
    const { scratch, repo, origin } = sandbox;
    injected.repo = repo;
    rmSync(injected.data, { recursive: true, force: true });
    await writeFile(join(repo, 'package.json'), '{"version":"9.1.0"}\n');
    await execGit(['add', 'package.json'], repo);
    await execGit(['commit', '-m', 'example version'], repo);
    await execGit(['push', '-u', 'origin', 'main'], repo, { ignoreExitCode: true });
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await mkdir(join(other, file, '..'), { recursive: true });
    await writeFile(join(other, file), body);
    await execGit(['add', file], other);
    await execGit(['commit', '-m', 'origin change'], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    return repo;
  };

  it('queues a reconcile when the fast-forward changes a workspace lockfile', async () => {
    const repo = await advanceOrigin('server/package-lock.json', '{}\n');
    expect(await ensureLatest(repo)).toMatchObject({ success: true });
    expect(isDependencyReconcilePending(injected.data)).toBe(true);
  });

  it('does not queue one when the lockfiles are untouched', async () => {
    const repo = await advanceOrigin('notes.txt', 'hello\n');
    expect(await ensureLatest(repo)).toMatchObject({ success: true });
    expect(isDependencyReconcilePending(injected.data)).toBe(false);
  });

  it('moves the PortOS checkout no further than the newest commit CI passed', async () => {
    const repo = await advanceOrigin('notes.txt', 'hello\n');
    const other = join(sandbox.scratch, 'other');
    const head = async (dir) => (await execGit(['rev-parse', 'HEAD'], dir)).stdout.trim();
    const passed = await head(other);
    await execGit(['commit', '--allow-empty', '-m', 'not checked yet'], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    ci.origin = { hasOrigin: true, isGithub: true, owner: 'example', repo: 'portos' };
    ci.runs = { total_count: 1, workflow_runs: [{ head_sha: passed }] };

    expect(await ensureLatest(repo)).toMatchObject({ success: true });
    expect(await head(repo)).toBe(passed);
    expect(await ensureLatest(repo)).toMatchObject({ success: true, skipped: 'waiting-for-ci' });
    ci.runs = { message: 'unreadable' };
    expect((await ensureLatest(repo)).skipped).toMatch(/^ci-check-unavailable/);
    expect(await head(repo)).toBe(passed);
  });

  it.each([
    ['a commit that marks a breaking change', ['feat!: retire the example card'], /^breaking-change/],
    ['a major release', ['release', '{"version":"10.0.0"}\n'], /^major-release/],
  ])('leaves %s to the update page', async (_, [message, manifest], skipped) => {
    const repo = await advanceOrigin('notes.txt', 'hello\n');
    const other = join(sandbox.scratch, 'other');
    const head = async () => (await execGit(['rev-parse', 'HEAD'], repo)).stdout.trim();
    const before = await head();
    if (manifest) await writeFile(join(other, 'package.json'), manifest);
    await execGit(['commit', '-a', '--allow-empty', '-m', message], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    expect(await ensureLatest(repo)).toMatchObject({ success: true, skipped: expect.stringMatching(skipped) });
    expect(await head()).toBe(before);
  });
});
