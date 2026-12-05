/** A check-name migration never hands repository administration to the proposing agent. */
import { createHash } from 'node:crypto';
import { canonicalStringify } from '../../lib/objects.js';
import { ServerError } from '../../lib/errorHandler.js';

const WRITABLE = ['name', 'target', 'enforcement', 'bypass_actors', 'conditions', 'rules'];
const READ_ONLY = ['_links', 'created_at', 'current_user_can_bypass', 'id', 'node_id', 'source', 'source_type', 'updated_at'];
const ACTIONS_APP_ID = 15368;
const conflict = (message) => new ServerError(message, { status: 409, code: 'CI_CHECK_MIGRATION_UNVERIFIED' });
const digest = value => createHash('sha256').update(canonicalStringify(value)).digest('hex');

// Explicit process-level opt-in, not a setting an agent can enable through
// the same API. No wildcards or implicit permission for other managed repos.
export function isRequiredCiMigrationEnabled(repository, configured = process.env.PORTOS_GITHUB_RULESET_MIGRATION_REPOS) {
  return typeof configured === 'string'
    && configured.split(',').some(item => item.trim().toLowerCase() === repository.toLowerCase());
}

function exactRuleset(ruleset, target) {
  const { repository, rulesetId, base } = target;
  if (ruleset?.id !== rulesetId || ruleset.source_type !== 'Repository'
    || ruleset.source?.toLowerCase() !== repository.toLowerCase() || ruleset.target !== 'branch'
    || ruleset.enforcement !== 'active' || Object.keys(ruleset).some(key => !WRITABLE.includes(key) && !READ_ONLY.includes(key))
    || WRITABLE.some(key => !Object.hasOwn(ruleset, key)) || !Array.isArray(ruleset.bypass_actors)
    || !Array.isArray(ruleset.rules)) throw conflict('The ruleset is unavailable, unsupported, or missing administrator-only fields.');
  const { ref_name: refName } = ruleset.conditions || {};
  if (Object.keys(ruleset.conditions || {}).length !== 1 || refName?.include?.length !== 1
    || !['~DEFAULT_BRANCH', `refs/heads/${base}`].includes(refName.include[0])
    || !Array.isArray(refName.exclude) || refName.exclude.length !== 0) {
    throw conflict('Only active rulesets that target the default branch alone can be edited here.');
  }
  return Object.fromEntries(WRITABLE.map(key => [key, ruleset[key]]));
}

function replacementPolicy(before, { remove, add }) {
  const rules = before.rules.filter(rule => rule.type === 'required_status_checks');
  const checks = rules[0]?.parameters?.required_status_checks;
  const old = Array.isArray(checks) ? checks.filter(check => check?.context === remove) : [];
  if (rules.length !== 1 || !Array.isArray(checks) || old?.length !== 1 || old[0].integration_id !== ACTIONS_APP_ID
    || checks.some(check => !check || typeof check.context !== 'string' || add.includes(check.context))) {
    throw conflict('The old check must be unique and pinned to GitHub Actions; replacement checks must not already be required.');
  }
  const after = structuredClone(before);
  const policy = after.rules.find(rule => rule.type === 'required_status_checks').parameters;
  policy.required_status_checks = checks.flatMap(check => check.context === remove
    ? add.map(context => ({ ...check, context })) : [check]);
  return after;
}

function completeList(result, key) {
  if (!Array.isArray(result?.[key]) || result.total_count !== result[key].length) {
    throw conflict('GitHub did not return a complete set of check or workflow evidence.');
  }
  return result[key];
}

/** Read-only proof, shared by proposal, preview and apply. No GitHub branch or PR writes. */
export async function verifyRequiredCiMigration(api, { repository, pullNumber, head, rulesetId, remove, add }) {
  const root = `repos/${repository}`;
  const rulesPath = `${root}/rulesets/${rulesetId}`;
  const pr = await api(`${root}/pulls/${pullNumber}`);
  const base = pr?.base?.ref;
  const repoId = pr?.base?.repo?.id;
  if (pr?.number !== pullNumber || pr.state !== 'open' || pr.draft !== false || pr.head?.sha !== head
    || !Number.isSafeInteger(repoId) || pr.head.repo?.id !== repoId || pr.base.repo.default_branch !== base
    || pr.base.repo.full_name?.toLowerCase() !== repository.toLowerCase() || !base || !/^[a-f0-9]{40}$/.test(pr.base.sha || '')) {
    throw conflict('Use an open, ready pull request from this repository at the exact proposed head and targeting its default branch.');
  }
  const target = { repository, repoId, pullNumber, base, baseHead: pr.base.sha, head, rulesetId, remove, add };
  const [rules, files, checkResult, workflowResult, rawRuleset, baseChecks, classic] = await Promise.all([
    api(`${root}/rules/branches/${encodeURIComponent(base)}?per_page=100`),
    api(`${root}/pulls/${pullNumber}/files?per_page=100`),
    api(`${root}/commits/${head}/check-runs?filter=latest&per_page=100`),
    api(`${root}/actions/runs?event=pull_request&head_sha=${head}&per_page=100`),
    api(rulesPath),
    // Use the recorded PR base revision: the named main ref can advance
    // independently of this PR and its baseline CI evidence.
    api(`${root}/commits/${pr.base.sha}/check-runs?filter=latest&per_page=100`),
    api(`${root}/branches/${encodeURIComponent(base)}/protection/required_status_checks`).catch(err => {
      if (/^gh: (Branch not protected|Required status checks not enabled) \(HTTP 404\)$/i.test(err.ghStderr || err.message)) {
        return { contexts: [] };
      }
      throw err;
    }),
  ]);
  const before = exactRuleset(rawRuleset, target);
  const after = replacementPolicy(before, target);
  const matching = Array.isArray(rules) && rules.length < 100
    && rules.filter(rule => rule.type === 'required_status_checks'
      && rule.parameters?.required_status_checks?.some(check => check.context === remove));
  if (!matching || matching.length !== 1 || matching[0].ruleset_id !== rulesetId
    || matching[0].ruleset_source_type !== 'Repository'
    || !matching[0].parameters.required_status_checks.some(check =>
      check.context === remove && check.integration_id === ACTIONS_APP_ID)) {
    throw conflict('Another rule owns the old check, or the selected ruleset does not enforce it on this branch.');
  }
  if ((!Array.isArray(classic?.contexts) && !Array.isArray(classic?.checks))
    || classic.contexts?.includes(remove) || classic.checks?.some(check => check.context === remove)) {
    throw conflict('The old check is also required by classic branch protection or that policy is unverified.');
  }
  const baseReports = completeList(baseChecks, 'check_runs');
  if (!add.every(name => baseReports.some(check => check.name === name && check.app?.id === ACTIONS_APP_ID
    && check.conclusion === 'success' && check.head_sha === pr.base.sha))) {
    throw conflict('Publish the replacement checks alongside the old name first. Both the default branch and this PR must report them successfully.');
  }
  const changed = Array.isArray(files) && files.length === pr.changed_files
    ? new Set(files.filter(file => file.status !== 'removed' && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file.filename))
      .map(file => file.filename)) : null;
  if (!changed?.size) throw conflict('The pull request must change a GitHub Actions workflow.');

  const checks = completeList(checkResult, 'check_runs');
  const workflows = completeList(workflowResult, 'workflow_runs');
  if (checks.some(check => check.name === remove)) throw conflict('The old check still reports on this pull request.');
  const replacements = add.map(name => {
    const found = checks.filter(check => check.name === name);
    const check = found[0];
    if (found.length !== 1 || check.head_sha !== head || check.app?.id !== ACTIONS_APP_ID
      || check.status !== 'completed' || check.conclusion !== 'success' || !Number.isSafeInteger(check.id)) {
      throw conflict(`Replacement check "${name}" has not uniquely passed on the proposed head.`);
    }
    return { name, id: check.id, suiteId: check.check_suite?.id };
  });
  const runs = workflows.filter(run => run.event === 'pull_request' && run.head_sha === head
    && run.status === 'completed' && run.conclusion === 'success' && changed.has(run.path) && Number.isSafeInteger(run.id)
    && Number.isSafeInteger(run.check_suite_id) && replacements.every(check => check.suiteId === run.check_suite_id)
    && run.pull_requests?.some(link => link.number === pullNumber && link.head?.sha === head
      && link.base?.repo?.id === repoId && link.base?.ref === base));
  if (runs.length !== 1) throw conflict('A PR workflow run from the changed workflow did not prove all replacement checks.');

  const run = runs[0];
  const evidence = { runId: run.id, attempt: run.run_attempt, workflow: run.path, replacements };
  const revision = digest({ target, before, rulesetUpdatedAt: rawRuleset.updated_at, evidence });
  const preview = { ...target, rulesetName: before.name, ...evidence,
    prUrl: `https://github.com/${repository}/pull/${pullNumber}`,
    diffUrl: `https://github.com/${repository}/compare/${pr.base.sha}...${head}`, revision };
  return { before, after, preview, rulesPath, rulesetUpdatedAt: rawRuleset.updated_at };
}

/** PUT is not transactional with GitHub's settings UI. Re-read immediately before
 * the write, then verify; never attempt an automatic rollback over external edits. */
export async function applyVerifiedRequiredCiMigration(api, verified) {
  const { before, after, preview, rulesPath, rulesetUpdatedAt } = verified;
  const currentPr = await api(`repos/${preview.repository}/pulls/${preview.pullNumber}`);
  if (currentPr?.state !== 'open' || currentPr.draft !== false || currentPr.head?.sha !== preview.head
    || currentPr.base?.ref !== preview.base || currentPr.base?.sha !== preview.baseHead
    || currentPr.base?.repo?.default_branch !== preview.base || currentPr.base?.repo?.id !== preview.repoId || currentPr.head?.repo?.id !== preview.repoId) {
    throw conflict('The pull request changed. Review the new head before applying.');
  }
  const latest = await api(rulesPath);
  if (digest(exactRuleset(latest, preview)) !== digest(before) || latest.updated_at !== rulesetUpdatedAt) {
    throw conflict('The ruleset changed after preview. Create a new proposal.');
  }
  await api(rulesPath, { method: 'PUT', body: after });
  const applied = exactRuleset(await api(rulesPath), preview);
  if (digest(applied) !== digest(after)) {
    throw conflict('GitHub did not return the exact expected ruleset after the update. Inspect it before retrying.');
  }
  return { applied: true };
}
