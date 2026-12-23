// test-memo: git-fixture — git only runs in temporary repositories created for this suite.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, writeFileSync, copyFileSync, readFileSync, existsSync, rmSync, symlinkSync, renameSync } from 'fs';
import { join } from 'path';
import { SKIP_HEAVY_INTEGRATION } from '../server/lib/gitTestRepo.js';
import {
  REPO_ROOT, WINDOWS, pm2Calls, productionApps, registerUpdateFixtures, timelineOf, updateOutcome,
} from './lib/updateHeadlessFixtures.js';

const repairCases = [
  ['changed npm config', { originAhead: true, configOnly: true }, ['client']],
  ['missing package', {}, ['server']],
  ['stale package version', {}, ['server']],
  ['missing workspace receipt', {}, ['server']],
  ['unknown Git baseline without a receipt', { unknownPrevious: true }, ['server']],
  ['unreadable pending repair', {}, ['client', 'server']],
  ['forced clean repair', { forceClean: true }, ['server']],
];

const markerCases = [
  ['a leftover REBASE_HEAD marker', box => writeFileSync(join(box.repo, '.git', 'REBASE_HEAD'), box.headSha + '\n'), true],
  ['an in-progress rebase', box => mkdirSync(join(box.repo, '.git', 'rebase-merge')), true],
  ['an in-progress patch', box => mkdirSync(join(box.repo, '.git', 'rebase-apply')), false],
];

function damageDependencies(box, scenario) {
  const pg = join(box.repo, 'server', 'node_modules', 'pg', 'package.json');
  const receipt = join(box.repo, 'data', 'deps-hashes.json');
  if (scenario === 'missing package') rmSync(pg);
  if (scenario === 'stale package version') writeFileSync(pg, '{"version":"0.0.1"}');
  if (scenario === 'unreadable pending repair') writeFileSync(join(box.repo, 'data', 'dependency-reconcile-pending.json'), '{');
  if (['missing workspace receipt', 'unknown Git baseline without a receipt'].includes(scenario)) {
    const hashes = JSON.parse(readFileSync(receipt, 'utf8'));
    delete hashes.server;
    writeFileSync(receipt, JSON.stringify(hashes));
  }
}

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

describe.skipIf(SKIP_HEAVY_INTEGRATION)('headless updater checkout and dependencies', () => {
  let priorReceipts;
  const { sandboxes, results } = registerUpdateFixtures({
    // Same, with a pull pending: the refusal must come before HEAD moves, on
    // both the upstream and the peer-target (ff-only merge) paths.
    oldNodeAhead: { automatic: true, nodeVersion: '22.12.0', origin: true, originAhead: true },
    oldNodePeer: { automatic: true, nodeVersion: '22.12.0', origin: true, originAhead: true, peerTarget: true },
    // The pre-pull archive gate passes, the pull lands, and only the post-pull
    // gate refuses: the checkout must be rolled back with apps untouched.
    postPullRefusal: { automatic: true, origin: true, originAhead: true, aheadRefusesInCheckout: true },
    unknownPrevious: { automatic: true, originAhead: true, aheadRefusesInCheckout: true, unknownPrevious: true },
    cleanAhead: { failAfterDelete: false, originAhead: true, verified: true },
    lockfileOnly: { failAfterDelete: false, origin: true, originAhead: true, lockfileOnly: true, verified: true },
    pending: { failAfterDelete: false, verified: true, pendingLockfiles: ['server/package-lock.json'] },
    ...Object.fromEntries(repairCases.map(([scenario, options]) => [scenario, {
      failAfterDelete: false, verified: true, automatic: true, ...options,
      prepare: box => damageDependencies(box, scenario),
    }])),
    pinned: {
      failAfterDelete: false, verified: true, originAhead: true, automatic: true,
      prepare: box => {
        writeFileSync(join(box.repo, 'server', 'node_modules', 'keep-server'), 'keep');
        return { localHead: box.headSha };
      },
    },
    ...Object.fromEntries(markerCases.map(([description, prepare, interrupt]) => [description, {
      verified: true, originAhead: true, prepare, interrupt,
    }])),
    ...Object.fromEntries(Object.entries(releaseCases).map(([name, { options, arrange, ...run }]) => [name, {
      originAhead: true, automatic: true, ...(options ?? { endAfterPull: true }),
      prepare: box => { arrange(box); return { releaseTag: RELEASE, ...run }; },
    }])),
    ...Object.fromEntries(Object.entries(pinnedCases).map(([name, arrange]) => [name, {
      originAhead: true, automatic: true, failAfterDelete: false, verified: true,
      prepare: box => ({ targetCommit: arrange(box) }),
    }])),
    moved: {
      verified: true, originAhead: true, automatic: true,
      prepare: box => ({ localHead: box.aheadSha }),
    },
    failedRebuild: {
      verified: true, pendingLockfiles: ['server/package-lock.json'], automatic: true,
      prepare: box => { priorReceipts = readFileSync(join(box.repo, 'data', 'deps-hashes.json'), 'utf8'); },
    },
    linked: {
      verified: true, automatic: true,
      prepare: box => {
        const modules = join(box.repo, 'server', 'node_modules');
        const shared = join(box.scratch, 'shared-deps');
        renameSync(modules, shared);
        symlinkSync(shared, modules, WINDOWS ? 'junction' : 'dir');
      },
    },
  });

  it.each(['oldNodeAhead', 'oldNodePeer'])('refuses an unsupported runtime before the checkout moves (%s)', (name) => {
    const { status, stdout } = results[name];
    const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sandboxes[name].repo, encoding: 'utf8' }).trim();
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('Node.js ^24.15.0');
    expect(stdout).not.toContain('STEP:git-pull:done:');
    expect(stdout).not.toContain('STEP:submodules:');
    expect(head()).toBe(sandboxes[name].headSha);
    expect(existsSync(join(sandboxes[name].repo, 'ahead.txt'))).toBe(false);
    expect(pm2Calls(sandboxes[name])).toEqual([]);
  });

  it('rolls the checkout back to the pre-pull commit when only the post-pull Node gate refuses', () => {
    const { repo, headSha } = sandboxes.postPullRefusal;
    const { status, stdout } = results.postPullRefusal;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:git-pull:done:');
    expect(stdout).toContain('STEP:runtime-preflight:failed:');
    expect(stdout).toContain('checkout rolled back');
    expect(stdout).not.toContain('STEP:pm2-stop:');
    expect(stdout).not.toContain('STEP:restart:');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(headSha);
    expect(existsSync(join(repo, 'ahead.txt'))).toBe(false);
    expect(execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim()).toBe('');
    expect(pm2Calls(sandboxes.postPullRefusal)).toEqual([]);
  });

  it('never resets to an unknown pre-pull commit', () => {
    const { repo, aheadSha } = sandboxes.unknownPrevious;
    const { status, stdout } = results.unknownPrevious;
    expect(status).toBe(1);
    expect(stdout).toContain('STEP:runtime-preflight:failed:Unsupported Node.js runtime; update stopped');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(aheadSha);
    expect(existsSync(join(repo, 'ahead.txt'))).toBe(true);
    expect(pm2Calls(sandboxes.unknownPrevious)).toEqual([]);
  });

  it('still pulls and updates when the target supports the runtime', () => {
    const { repo, aheadSha } = sandboxes.cleanAhead;
    expect(results.cleanAhead.status, updateOutcome(results.cleanAhead)).toBe(0);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()).toBe(aheadSha);
  });

  const dependencyCalls = box => readFileSync(box.dependencyCalls, 'utf8').trim().split(/\r?\n/);
  const installCalls = box => dependencyCalls(box).filter(call => call.endsWith(' install --no-save'));

  it('builds and verifies a real code-only update without any workspace installs', () => {
    const box = sandboxes.cleanAhead;
    expect(results.cleanAhead.status, updateOutcome(results.cleanAhead)).toBe(0);
    expect(dependencyCalls(box)).toEqual(['build client', 'rebuild server', 'health']);
    expect(pm2Calls(box).filter(call => call.startsWith('start '))).toHaveLength(1);
    expect(results.cleanAhead.stdout).toContain('STEP:npm-install:done:Verified existing workspace dependencies');
    expect(results.cleanAhead.stdout).toContain('STEP:verify:done:');
  });

  function dependencyReceipt(dir) {
    const hash = createHash('sha256').update(readFileSync(join(dir, 'package.json'))).update('\0');
    const lockfile = join(dir, 'package-lock.json');
    hash.update(existsSync(lockfile) ? readFileSync(lockfile) : '<no-lockfile>');
    return `v2:${hash.digest('hex')}`;
  }

  // The sandbox's own ensure-deps, with npm replaced so a redundant install is visible.
  function attachEnsureDeps(repo) {
    mkdirSync(join(repo, 'server', 'lib'), { recursive: true });
    copyFileSync(join(REPO_ROOT, 'scripts', 'ensure-deps.js'), join(repo, 'scripts', 'ensure-deps.js'));
    copyFileSync(join(REPO_ROOT, 'scripts', 'lib', 'workspaceDependencies.js'), join(repo, 'scripts', 'lib', 'workspaceDependencies.js'));
    writeFileSync(join(repo, 'scripts', 'trusted-rebuilds.js'), 'export const rebuildTrusted = () => true;\n');
    writeFileSync(join(repo, 'server', 'lib', 'bufferedSpawn.js'), `
      import { fileURLToPath } from 'node:url';
      export const prepareCliSpawn = (command, args) => ({
        command: process.execPath,
        args: [fileURLToPath(new URL('../../fake-npm.js', import.meta.url)), ...args]
      });
    `);
    writeFileSync(join(repo, 'fake-npm.js'), `
      import { mkdirSync, writeFileSync } from 'node:fs';
      import { join } from 'node:path';
      const cwd = process.cwd();
      const marker = join(cwd, 'node_modules', 'npm-ran');
      mkdirSync(join(marker, '..'), { recursive: true });
      writeFileSync(marker, '1');
    `);
  }

  it('wipes node_modules for a lockfile-only update and leaves a receipt ensure-deps trusts', () => {
    const box = sandboxes.lockfileOnly;
    const result = results.lockfileOnly;
    // Each file contains only a fixture-owned exit code or settlement observation.
    const observation = name => {
      try { return JSON.parse(readFileSync(join(box.scratch, name), 'utf8')); }
      catch (error) { return error.code === 'ENOENT' ? 'unobserved' : 'unreadable'; }
    };
    const handoff = {
      completion: result.stdout.includes('Update Complete!'),
      updater: observation('updater-exit'),
      innerShell: observation('inner-shell'),
      supervisor: observation('supervisor-exit'),
      outerShell: { code: result.status, signal: result.signal },
    };
    expect(result.status, JSON.stringify(handoff)).toBe(0);
    expect(handoff).toEqual({
      completion: true, updater: 0, innerShell: { code: 0, signal: null, terminal: true },
      supervisor: 0, outerShell: { code: 0, signal: null },
    });
    expect(installCalls(box)).toEqual(['client install --no-save']);
    expect(result.stdout).toContain('🧹 client package-lock.json changed in this update — clean reinstall (wiping node_modules)');
    expect(result.stdout).not.toContain('🧹 server ');
    expect(result.stdout).not.toContain('🧹 root ');
    expect(existsSync(join(box.repo, 'client', 'node_modules', 'stale-lockfile'))).toBe(false);
    expect(existsSync(join(box.repo, 'server', 'node_modules', 'keep-server'))).toBe(true);
    expect(existsSync(join(box.repo, 'node_modules', 'keep-root'))).toBe(true);
    const hashes = JSON.parse(readFileSync(join(box.repo, 'data', 'deps-hashes.json'), 'utf8'));
    expect(hashes.client).toBe(dependencyReceipt(join(box.repo, 'client')));
    expect(hashes).not.toHaveProperty('root');
    expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
    attachEnsureDeps(box.repo);
    const output = execFileSync(process.execPath, [join(box.repo, 'scripts', 'ensure-deps.js')], { cwd: box.repo, encoding: 'utf8' });
    expect(output).not.toMatch(/reinstall|installing/i);
    for (const rel of ['node_modules/npm-ran', 'client/node_modules/npm-ran', 'server/node_modules/npm-ran']) {
      expect(existsSync(join(box.repo, rel))).toBe(false);
    }
  });

  it('wipes the workspace named by a pending reconcile marker when the pull diff is empty', () => {
    const box = sandboxes.pending;
    const result = results.pending;
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(installCalls(box)).toEqual(['server install --no-save']);
    expect(result.stdout).toContain('🧹 server package-lock.json changed in this update — clean reinstall (wiping node_modules)');
    expect(result.stdout).not.toContain('🧹 client ');
    expect(result.stdout).not.toContain('🧹 root ');
    expect(existsSync(join(box.repo, 'server', 'node_modules', 'stale-pending'))).toBe(false);
    expect(existsSync(join(box.repo, 'client', 'node_modules', 'keep-client'))).toBe(true);
    expect(existsSync(join(box.repo, 'node_modules', 'keep-root'))).toBe(true);
    expect(existsSync(join(box.repo, 'data', 'dependency-reconcile-pending.json'))).toBe(false);
    const hashes = JSON.parse(readFileSync(join(box.repo, 'data', 'deps-hashes.json'), 'utf8'));
    expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
    attachEnsureDeps(box.repo);
    const output = execFileSync(process.execPath, [join(box.repo, 'scripts', 'ensure-deps.js')], { cwd: box.repo, encoding: 'utf8' });
    expect(output).not.toMatch(/reinstall|installing/i);
    expect(existsSync(join(box.repo, 'server', 'node_modules', 'npm-ran'))).toBe(false);
  });

  it.each(repairCases)('repairs %s and reuses the other verified workspaces', (scenario, _options, expected) => {
    const box = sandboxes[scenario];
    const pg = join(box.repo, 'server', 'node_modules', 'pg', 'package.json');
    const receipt = join(box.repo, 'data', 'deps-hashes.json');
    const result = results[scenario];
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(installCalls(box)).toEqual(expected.map(label => `${label} install --no-save`));
    expect(JSON.parse(readFileSync(pg, 'utf8')).version).toBe('0.0.0');
    const hashes = JSON.parse(readFileSync(receipt, 'utf8'));
    expect(hashes.server).toBe(dependencyReceipt(join(box.repo, 'server')));
    if (scenario === 'changed npm config') {
      const config = readFileSync(join(box.repo, 'client', '.npmrc'));
      expect(config.toString()).toContain('prefer-offline=true');
      expect(hashes.npmrc.client).toBe(createHash('sha256').update(config).digest('hex'));
    }
  });

  it('builds after the stop and the install when a workspace needs packages', () => {
    const names = timelineOf(sandboxes['changed npm config']).map(({ name }) => name);
    const order = ['setup-cert.js', 'pm2 delete portos-server --silent', 'npm install client', 'run-migrations.js', 'build',
      `pm2 start ecosystem.config.cjs --only ${productionApps}`].map(name => names.indexOf(name));
    expect(order, names.join('\n')).toEqual([...order].sort((a, b) => a - b));
    expect(order).not.toContain(-1);
  });

  it('reconciles the pinned local revision without pulling a newer origin commit or touching the running browser', () => {
    const box = sandboxes.pinned;
    const result = results.pinned;
    expect(result.status, updateOutcome(result)).toBe(0);
    expect(result.stdout).toContain('Using the checked-out revision without pulling');
    // No previous commit is compared here; the receipts alone keep the installed packages.
    expect(installCalls(box)).toEqual([]);
    expect(existsSync(join(box.repo, 'server', 'node_modules', 'keep-server'))).toBe(true);
    expect(result.stdout).toContain('STEP:npm-install:done:Verified existing workspace dependencies');
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: box.repo, encoding: 'utf8' }).trim()).toBe(box.headSha);
    for (const step of ['npm-install', 'migrations', 'build', 'verify']) {
      expect(result.stdout).toContain(`STEP:${step}:done:`);
    }
    expect(pm2Calls(box).filter(line => line.startsWith('start '))).toEqual([`start ecosystem.config.cjs --only ${productionApps}`]);
    expect(pm2Calls(box)).not.toContain('delete portos-browser --silent');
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

  it.each(markerCases)('refuses %s before the update touches PM2', (description) => {
    const box = sandboxes[description];
    const result = results[description];
    expect(result.status, updateOutcome(result)).not.toBe(0);
    expect(result.stdout).toContain('An existing rebase or patch application must be resolved before updating');
    expect(pm2Calls(box)).toEqual([]);
    expect(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: box.repo, encoding: 'utf8' }).trim()).toBe(box.headSha);
  });

  it('refuses a moved local revision before stopping any process', () => {
    const box = sandboxes.moved;
    const result = results.moved;
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('The local revision changed before reconciliation');
    expect(pm2Calls(box)).toEqual([]);
  });

  it('preserves the pending reconciliation marker and prior receipts on failed native rebuild', () => {
    const box = sandboxes.failedRebuild;
    const receipt = join(box.repo, 'data', 'deps-hashes.json');
    const result = results.failedRebuild;
    expect(result.status).toBe(1);
    expect(installCalls(box)).toEqual(['server install --no-save']);
    expect(result.stdout).toContain('STEP:restart:warning:');
    expect(existsSync(join(box.repo, 'data', 'dependency-reconcile-pending.json'))).toBe(true);
    expect(readFileSync(receipt, 'utf8')).toBe(priorReceipts);
  });

  it('refuses a linked tree before dependency commands or stopping apps', () => {
    const box = sandboxes.linked;
    const shared = join(box.scratch, 'shared-deps');
    const result = results.linked;
    expect(result.status).toBe(1);
    expect(result.stdout).toContain('Refusing update: node_modules is linked to another checkout.');
    expect(pm2Calls(box)).toEqual([]);
    expect(existsSync(box.dependencyCalls)).toBe(false);
    expect(readFileSync(join(shared, 'pg', 'package.json'), 'utf8')).toContain('0.0.0');
  });
});
