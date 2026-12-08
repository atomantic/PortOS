import { afterEach, it, expect } from 'vitest';
import { mkdtemp, rm, readFile, writeFile, mkdir, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { execFile } from '../lib/childProcess.js';
import { assertGitWorkSettled, execGit } from '../lib/execGit.js';
import { localReviewLifecycle } from '../lib/localReviewLifecycle.js';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./local-review-lifecycle.mjs', import.meta.url));
let workflow;

// A test deadline does not cancel its async body or its admitted Git work.
afterEach(async () => { await Promise.allSettled([workflow]); });

it('resumes one completed delivery across creation retries, restarts and multiple feedback pushes without relabeling its reviewed head', () => {
  workflow = exerciseDelivery();
  return workflow;
});

async function exerciseDelivery() {
  const cwd = await mkdtemp(join(tmpdir(), 'review-lifecycle-'));
  const git = async (...args) => (await execGit(args, cwd)).stdout.trim();
  const run = (action, base, value) => localReviewLifecycle(cwd, {
    action, base, ...(action === 'complete' ? { status: value } : { prUrl: value }),
  });
  let cliHeld = false;
  const cli = async (...args) => {
    try {
      const { stdout } = await exec(process.execPath, [script, ...args], { cwd, timeout: 15000 });
      return args[0] === 'publication-head' ? stdout.trim() : JSON.parse(stdout);
    } catch (error) {
      cliHeld ||= Boolean(error.killed || error.signal);
      throw error;
    }
  };
  const phase = async (status, reviewedHead) => {
    const head = await git('rev-parse', 'HEAD');
    const start = await git('rev-list', '--max-parents=0', 'HEAD');
    const commits = await git('rev-list', '--count', `${start}..${head}`);
    await writeFile(join(cwd, '.git/portos-local-review-state'), `LOCAL_PHASE_START_SHA=${start}\nLOCAL_PHASE_COMMITS=${commits}\nLOCAL_STOP_TRIGGERED=${status === 'partial'}\nLOCAL_STOP_INDEX=${status === 'partial' ? 0 : -1}\nLOCAL_STOP_REVIEW_COMMITS=${status === 'partial' ? commits : -1}\nLOCAL_OVERALL_STATUS=${status}\nLOCAL_REVIEWED_HEAD_SHA=${reviewedHead ?? head}\nLOCAL_REMEDIATED_HEAD_SHA=${head}\n`);
  };
  const commit = () => git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'change');
  const pr = 'https://github.com/example/repo/pull/1';
  try {
    await git('init', '-q', '-b', 'delivery');
    await git('init', '--bare', '-q', join(cwd, 'remote.git'));
    await git('remote', 'add', 'origin', join(cwd, 'remote.git'));
    await commit();
    expect((await run('check', 'main')).reusable).toBe(false);
    expect(await run('check', 'main', pr)).toMatchObject({ reusable: false, legacyPublished: true, receipt: null });
    // Failed starts and pending/findings are never successful phase completion.
    await expect(cli('complete', 'main', 'pending')).rejects.toMatchObject({
      code: 1,
      stdout: '',
      stderr: 'Local review lifecycle evidence is missing, invalid or belongs to another delivery; preserve it and stop.\n',
    });
    expect((await run('check', 'main')).reusable).toBe(false);
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await phase('clean');
    const completed = await cli('complete', 'main', 'clean');
    expect(completed).toMatchObject({ version: 2, completedHead: await git('rev-parse', 'HEAD'), inspectionProvenance: 'recorded' });
    expect((await run('check', 'main')).receipt.reviewedHead).toBe(completed.reviewedHead);
    expect(await cli('publication-head', 'main', 'clean')).toBe(completed.completedHead);
    await expect(cli('publication-head', 'main', 'partial')).rejects.toMatchObject({ code: 1 });
    // A failed create can retry on the same head without another review.
    expect((await run('check', 'main')).reusable).toBe(true);
    await git('push', '-q', '-u', 'origin', 'delivery');
    await cli('publish', 'main', pr);
    await run('publish', 'main', pr); // interrupted publication is idempotent
    for (let n = 0; n < 2; n++) {
      await commit();
      await git('push', '-q', 'origin', 'delivery');
      const resumed = await run('check', 'main', pr);
      expect(resumed.reusable).toBe(true);
      expect(resumed.receipt.reviewedHead).toBe(completed.reviewedHead);
      expect(resumed.receipt.reviewedHead).not.toBe(await git('rev-parse', 'HEAD'));
    }
    // A real fresh process must recover the durable receipt after feedback pushes.
    expect(await cli('check', 'main', pr)).toMatchObject({
      reusable: true, receipt: { reviewedHead: completed.reviewedHead, prUrl: pr, status: 'clean' },
    });
    expect((await run('check', 'main', pr.replace('/1', '/2'))).reusable).toBe(false);
    expect((await run('check', 'other-base', pr)).reusable).toBe(false);
    expect((await run('check', 'main')).reusable).toBe(false);
    await expect(run('complete', 'main', 'clean')).rejects.toThrow();
    await git('checkout', '-qb', 'new-delivery');
    expect((await run('check', 'main', pr)).reusable).toBe(false);
    await phase('review-blocked', '');
    await run('complete', 'main', 'review-blocked');
    await run('publish', 'main', pr.replace('/1', '/2'));
    expect((await run('check', 'main', pr.replace('/1', '/2'))).receipt.status).toBe('review-blocked');
    // Availability recovery may finish the missing reviewer in the same delivery.
    await phase('clean');
    await run('complete', 'main', 'clean');
    expect((await run('check', 'main', pr.replace('/1', '/2'))).receipt.status).toBe('clean');
    expect(await readFile(join(cwd, '.git/portos-local-review-lifecycle'), 'utf8')).not.toContain('findings');

    await git('checkout', '-qb', 'optional-unavailable-delivery');
    await phase('clean', '');
    expect(await cli('complete', 'main', 'clean')).toMatchObject({ reviewedHead: null, inspectionProvenance: 'unavailable' });
    const optionalPhasePath = join(cwd, '.git/portos-local-review-state');
    await writeFile(optionalPhasePath, (await readFile(optionalPhasePath, 'utf8')).replace('LOCAL_STOP_TRIGGERED=false', 'LOCAL_STOP_TRIGGERED=true')
      .replace('LOCAL_STOP_INDEX=-1', 'LOCAL_STOP_INDEX=0').replace('LOCAL_STOP_REVIEW_COMMITS=-1', 'LOCAL_STOP_REVIEW_COMMITS=0'));
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });

    await git('checkout', '-qb', 'partial-delivery');
    const inspected = await git('rev-parse', 'HEAD');
    await commit();
    const remediated = await git('rev-parse', 'HEAD');
    await phase('partial', inspected);
    const phasePath = join(cwd, '.git/portos-local-review-state');
    const validPartial = await readFile(phasePath, 'utf8');
    await writeFile(phasePath, validPartial.replace(`LOCAL_REVIEWED_HEAD_SHA=${inspected}`, 'LOCAL_REVIEWED_HEAD_SHA='));
    await expect(cli('complete', 'main', 'partial')).rejects.toMatchObject({ code: 1 });
    await writeFile(phasePath, validPartial.replace('LOCAL_STOP_TRIGGERED=true', 'LOCAL_STOP_TRIGGERED=false'));
    await expect(cli('complete', 'main', 'partial')).rejects.toMatchObject({ code: 1 });
    await writeFile(phasePath, validPartial.replace(/LOCAL_PHASE_COMMITS=\d+/, 'LOCAL_PHASE_COMMITS=999'));
    await expect(cli('complete', 'main', 'partial')).rejects.toMatchObject({ code: 1 });
    await writeFile(phasePath, validPartial);
    const partial = await cli('complete', 'main', 'partial');
    expect(partial).toMatchObject({ completedHead: remediated, reviewedHead: inspected, inspectionProvenance: 'recorded' });
    expect(await cli('publication-head', 'main', 'partial')).toBe(remediated);
    // Creation interrupted after completion can resume, but new commits cannot be silently published.
    expect((await cli('check', 'main')).reusable).toBe(true);
    await commit();
    await expect(cli('publish', 'main', pr)).rejects.toMatchObject({ code: 1 });
    await expect(cli('publication-head', 'main', 'partial')).rejects.toMatchObject({ code: 1 });
    await git('reset', '--hard', remediated);
    await cli('publish', 'main', pr);
    await commit();
    expect(await cli('check', 'main', pr)).toMatchObject({ reusable: true, receipt: { ...partial, prUrl: pr },
      inspection: { completedHead: remediated, reviewedHead: inspected, inspectionProvenance: 'recorded' } });

    await git('checkout', '-qb', 'invalid-evidence');
    const receiptPath = join(cwd, '.git/portos-local-review-lifecycle');
    const original = await readFile(receiptPath, 'utf8');
    await phase('clean', 'f'.repeat(40));
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await phase('partial');
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await phase('clean');
    await commit();
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await phase('clean');
    await writeFile(join(cwd, '.git/portos-review-status'), `REVIEW_STATUS=clean\nREVIEW_HEAD=${inspected}\n`);
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await writeFile(join(cwd, '.git/portos-review-status'), 'REVIEW_STATUS=clean\nREVIEW_STATUS=clean\n');
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await writeFile(join(cwd, '.git/portos-review-status'), 'REVIEW_STATUS=clean\n');
    await mkdir(`${receiptPath}.tmp`);
    await expect(cli('complete', 'main', 'clean')).rejects.toMatchObject({ code: 1 });
    await rmdir(`${receiptPath}.tmp`);
    expect(await readFile(receiptPath, 'utf8')).toBe(original);

    const legacy = { ...completed, version: 1, branch: 'invalid-evidence', reviewedHead: await git('rev-parse', 'HEAD'), prUrl: pr };
    delete legacy.completedHead;
    delete legacy.inspectionProvenance;
    await writeFile(receiptPath, JSON.stringify(legacy));
    expect(await cli('check', 'main', pr)).toMatchObject({ reusable: true, receipt: legacy,
      inspection: { reviewedHead: null, completedHead: legacy.reviewedHead, inspectionProvenance: 'legacy-unknown' } });
    await commit();
    expect((await cli('check', 'main', pr)).reusable).toBe(true);
    expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual(legacy);
    await writeFile(receiptPath, JSON.stringify({ ...legacy, prUrl: '', reviewedHead: await git('rev-parse', 'HEAD') }));
    expect((await cli('check', 'main')).inspection).toMatchObject({ reviewedHead: null, inspectionProvenance: 'legacy-unknown' });
    expect(await cli('publication-head', 'main', 'clean')).toBe(await git('rev-parse', 'HEAD'));
    await cli('publish', 'main', pr);
    const malformed = { ...legacy, version: 2, completedHead: legacy.reviewedHead, reviewedHead: null, inspectionProvenance: 'recorded' };
    await writeFile(receiptPath, JSON.stringify(malformed));
    await expect(cli('check', 'main', pr)).rejects.toMatchObject({ code: 1 });
    expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual(malformed);

  } finally {
    // biome-ignore lint/correctness/noUnsafeFinally: cleanup-verification failure must surface and deliberately supersedes the body outcome
    if (cliHeld) throw new Error('Local review CLI settlement is unconfirmed; fixture retained');
    assertGitWorkSettled(cwd);
    await rm(cwd, { recursive: true, force: true });
  }
}

it('confines writes to the selected linked checkout across a blocked review and resumed publication', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-worktrees-'));
  const primary = join(root, 'primary');
  const claim = join(root, 'claim');
  const other = join(root, 'other');
  const branch = 'claim/issue-123';
  const git = async (cwd, ...args) => (await execGit(args, cwd)).stdout.trim();
  const cli = (cwd, ...args) => exec(process.execPath, [script, ...args], { cwd, timeout: 15000 });
  const writer = (cwd, action, ...args) => cli(cwd, action, claim, branch, ...args);
  const commit = cwd => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'change');
  try {
    await mkdir(primary);
    await git(primary, 'init', '-q', '-b', 'main');
    await git(primary, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
    await commit(primary);
    await git(primary, 'worktree', 'add', '-qb', branch, claim);
    await git(primary, 'worktree', 'add', '-qb', 'other', other);
    const inspected = await git(claim, 'rev-parse', 'HEAD');
    const records = ['portos-local-review-state', 'portos-review-status'];
    await writer(claim, 'init-phase');
    await writer(claim, 'init-status');
    const filesFor = cwd => Promise.all(records.map(name => git(cwd, 'rev-parse', '--path-format=absolute', '--git-path', name)));
    const claimFiles = await filesFor(claim);
    const claimBefore = await Promise.all(claimFiles.map(path => readFile(path)));
    for (const cwd of [primary, other]) {
      const files = await filesFor(cwd);
      await Promise.all(files.map((path, index) => writeFile(path, `old private bytes ${index}\n`)));
      const before = await Promise.all(files.map(path => readFile(path)));
      const actions = [
        ['init-phase'], ['write-phase', 'LOCAL_OVERALL_STATUS=review-blocked'],
        ['write-phase', `LOCAL_REVIEWER_START_SHA=${inspected}`],
        ['init-status'], ['write-status', 'review-blocked'], ['record-head', inspected],
      ];
      for (const [action, ...args] of actions) {
        await expect(writer(cwd, action, ...args)).rejects.toMatchObject({ code: 1 });
      }
      expect(await Promise.all(files.map(path => readFile(path)))).toEqual(before);
    }
    await expect(cli(claim, 'write-status', claim, 'other', 'review-blocked')).rejects.toMatchObject({ code: 1 });
    const claimGitDir = await git(claim, 'rev-parse', '--absolute-git-dir');
    await expect(exec(process.execPath, [script, 'write-status', claim, branch, 'review-blocked'], {
      cwd: primary, env: { ...process.env, GIT_DIR: claimGitDir, GIT_WORK_TREE: claim }, timeout: 15000,
    })).rejects.toMatchObject({ code: 1 });
    expect(await Promise.all(claimFiles.map(path => readFile(path)))).toEqual(claimBefore);

    await writer(claim, 'write-phase', `LOCAL_REVIEWED_HEAD_SHA=${inspected}`);
    await commit(claim);
    const completed = await git(claim, 'rev-parse', 'HEAD');
    await writer(claim, 'write-phase', 'LOCAL_OVERALL_STATUS=review-blocked',
      'LOCAL_PHASE_COMMITS=1', `LOCAL_REMEDIATED_HEAD_SHA=${completed}`);
    await writer(claim, 'write-status', 'review-blocked');
    await cli(claim, 'complete', 'main', 'review-blocked');
    const pr = 'https://github.com/example/repo/pull/123';
    await cli(claim, 'publish', 'main', pr);
    const blocked = await Promise.all(claimFiles.map(path => readFile(path)));
    await expect(writer(claim, 'init-phase')).rejects.toMatchObject({ code: 1 });
    await writer(claim, 'init-status');
    expect(await Promise.all(claimFiles.map(path => readFile(path)))).toEqual(blocked);

    await writer(claim, 'write-phase', 'LOCAL_OVERALL_STATUS=clean');
    await writer(claim, 'write-status', 'clean', inspected);
    await cli(claim, 'complete', 'main', 'clean');
    const { stdout } = await cli(claim, 'check', 'main', pr);
    expect(JSON.parse(stdout)).toMatchObject({
      reusable: true, receipt: { status: 'clean', prUrl: pr },
      inspection: { reviewedHead: inspected, completedHead: completed },
    });

    // An ordinary review can explicitly select the primary checkout.
    const [primaryPhase] = await filesFor(primary);
    await rm(primaryPhase);
    await cli(primary, 'init-phase', primary, 'main');
    expect(await readFile(primaryPhase, 'utf8')).toContain(`LOCAL_PHASE_START_SHA=${inspected}\n`);
  } finally {
    assertGitWorkSettled(root);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it('saves and updates LOCAL_REVIEWER_START_SHA through the checked CLI writer while preserving checkout, branch and SHA guards', async () => {
  const root = await mkdtemp(join(tmpdir(), 'review-reviewer-start-'));
  const primary = join(root, 'primary');
  const claim = join(root, 'claim');
  const branch = 'claim/issue-22102';
  const git = async (cwd, ...args) => (await execGit(args, cwd)).stdout.trim();
  const cli = (cwd, ...args) => exec(process.execPath, [script, ...args], { cwd, timeout: 15000 });
  const commit = cwd => git(cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'change');
  try {
    await mkdir(primary);
    await git(primary, 'init', '-q', '-b', 'main');
    await git(primary, 'remote', 'add', 'origin', 'https://github.com/example/repo.git');
    await commit(primary);
    await git(primary, 'worktree', 'add', '-qb', branch, claim);

    const initialHead = await git(claim, 'rev-parse', 'HEAD');
    const phasePath = await git(claim, 'rev-parse', '--path-format=absolute', '--git-path', 'portos-local-review-state');

    await cli(claim, 'init-phase', claim, branch);
    const initialized = await readFile(phasePath, 'utf8');
    expect(initialized).toContain(`LOCAL_PHASE_START_SHA=${initialHead}\n`);
    expect(initialized).not.toContain('LOCAL_REVIEWER_START_SHA=');

    // Reject wrong checkout, wrong branch, and invalid SHA values without modifying state.
    await expect(cli(primary, 'write-phase', claim, branch, `LOCAL_REVIEWER_START_SHA=${initialHead}`)).rejects.toMatchObject({ code: 1 });
    await expect(cli(claim, 'write-phase', claim, 'main', `LOCAL_REVIEWER_START_SHA=${initialHead}`)).rejects.toMatchObject({ code: 1 });
    await expect(cli(claim, 'write-phase', claim, branch, 'LOCAL_REVIEWER_START_SHA=')).rejects.toMatchObject({ code: 1 });
    await expect(cli(claim, 'write-phase', claim, branch, 'LOCAL_REVIEWER_START_SHA=not-a-sha')).rejects.toMatchObject({ code: 1 });
    expect(await readFile(phasePath, 'utf8')).toBe(initialized);

    // Save the reviewer-start SHA, reload the phase file, and confirm it persists alongside existing fields.
    await cli(claim, 'write-phase', claim, branch, `LOCAL_REVIEWER_START_SHA=${initialHead}`);
    const afterFirst = await readFile(phasePath, 'utf8');
    expect(afterFirst).toContain(`LOCAL_PHASE_START_SHA=${initialHead}\n`);
    expect(afterFirst).toContain(`LOCAL_REVIEWER_START_SHA=${initialHead}\n`);

    // A later reviewer updates LOCAL_REVIEWER_START_SHA without altering LOCAL_PHASE_START_SHA, and completion succeeds.
    await commit(claim);
    const secondHead = await git(claim, 'rev-parse', 'HEAD');
    await cli(claim, 'write-phase', claim, branch, `LOCAL_REVIEWER_START_SHA=${secondHead}`);
    const afterSecond = await readFile(phasePath, 'utf8');
    expect(afterSecond).toContain(`LOCAL_PHASE_START_SHA=${initialHead}\n`);
    expect(afterSecond).toContain(`LOCAL_REVIEWER_START_SHA=${secondHead}\n`);

    await cli(claim, 'write-phase', claim, branch,
      'LOCAL_OVERALL_STATUS=clean', 'LOCAL_PHASE_COMMITS=1',
      `LOCAL_REVIEWED_HEAD_SHA=${secondHead}`, `LOCAL_REMEDIATED_HEAD_SHA=${secondHead}`);
    const { stdout } = await cli(claim, 'complete', 'main', 'clean');
    expect(JSON.parse(stdout)).toMatchObject({
      version: 2, branch, status: 'clean', completedHead: secondHead, reviewedHead: secondHead, inspectionProvenance: 'recorded',
    });
  } finally {
    assertGitWorkSettled(root);
    await rm(root, { recursive: true, force: true });
  }
}, 30000);
