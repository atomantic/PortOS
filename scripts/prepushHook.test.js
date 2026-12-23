import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK = fileURLToPath(new URL('../.githooks/pre-push', import.meta.url));
const ZERO_SHA1 = '0'.repeat(40);
const ZERO_SHA256 = '0'.repeat(64);
const SAMPLE_OID = '1'.repeat(40);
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

describe('.githooks/pre-push shell behavior', () => {
  function stubFixture() {
    const root = makeTempDir('portos-prepush-stub-');
    for (const [name, text] of Object.entries({
      git: '#!/bin/sh\nif [ "$1" = rev-parse ] && [ "$2" = --show-toplevel ]; then printf "%s\\n" "$FIXTURE_ROOT"; exit 0; fi\nexit 1\n',
      node: '#!/bin/sh\nprintf "%s\\n%s" "$PWD" "$*" > "$FIXTURE_ROOT/node-call"\nexit "${FIXTURE_EXIT:-0}"\n',
      npm: '#!/bin/sh\nprintf "%s" "$*" > "$FIXTURE_ROOT/npm-args"\nexit 1\n',
    })) {
      writeFileSync(join(root, name), text);
      chmodSync(join(root, name), 0o755);
    }
    return root;
  }

  function runHook(root, input, env = {}) {
    return spawnSync('sh', [HOOK, 'origin', 'https://example.invalid/repo.git'], {
      input,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH}`,
        FIXTURE_ROOT: root,
        ...env,
      },
    });
  }

  shellTest('runs node scripts/pregate.js from toplevel and propagates exit codes', () => {
    for (const exitCode of [0, 7]) {
      const root = stubFixture();
      const input = `refs/heads/feat ${SAMPLE_OID} refs/heads/feat ${REMOTE_OID}\n`;
      const result = runHook(root, input, { FIXTURE_EXIT: String(exitCode) });
      expect(result.status, result.stderr).toBe(exitCode);
      const [calledCwd, calledArgs] = readFileSync(join(root, 'node-call'), 'utf8').split('\n');
      expect(realpathSync(calledCwd)).toBe(realpathSync(root));
      expect(calledArgs).toBe('scripts/pregate.js');
      expect(existsSync(join(root, 'npm-args')), 'the hook reached npm').toBe(false);
    }
  });

  shellTest('skips pregate when every ref update is a 40-char SHA-1 deletion', () => {
    const root = stubFixture();
    const input = [
      `(delete) ${ZERO_SHA1} refs/heads/old-a ${REMOTE_OID}`,
      `(delete) ${ZERO_SHA1} refs/heads/old-b ${REMOTE_OID}`,
    ].join('\n');
    const result = runHook(root, input);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, 'node-call'))).toBe(false);
    expect(existsSync(join(root, 'npm-args'))).toBe(false);
  });

  shellTest('skips pregate when every ref update is a 64-char SHA-256 deletion', () => {
    const root = stubFixture();
    const input = `(delete) ${ZERO_SHA256} refs/heads/old-sha256 ${'a'.repeat(64)}\n`;
    const result = runHook(root, input);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, 'node-call'))).toBe(false);
  });

  shellTest('runs pregate when push mixes a deletion with a non-delete ref update', () => {
    const root = stubFixture();
    const input = [
      `(delete) ${ZERO_SHA1} refs/heads/old ${REMOTE_OID}`,
      `refs/heads/feat ${SAMPLE_OID} refs/heads/feat ${REMOTE_OID}`,
    ].join('\n');
    const result = runHook(root, input);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(root, 'node-call'))).toBe(true);
  });
});

describe('.githooks/pre-push real git push integration', () => {
  function gitExec(cwd, args, env = {}) {
    return spawnSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...env },
    });
  }

  const readRun = logFile => {
    const { root, gitDir } = JSON.parse(readFileSync(logFile, 'utf8'));
    return { root: realpathSync(root), gitDir };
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

    // Minimal pregate stub that records its checkout and inherited GIT_DIR and honors PREGATE_STUB_EXIT.
    writeFileSync(join(primary, 'scripts', 'pregate.js'), [
      "import { appendFileSync } from 'node:fs';",
      "import { dirname, join } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      "const root = join(dirname(fileURLToPath(import.meta.url)), '..');",
      "if (process.env.PREGATE_LOG) appendFileSync(process.env.PREGATE_LOG, JSON.stringify({ root, gitDir: process.env.GIT_DIR ?? null }));",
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

  shellTest('validates the linked worktree root and drops the GIT_DIR Git exports there', () => {
    const { base, primary } = setupGitRepos();
    const logFile = join(base, 'pregate.log');
    expect(gitExec(primary, ['push', '-u', 'origin', 'main'], { PREGATE_STUB_EXIT: '0' }).status).toBe(0);

    const worktree = join(base, 'linked-wt');
    execFileSync('git', ['worktree', 'add', '-q', '-b', 'wt-push', worktree], { cwd: primary });
    writeFileSync(join(worktree, 'wt.txt'), 'from worktree\n');
    execFileSync('git', ['add', 'wt.txt'], { cwd: worktree });
    execFileSync('git', ['commit', '-q', '-m', 'worktree commit'], { cwd: worktree });

    const wtPush = gitExec(worktree, ['push', '-u', 'origin', 'wt-push'], {
      PREGATE_LOG: logFile,
      PREGATE_STUB_EXIT: '0',
    });
    expect(wtPush.status, wtPush.stderr).toBe(0);
    expect(readRun(logFile)).toEqual({ root: realpathSync(worktree), gitDir: null });
  });
});
