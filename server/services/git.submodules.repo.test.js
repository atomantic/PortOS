import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGit } from '../lib/execGit.js';
import { makeGitSandbox, destroyGitSandbox, SKIP_HEAVY_INTEGRATION } from '../lib/gitTestRepo.js';
import { commitSubmodulePointer, getSubmodules, updateSubmodule } from './gitSubmodules.js';

// Real Git, with temporary repositories only. The submodule is a local clone, so
// git refuses its file transport unless it is allowed. `updateSubmodule` builds its
// own commands, so the allowance goes in the environment for this suite and is restored after.
// So does an identity: the submodule checkout is a fresh clone, and a hosted runner has no global one.
const SUITE_GIT_CONFIG = {
  GIT_CONFIG_COUNT: '3',
  GIT_CONFIG_KEY_0: 'protocol.file.allow', GIT_CONFIG_VALUE_0: 'always',
  GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Test',
  GIT_CONFIG_KEY_2: 'user.email', GIT_CONFIG_VALUE_2: 'test@example.com',
};
const SUB = 'lib/dep';

describe.skipIf(SKIP_HEAVY_INTEGRATION)('submodule row state against real repositories', () => {
  const saved = {};
  const sandboxes = [];

  beforeAll(() => {
    for (const [key, value] of Object.entries(SUITE_GIT_CONFIG)) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterAll(() => {
    for (const key of Object.keys(SUITE_GIT_CONFIG)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  afterEach(async () => {
    await Promise.all(sandboxes.splice(0).map(({ scratch }) => destroyGitSandbox(scratch)));
  });

  const sandbox = async (options) => {
    const made = await makeGitSandbox(options);
    sandboxes.push(made);
    return made;
  };
  const git = (args, cwd) => execGit(args, cwd).then(result => result.stdout.trim());
  const commitAll = async (cwd, message) => {
    await git(['add', '-A'], cwd);
    await git(['commit', '-m', message], cwd);
    return git(['rev-parse', 'HEAD'], cwd);
  };
  // `.gitmodules` is read from the working tree, so a branch value written here is what the row sees.
  const writeGitmodules = async (app, url, branch) => {
    const branchLine = branch === undefined ? '' : `\tbranch = ${branch}\n`;
    await writeFile(join(app.repo, '.gitmodules'), `[submodule "${SUB}"]\n\tpath = ${SUB}\n\turl = ${url}\n${branchLine}`);
    await commitAll(app.repo, 'follow a branch');
  };

  // The remote has main at the commit the superproject pins, and a feature branch one commit past it.
  async function setup() {
    const dep = await sandbox({ origin: true });
    const app = await sandbox();
    await git(['checkout', '-b', 'feature'], dep.repo);
    await writeFile(join(dep.repo, 'feature.txt'), 'feature\n');
    const featureTip = await commitAll(dep.repo, 'feature work');
    await git(['push', 'origin', 'feature'], dep.repo);
    await git(['checkout', 'main'], dep.repo);
    await git(['-c', 'protocol.file.allow=always', 'submodule', 'add', dep.origin, SUB], app.repo);
    await commitAll(app.repo, 'add dep');
    const url = dep.origin;
    return { dep, app, featureTip, url };
  }

  // The commit a later `main` push adds, fetched into the checkout and pinned there, as a refresh would leave it.
  async function advanceMain(dep, app) {
    await writeFile(join(dep.repo, 'main.txt'), 'main\n');
    const mainTip = await commitAll(dep.repo, 'main work');
    await git(['push', 'origin', 'main'], dep.repo);
    await git(['fetch', 'origin'], join(app.repo, SUB));
    await git(['checkout', mainTip], join(app.repo, SUB));
    return mainTip;
  }

  it('compares with the remote default branch when .gitmodules names none', async () => {
    const { app } = await setup();

    const [sub] = await getSubmodules(app.repo);

    expect(sub).toMatchObject({ path: SUB, fetched: true, behind: 0, outOfSync: false, pointerStaged: false, trackingRef: 'origin/HEAD' });
  });

  it('compares with the branch .gitmodules names, not origin/HEAD', async () => {
    const { app, url } = await setup();
    await writeGitmodules(app, url, 'feature');

    const [sub] = await getSubmodules(app.repo);

    expect(sub).toMatchObject({ fetched: true, behind: 1, trackingRef: 'origin/feature' });
  });

  it('compares with the superproject branch for a branch of "."', async () => {
    const { app, url } = await setup();
    await git(['checkout', '-b', 'feature'], app.repo);
    await writeGitmodules(app, url, '.');

    const [sub] = await getSubmodules(app.repo);

    expect(sub).toMatchObject({ fetched: true, behind: 1, trackingRef: 'origin/feature' });
  });

  it('reads a configured branch missing on the remote as unknown, not up to date', async () => {
    const { app, url } = await setup();
    await writeGitmodules(app, url, 'no-such-branch');

    const [sub] = await getSubmodules(app.repo);

    expect(sub).toMatchObject({ fetched: true, behind: null, latestCommit: null, trackingRef: null });
  });

  it('never hands an option-shaped branch name to git', async () => {
    const { app, url } = await setup();
    await writeGitmodules(app, url, '-evil');

    const [sub] = await getSubmodules(app.repo);

    expect(sub).toMatchObject({ behind: null, latestCommit: null, trackingRef: null });
  });

  it('reports a pointer staged but not committed, and commits it on request', async () => {
    const { dep, app } = await setup();
    const mainTip = await advanceMain(dep, app);
    await git(['add', SUB], app.repo);

    const [staged] = await getSubmodules(app.repo);
    expect(staged).toMatchObject({ path: SUB, pointerStaged: true, behind: 0, outOfSync: false, currentCommit: mainTip.slice(0, 7) });

    const result = await updateSubmodule(SUB, { repoPath: app.repo, commit: true });
    expect(result).toMatchObject({ committed: true, newCommit: mainTip.slice(0, 7) });

    const [committed] = await getSubmodules(app.repo);
    expect(committed).toMatchObject({ pointerStaged: false });
    expect(await git(['rev-parse', `HEAD:${SUB}`], app.repo)).toBe(mainTip);
  });

  it('commits a staged pointer as staged when the remote has moved on, and leaves the checkout alone', async () => {
    const { dep, app } = await setup();
    const stagedTip = await advanceMain(dep, app);
    await git(['add', SUB], app.repo);
    await writeFile(join(dep.repo, 'later.txt'), 'later\n');
    await commitAll(dep.repo, 'later work');
    await git(['push', 'origin', 'main'], dep.repo);
    // Another file the user staged for their own commit must stay out of the pointer commit.
    await writeFile(join(app.repo, 'notes.txt'), 'notes\n');
    await git(['add', 'notes.txt'], app.repo);

    const result = await commitSubmodulePointer(SUB, { repoPath: app.repo });

    expect(result).toMatchObject({ committed: true, newCommit: stagedTip.slice(0, 7) });
    expect(await git(['rev-parse', `HEAD:${SUB}`], app.repo)).toBe(stagedTip);
    expect(await git(['rev-parse', 'HEAD'], join(app.repo, SUB))).toBe(stagedTip);
    expect(await git(['show', '--name-only', '--format=', 'HEAD'], app.repo)).toBe(SUB);
    expect(await git(['diff', '--cached', '--name-only'], app.repo)).toBe('notes.txt');
  });

  it('commits a staged local submodule commit that was never pushed', async () => {
    const { app } = await setup();
    const subRepo = join(app.repo, SUB);
    await writeFile(join(subRepo, 'local.txt'), 'local\n');
    const localTip = await commitAll(subRepo, 'local work');
    await git(['add', SUB], app.repo);

    const result = await commitSubmodulePointer(SUB, { repoPath: app.repo });

    expect(result).toMatchObject({ committed: true, newCommit: localTip.slice(0, 7) });
    expect(await git(['rev-parse', `HEAD:${SUB}`], app.repo)).toBe(localTip);
    expect(await git(['rev-parse', 'HEAD'], subRepo)).toBe(localTip);
  });

  it('reports a new submodule as staged when HEAD has no entry for it', async () => {
    const { app } = await setup();
    const other = await sandbox({ origin: true });
    await git(['-c', 'protocol.file.allow=always', 'submodule', 'add', other.origin, 'lib/new'], app.repo);

    const subs = await getSubmodules(app.repo);

    expect(subs.find(s => s.path === 'lib/new')).toMatchObject({ pointerStaged: true });
    expect(subs.find(s => s.path === SUB)).toMatchObject({ pointerStaged: false });
  });

  it('moves a submodule that follows a branch along that branch', async () => {
    const { app, url, featureTip } = await setup();
    await writeGitmodules(app, url, 'feature');

    const result = await updateSubmodule(SUB, { repoPath: app.repo });

    expect(result).toMatchObject({ newCommit: featureTip.slice(0, 7), committed: false, outOfSync: true });
  });
});
