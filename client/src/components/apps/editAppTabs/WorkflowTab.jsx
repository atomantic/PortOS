import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { BarChart3, GitBranch, GitMerge, GitPullRequest, ShieldCheck } from '../../icons';
import { PORTOS_APP_ID } from '../../../services/apiCore';
import { getAppRepositorySources } from '../../../services/apiApps.js';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { DEFAULT_PR_COMPLETION, TASK_PR_COMPLETION_OPTIONS, prCompletionMerges } from '../../cos/constants';
import PrCompletionField from '../../cos/PrCompletionField';
import AppAuditPrioritiesEditor from '../AppAuditPrioritiesEditor';
import AppSandboxField from '../AppSandboxField';
import { WORK_TRACKER_LABELS, WORK_TRACKER_OPTIONS, appUsesJira } from '../constants';
import { DEPLOYMENT_MODEL_LIMIT } from '../editAppValidation';

export default function WorkflowTab({
  app,
  formData,
  setFormData,
  workTrackerInfo,
  jiraPath,
  handleGuardedLink,
}) {
  const upstreamMode = formData.contributionMode === 'upstream';
  const collaboratorMode = formData.contributionMode === 'collaborator';
  const sharedRepoMode = upstreamMode || collaboratorMode;
  const [repositoryResult, setRepositoryResult] = useState(null);
  const savedTopologyKey = JSON.stringify([app.id, app.repoPath, app.forgeAccount, app.contributionMode]);
  const repositorySources = repositoryResult?.key === savedTopologyKey ? repositoryResult.result : null;
  useEffect(() => {
    if (!upstreamMode) return undefined;
    let cancelled = false;
    getAppRepositorySources(app.id, { silent: true })
      .then(result => { if (!cancelled) setRepositoryResult({ key: savedTopologyKey, result }); })
      .catch(() => { if (!cancelled) setRepositoryResult({ key: savedTopologyKey, result: { contribution: { error: 'Could not inspect repository sources.' } } }); });
    return () => { cancelled = true; };
  }, [upstreamMode, app.id, savedTopologyKey]);
  const savedCheckout = formData.repoPath === app.repoPath && formData.forgeAccount === (app.forgeAccount || '');
  const primary = repositorySources?.sources?.find(source => source.id === 'primary');
  const target = repositorySources?.contribution?.target;
  return (
    <div className="space-y-4">
      <div className="rounded-lg border border-port-border p-3">
        <label htmlFor="edit-app-contribution-mode" className="mb-1 block text-sm text-port-text">Contribution workflow</label>
        <select
          id="edit-app-contribution-mode"
          value={formData.contributionMode}
          onChange={e => {
            const nextMode = e.target.value;
            setFormData(prev => ({
              ...prev,
              contributionMode: nextMode,
              ...(nextMode === 'collaborator' && prev.contributionMode === 'origin' && prCompletionMerges(prev.defaultPrCompletion)
                ? { defaultPrCompletion: 'leave-open' }
                : {}),
            }));
          }}
          aria-describedby="edit-app-contribution-help"
          className="w-full rounded border border-port-border bg-port-bg p-2 text-port-text"
        >
          <option value="origin">Own repository (origin)</option>
          <option value="collaborator">Collaborator on shared repository</option>
          <option value="upstream">Contribute to upstream from a fork</option>
        </select>
        <p id="edit-app-contribution-help" className="mt-2 text-xs text-port-text-muted">
          {upstreamMode
            ? 'Issues and pull requests target verified upstream. Agents work in isolated branches, push only to the fork, and leave PRs open for upstream maintainers. Runtime checkout updates remain available; ordinary release, PR review, replan, quality publication and all-branch sync are held. Switch back to Own repository for future fork-only work.'
            : collaboratorMode
              ? 'Branches, issues and pull requests target the shared origin repository directly without a fork. Defaults PR completion to leave-open, holds release, PR review, replan, issue reconcile, repo sync and quality snapshot publication, and avoids creating new repository labels when filing issues.'
              : 'Ordinary issue and PR work uses the origin repository and your selected workflow settings.'}
        </p>
        {upstreamMode && (
          <div className="mt-2 space-y-1 text-sm text-port-text-muted" aria-live="polite">
            {!savedCheckout ? <p>Save the checkout and account changes to verify the new targets.</p> : repositorySources ? (
              <>
                {primary?.branch && <p>Current runtime checkout: {primary.branch}</p>}
                {(target?.origin || primary?.origin)?.fullName && <p>Fork: {(target?.origin || primary.origin).fullName}</p>}
                {(target?.upstream || primary?.upstream)?.fullName && <p>Contribution base: {(target?.upstream || primary.upstream).fullName} · {(target?.upstream || primary.upstream).branch || 'Default branch not verified'}</p>}
                <p>{target ? 'Verified writable fork and upstream.' : repositorySources.contribution?.error || 'Targets must be verified before contribution work can start.'}</p>
              </>
            ) : <p>Checking repository topology…</p>}
          </div>
        )}
      </div>
      <AppSandboxField
        app={app}
        value={formData.sandbox}
        contributionMode={formData.contributionMode}
        onChange={sandbox => setFormData(prev => ({ ...prev, sandbox }))}
      />
      <div>
        <label htmlFor="edit-app-work-tracker" className="block text-sm text-gray-400 mb-1">Work Tracker</label>
        <select
          id="edit-app-work-tracker"
          value={upstreamMode ? 'github' : formData.workTracker}
          disabled={upstreamMode}
          onChange={e => setFormData(prev => ({ ...prev, workTracker: e.target.value }))}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
        >
          {WORK_TRACKER_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        {!upstreamMode && workTrackerInfo && (() => {
          const isAuto = formData.workTracker === 'auto';
          const tracker = isAuto ? workTrackerInfo.resolved : formData.workTracker;
          const label = WORK_TRACKER_LABELS[tracker] || tracker;
          const host = workTrackerInfo.host;
          return (
            <p className="text-xs text-gray-500 mt-1">
              {isAuto ? 'Auto → ' : 'Resolved: '}{label}{host ? ` (origin: ${host})` : ''}
            </p>
          );
        })()}
        {!upstreamMode && formData.workTracker === 'jira' && (
          <p className="text-xs text-gray-500 mt-1">
            {appUsesJira(app) ? (
              <>Instance, project, and board live on the app’s <Link to={jiraPath} onClick={handleGuardedLink(jiraPath)} className="underline hover:text-white">JIRA tab</Link>.</>
            ) : (
              <>Save to reveal the app’s JIRA tab, where the instance, project, and board are configured.</>
            )}
          </p>
        )}
      </div>

      <div>
        <label htmlFor="edit-app-forge-account" className="block text-sm text-gray-400 mb-1">GitHub Account</label>
        <input
          id="edit-app-forge-account"
          type="text"
          value={formData.forgeAccount}
          onChange={e => setFormData(prev => ({ ...prev, forgeAccount: e.target.value }))}
          placeholder="Detect from repo owner"
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
        />
        <p className="text-xs text-gray-500 mt-1">
          A logged-in <code>gh</code> login to run this app under. Agents authenticate and commit as
          that account, so a repo belonging to a different GitHub identity gets the right token and the
          right commit authorship. Leave blank to match the repo owner against your logged-in accounts.
        </p>
      </div>

      <label className="flex items-center gap-2 cursor-pointer">
        <input
          type="checkbox"
          checked={upstreamMode || formData.defaultUseWorktree}
          disabled={upstreamMode || app.isGitRepo === false}
          onChange={e => {
            const updates = { defaultUseWorktree: e.target.checked };
            if (!e.target.checked) updates.defaultOpenPR = false;
            setFormData(prev => ({ ...prev, ...updates }));
          }}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <GitBranch size={14} className="text-emerald-400" />
        <span className="text-sm text-white" title="When checked, new tasks default to working in an isolated git worktree on a feature branch. When unchecked, agents commit directly to the default branch.">Default to Worktree for new tasks</span>
      </label>
      <label className="flex items-center gap-2 cursor-pointer ml-6">
        <input
          type="checkbox"
          checked={upstreamMode || formData.defaultOpenPR}
          disabled={upstreamMode || !formData.defaultUseWorktree}
          onChange={e => setFormData(prev => ({ ...prev, defaultOpenPR: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent disabled:opacity-40"
        />
        <GitPullRequest size={14} className="text-blue-400" />
        <span className={`text-sm ${formData.defaultUseWorktree ? 'text-white' : 'text-gray-600'}`} title="When checked, agents open a PR to the default branch. Choose below whether new PRs merge after a review, merge without one, or stay open. When unchecked with worktree enabled, agents merge the branch directly on completion.">Default to Open PR for new tasks</span>
      </label>
      <PrCompletionField
        label="Default PR completion"
        value={upstreamMode ? 'leave-open' : formData.defaultPrCompletion}
        options={TASK_PR_COMPLETION_OPTIONS}
        disabled={upstreamMode || !formData.defaultOpenPR}
        onChange={value => setFormData(prev => ({ ...prev, defaultPrCompletion: value }))}
        className="ml-6 mt-2 max-w-sm"
        labelClassName={`text-sm ${formData.defaultOpenPR ? 'text-port-text-muted' : 'text-port-text-subtle'}`}
      >
        {upstreamMode ? ' Upstream maintainers control completion.' : ' Per-run choices override this default.'}
        {app.id === PORTOS_APP_ID && !app.defaultPrCompletion && formData.defaultPrCompletion === DEFAULT_PR_COMPLETION
          ? ' Issue claims on PortOS itself merge first and are reviewed after. Change that in Chief of Staff → Schedule → Claim issue.' : ''}
      </PrCompletionField>
      <label htmlFor="edit-app-use-auto-merge" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-use-auto-merge"
          type="checkbox"
          checked={!upstreamMode && formData.useAutoMerge}
          disabled={upstreamMode}
          onChange={e => setFormData(prev => ({ ...prev, useAutoMerge: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <GitMerge size={14} className="text-purple-400" />
        <span className="text-sm text-white">Use auto-merge</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        Agents turn on GitHub auto-merge once review requirements pass, so the PR merges as soon as CI finishes. They still watch CI and fix failures. Leave-open and draft PRs are never auto-merged.
        {!prCompletionMerges(formData.defaultPrCompletion) && formData.useAutoMerge ? ' The default PR completion above leaves PRs open, so this applies only to runs that choose a merging completion.' : ''}
      </p>
      <label htmlFor="edit-app-auto-approve-pr" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-auto-approve-pr"
          type="checkbox"
          checked={!upstreamMode && formData.autoApprovePR}
          disabled={upstreamMode}
          onChange={e => setFormData(prev => ({ ...prev, autoApprovePR: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <ShieldCheck size={14} className="text-green-400" />
        <span className="text-sm text-white">Auto-approve PRs blocked on a code-owner review</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        Agents approve the PR with their GitHub account when a required review is the only blocker. GitHub refuses this if that account opened the PR or is not a code owner, and the PR then stays open.
      </p>
      <label htmlFor="edit-app-admin-merge" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-admin-merge"
          type="checkbox"
          checked={!upstreamMode && formData.adminMerge}
          disabled={upstreamMode}
          onChange={e => setFormData(prev => ({ ...prev, adminMerge: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <ShieldCheck size={14} className="text-amber-400" />
        <span className="text-sm text-white">Admin merge when only a review blocks</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        After required CI is green on the verified head, agents merge with <code>gh pr merge --admin</code> when a review requirement is the only blocker. This bypasses branch protection for that rule; it never applies to failing or pending checks. The task form can change both options per run.
      </p>
      <div>
        <label htmlFor="edit-app-pr-reviewer-authors" className="mb-1 block text-sm text-white">Watch PRs from these GitHub users</label>
        <input
          id="edit-app-pr-reviewer-authors"
          type="text"
          value={formData.prReviewerAuthors}
          onChange={e => setFormData(prev => ({ ...prev, prReviewerAuthors: e.target.value }))}
          placeholder="octocat, another-user"
          aria-describedby="edit-app-pr-reviewer-authors-help"
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
        />
        <p id="edit-app-pr-reviewer-authors-help" className="mt-1 text-xs text-gray-500">
          The external PR reviewer can review these authors without an assigned issue, for this GitHub repository only. Security screening, code review and required CI still apply. Leave blank to clear the list.
        </p>
      </div>
      <div>
        <label htmlFor="edit-app-trusted-issue-authors" className="mb-1 block text-sm text-white">Trusted issue contributors</label>
        <input
          id="edit-app-trusted-issue-authors"
          type="text"
          value={formData.trustedIssueAuthors}
          onChange={e => setFormData(prev => ({ ...prev, trustedIssueAuthors: e.target.value }))}
          placeholder="octocat, another-user"
          aria-describedby="edit-app-trusted-issue-authors-help"
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
        />
        <p id="edit-app-trusted-issue-authors-help" className="mt-1 text-xs text-gray-500">
          Non-maintainer GitHub users whose issues are accepted automatically under the collaborators claim filter, for this GitHub repository only. Never grants forge write trust or bypasses PR screening. Leave blank to clear.
        </p>
      </div>
      {sharedRepoMode && (
        <div className="space-y-1">
          <label htmlFor="edit-app-use-standard-issue-labels" className="flex items-center gap-2 cursor-pointer">
            <input
              id="edit-app-use-standard-issue-labels"
              type="checkbox"
              checked={formData.useStandardIssueLabels}
              onChange={e => setFormData(prev => ({ ...prev, useStandardIssueLabels: e.target.checked }))}
              className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
            />
            <span className="text-sm text-port-text">Use PortOS standard issue labels</span>
          </label>
          <p className="ml-6 text-xs text-port-text-muted">
            Create and attach PortOS’s standard category, severity, and dispatch labels when filing issues on this shared or upstream repository (instead of body-only suggested labels). Requires label permissions on the repository.
          </p>
        </div>
      )}
      <div>
        <label htmlFor="edit-app-issue-filing-labels" className="mb-1 block text-sm text-port-text">Extra labels on filed issues</label>
        <input
          id="edit-app-issue-filing-labels"
          type="text"
          value={formData.issueFilingLabels}
          disabled={upstreamMode && !formData.useStandardIssueLabels}
          onChange={e => setFormData(prev => ({ ...prev, issueFilingLabels: e.target.value }))}
          placeholder="conductor:skip"
          aria-describedby="edit-app-issue-filing-labels-help"
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text focus:border-port-accent focus:outline-hidden disabled:opacity-40"
        />
        <p id="edit-app-issue-filing-labels-help" className="mt-1 text-xs text-port-text-muted">
          Comma-separated existing repository labels PortOS always attaches when filing new issues (for example <code>conductor:skip</code> on a repo with an issue bridge). Leave blank for none.
        </p>
      </div>
      <label htmlFor="edit-app-publish-quality-snapshot" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-publish-quality-snapshot"
          type="checkbox"
          checked={!sharedRepoMode && formData.publishQualitySnapshot}
          disabled={sharedRepoMode}
          onChange={e => setFormData(prev => ({ ...prev, publishQualitySnapshot: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <BarChart3 size={14} className="text-emerald-400" />
        <span className="text-sm text-white">Publish quality snapshot to repo</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        After each audit, PortOS writes the app’s numeric quality scores to .quality.json, opens a pull request, and merges it immediately so the live checkout never diverges from origin. Off by default.
      </p>
      <div className="pt-2">
        <label htmlFor="edit-app-deployment-model" className="block text-sm text-gray-400 mb-1">Deployment model for quality audits</label>
        <LimitedTextarea
          id="edit-app-deployment-model"
          value={formData.deploymentModel}
          onChange={e => setFormData(prev => ({ ...prev, deploymentModel: e.target.value }))}
          limit={DEPLOYMENT_MODEL_LIMIT}
          rows={3}
          placeholder="e.g. One user per install on a private network; background jobs run beside the UI; syncs with the user's other machines."
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white text-sm focus:border-port-accent focus:outline-hidden"
        />
        <p className="mt-1 text-xs text-gray-500">
          Audits judge which bugs are realistic from this: a single-user app skips multi-user edit races, a multi-user app keeps them. Leave empty to use the repo's requirements, PRD or spec.
        </p>
      </div>
      <div>
        <label htmlFor="edit-app-merge-handoff-min-queued-runs" className="mb-1 block text-sm text-white">Pending-merge CI backlog threshold</label>
        <input
          id="edit-app-merge-handoff-min-queued-runs"
          type="text"
          inputMode="numeric"
          value={formData.mergeHandoffMinQueuedRuns}
          onChange={e => setFormData(prev => ({ ...prev, mergeHandoffMinQueuedRuns: e.target.value }))}
          placeholder="Disabled (keep in-session)"
          aria-describedby="edit-app-merge-handoff-min-queued-runs-help"
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden"
        />
        <p id="edit-app-merge-handoff-min-queued-runs-help" className="mt-1 text-xs text-gray-500">
          Agents may hand a reviewed, healthy PR to the server merge coordinator only while GitHub has at least this many queued workflow runs. Whole number from 1 to 10,000. Leave blank to disable handoff.
        </p>
      </div>
      {app.id !== PORTOS_APP_ID && (
        <AppAuditPrioritiesEditor
          rows={formData.featurePriorities}
          onChange={rows => setFormData(prev => ({ ...prev, featurePriorities: rows }))}
        />
      )}
    </div>
  );
}
