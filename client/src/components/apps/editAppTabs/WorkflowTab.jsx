import { Link } from '../../../lib/router/index.js';
import { BarChart3, BookOpen, GitBranch, GitMerge, GitPullRequest, ShieldCheck } from '../../icons';
import { PORTOS_APP_ID } from '../../../services/apiCore';
import LimitedTextarea from '../../ui/LimitedTextarea.jsx';
import { PR_COMPLETION_OPTIONS, prCompletionMerges, prCompletionOption } from '../../cos/constants';
import AppAuditPrioritiesEditor from '../AppAuditPrioritiesEditor';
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
  return (
    <div className="space-y-4">
      <div>
        <label htmlFor="edit-app-work-tracker" className="block text-sm text-gray-400 mb-1">Work Tracker</label>
        <select
          id="edit-app-work-tracker"
          value={formData.workTracker}
          onChange={e => setFormData(prev => ({ ...prev, workTracker: e.target.value }))}
          className="w-full px-3 py-2 bg-port-bg border border-port-border rounded-lg text-white focus:border-port-accent focus:outline-hidden"
        >
          {WORK_TRACKER_OPTIONS.map(opt => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
        {workTrackerInfo && (() => {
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
        {formData.workTracker === 'jira' && (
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
          checked={formData.defaultUseWorktree}
          disabled={app.isGitRepo === false}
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
          checked={formData.defaultOpenPR}
          disabled={!formData.defaultUseWorktree}
          onChange={e => setFormData(prev => ({ ...prev, defaultOpenPR: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent disabled:opacity-40"
        />
        <GitPullRequest size={14} className="text-blue-400" />
        <span className={`text-sm ${formData.defaultUseWorktree ? 'text-white' : 'text-gray-600'}`} title="When checked, agents open a PR to the default branch. Choose below whether new PRs are reviewed and merged, merged on green CI, or left open. When unchecked with worktree enabled, agents merge the branch directly on completion.">Default to Open PR for new tasks</span>
      </label>
      <div className="ml-6 mt-2 max-w-sm">
        <label htmlFor="edit-app-default-pr-completion" className={`block text-sm mb-1 ${formData.defaultOpenPR ? 'text-gray-400' : 'text-gray-600'}`}>Default PR completion</label>
        <select
          id="edit-app-default-pr-completion"
          value={formData.defaultPrCompletion}
          disabled={!formData.defaultOpenPR}
          onChange={e => setFormData(prev => ({ ...prev, defaultPrCompletion: e.target.value }))}
          className="w-full rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-white focus:border-port-accent focus:outline-hidden disabled:opacity-40"
        >
          {PR_COMPLETION_OPTIONS.map(option => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
        <p className="mt-1 text-xs text-gray-500">
          {prCompletionOption(formData.defaultPrCompletion)?.description}
          {' Per-run choices override this default.'}
        </p>
      </div>
      <label htmlFor="edit-app-use-auto-merge" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-use-auto-merge"
          type="checkbox"
          checked={formData.useAutoMerge}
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
          checked={formData.autoApprovePR}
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
          checked={formData.adminMerge}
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
          Non-maintainer GitHub users whose issues skip external triage and are accepted automatically under the collaborators claim filter, for this GitHub repository only. Never grants forge write trust or bypasses PR screening. Leave blank to clear.
        </p>
      </div>
      <label htmlFor="edit-app-verify-repo-state" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-verify-repo-state"
          type="checkbox"
          checked={formData.verifyRepoStateOnCompletion}
          onChange={e => setFormData(prev => ({ ...prev, verifyRepoStateOnCompletion: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <ShieldCheck size={14} className="text-amber-400" />
        <span className="text-sm text-white">Verify repo state after each agent</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        Audits git and the forge once an agent completes. A leftover worktree, an undeleted branch, or an unmerged PR files a recovery task instead of being silently left behind.
      </p>
      <label htmlFor="edit-app-publish-quality-snapshot" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-publish-quality-snapshot"
          type="checkbox"
          checked={formData.publishQualitySnapshot}
          onChange={e => setFormData(prev => ({ ...prev, publishQualitySnapshot: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <BarChart3 size={14} className="text-emerald-400" />
        <span className="text-sm text-white">Publish quality snapshot to repo</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        After each audit, PortOS writes the app’s numeric quality scores to .quality.json, opens a pull request, and merges it immediately so the live checkout never diverges from origin. Off by default.
      </p>
      <label htmlFor="edit-app-skill-discovery" className="flex items-center gap-2 cursor-pointer">
        <input
          id="edit-app-skill-discovery"
          type="checkbox"
          checked={formData.skillDiscovery}
          onChange={e => setFormData(prev => ({ ...prev, skillDiscovery: e.target.checked }))}
          className="rounded border-port-border bg-port-bg text-port-accent focus:ring-port-accent"
        />
        <BookOpen size={14} className="text-sky-400" />
        <span className="text-sm text-white">Discover repo skills for agents</span>
      </label>
      <p className="ml-6 text-xs text-gray-500">
        Offers the repo’s .agents/skills and .claude/skills to agents working on this app. Each skill is security-scanned first, and one that hides instructions or asks for secrets is quarantined. Off by default.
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
