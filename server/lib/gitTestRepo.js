/**
 * Shared real-git sandboxes for integration tests (#4394).
 *
 * Suites that pin git's own defaults (autoSetupMerge, cherry/patch-id,
 * worktree list spelling) must keep talking to a real repository — a mocked
 * `execGit` would only assert the author's belief. What they do NOT need is
 * to `init` + `config` + `commit` + optional `init --bare` + `push` in every
 * `beforeEach`. This module builds that template once per worker and
 * `fs.cp`s it into a fresh temp dir.
 *
 * Pure-logic tests should not call these helpers at all.
 */
import { mkdtemp, rm, writeFile, cp, mkdir, readdir } from 'node:fs/promises';
import { rmSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { assertGitWorkSettled, execGit } from './execGit.js';
import { releaseWindowsGitSupervisorForTests } from './windowsGitProcess.js';
import { assertTempPath } from './tempPathGuard.js';

export const SKIP_HEAVY_INTEGRATION = ['1', 'true', 'yes'].includes(
  String(process.env.VITEST_FAST || '').toLowerCase(),
) || process.env.npm_lifecycle_event === 'test:fast';

const TEMPLATE_PREFIX = 'portos-git-template-';
const DEFAULT_IDENTITY = Object.freeze({
  email: 'agent@example.com',
  name: 'Example Agent',
});

let templatePromise;
let templateBuild = null;
let templateStage = null;
const templateStageListeners = new Set();

function reportStage(onStage, stage) {
  if (typeof onStage !== 'function') return;
  try { onStage(stage); } catch { /* diagnostic observer only */ }
}

function setTemplateStage(stage) {
  templateStage = stage;
  for (const listener of templateStageListeners) reportStage(listener, stage);
}

async function copyTree(src, dest) {
  await mkdir(dest, { recursive: true });
  const entries = await readdir(src, { withFileTypes: true });
  await Promise.all(entries.map((entry) => cp(
    join(src, entry.name),
    join(dest, entry.name),
    { recursive: true, force: true },
  )));
}

async function configureIdentity(repo, identity = DEFAULT_IDENTITY, options = {}) {
  assertTempPath(repo, 'git config on a fixture repo');
  await execGit(['config', 'user.email', identity.email], repo, options);
  await execGit(['config', 'user.name', identity.name], repo, options);
  await execGit(['config', 'commit.gpgsign', 'false'], repo, options);
}

async function keepMaintenanceAttached(repo, options = {}) {
  assertTempPath(repo, 'git maintenance configuration on a fixture repo');
  // An awaited Git command can otherwise leave detached maintenance writing
  // into .git/objects after the test starts removing its private sandbox.
  await execGit(['config', 'maintenance.autoDetach', 'false'], repo, options);
  await execGit(['config', 'gc.autoDetach', 'false'], repo, options);
}

async function stripOrigin(repo, options = {}) {
  assertTempPath(repo, 'git remote surgery on a fixture repo');
  await execGit(['remote', 'remove', 'origin'], repo, { ...options, ignoreExitCode: true });
  await execGit(['branch', '--unset-upstream'], repo, { ...options, ignoreExitCode: true });
}

// Shared across isolated module graphs in a worker. Teardown must own promises
// before mkdtemp resolves, rather than only owning directories after allocation.
const lifecycle = (globalThis.__portosGitTemplateLifecycle ??= {
  operations: new Set(), closing: false, owners: new Map(),
});
const dirs = (globalThis.__portosGitTemplateDirs ??= []);

function ownOperation(body) {
  if (lifecycle.closing) return Promise.reject(new Error('Git fixture teardown has started'));
  const operation = body();
  lifecycle.operations.add(operation);
  void operation.then(() => lifecycle.operations.delete(operation), () => lifecycle.operations.delete(operation));
  return operation;
}

async function cleanupTemplates() {
  lifecycle.closing = true;
  try {
    while (lifecycle.operations.size) await Promise.allSettled([...lifecycle.operations]);
    // Fixture operations may still launch Git while they drain. Fence the
    // supervisor only after those operations finish, before removing templates.
    // Compiler-timeout holds stay on the strict cleanup. Fixture teardown uses
    // the release path so that hold does not become a second file failure.
    await releaseWindowsGitSupervisorForTests();
    const failures = [];
    for (const dir of [...dirs]) {
      try {
        assertGitWorkSettled(dir);
        await rm(dir, { recursive: true, force: true });
        dirs.splice(dirs.indexOf(dir), 1);
        lifecycle.owners.delete(dir);
      } catch (cause) {
        failures.push(new Error(`Git template cleanup failed: ${dir} (suite: ${lifecycle.owners.get(dir)})`, { cause }));
      }
    }
    if (failures.length) throw new AggregateError(failures, 'Git template teardown failed');
  } finally {
    lifecycle.closing = false;
  }
}
globalThis.__portosCleanupGitTemplates = cleanupTemplates;

function rememberTemplate(scratch) {
  dirs.push(scratch);
  lifecycle.owners.set(scratch, basename(globalThis.__vitest_worker__?.filepath || 'unknown suite'));
  if (globalThis.__portosGitTemplateExitHooked) return;
  globalThis.__portosGitTemplateExitHooked = true;
  process.on('exit', () => {
    for (const dir of dirs) {
      try { assertGitWorkSettled(dir); rmSync(dir, { recursive: true, force: true }); }
      catch (error) {
        console.error(`❌ Git template exit cleanup failed: ${dir}: ${error.message}`);
        process.exitCode = 1;
      }
    }
  });
}

async function buildTemplate(build) {
  const { signal } = build.controller;
  const gitOptions = { signal };
  let scratch = null;
  try {
    setTemplateStage('git template: create directory');
    if (signal.aborted) throw abortError('Git template creation aborted');
    scratch = await mkdtemp(join(tmpdir(), TEMPLATE_PREFIX));
    // Own even a partially built template in the per-file/worker exit cleanup.
    rememberTemplate(scratch);
    const repo = join(scratch, 'primary');
    const origin = join(scratch, 'origin.git');
    assertTempPath(scratch, 'git init for the fixture template');
    setTemplateStage('git template: init primary');
    await execGit(['init', '-b', 'main', repo], scratch, gitOptions);
    setTemplateStage('git template: configure primary');
    await keepMaintenanceAttached(repo, gitOptions);
    await configureIdentity(repo, DEFAULT_IDENTITY, gitOptions);
    // Copied fixtures must preserve exact text bytes regardless of host Git defaults.
    await execGit(['config', 'core.autocrlf', 'false'], repo, gitOptions);
    await execGit(['config', 'core.eol', 'lf'], repo, gitOptions);
    if (signal.aborted) throw abortError('Git template creation aborted');
    await writeFile(join(repo, 'initial.txt'), 'initial');
    setTemplateStage('git template: commit initial');
    await execGit(['add', '-A'], repo, gitOptions);
    await execGit(['commit', '-m', 'initial'], repo, gitOptions);
    setTemplateStage('git template: init bare origin');
    await execGit(['init', '--bare', '-b', 'main', origin], scratch, gitOptions);
    await keepMaintenanceAttached(origin, gitOptions);
    setTemplateStage('git template: push initial');
    await execGit(['remote', 'add', 'origin', origin], repo, gitOptions);
    await execGit(['push', '-u', 'origin', 'main'], repo, gitOptions);
    return { scratch, repo, origin };
  } catch (error) {
    if (signal.aborted) {
      // An aborted cold template build must not poison later non-aborted callers.
      if (templateBuild === build) templatePromise = undefined;
      if (scratch) {
        try {
          await destroyGitSandbox(scratch);
          const idx = dirs.indexOf(scratch);
          if (idx >= 0) dirs.splice(idx, 1);
          lifecycle.owners.delete(scratch);
        } catch { /* leave registered in dirs for worker exit cleanup */ }
      }
    }
    throw error;
  } finally {
    if (templateBuild === build) templateBuild = null;
    templateStage = null;
    templateStageListeners.clear();
  }
}

function getTemplate(onStage, signal) {
  if (signal?.aborted) return Promise.reject(abortError('Git sandbox creation aborted'));
  if (!templatePromise) {
    const build = { controller: new AbortController(), waiters: new Set(), hasUncancellableWaiter: false };
    templateBuild = build;
    templatePromise = buildTemplate(build);
  }
  const activeBuild = templateBuild;
  const promise = templatePromise;
  if (typeof onStage === 'function' && templateStage !== null) {
    reportStage(onStage, templateStage);
    templateStageListeners.add(onStage);
    void promise.then(
      () => templateStageListeners.delete(onStage),
      () => templateStageListeners.delete(onStage),
    );
  }
  if (!activeBuild) return promise;
  if (!signal) {
    activeBuild.hasUncancellableWaiter = true;
    return promise;
  }
  const waiter = { signal };
  activeBuild.waiters.add(waiter);
  const onAbort = () => {
    activeBuild.waiters.delete(waiter);
    if (!activeBuild.hasUncancellableWaiter && activeBuild.waiters.size === 0) {
      activeBuild.controller.abort();
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  void promise.then(
    () => { signal.removeEventListener('abort', onAbort); activeBuild.waiters.delete(waiter); },
    () => { signal.removeEventListener('abort', onAbort); activeBuild.waiters.delete(waiter); },
  );
  if (signal.aborted) onAbort();
  return promise;
}

function abortError(message) {
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORT_ERR' });
}

/**
 * Fresh parent dir + working tree (`scratch/primary`), optionally with a
 * private bare origin at `scratch/origin.git`. The origin URL is rewritten
 * to the copy so two sandboxes never share a remote.
 */
async function makeGitSandboxOwned({
  origin = false,
  prefix = 'portos-git-',
  identity,
  onStage,
  signal,
} = {}) {
  if (signal?.aborted) throw abortError('Git sandbox creation aborted');
  const template = await getTemplate(onStage, signal);
  if (signal?.aborted) throw abortError('Git sandbox creation aborted');
  reportStage(onStage, 'create sandbox directory');
  if (signal?.aborted) throw abortError('Git sandbox creation aborted');
  const scratch = await mkdtemp(join(tmpdir(), prefix));
  assertTempPath(scratch, 'git sandbox creation');
  let ready = false;
  try {
    const repo = join(scratch, 'primary');
    reportStage(onStage, 'copy template repository');
    if (signal?.aborted) throw abortError('Git sandbox creation aborted');
    await cp(template.repo, repo, { recursive: true, force: true });
    if (signal?.aborted) throw abortError('Git sandbox creation aborted');
    if (identity) {
      reportStage(onStage, 'configure sandbox identity');
      if (signal?.aborted) throw abortError('Git sandbox creation aborted');
      await configureIdentity(repo, identity, { signal });
    }
    let originPath = null;
    if (origin) {
      originPath = join(scratch, 'origin.git');
      reportStage(onStage, 'copy template origin');
      if (signal?.aborted) throw abortError('Git sandbox creation aborted');
      await cp(template.origin, originPath, { recursive: true, force: true });
      if (signal?.aborted) throw abortError('Git sandbox creation aborted');
      reportStage(onStage, 'set origin url');
      if (signal?.aborted) throw abortError('Git sandbox creation aborted');
      await execGit(['remote', 'set-url', 'origin', originPath], repo, { signal });
    } else {
      reportStage(onStage, 'strip origin');
      if (signal?.aborted) throw abortError('Git sandbox creation aborted');
      await stripOrigin(repo, { signal });
    }
    ready = true;
    return { scratch, repo, origin: originPath };
  } finally {
    // The caller cannot own an allocation that rejected before returning it.
    if (!ready) await destroyGitSandbox(scratch);
  }
}

/**
 * Attach a private bare origin at `scratch/origin.git` and push `main`.
 * Same shape the suites used to build with `init --bare` + `push -u`, so
 * tests that already call `addOrigin()` after extra local commits still
 * publish those commits.
 */
async function attachBareOriginOwned(scratch, repo) {
  assertTempPath(scratch, 'bare-origin attach');
  assertTempPath(repo, 'bare-origin attach');
  const template = await getTemplate();
  const originPath = join(scratch, 'origin.git');
  await cp(template.origin, originPath, { recursive: true, force: true });
  await execGit(['remote', 'add', 'origin', originPath], repo);
  await execGit(['push', '-u', 'origin', 'main'], repo);
  return originPath;
}

/**
 * Copy the working-tree template *into* an existing directory (typically
 * the `mkdtemp` result). Used when the suite wants the repo root to BE the
 * temp dir — `git worktree list` spelling / realpath checks.
 */
async function materializeGitRepoOwned(dest, { identity } = {}) {
  assertTempPath(dest, 'git repo materialization');
  const template = await getTemplate();
  await copyTree(template.repo, dest);
  await stripOrigin(dest);
  if (identity) await configureIdentity(dest, identity);
  return dest;
}

/**
 * Restore `repo` to a known-clean state in place — for suites that share one
 * sandbox across a whole `describe` (built once in `beforeAll`) instead of
 * paying `makeGitSandbox()`'s fs.cp + `destroyGitSandbox()`'s recursive
 * delete on every test. Discards working-tree changes, deletes every branch
 * but `main`, resets `main` back to `initialHead`, drops the `origin` remote,
 * and (when `scratch` is given) wipes any sibling directory a test created
 * under it — a bare `origin.git` from `attachBareOrigin()`, or a contributor
 * clone from a pull/push helper — so the next test starts from a bare repo
 * again. `initialHead` is the sha `repo` was at right after it was built
 * (capture it once with `execGit(['rev-parse', 'HEAD'], repo)` in `beforeAll`,
 * before any test has run).
 *
 * `assertPath` (default `repo`) is what gets checked against `os.tmpdir()` —
 * pass the plain path a caller `mkdtemp()`'d rather than `repo` itself when
 * `repo` is git's OWN respelling of that same directory (e.g. from
 * `git rev-parse --show-toplevel`, as `worktreeReap.test.js`'s `initRepo()`
 * returns). On Windows those can disagree — `%TEMP%` is sometimes the 8.3
 * short form (`RUNNER~1`) while git always reports the long form
 * (`runneradmin`) — and `assertTempPath`'s realpath-based canonicalization
 * does not bridge that gap (nothing does but asking git; see the identical
 * problem worked around in `worktreeManager.js`'s `listWorktrees()`).
 */
async function resetGitSandboxOwned({ scratch, repo, initialHead, assertPath = repo }) {
  assertTempPath(assertPath, 'git sandbox reset');
  assertGitWorkSettled(scratch || repo);
  // A test can delete `repo` itself (simulating a checkout that vanished
  // mid-run) — rebuild it from the template rather than handing every git
  // call below a cwd that no longer exists. The template's own working copy
  // still has ITS `origin` pointing at the shared per-worker bare origin, so
  // strip it here too — leaving it would wire this sandbox at a remote every
  // other sandbox in the worker shares.
  if (!existsSync(repo)) {
    const template = await getTemplate();
    await copyTree(template.repo, repo);
    await stripOrigin(repo);
  }
  const gitDir = join(repo, '.git');
  // Every git subprocess costs real wall time (spawn overhead alone runs
  // tens of ms, worse on Windows) — skip the ones our own tests never
  // actually need instead of always paying for a no-op `--abort`/`remove`.
  if (existsSync(join(gitDir, 'MERGE_HEAD'))) {
    await execGit(['merge', '--abort'], repo, { ignoreExitCode: true });
  }
  if (existsSync(join(gitDir, 'CHERRY_PICK_HEAD'))) {
    await execGit(['cherry-pick', '--abort'], repo, { ignoreExitCode: true });
  }
  if (existsSync(join(gitDir, 'rebase-merge')) || existsSync(join(gitDir, 'rebase-apply'))) {
    await execGit(['rebase', '--abort'], repo, { ignoreExitCode: true });
  }
  await execGit(['checkout', '-f', 'main'], repo, { ignoreExitCode: true });
  await execGit(['clean', '-fdx'], repo);
  const { stdout } = await execGit(['branch', '--format=%(refname:short)'], repo);
  const branches = stdout.split('\n').map((b) => b.trim()).filter((b) => b && b !== 'main');
  if (branches.length) await execGit(['branch', '-D', ...branches], repo, { ignoreExitCode: true });
  await execGit(['reset', '--hard', initialHead], repo);
  let hasOrigin = false;
  try {
    hasOrigin = /\[remote "origin"\]/.test(readFileSync(join(gitDir, 'config'), 'utf8'));
  } catch { /* no config to read — nothing to remove */ }
  if (hasOrigin) await stripOrigin(repo);
  if (scratch) {
    const keep = basename(repo);
    const entries = await readdir(scratch, { withFileTypes: true }).catch(() => []);
    await Promise.all(entries
      .filter((entry) => entry.name !== keep)
      .map((entry) => rm(join(scratch, entry.name), { recursive: true, force: true }).catch(() => {})));
  }
}

/**
 * Same contract as `resetGitSandbox()` — including the `assertPath` override
 * for a `repo` that's git's own respelling of an `mkdtemp()` path — plus
 * tearing down every real `git worktree add` checkout `repo` has grown since
 * the last reset (including a locked one), for suites whose tests exercise
 * worktree creation/removal directly rather than just branches and commits.
 */
async function resetGitWorktreeSandboxOwned(repo, initialHead, assertPath = repo) {
  assertTempPath(assertPath, 'git worktree sandbox reset');
  assertGitWorkSettled(repo);
  // A missing `repo` has no worktrees to list — let resetGitSandbox()'s own
  // rebuild-from-template handle it below instead of handing `worktree list`
  // a cwd that doesn't exist.
  if (existsSync(repo)) {
    const { stdout } = await execGit(['worktree', 'list', '--porcelain'], repo);
    // On Windows this output is CRLF (see listWorktrees() in worktreeManager.js
    // for the same fix) — a bare '\n' split leaves a trailing \r on `path`,
    // which then goes straight into `worktree remove <path>` and `rm(path)`.
    let current = null;
    const entries = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (line.startsWith('worktree ')) {
        current = { path: line.slice('worktree '.length), locked: false };
        entries.push(current);
      } else if (current && (line === 'locked' || line.startsWith('locked '))) {
        current.locked = true;
      }
    }
    // The first entry is always `repo` itself, never a grown worktree.
    for (const { path, locked } of entries.slice(1)) {
      assertGitWorkSettled(path);
      if (locked) await execGit(['worktree', 'unlock', path], repo, { ignoreExitCode: true });
      await execGit(['worktree', 'remove', '--force', path], repo, { ignoreExitCode: true });
      await rm(path, { recursive: true, force: true }).catch(() => {});
    }
    if (entries.length > 1) await execGit(['worktree', 'prune'], repo, { ignoreExitCode: true });
  }
  await resetGitSandboxOwned({ repo, initialHead, assertPath });
}

export async function destroyGitSandbox(scratch) {
  if (!scratch) return;
  assertTempPath(scratch, 'recursive sandbox delete');
  assertGitWorkSettled(scratch);
  await rm(scratch, { recursive: true, force: true });
}

export function makeGitSandbox(...args) {
  return ownOperation(() => makeGitSandboxOwned(...args));
}

export function attachBareOrigin(...args) {
  return ownOperation(() => attachBareOriginOwned(...args));
}

export function materializeGitRepo(...args) {
  return ownOperation(() => materializeGitRepoOwned(...args));
}

export function resetGitSandbox(...args) {
  return ownOperation(() => resetGitSandboxOwned(...args));
}

export function resetGitWorktreeSandbox(...args) {
  return ownOperation(() => resetGitWorktreeSandboxOwned(...args));
}
