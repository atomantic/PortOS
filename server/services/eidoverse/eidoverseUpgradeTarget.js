/** Stage a reviewed, immutable Eidoverse deployment target for a private legacy-save rehearsal. */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { bufferedSpawn } from '../../lib/bufferedSpawn.js';
import { DEFAULT_EIDOVERSE_WORLDS_REPO } from '../../lib/eidoverse/eidoverseWorldsRepo.js';
import { execGitSafe } from '../../lib/execGit.js';
import { rmGuarded } from '../../lib/fileCore.js';
import { isSafeGitRef } from '../../lib/gitArgs.js';
import { findCommandOnPath } from '../../lib/processEnv.js';
import { withSpawnCwdEnv } from '../../lib/spawnCwd.js';

// Only these reviewed source trees have been exercised with the fixed CLI in
// eidoverseWorldScratchRehearsal. A configured fork or advancing ref cannot
// grant permission to execute a new importer or any of its imports.
export const MANAGED_RECOVERY_COMMIT = 'c52fb91e1f7fda9ec37214c8c013983de4a1a982';
// Set once atomantic/eidoverse-worlds#25 (`tools/world.ts managed-identity`) is
// reviewed and pinned here. Until then, inline reclaim shows the update hint.
export const MANAGED_IDENTITY_COMMIT = null;
const REVIEWED_COMMITS = new Set([
  MANAGED_RECOVERY_COMMIT,
  '1e460b735ac51d61cb8e2d782ac3880e3e70d54c',
  'b0d6aa2fb2e3efa8bb114abeea3dd6bc4dd1ecc3',
]);
const blocked = (reason, commit) => ({ status: 'unavailable', reason, ...(commit && { targetCommit: commit }) });

async function stageAndRun(root, repo, git, run, expectedCommit) {
  const checkout = join(root, 'checkout');
  const env = withSpawnCwdEnv({
    HOME: root, PATH: dirname(git), TMPDIR: root, LC_ALL: 'C', GIT_CONFIG_GLOBAL: join(root, 'no-config'),
    GIT_CONFIG_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https',
  }, root);
  const invoke = (dir, args) => bufferedSpawn(git, [
    '--no-replace-objects', '-c', 'core.fsmonitor=false', '-c', `core.hooksPath=${root}/no-hooks`, '-C', dir, ...args,
  ], { cwd: root, env, shell: false, processGroup: true, timeoutMs: 45_000 });
  const output = async (dir, args) => {
    const result = await invoke(dir, args);
    return result.success ? result.stdout.trim() : null;
  };
  // Match the updater's *effective* origin and runtime branch, including
  // operator Git configuration. Never pass that URL to scratch Git.
  const liveConfig = args => execGitSafe(args, repo, { ignoreExitCode: true });
  const originResult = await liveConfig(['remote', 'get-url', 'origin']);
  const origin = originResult.exitCode === 0 && !originResult.terminated && originResult.stdout.trim();
  if (!origin || ![DEFAULT_EIDOVERSE_WORLDS_REPO, `${DEFAULT_EIDOVERSE_WORLDS_REPO}.git`,
    'git@github.com:atomantic/eidoverse-worlds.git'].includes(origin)) return blocked('unreviewed-origin');

  const configured = await liveConfig(['config', '--get', 'portos.runtimeBranch']);
  let branch = configured.exitCode === 0 && !configured.terminated ? configured.stdout.trim() : null;
  if (configured.exitCode === 1 && !configured.terminated && !configured.stderr) {
    branch = (await output(repo, ['symbolic-ref', 'refs/remotes/origin/HEAD']))?.replace(/^refs\/remotes\/origin\//, '');
  }
  if (!branch || !isSafeGitRef(branch)) return blocked('unknown-target');
  const ref = `refs/heads/${branch}`;
  const readAdvertised = () => output(root, ['ls-remote', '--refs', DEFAULT_EIDOVERSE_WORLDS_REPO, ref]);
  const advertised = await readAdvertised();
  const [commit, foundRef, extra] = advertised?.split(/\s+/) ?? [];
  if (foundRef !== ref || extra || !/^[a-f0-9]{40}$/.test(commit)) return blocked('unknown-target');
  if (!REVIEWED_COMMITS.has(commit)) return blocked('unreviewed-target', commit);
  if (expectedCommit && commit !== expectedCommit) return blocked('target-changed', commit);
  // The normal updater may preserve and rebase local commits. Such a result
  // is a different runtime even when its upstream branch has the reviewed tip.
  if (await output(repo, ['symbolic-ref', '-q', 'HEAD']) !== ref
    || await output(repo, ['status', '--porcelain', '--untracked-files=normal']) !== '') return blocked('checkout-unverified', commit);
  if (expectedCommit) {
    if (await output(repo, ['rev-parse', 'HEAD']) !== expectedCommit) return blocked('checkout-unverified', commit);
  } else {
    const fastForward = () => invoke(repo, ['merge-base', '--is-ancestor', 'HEAD', commit]).then(result => result.success);
    if (!await fastForward() && (commit !== MANAGED_RECOVERY_COMMIT
      || !(await invoke(repo, ['fetch', '--no-tags', '--no-write-fetch-head', DEFAULT_EIDOVERSE_WORLDS_REPO, commit])).success
      || !await fastForward())) return blocked('checkout-unverified', commit);
  }
  // Fetch by object ID over the fixed public transport. No live checkout,
  // hooks, modules, global template, credentials or fork URL enter staging.
  if (!(await invoke(root, ['init', '--quiet', '--template=', checkout])).success
    || !(await invoke(checkout, ['fetch', '--quiet', '--depth=1', '--no-tags', DEFAULT_EIDOVERSE_WORLDS_REPO, commit])).success
    || !(await invoke(checkout, ['checkout', '--quiet', '--detach', commit])).success) return blocked('stage-failed', commit);

  const { getBunExecutable } = await import('./eidoverse.js');
  const bun = findCommandOnPath(getBunExecutable()) || findCommandOnPath('bun');
  if (!bun) return blocked('bun-unavailable', commit);
  if (await readAdvertised() !== advertised) return blocked('target-changed', commit);
  const result = await run({ checkout, commit, git, bun, branch });
  if (expectedCommit) return result; // The installed immutable target, not a moving ref, owns apply.
  return await readAdvertised() === advertised ? result : blocked('target-changed', commit);
}

/** Release the disposable checkout after its only consumer has finished. */
export async function withEidoverseUpgradeTarget(repo, run, { expectedCommit } = {}) {
  if (process.platform === 'win32') return blocked('unsupported-platform');
  const git = findCommandOnPath('git');
  if (!git) return blocked('git-unavailable');
  let root;
  let result;
  try {
    root = await mkdtemp(join(tmpdir(), 'portos-world-target-'));
    result = await stageAndRun(root, repo, git, run, expectedCommit);
  } catch {
    result = blocked('stage-failed');
  }
  if (root && !await rmGuarded(root, { recursive: true, force: true }).then(() => true, () => false)) {
    return blocked('scratch-cleanup-failed');
  }
  return result;
}
