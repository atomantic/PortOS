import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../.githooks/pre-push', import.meta.url));
const ZERO_SHA1 = '0'.repeat(40);
const ZERO_SHA256 = '0'.repeat(64);
const REMOTE_OID = '2'.repeat(40);

const roots = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const shellTest = process.platform === 'win32' ? it.skip : it;

describe('.githooks/pre-push static contract', () => {
  it('uses POSIX sh without bash-only pipefail and invokes node scripts/pregate.js directly', () => {
    const raw = readFileSync(HOOK, 'utf8');
    const lines = raw.split('\n');
    expect(lines[0]).toBe('#!/bin/sh');
    const executable = lines.filter((line) => !/^\s*#/.test(line)).join('\n');
    expect(executable).not.toContain('pipefail');
    expect(executable).not.toMatch(/publish-client-build|npm run build|npm run pregate|npm test|vitest/);
    expect(executable).toContain('git rev-parse --show-toplevel');
    expect(executable).toContain('node scripts/pregate.js');
  });

  shellTest('is committed with executable permissions on POSIX', () => {
    expect(statSync(HOOK).mode & 0o111).not.toBe(0);
  });
});

describe('.githooks/pre-push in a real repository', () => {
  function gitExec(cwd, args, env = {}) {
    return spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  }

  const readRun = logFile => {
    const run = JSON.parse(readFileSync(logFile, 'utf8'));
    return { ...run, root: realpathSync(run.root) };
  };

  function setupGitRepos() {
    const base = makeTempDir('portos-prepush-git-');
    const remote = join(base, 'remote.git');
    const primary = join(base, 'primary');
    mkdirSync(remote);
    mkdirSync(primary);

    execFileSync('git', ['init', '--bare', '-q', remote]);
    execFileSync('git', ['init', '-q', '-b', 'main', primary]);
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: primary });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: primary });
    execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: primary });
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: primary });

    mkdirSync(join(primary, '.githooks'), { recursive: true });
    mkdirSync(join(primary, 'scripts'), { recursive: true });
    copyFileSync(HOOK, join(primary, '.githooks', 'pre-push'));
    chmodSync(join(primary, '.githooks', 'pre-push'), 0o755);

    // Minimal pregate stub that records its checkout and inherited Git variables and honors PREGATE_STUB_EXIT.
    writeFileSync(join(primary, 'scripts', 'pregate.js'), [
      "import { appendFileSync } from 'node:fs';",
      "import { dirname, join } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      "const root = join(dirname(fileURLToPath(import.meta.url)), '..');",
      "if (process.env.PREGATE_LOG) appendFileSync(process.env.PREGATE_LOG, JSON.stringify({ root, git: Object.keys(process.env).filter(name => /^GIT_(DIR|INDEX_FILE|SSH_COMMAND|ASKPASS|CONFIG_PARAMETERS)$/.test(name)).sort() }));",
      "process.exit(Number(process.env.PREGATE_STUB_EXIT || '0'));",
    ].join('\n'));

    execFileSync('git', ['add', '.'], { cwd: primary });
    execFileSync('git', ['commit', '-q', '-m', 'initial'], { cwd: primary });
    return { base, remote, primary };
  }

  shellTest('blocks failing push, allows passing push, skips delete-only push, and supports --no-verify', () => {
    const { base, primary } = setupGitRepos();
    const logFile = join(base, 'pregate.log');

    // Failing pregate aborts push
    const failPush = gitExec(primary, ['push', '-u', 'origin', 'main'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '1',
    });
    expect(failPush.status).not.toBe(0);
    expect(readRun(logFile).root).toBe(realpathSync(primary));

    // Passing pregate completes push
    writeFileSync(logFile, '');
    const passPush = gitExec(primary, ['push', '-u', 'origin', 'main'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '0',
    });
    expect(passPush.status, passPush.stderr).toBe(0);
    expect(readRun(logFile).root).toBe(realpathSync(primary));

    // Push a feature branch, then delete it on remote — delete skips pregate even when stub would fail
    execFileSync('git', ['checkout', '-q', '-b', 'feature-delete'], { cwd: primary });
    writeFileSync(join(primary, 'note.txt'), 'hello\n');
    execFileSync('git', ['add', 'note.txt'], { cwd: primary });
    execFileSync('git', ['commit', '-q', '-m', 'feat'], { cwd: primary });
    expect(gitExec(primary, ['push', '-u', 'origin', 'feature-delete'], { PREGATE_STUB_EXIT: '0' }).status).toBe(0);

    writeFileSync(logFile, '');
    const delPush = gitExec(primary, ['push', 'origin', '--delete', 'feature-delete'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '1',
    });
    expect(delPush.status, delPush.stderr).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toBe('');

    // --no-verify bypasses pregate
    writeFileSync(join(primary, 'note.txt'), 'bypass\n');
    execFileSync('git', ['add', 'note.txt'], { cwd: primary });
    execFileSync('git', ['commit', '-q', '-m', 'bypass'], { cwd: primary });
    const bypassPush = gitExec(primary, ['push', '--no-verify', 'origin', 'feature-delete'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '1',
    });
    expect(bypassPush.status, bypassPush.stderr).toBe(0);
    expect(readFileSync(logFile, 'utf8')).toBe('');
  });

  shellTest('skips pregate only when every ref update is a deletion, in either object format', () => {
    const { base, primary } = setupGitRepos();
    const logFile = join(base, 'pregate.log');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: primary, encoding: 'utf8' }).trim();
    const runHook = (...updates) => spawnSync('sh', [HOOK, 'origin', 'https://example.invalid/repo.git'], {
      cwd: primary, input: updates.join('\n'), encoding: 'utf8', env: { ...process.env, PREGATE_LOG: logFile },
    });
    const deletions = [
      `(delete) ${ZERO_SHA1} refs/heads/old-a ${REMOTE_OID}`,
      `(delete) ${ZERO_SHA1} refs/heads/old-b ${REMOTE_OID}`,
      `(delete) ${ZERO_SHA256} refs/heads/old-sha256 ${'a'.repeat(64)}`,
    ];
    const deleteOnly = runHook(...deletions);
    expect(deleteOnly, deleteOnly.stderr).toMatchObject({ status: 0, stdout: '' });
    expect(existsSync(logFile)).toBe(false);

    const mixed = runHook(...deletions, `refs/heads/main ${head} refs/heads/main ${REMOTE_OID}`);
    expect(mixed.status, mixed.stderr).toBe(0);
    expect(existsSync(logFile)).toBe(true);
  });

  shellTest('says so and passes when no pushed commit is checked out, and still gates a push that includes HEAD', () => {
    const { base, primary } = setupGitRepos();
    const logFile = join(base, 'pregate.log');
    const git = (...args) => execFileSync('git', args, { cwd: primary, stdio: 'pipe' });
    git('config', 'push.followTags', 'false'); // a global true would add tags to these pushes
    git('checkout', '-q', '-b', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'side work');
    git('tag', '-a', 'side-tag', '-m', 'side tag');
    git('checkout', '-q', 'main');
    // The stub refuses, so a push that succeeds never reached it.
    const push = (...refs) => gitExec(primary, ['push', 'origin', ...refs], { PREGATE_LOG: logFile, PREGATE_STUB_EXIT: '1' });

    for (const refs of [['side'], ['side-tag']]) {
      const result = push(...refs);
      const output = result.stdout + result.stderr;
      expect(result.status, output).toBe(0);
      expect(output).toContain('not checked out here; pregate not run');
      expect(output).not.toContain('checks passed');
    }
    expect(existsSync(logFile)).toBe(false);

    git('tag', '-a', 'main-tag', '-m', 'main tag');
    git('checkout', '-q', '--detach');
    for (const refs of [['main'], ['side:other-side', 'main'], ['main-tag'], ['HEAD:refs/heads/renamed'], ['+main:refs/heads/forced']]) {
      rmSync(logFile, { force: true });
      expect(push(...refs).status, refs.join(' ')).not.toBe(0);
      expect(existsSync(logFile), refs.join(' ')).toBe(true);
    }
  });

  shellTest('says after a pass which refs it did not check and that uncommitted changes took part', () => {
    const { primary } = setupGitRepos();
    const git = (...args) => execFileSync('git', args, { cwd: primary, stdio: 'pipe' });
    git('checkout', '-q', '-b', 'side');
    git('commit', '-q', '--allow-empty', '-m', 'side work');
    git('checkout', '-q', 'main');
    const push = (...refs) => { const { status, stdout, stderr } = gitExec(primary, ['push', 'origin', ...refs]); return { status, output: stdout + stderr }; };

    const mixed = push('side', 'main');
    expect(mixed.status, mixed.output).toBe(0);
    expect(mixed.output).toMatch(/checks passed[\s\S]*not checked: refs\/heads\/side\n/);
    expect(mixed.output).not.toContain('uncommitted');

    git('commit', '-q', '--allow-empty', '-m', 'more');
    writeFileSync(join(primary, 'draft.txt'), 'draft\n');
    const dirty = push('main');
    expect(dirty.status, dirty.output).toBe(0);
    expect(dirty.output).toMatch(/checks passed[\s\S]*uncommitted changes/);
    expect(dirty.output).not.toContain('not checked:');
  });

  shellTest('validates the linked worktree root and drops only the variables that name a repository', () => {
    const { base, primary } = setupGitRepos();
    const logFile = join(base, 'pregate.log');
    expect(gitExec(primary, ['push', '-u', 'origin', 'main'], { PREGATE_STUB_EXIT: '0' }).status).toBe(0);

    const worktree = join(base, 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-push', worktree], { cwd: primary });
    writeFileSync(join(worktree, 'wt.txt'), 'from worktree\n');
    execFileSync('git', ['add', 'wt.txt'], { cwd: worktree });
    execFileSync('git', ['commit', '-q', '-m', 'worktree commit'], { cwd: worktree });

    const wtPush = gitExec(worktree, ['-c', 'http.proxy=http://proxy.example.invalid', 'push', '-u', 'origin', 'wt-push'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '0',
      GIT_ASKPASS: 'true',
      GIT_SSH_COMMAND: 'ssh',
    });
    expect(wtPush.status, wtPush.stderr).toBe(0);
    // GIT_DIR is Git's own export here. The rest are the caller's settings.
    expect(readRun(logFile)).toEqual({ root: realpathSync(worktree), git: ['GIT_ASKPASS', 'GIT_CONFIG_PARAMETERS', 'GIT_SSH_COMMAND'] });
  });
});
