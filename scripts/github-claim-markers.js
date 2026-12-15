import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CONTRIBUTOR_LABELS, IN_PROGRESS_LABEL } from '../server/lib/dispatchLabels.js';
import { claimIssueNumber } from '../server/lib/issueClaimEvidence.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';
import { readGithubClaimIssueNumbers } from './github-claim-pr-work.js';

const execFileAsync = promisify(execFile);
const run = async (command, args) => (await execFileAsync(command, args, {
  timeout: 30_000, maxBuffer: 10 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
})).stdout.trim();

function claimState(raw) {
  const { state, assignees, labels } = JSON.parse(raw);
  if (!['OPEN', 'CLOSED'].includes(state) ||
    !Array.isArray(assignees) || assignees.some(item => !item?.login || typeof item.login !== 'string') ||
    !Array.isArray(labels) || labels.some(item => !item?.name || typeof item.name !== 'string')) {
    throw new Error('Unreadable issue state');
  }
  return {
    open: state === 'OPEN',
    assignees: assignees.map(item => item.login.toLowerCase()),
    labels: new Set(labels.map(item => item.name.toLowerCase())),
  };
}

const parked = issue => !issue.open || issue.labels.has('blocked') || issue.labels.has('needs-input');

async function markClaim(host, repo, issueNumber) {
  const issue = Number(issueNumber);
  if (!/^[\w.-]+$/.test(host || '') || !/^[\w.-]+\/[\w.-]+$/.test(repo || '') ||
    !/^[1-9]\d*$/.test(issueNumber || '') || !Number.isSafeInteger(issue)) return 'invalid-claim-target';

  const repoSpec = `${host}/${repo}`;
  const branch = `claim/issue-${issueNumber}`;
  const git = (...args) => run('git', args);
  const gh = (...args) => run('gh', args);
  const readIssue = () => gh('issue', 'view', issueNumber, '--repo', repoSpec, '--json', 'state,assignees,labels').then(claimState);
  const edit = (...args) => gh('issue', 'edit', issueNumber, '--repo', repoSpec, ...args);

  if (await git('symbolic-ref', '--quiet', '--short', 'HEAD') !== branch) return 'wrong-claim-checkout';
  const me = (await gh('api', '--hostname', host, 'user', '--jq', '.login')).toLowerCase();
  if (!/^[\w-]+$/.test(me)) return 'forge-account-unavailable';

  const before = await readIssue();
  // An existing assignment by the same login may belong to another install.
  if (parked(before) || before.assignees.length || before.labels.has(IN_PROGRESS_LABEL)) return 'preexisting-claim-or-ineligible';
  try {
    await edit('--add-assignee', '@me', '--add-label', IN_PROGRESS_LABEL);
  } catch {
    return 'claim-marker-write-failed';
  }

  const [local, remote, prs] = await Promise.all([
    git('for-each-ref', '--format=%(refname:short)', 'refs/heads'),
    git('ls-remote', '--heads', 'origin', branch, `next/issue-${issueNumber}`, `cos/*/issue-${issueNumber}/*`),
    readGithubClaimIssueNumbers(host, repo),
  ]);
  if (!prs) return 'open-pr-evidence-unavailable';
  if (prs.has(issue)) return 'competing-open-pr';
  if (remote || local.split('\n').some(ref => ref !== branch && claimIssueNumber(ref) === issue)) {
    return 'competing-claim-ref';
  }

  const after = await readIssue();
  if (parked(after) || !after.labels.has(IN_PROGRESS_LABEL) ||
    after.assignees.length !== 1 || after.assignees[0] !== me) return 'claim-marker-readback-mismatch';

  // Invitations are independent of ownership and are retired only after verification.
  for (const label of CONTRIBUTOR_LABELS) {
    if (after.labels.has(label)) await edit('--remove-label', label).catch(() => null);
  }
  return null;
}

if (isDirectlyInvoked(import.meta.url)) {
  const [host, repo, issueNumber] = process.argv.slice(2);
  const reason = await markClaim(host, repo, issueNumber).catch(() => 'claim-evidence-unavailable');
  if (reason) {
    const target = /^[1-9]\d*$/.test(issueNumber || '') ? ` #${issueNumber}` : '';
    console.log(`yielded candidate${target} (${reason})`);
    process.exitCode = 1;
  }
}
