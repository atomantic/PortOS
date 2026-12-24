// test-memo: git-fixture — git only runs in temporary repositories created for this suite.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SKIP_HEAVY_INTEGRATION } from '../server/lib/gitTestRepo.js';
import { pm2Calls, registerUpdateFixtures, updateOutcome } from './lib/updateHeadlessFixtures.js';

const git = (box, ...args) => execFileSync('git', args, { cwd: box.repo, encoding: 'utf8', stdio: 'pipe' }).trim();

/** Commit `files` on top of the given parents without moving the checkout's main branch. */
function commitOn(box, [parent, ...merged], message, files) {
  git(box, 'checkout', '-q', '--detach', parent);
  if (merged.length) git(box, 'merge', '-q', '--no-ff', '--no-commit', ...merged);
  for (const [file, content] of Object.entries(files)) writeFileSync(join(box.repo, file), content);
  git(box, 'add', '-A');
  git(box, 'commit', '-q', '-m', message);
  const sha = git(box, 'rev-parse', 'HEAD');
  git(box, 'checkout', '-q', 'main');
  return sha;
}

const RELEASE = 'v1.0.0';
const BREAKING = 'feat!: retire a feature\n\nBREAKING CHANGE: the feature is gone.';
// Each case starts one commit behind the release, which is one commit behind origin/main.
const releaseCases = {
  releaseTagged: {
    options: { failAfterDelete: false, verified: true },
    arrange: box => {
      // Refuses every runtime, so this update succeeds only if the preflight read the tagged commit.
      box.laterSha = commitOn(box, [box.aheadSha], BREAKING, { 'later.txt': 'later\n', 'scripts/checkNodeVersion.js': 'process.exit(1);\n' });
      git(box, 'tag', '-a', '-m', 'release', RELEASE, box.aheadSha);
      git(box, 'push', '-q', 'origin', `${box.laterSha}:main`, RELEASE);
    },
  },
  releaseMainChannel: {
    releaseTag: undefined,
    arrange: box => {
      box.laterSha = commitOn(box, [box.aheadSha], BREAKING, { 'later.txt': 'later\n' });
      git(box, 'push', '-q', 'origin', `${box.laterSha}:main`, `${box.aheadSha}:refs/tags/${RELEASE}`);
    },
  },
  // Only the checkout has the tag, and on a different commit: origin decides what the release is.
  releaseMissing: { arrange: box => { git(box, 'tag', RELEASE, box.headSha); } },
  releaseIncluded: {
    arrange: box => {
      box.laterSha = commitOn(box, [box.aheadSha], 'later', { 'later.txt': 'later\n' });
      git(box, 'push', '-q', 'origin', `${box.laterSha}:main`, `${box.headSha}:refs/tags/${RELEASE}`);
      git(box, 'reset', '-q', '--hard', box.aheadSha);
    },
  },
  releaseLocalWork: {
    arrange: box => {
      box.laterSha = commitOn(box, [box.aheadSha], 'later', { 'later.txt': 'later\n' });
      git(box, 'push', '-q', 'origin', `${box.laterSha}:main`, `${box.aheadSha}:refs/tags/${RELEASE}`);
      git(box, 'reset', '-q', '--hard', commitOn(box, [box.headSha], 'local work', { 'local.txt': 'local\n' }));
    },
  },
  // A customized fork that merges upstream releases and pushes their tags.
  releaseCustomFork: {
    arrange: box => {
      const published = commitOn(box, [box.headSha], 'fork work', { 'fork.txt': 'fork\n' });
      box.laterSha = commitOn(box, [published, box.aheadSha], 'merge upstream', {});
      git(box, 'push', '-q', 'origin', `${box.laterSha}:main`, `${box.aheadSha}:refs/tags/${RELEASE}`);
      git(box, 'reset', '-q', '--hard', published);
    },
  },
  // The branch still fetches through another remote, so only the tag lookup fails.
  releaseUnreachable: {
    arrange: box => {
      git(box, 'remote', 'add', 'mirror', git(box, 'remote', 'get-url', 'origin'));
      git(box, 'fetch', '-q', 'mirror');
      git(box, 'branch', '-q', '--set-upstream-to=mirror/main');
      git(box, 'remote', 'set-url', 'origin', join(box.scratch, 'missing.git'));
    },
  },
};

// An automatic main-channel update: origin/main is three commits ahead and CI passed only the first.
const redTail = (box) => {
  // Refuses every runtime, so the update succeeds only if the preflight read the passed commit.
  box.redSha = commitOn(box, [box.aheadSha], BREAKING, { 'red.txt': 'red\n', 'scripts/checkNodeVersion.js': 'process.exit(1);\n' });
  box.tipSha = commitOn(box, [box.redSha], 'untested', { 'tip.txt': 'tip\n' });
  git(box, 'push', '-q', 'origin', `${box.tipSha}:main`);
};
const pinnedCases = {
  ciPassed: box => {
    redTail(box);
    git(box, 'reset', '-q', '--hard', commitOn(box, [box.headSha], 'local work', { 'local.txt': 'local\n' }));
    return box.aheadSha;
  },
  ciPassedUnpublished: box => {
    redTail(box);
    return commitOn(box, [box.tipSha], 'never pushed', { 'unpushed.txt': 'unpushed\n' });
  },
  repairLocalWork: box => {
    const local = commitOn(box, [box.headSha], 'local work', { 'local.txt': 'local\n' });
    git(box, 'reset', '-q', '--hard', local);
    return local;
  },
  ciPassedMalformed: box => {
    redTail(box);
    return box.aheadSha.slice(0, 12);
  },
};

describe.skipIf(SKIP_HEAVY_INTEGRATION)('headless updater revision choice', () => {
  const { sandboxes, results } = registerUpdateFixtures({
    ...Object.fromEntries(Object.entries(releaseCases).map(([name, { options, arrange, ...run }]) => [name, {
      originAhead: true, automatic: true, ...options,
      prepare: box => { arrange(box); return { releaseTag: RELEASE, ...run }; },
    }])),
    ...Object.fromEntries(Object.entries(pinnedCases).map(([name, arrange]) => [name, {
      originAhead: true, automatic: true, failAfterDelete: false, verified: true,
      prepare: box => ({ targetCommit: arrange(box) }),
    }])),
  });

  it('installs the tagged commit on a release update, not a breaking commit that landed after it', () => {
    const box = sandboxes.releaseTagged;
    const result = results.releaseTagged;
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(result.stdout).toContain(`STEP:git-pull:done:Installed ${RELEASE}`);
    expect(git(box, 'rev-parse', 'HEAD')).toBe(box.aheadSha);
    expect(git(box, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(existsSync(join(box.repo, 'later.txt'))).toBe(false);
  });

  it('keeps following origin/main when the update names no release', () => {
    expect(git(sandboxes.releaseMainChannel, 'rev-parse', 'HEAD')).toBe(sandboxes.releaseMainChannel.laterSha);
  });

  it('follows origin/main and says so when origin does not carry the release tag', () => {
    const box = sandboxes.releaseMissing;
    const notice = `Followed origin/main: origin does not carry ${RELEASE}`;
    expect(git(box, 'rev-parse', 'HEAD'), updateOutcome(results.releaseMissing)).toBe(box.aheadSha);
    expect(results.releaseMissing.stdout).toContain(`STEP:git-pull:done:${notice}`);
    expect(readFileSync(join(box.repo, 'data', 'update.log'), 'utf8')).toContain(notice);
  });

  it('leaves a checkout that already contains the release where it is', () => {
    const box = sandboxes.releaseIncluded;
    expect(results.releaseIncluded.stdout).toContain(`STEP:git-pull:done:Checkout already includes ${RELEASE}`);
    expect(git(box, 'rev-parse', 'HEAD')).toBe(box.aheadSha);
  });

  it('replays local commits onto the release', () => {
    const box = sandboxes.releaseLocalWork;
    expect(git(box, 'rev-parse', 'HEAD^'), updateOutcome(results.releaseLocalWork)).toBe(box.aheadSha);
    expect(git(box, 'log', '-1', '--format=%s')).toBe('local work');
  });

  it('follows origin/main instead of rewriting commits a fork already published', () => {
    const box = sandboxes.releaseCustomFork;
    expect(git(box, 'rev-parse', 'HEAD'), updateOutcome(results.releaseCustomFork)).toBe(box.laterSha);
    expect(results.releaseCustomFork.stdout)
      .toContain(`STEP:git-pull:done:Followed origin/main: its history has diverged from ${RELEASE}`);
  });

  it('stops without moving the checkout when origin cannot be asked for the release', () => {
    const box = sandboxes.releaseUnreachable;
    expect(results.releaseUnreachable.status).not.toBe(0);
    expect(results.releaseUnreachable.stdout).toContain(`STEP:git-pull:failed:Could not read ${RELEASE} from origin`);
    expect(git(box, 'rev-parse', 'HEAD')).toBe(box.headSha);
    expect(pm2Calls(box)).toEqual([]);
  });

  it('installs the commit CI passed, keeps local work on top and leaves the unproven tip', () => {
    const box = sandboxes.ciPassed;
    const result = results.ciPassed;
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(result.stdout).toContain(`STEP:git-pull:done:Installed ${box.aheadSha.slice(0, 10)}, the newest commit CI passed`);
    expect(git(box, 'rev-parse', 'HEAD^')).toBe(box.aheadSha);
    expect(git(box, 'log', '-1', '--format=%s')).toBe('local work');
    expect(existsSync(join(box.repo, 'red.txt'))).toBe(false);
    expect(existsSync(join(box.repo, 'tip.txt'))).toBe(false);
  });

  it('repairs an install that sits on local work origin never saw', () => {
    const box = sandboxes.repairLocalWork;
    const result = results.repairLocalWork;
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(result.stdout).toContain('STEP:git-pull:done:Checkout already includes');
    expect(git(box, 'log', '-1', '--format=%s')).toBe('local work');
    expect(existsSync(join(box.repo, 'ahead.txt'))).toBe(false);
  });

  it.each([
    ['ciPassedUnpublished', 'Could not confirm'],
    ['ciPassedMalformed', 'Invalid update commit'],
  ])('leaves the checkout where it is instead of following the tip (%s)', (name, message) => {
    const box = sandboxes[name];
    const result = results[name];
    expect(result.status, updateOutcome(result)).not.toBe(0);
    expect(result.stdout).toContain(`STEP:git-pull:failed:${message}`);
    expect(git(box, 'rev-parse', 'HEAD')).toBe(box.headSha);
    expect(pm2Calls(box)).toEqual([]);
  });
});
