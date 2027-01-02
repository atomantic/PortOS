/**
 * Check an upstream repository and the issue about to be claimed before an agent runs on them.
 *
 * In upstream contribution mode the repository, its issues and its comments belong to other people,
 * and agents run there with permission prompts off. Two checks gate that:
 *
 *   - The repository: static rules over the exact commit the agent starts from
 *     (`lib/upstreamRepoChecks.js`), plus the local abuse guard over its agent instruction files.
 *     Nothing in the repository is executed or installed.
 *   - The issue: title, body and every comment, through the same abuse guard and security-model
 *     assessment that external issue intake uses.
 *
 * A held finding stops the run and is shown to the operator, who can allow it. The decision is stored
 * on the local app record by finding key, which covers the rule, the file and its exact content, so
 * changed content is asked about again. Results are kept in memory only and recomputed when absent.
 */

import { ServerError } from '../lib/errorHandler.js';
import { execGit } from '../lib/execGit.js';
import { withoutServerSecretsEnv } from '../lib/serverSecretEnv.js';
import { sha256Text } from '../lib/fileUtils.js';
import { createBoundedStateMap } from '../lib/boundedStateMap.js';
import { mapWithConcurrency } from '../lib/mapWithConcurrency.js';
import {
  TREE_TEXT_RULES, checkAgentConfig, checkInstallScriptFile, checkInstructionText, checkManifest, checkRegistryConfig,
  checkSymlink, checkTreeShape, heldFindings, parseTree, screeningFinding, selectScreenedFiles,
} from '../lib/upstreamRepoChecks.js';
import { getAppById } from './apps.js';
import { isPortosClaimMarker } from './upstreamIssueClaim.js';

export const UPSTREAM_SCREEN_HELD = 'UPSTREAM_SCREEN_HELD';

const SHA = /^[a-f0-9]{40}$/i;
const MAX_TEXT_FILES = 600;
const MAX_TEXT_CHARS = 1_000_000;
const READ_CONCURRENCY = 8;
const GREP_CONCURRENCY = 3;
const GREP_TIMEOUT_MS = 120_000;
// Conditions of this one issue. Any other failure would meet every issue, so a scheduled scan stops there.
const ISSUE_SPECIFIC_CODES = new Set(['security-model-uncertain', 'untrusted-content-too-large', 'untrusted-content-context-too-small']);

const repoResults = createBoundedStateMap({ maxSize: 50 });
const issueResults = createBoundedStateMap({ maxSize: 500 });
const latestByApp = createBoundedStateMap({ maxSize: 200 });

const gitOptions = () => ({ env: { ...withoutServerSecretsEnv(), GIT_TERMINAL_PROMPT: '0' } });

/** Fetch the upstream default head into the local object store, without writing any ref. */
export async function fetchUpstreamHead(upstream, repoPath, git = execGit) {
  const url = `https://${upstream.webHost}/${upstream.fullName}.git`;
  const refs = (await git(['ls-remote', '--exit-code', url, upstream.ref], repoPath, gitOptions())).stdout.trim().split('\n');
  const [head, ref] = refs[0]?.split('\t') || [];
  if (refs.length !== 1 || !SHA.test(head || '') || ref !== upstream.ref) throw new Error('Could not verify fresh upstream default head.');
  await git(['fetch', '--no-tags', '--no-write-fetch-head', url, head], repoPath, gitOptions());
  if ((await git(['rev-parse', '--verify', `${head}^{commit}`], repoPath)).stdout.trim() !== head) throw new Error('Upstream base not available locally.');
  return head;
}

async function runTreeRule(rule, { repoPath, sha, git, oids }) {
  const { stdout, stderr, exitCode } = await git(['grep', '-I', '-l', '-z', ...rule.args, sha, '--', ...rule.paths], repoPath,
    { ignoreExitCode: true, timeout: GREP_TIMEOUT_MS });
  // 1 is "no match". Anything else did not finish, which must not read as clean.
  if (exitCode !== 0 && exitCode !== 1) throw new Error(`git grep failed: ${String(stderr || '').trim().split('\n')[0]}`);
  return stdout.split('\0').filter(Boolean).map(row => {
    const path = row.slice(sha.length + 1);
    return screeningFinding(rule.severity, rule.category, path, rule.detail, oids.get(path));
  });
}

async function screenInstructions(files) {
  if (!files.length) return { findings: [], settled: true };
  const { screenRepositoryInstructions } = await import('./untrustedContent.js');
  const result = await screenRepositoryInstructions({ content: files.map(({ path, text }) => `File: ${path}\n\n${text}`).join('\n\n') });
  if (result.ok) return { findings: [], settled: true };
  const content = files.map(({ oid }) => oid).join();
  const where = files.length === 1 ? files[0].path : `${files[0].path} and ${files.length - 1} more`;
  return result.blocked
    ? { findings: [screeningFinding('hold', 'instructions-flagged', where, 'The abuse guard flagged these agent instructions.', content)], settled: true }
    : { findings: [screeningFinding('hold', 'instructions-unchecked', where, 'The abuse guard could not read these agent instructions. Check Models → Abuse Guard.', content)], settled: false };
}

async function scanRepository({ repoPath, sha, git }) {
  const tree = parseTree((await git(['ls-tree', '-r', '-z', '--full-tree', sha], repoPath, { maxBuffer: 100 * 1024 * 1024 })).stdout);
  const oids = new Map(tree.map(({ path, oid }) => [path, oid]));
  const paths = new Set(oids.keys());
  const selected = selectScreenedFiles(tree);
  const findings = checkTreeShape(tree);
  let readCount = 0;
  const readAll = async (entries, visit) => {
    const results = await mapWithConcurrency(entries, READ_CONCURRENCY, async entry => {
      readCount += 1;
      const text = readCount > MAX_TEXT_FILES ? null
        : await git(['cat-file', 'blob', entry.oid], repoPath, { maxBuffer: MAX_TEXT_CHARS }).then(({ stdout }) => stdout, () => null);
      if (text === null) {
        findings.push(screeningFinding('hold', 'not-checked', entry.path, 'Too large or too many files to check.', entry.oid));
        return null;
      }
      return visit(entry, text);
    });
    return results.filter(result => result !== null);
  };

  const manifests = await readAll(selected.manifests, (entry, text) => checkManifest(entry, text, paths));
  const scripts = [...new Set(manifests.flatMap(result => result.scripts))].map(path => ({ path, oid: oids.get(path) }));
  const instructions = await readAll(selected.instructions, (entry, text) => ({ ...entry, text }));
  const groups = [
    manifests.flatMap(result => result.findings),
    await readAll(scripts, checkInstallScriptFile),
    await readAll(selected.registryConfigs, checkRegistryConfig),
    await readAll(selected.agentConfigs, checkAgentConfig),
    await readAll(selected.symlinks, checkSymlink),
    instructions.flatMap(entry => checkInstructionText(entry, entry.text)),
  ];
  groups.push(...await mapWithConcurrency(TREE_TEXT_RULES, GREP_CONCURRENCY, rule => runTreeRule(rule, { repoPath, sha, git, oids })));
  const guard = await screenInstructions(instructions);
  findings.push(...groups.flat(2), ...guard.findings);
  return { findings, settled: guard.settled };
}

/** The repository check for one commit, with the operator's saved decisions applied. */
export async function screenUpstreamRepo({ app, repoPath, sha, git = execGit }) {
  if (!SHA.test(sha || '')) throw new Error('The repository check needs an exact commit.');
  const cacheKey = `${repoPath}\0${sha}`;
  let scan = repoResults.get(cacheKey);
  if (!scan) {
    scan = { ...await scanRepository({ repoPath, sha, git }), sha, checkedAt: new Date().toISOString() };
    if (scan.settled) repoResults.set(cacheKey, scan);
  }
  latestByApp.set(app.id, scan);
  return describeRepoScan(app, scan);
}

async function describeRepoScan(app, { findings, sha, checkedAt }) {
  const current = await getAppById(app.id);
  const held = heldFindings(findings, current?.upstreamAllowedFindings);
  const heldKeys = new Set(held.map(({ key }) => key));
  return {
    sha, checkedAt, held: held.length > 0,
    findings: findings.map(finding => ({ ...finding, ...(finding.severity === 'hold' ? { allowed: !heldKeys.has(finding.key) } : {}) })),
  };
}

/** The last result for this app since PortOS started, or null. */
export async function latestUpstreamRepoScreen(app) {
  const scan = latestByApp.get(app.id);
  return scan ? describeRepoScan(app, scan) : null;
}

const unavailable = error => new ServerError(`PortOS could not check the upstream repository: ${error.message}`, { status: 503, code: 'UPSTREAM_SCREEN_UNAVAILABLE' });
const holdError = (message, context) => new ServerError(message, { status: 409, code: UPSTREAM_SCREEN_HELD, context });

/** Refuse when the repository has findings the operator has not allowed, or could not be checked. */
export async function assertUpstreamRepoClear(options) {
  const result = await screenUpstreamRepo(options).catch(error => { throw unavailable(error); });
  const held = result.findings.filter(({ allowed }) => allowed === false);
  if (!held.length) return result;
  const more = held.length > 1 ? ` and ${held.length - 1} more` : '';
  throw holdError(`The upstream repository needs your review before an agent runs in it: ${held[0].path}${more}. Open the app's Issues tab and press Check repository.`,
    { scope: 'repo', findings: held });
}

/** Everything in the issue a claim agent can read, without PortOS's own claim markers. */
const issueEvidence = ({ issue, comments }) => JSON.stringify({
  title: issue.title ?? '', author: issue.user?.login ?? null, body: issue.body ?? '',
  comments: comments.filter(({ body }) => !isPortosClaimMarker(body)).map(({ user, body }) => ({ author: user?.login ?? null, body })),
});

/** Refuse when the issue text did not pass the external-content checks and the operator has not allowed it. */
export async function assertUpstreamIssueClear({ app, issue, comments }) {
  const content = issueEvidence({ issue, comments });
  const cacheKey = sha256Text(content);
  let result = issueResults.get(cacheKey);
  if (!result) {
    const { screenUntrustedContent } = await import('./untrustedContent.js');
    const screened = await screenUntrustedContent({ content, source: 'github-issue' });
    const passed = screened.ok === true && screened.safe === true;
    const settled = passed || screened.screening?.ok === true || ISSUE_SPECIFIC_CODES.has(screened.code);
    result = { passed, settled, code: screened.code || 'untrusted-content-screening-failed', message: screened.message };
    if (settled) issueResults.set(cacheKey, result);
  }
  if (result.passed) return;
  const finding = screeningFinding('hold', result.code, `Issue #${issue.number}`, result.message, content);
  if (!heldFindings([finding], (await getAppById(app.id))?.upstreamAllowedFindings).length) return;
  throw holdError(`Issue #${issue.number} needs your review before an agent works on it: ${result.message}`,
    { scope: result.settled ? 'issue' : 'guard', findings: [finding] });
}

/** Both checks for a claim. The repository comes first because it applies to every issue. */
export async function assertUpstreamClaimClear({ app, target, issue, comments, git = execGit }) {
  const sha = await fetchUpstreamHead(target, app.repoPath, git).catch(error => { throw unavailable(error); });
  await assertUpstreamRepoClear({ app, repoPath: app.repoPath, sha, git });
  await assertUpstreamIssueClear({ app, issue, comments });
}

/** Check an issue an agent will read without claiming it. Resolves the exact text that was checked. */
export async function checkUpstreamIssueForRead({ app, target, issueNumber }) {
  const [{ resolveForgeExecOptions }, { execGh }, { readUpstreamIssueDiscussion }] = await Promise.all([
    import('./forgeExecOptions.js'), import('./github/ghCli.js'), import('./upstreamIssueClaim.js'),
  ]);
  const { cwd, env } = await resolveForgeExecOptions(app.repoPath, { forgeAccount: app.forgeAccount });
  const evidence = await readUpstreamIssueDiscussion(target, issueNumber, args => execGh(args, undefined, { cwd, env }));
  await assertUpstreamClaimClear({ app, target, ...evidence });
  return { title: evidence.issue.title ?? '', body: evidence.issue.body ?? '' };
}

/** Run the repository check now, against the current upstream default branch. */
export async function checkUpstreamRepo(app) {
  const { resolveAppContributionTarget } = await import('./managedAppRepositories.js');
  const target = await resolveAppContributionTarget(app);
  if (!target) throw new ServerError('Upstream contribution is not configured for this app.', { status: 409, code: 'CONTRIBUTION_TARGET_UNVERIFIED' });
  try {
    const sha = await fetchUpstreamHead(target.upstream, app.repoPath);
    return await screenUpstreamRepo({ app, repoPath: app.repoPath, sha });
  } catch (error) {
    throw unavailable(error);
  }
}

/**
 * The launch gate for any agent that will run in an upstream app's checkout, whatever its task. Checks
 * the commit the run starts from: the pinned contribution base, or the checkout's current commit.
 */
export async function assertUpstreamLaunchClear({ app, repoPath, contribution = null, git = execGit }) {
  // A follow-up starts from the head of its own pull request, which this machine may not have yet.
  if (contribution?.followUp) {
    await git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', contribution.baseSha], repoPath, gitOptions()).catch(() => null);
  }
  const sha = contribution?.baseSha || (await git(['rev-parse', '--verify', 'HEAD^{commit}'], repoPath)).stdout.trim();
  await assertUpstreamRepoClear({ app, repoPath, sha, git });
}

export function __resetUpstreamScreening() {
  for (const map of [repoResults, issueResults, latestByApp]) map.clear();
}
