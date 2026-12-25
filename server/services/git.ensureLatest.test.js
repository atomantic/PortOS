import { describe, it as vitestIt, expect, afterEach } from 'vitest';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { ownTestBodies } from '../lib/mockPathsDataRoot.js';
import { ensureLatest } from './git.js';

// Real git: the regressions here are git's own on-disk rebase state
// (`.git/rebase-merge`) and what `reset`/`rebase --abort` do to it.
describe.skipIf(SKIP_HEAVY_INTEGRATION)('ensureLatest on a shared checkout', () => {
  const owned = ownTestBodies(vitestIt);
  const it = owned.it;
  let sandbox;
  afterEach(async () => {
    // Fail-fast can finish Vitest's wrapper during allocation or a Git child.
    try {
      await owned.drain();
    } finally {
      if (sandbox) await destroyGitSandbox(sandbox.scratch);
      sandbox = null;
    }
  });

  const commitFile = async (repo, file, body, msg) => {
    await mkdir(dirname(join(repo, file)), { recursive: true });
    await writeFile(join(repo, file), body);
    await execGit(['add', '--', `:(literal)${file}`], repo);
    await execGit(['commit', '-m', msg], repo);
  };

  // origin and the local checkout each commit a different body to `file`.
  const diverge = async (file) => {
    sandbox = await makeGitSandbox({ origin: true });
    const { scratch, repo, origin } = sandbox;
    await execGit(['push', '-u', 'origin', 'main'], repo, { ignoreExitCode: true });
    const other = join(scratch, 'other');
    await execGit(['clone', origin, other], scratch);
    await execGit(['config', 'user.email', 'agent@example.com'], other);
    await execGit(['config', 'user.name', 'Example Agent'], other);
    await commitFile(other, file, '{"from":"origin"}\n', 'origin change');
    await execGit(['push', 'origin', 'HEAD:main'], other);
    await commitFile(repo, file, '{"from":"local"}\n', 'local change');
    return repo;
  };

  const rebaseDirExists = (repo) => existsSync(join(repo, '.git', 'rebase-merge'));
  const head = async (repo, ref = 'HEAD') => (await execGit(['rev-parse', ref], repo)).stdout.trim();
  const incoming = 'new remote content\n';
  const prepareBehind = async path => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo } = sandbox;
    const before = await head(repo);
    await commitFile(repo, path, incoming, 'advance upstream');
    const remote = await head(repo);
    await execGit(['push', 'origin', 'main'], repo);
    await execGit(['reset', '--hard', before], repo);
    await mkdir(dirname(join(repo, path)), { recursive: true });
    return { repo, before, remote };
  };

  for (const path of ['initial.txt', 'nested/[added].txt']) {
    it(`fast-forwards with remote-identical dirt at ${path}`, async () => {
      const { repo, remote } = await prepareBehind(path);
      await writeFile(join(repo, path), incoming);

      expect(await ensureLatest(repo)).toMatchObject({ success: true, branch: 'main', conflict: false });
      expect(await head(repo)).toBe(remote);
      expect(await readFile(join(repo, path), 'utf8')).toBe(incoming);
      expect((await execGit(['status', '--porcelain'], repo)).stdout).toBe('');
    });
  }

  for (const kind of ['unstaged user bytes', 'staged incoming bytes']) {
    it(`skips and preserves ${kind}`, async () => {
      const path = 'initial.txt';
      const { repo, before } = await prepareBehind(path);
      const staged = kind === 'staged incoming bytes';
      const bytes = Buffer.from(staged ? incoming : 'unfinished\0edit\r\n');
      await writeFile(join(repo, path), bytes);
      if (staged) await execGit(['add', '--', path], repo);
      const index = await head(repo, `:${path}`);

      expect(await ensureLatest(repo)).toMatchObject({ skipped: 'dirty-working-tree', behind: 1, dirtyPaths: [path] });
      expect(await head(repo)).toBe(before);
      expect(await head(repo, `:${path}`)).toBe(index);
      expect(await readFile(join(repo, path))).toEqual(bytes);
    });
  }

  const executableModeTest = process.platform === 'win32' ? vitestIt.skip : it;
  executableModeTest('preserves local executable mode that differs from the incoming blob', async () => {
    const path = 'initial.txt';
    const { repo, before } = await prepareBehind(path);
    await writeFile(join(repo, path), incoming);
    await chmod(join(repo, path), 0o755);

    expect(await ensureLatest(repo)).toMatchObject({ skipped: 'dirty-working-tree', behind: 1, dirtyPaths: [path] });
    expect(await head(repo)).toBe(before);
    expect((await execGit(['diff', '--summary'], repo)).stdout).toContain('mode change 100644 => 100755');
  });

  it('does not advance a pinned detached checkout before an agent runs', async () => {
    sandbox = await makeGitSandbox({ origin: true });
    const { repo } = sandbox;
    const pinned = (await execGit(['rev-parse', 'HEAD'], repo)).stdout.trim();
    await commitFile(repo, 'new-release.txt', 'new version\n', 'advance upstream');
    await execGit(['push', '-u', 'origin', 'main'], repo);
    await execGit(['remote', 'set-head', 'origin', 'main'], repo);
    await execGit(['switch', '--detach', pinned], repo);

    const result = await ensureLatest(repo);
    expect((await execGit(['rev-parse', 'HEAD'], repo)).stdout.trim()).toBe(pinned);
    expect(existsSync(join(repo, 'new-release.txt'))).toBe(false);
    expect(result).toMatchObject({ success: true, skipped: 'detached-head' });

    await execGit(['branch', '-f', 'main', pinned], repo);
    await execGit(['switch', 'main'], repo);
    expect(await ensureLatest(repo)).toMatchObject({ success: true, branch: 'main' });
    expect(existsSync(join(repo, 'new-release.txt'))).toBe(true);
  });

  it('serializes concurrent pulls so neither trips over (or aborts) the other\'s rebase', async () => {
    const repo = await diverge('notes.txt');
    const results = await Promise.all([ensureLatest(repo), ensureLatest(repo), ensureLatest(repo)]);
    for (const r of results) {
      expect(r.conflict).toBe(true);
      expect(r.error).not.toMatch(/rebase-merge directory/);
      expect(r.error).not.toMatch(/hint:/);
      expect(r.error).toMatch(/CONFLICT|could not apply|already in progress/);
    }
    expect(rebaseDirExists(repo)).toBe(true);
  });

  it('preserves conflicting PortOS-owned commits for explicit recovery', async () => {
    const repo = await diverge('.quality.json');
    const before = (await execGit(['rev-parse', 'HEAD'], repo)).stdout.trim();
    expect(await ensureLatest(repo)).toMatchObject({ success: false, conflict: true, error: expect.stringContaining('preserved') });
    expect((await execGit(['rev-parse', 'refs/heads/main'], repo)).stdout.trim()).toBe(before);
    expect(rebaseDirExists(repo)).toBe(true);
  });

  it('keeps local commits that touch anything besides PortOS-owned files', async () => {
    const repo = await diverge('.quality.json');
    await commitFile(repo, 'src.txt', 'user work\n', 'user work');
    const before = (await execGit(['rev-parse', 'HEAD'], repo)).stdout.trim();
    const r = await ensureLatest(repo);
    expect(r.conflict).toBe(true);
    expect((await execGit(['rev-parse', 'refs/heads/main'], repo)).stdout.trim()).toBe(before);
  });

  it('leaves someone else\'s in-progress rebase alone', async () => {
    const repo = await diverge('notes.txt');
    await execGit(['fetch', 'origin'], repo);
    await execGit(['rebase', 'origin/main'], repo, { ignoreExitCode: true });
    expect(rebaseDirExists(repo)).toBe(true);
    const r = await ensureLatest(repo);
    expect(r.conflict).toBe(true);
    expect(r.error).toMatch(/already in progress/);
    expect(rebaseDirExists(repo)).toBe(true);
  });

  it('fast-forwards when allowRebase is false and skips diverged or mid-rebase checkouts without rebasing', async () => {
    const { repo, remote } = await prepareBehind('initial.txt');
    expect(await ensureLatest(repo, { allowRebase: false })).toMatchObject({ success: true, branch: 'main', conflict: false });
    expect(await head(repo)).toBe(remote);
    await destroyGitSandbox(sandbox.scratch);
    sandbox = null;

    const divergedRepo = await diverge('notes.txt');
    const before = await head(divergedRepo);
    expect(await ensureLatest(divergedRepo, { allowRebase: false })).toMatchObject({
      success: true, branch: 'main', conflict: false, skipped: 'diverged'
    });
    expect(await head(divergedRepo)).toBe(before);
    expect(rebaseDirExists(divergedRepo)).toBe(false);

    await execGit(['rebase', 'origin/main'], divergedRepo, { ignoreExitCode: true });
    expect(rebaseDirExists(divergedRepo)).toBe(true);
    expect(await ensureLatest(divergedRepo, { allowRebase: false })).toMatchObject({
      success: true, branch: 'HEAD', conflict: false, skipped: 'rebase-in-progress'
    });
  });
});
