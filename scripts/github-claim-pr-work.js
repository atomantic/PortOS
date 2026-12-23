// List issue numbers already claimed by GitHub pull requests.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { collectGithubPrIssueNumbers, githubClaimPrArgs, githubPrRowsFromPages } from '../server/lib/issueClaimEvidence.js';
import { isDirectlyInvoked } from './lib/directInvocation.js';

const execFileAsync = promisify(execFile);

const readGh = async (args, cwd) => (
  await execFileAsync('gh', args, { cwd, timeout: 30_000, maxBuffer: 10 * 1024 * 1024 })
).stdout;

export async function readGithubClaimIssueNumbers(host, repo, { cwd = process.cwd(), runGh = readGh } = {}) {
  if (!host || !/^[\w.-]+\/[\w.-]+$/.test(repo || '')) return null;
  const readPages = async (...args) => {
    try {
      return JSON.parse(await runGh([...args, '--hostname', host], cwd));
    } catch {
      return null;
    }
  };
  const rows = githubPrRowsFromPages(await readPages(...githubClaimPrArgs(repo)));
  const git = async (...args) => (await execFileAsync('git', args, { cwd, timeout: 30_000 })).stdout.trim();
  const readDefaultTip = async branch => {
    const ref = `refs/heads/${branch}`;
    await git('check-ref-format', ref);
    await git('fetch', '--no-tags', '--no-recurse-submodules', 'origin', ref);
    return git('rev-parse', '--verify', 'FETCH_HEAD^{commit}');
  };

  // Fetch lazily when a commit actually references an issue. The fetched tip
  // must match the forge snapshot before it can discount any ownership evidence.
  let tip;
  const verified = new Map();
  const isCommitIntegrated = async (oid, defaultBranch, defaultOid) => {
    tip ??= readDefaultTip(defaultBranch).catch(() => null);
    if (await tip !== defaultOid) return false;
    if (!verified.has(oid)) {
      verified.set(oid, git('--no-replace-objects', 'merge-base', '--is-ancestor', oid, defaultOid)
        .then(() => true, () => false));
    }
    return verified.get(oid);
  };
  return collectGithubPrIssueNumbers(rows, path => readPages('api', '--paginate', '--slurp', `repos/${repo}/${path}`), { isCommitIntegrated });
}

if (isDirectlyInvoked(import.meta.url)) {
  const [host, repo] = process.argv.slice(2);
  const issueNumbers = await readGithubClaimIssueNumbers(host, repo);
  process.stdout.write(`${JSON.stringify(issueNumbers ? [...issueNumbers] : null)}\n`);
  if (!issueNumbers) process.exitCode = 1;
}
