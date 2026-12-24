import { describe, it, expect, afterEach } from 'vitest';
import { writeFile, utimes, access } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { ensureLatest } from './git.js';

// A killed git leaves refs/remotes/origin/<branch>.lock behind. git reports it
// as `error: cannot lock ref` (no `fatal`), so the pre-task pull must not
// mistake the failed fetch for "up to date" (#25206).
describe.skipIf(SKIP_HEAVY_INTEGRATION)('ensureLatest with an abandoned origin ref lock', () => {
  let sandbox;
  afterEach(async () => {
    if (sandbox) await destroyGitSandbox(sandbox.scratch);
    sandbox = null;
  });

  const setup = async (lockAgeMs) => {
    sandbox = await makeGitSandbox({ origin: true });
    const { scratch, repo, origin } = sandbox;
    await execGit(['push', '-u', 'origin', 'main'], repo, { ignoreExitCode: true });
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await writeFile(join(other, 'notes.txt'), 'hello\n');
    await execGit(['add', 'notes.txt'], other);
    await execGit(['commit', '-m', 'origin change'], other);
    await execGit(['push', 'origin', 'HEAD:main'], other);
    const lock = join(repo, '.git', 'refs', 'remotes', 'origin', 'main.lock');
    await writeFile(lock, '');
    const when = new Date(Date.now() - lockAgeMs);
    await utimes(lock, when, when);
    return { repo, origin, lock };
  };
  const exists = (p) => access(p).then(() => true, () => false);
  const head = async (dir) => (await execGit(['rev-parse', 'HEAD'], dir)).stdout.trim();

  it('clears an abandoned lock and fast-forwards', async () => {
    const { repo, origin, lock } = await setup(60 * 60 * 1000);
    const result = await ensureLatest(repo);
    expect(result).toMatchObject({ success: true });
    expect(result.upToDate).toBeUndefined();
    expect(await exists(lock)).toBe(false);
    expect(await head(repo)).toBe((await execGit(['rev-parse', 'main'], origin)).stdout.trim());
  });

  it('reports a fetch failure and keeps a young lock', async () => {
    const { repo, lock } = await setup(1000);
    const result = await ensureLatest(repo);
    expect(result).toMatchObject({ success: false });
    expect(result.error).toContain('fetch failed');
    expect(await exists(lock)).toBe(true);
  });
});
