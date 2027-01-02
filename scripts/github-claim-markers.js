// Claim a GitHub issue: writes the assignee and in-progress label, and releases or yields on competing work.
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { CONTRIBUTOR_LABELS, IN_PROGRESS_LABEL } from '../server/lib/dispatchLabels.js';
import { claimIssueNumber } from '../server/lib/issueClaimEvidence.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { readGithubClaimIssueNumbers } from './github-claim-pr-work.js';
import { retryWithBackoff } from '../server/lib/retryWithBackoff.js';

const execFileAsync = promisify(execFile);
const run = async (command, args) => (await execFileAsync(command, args, {
  timeout: 30_000, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
})).stdout.trim();

const SCREEN_BRIDGE = join(import.meta.dirname, '../server/scripts/run-local-code-review.mjs');
// The abuse guard and the assessment model may both have to start first.
const SCREEN_TIMEOUT_MS = 10 * 60_000;

/** Ask PortOS whether an issue someone else filed passed its content check. An unfinished check is not a pass. */
const issueClear = request => new Promise(resolve => {
  const child = execFile(process.execPath, [SCREEN_BRIDGE], { timeout: SCREEN_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (_error, stdout) => {
    try { resolve(JSON.parse(stdout).ok === true); } catch { resolve(false); }
  });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify({ action: 'screen-issue', ...request }));
});

// Linked worktrees share one .git/config, so a write can meet another process's config.lock.
// Only that error is retried; six concurrent claims settle well within the total pause (~2.3 s plus jitter).
const CONFIG_LOCK_ERROR = /could not lock config file/;
// `git config --unset` exits 5 when the key is already absent: the goal state, not a failure.
const CONFIG_KEY_ABSENT_EXIT = 5;
const retryConfigLock = task => retryWithBackoff(task, {
  attempts: 6,
  delayFn: attempt => Math.min(800, 100 * 2 ** attempt) + Math.floor(Math.random() * 100),
  retryIf: error => CONFIG_LOCK_ERROR.test(error?.stderr ?? ''),
});

function claimState(raw) {
  const { state, assignees, labels, author } = JSON.parse(raw);
  if (!['OPEN', 'CLOSED'].includes(state) ||
    !Array.isArray(assignees) || assignees.some(item => !item?.login || typeof item.login !== 'string') ||
    !Array.isArray(labels) || labels.some(item => !item?.name || typeof item.name !== 'string')) {
    throw new Error('Unreadable issue state');
  }
  return {
    open: state === 'OPEN',
    author: typeof author?.login === 'string' ? author.login.toLowerCase() : null,
    assignees: assignees.map(item => item.login.toLowerCase()),
    labels: new Set(labels.map(item => item.name.toLowerCase())),
  };
}

const parked = issue => !issue.open || issue.labels.has('blocked') || issue.labels.has('needs-input');

async function markClaim(host, repo, issueNumber, { allowSelfAssignee = false } = {}) {
  const issue = Number(issueNumber);
  if (!/^[\w.-]+$/.test(host || '') || !/^[\w.-]+\/[\w.-]+$/.test(repo || '') ||
    !/^[1-9]\d*$/.test(issueNumber || '') || !Number.isSafeInteger(issue)) return { reason: 'invalid-claim-target' };

  const repoSpec = `${host}/${repo}`;
  const branch = `claim/issue-${issueNumber}`;
  const git = (...args) => run('git', args);
  const gh = (...args) => run('gh', args);
  // Returns null once the key reads back as true, else the command a person can run to set it.
  const storeKey = async () => {
    await retryConfigLock(() => git('config', markedKey, 'true')).catch(() => null);
    return await git('config', '--get', markedKey).catch(() => '') === 'true'
      ? null : `ownership key not stored; run: git config ${markedKey} true`;
  };
  // Returns null once the key is gone, else the command that removes it.
  const forget = () => retryConfigLock(() => git('config', '--unset', markedKey)).then(() => null, error => (
    error?.code === CONFIG_KEY_ABSENT_EXIT ? null : `ownership key not removed; run: git config --unset ${markedKey}`));
  const readIssue = () => gh('issue', 'view', issueNumber, '--repo', repoSpec, '--json', 'state,assignees,labels,author').then(claimState);
  const edit = (...args) => gh('issue', 'edit', issueNumber, '--repo', repoSpec, ...args);

  if (await git('symbolic-ref', '--quiet', '--short', 'HEAD') !== branch) return { reason: 'wrong-claim-checkout' };
  const me = (await gh('api', '--hostname', host, 'user', '--jq', '.login')).toLowerCase();
  if (!/^[\w-]+$/.test(me)) return { reason: 'forge-account-unavailable' };

  // Branch-scoped, so it disappears with the branch: proof that this checkout wrote the markers.
  const markedKey = `branch.${branch}.portosClaimMarked`;
  const soleOwner = state => state.assignees.length === 1 && state.assignees[0] === me;

  const before = await readIssue();
  let keyNote = null;
  let preassignedToSelf = false;
  const ownMarkers = !parked(before) && before.labels.has(IN_PROGRESS_LABEL) && soleOwner(before) &&
    await git('config', '--get', markedKey).catch(() => '') === 'true';
  if (!ownMarkers) {
    preassignedToSelf = allowSelfAssignee && soleOwner(before);
    // An existing assignment by the same login may belong to another install
    // unless the caller opted into claiming unstarted self-assigned issues.
    if (parked(before) || (before.assignees.length && !preassignedToSelf) || before.labels.has(IN_PROGRESS_LABEL)) {
      return { reason: 'preexisting-claim-or-ineligible' };
    }
    if (before.author !== me && !await issueClear({ host, repo, number: issueNumber, account: me, author: before.author })) {
      return { reason: "issue-needs-review; claim it from the app's Issues tab in PortOS to review it" };
    }
    try {
      const editArgs = preassignedToSelf
        ? ['--add-label', IN_PROGRESS_LABEL]
        : ['--add-assignee', '@me', '--add-label', IN_PROGRESS_LABEL];
      await edit(...editArgs);
    } catch {
      return { reason: 'claim-marker-write-failed' };
    }
    keyNote = await storeKey();
  }

  // Competing work or a readback mismatch means another worker is involved: leave the tracker alone (#23543).
  const verify = async () => {
    // Settle every source first: confirmed competition outranks an unreadable one, so it never triggers a release.
    const [local, remote, prs] = await Promise.allSettled([
      git('for-each-ref', '--format=%(refname:short)', 'refs/heads'),
      git('ls-remote', '--heads', 'origin', branch, `next/issue-${issueNumber}`, `cos/*/issue-${issueNumber}/*`),
      readGithubClaimIssueNumbers(host, repo),
    ]);
    if (prs.value?.has(issue)) return { reason: 'competing-open-pr' };
    if (remote.value || local.value?.split('\n').some(ref => ref !== branch && claimIssueNumber(ref) === issue)) {
      return { reason: 'competing-claim-ref' };
    }
    const failed = [local, remote, prs].find(source => source.status === 'rejected');
    if (failed) throw failed.reason;
    if (!prs.value) return { reason: 'open-pr-evidence-unavailable', unread: true };
    const after = await readIssue();
    if (parked(after) || !after.labels.has(IN_PROGRESS_LABEL) || !soleOwner(after)) {
      return { reason: 'claim-marker-readback-mismatch' };
    }
    return { after };
  };
  // Undo our own write, but only while a fresh read still shows this account alone.
  const release = async () => {
    if (!soleOwner(await readIssue())) return null;
    const removeArgs = preassignedToSelf
      ? ['--remove-label', IN_PROGRESS_LABEL]
      : ['--remove-assignee', '@me', '--remove-label', IN_PROGRESS_LABEL];
    await edit(...removeArgs);
    return { keyNote: await forget() };
  };

  const { after, reason, unread } = await verify()
    .catch(() => ({ reason: 'claim-evidence-unavailable', unread: true }));
  const freed = unread ? await release().catch(() => null) : null;
  if (unread && !freed) {
    return { reason: `${reason}; claim markers left in place, release unconfirmed` };
  }
  if (reason) {
    // Another worker is involved: a later run must not treat their markers as ours.
    const forgotNote = unread ? freed.keyNote : await forget();
    return { reason: forgotNote ? `${reason}; ${forgotNote}` : reason };
  }

  // Invitations are independent of ownership and are retired only after verification.
  for (const label of CONTRIBUTOR_LABELS) {
    if (after.labels.has(label)) await edit('--remove-label', label).catch(() => null);
  }
  return { reason: null, note: keyNote };
}

if (isDirectlyInvoked(import.meta.url)) {
  const rawArgs = process.argv.slice(2);
  const allowSelfAssignee = rawArgs.includes('--allow-self-assignee');
  const [host, repo, issueNumber] = rawArgs.filter(arg => arg !== '--allow-self-assignee');
  const { reason, note } = await markClaim(host, repo, issueNumber, { allowSelfAssignee })
    .catch(() => ({ reason: 'claim-evidence-unavailable' }));
  const target = /^[1-9]\d*$/.test(issueNumber || '') ? ` #${issueNumber}` : '';
  if (reason) {
    console.log(`yielded candidate${target} (${reason})`);
    process.exitCode = 1;
  } else {
    // A kept claim whose key could not be stored still exits 0; the note gives the command that sets it.
    console.log(`claimed${target}${note ? ` (${note})` : ''}`);
  }
}
