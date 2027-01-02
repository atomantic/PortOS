import { useEffect, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { getProviders } from '../../../services/apiProviders.js';
import { addCosTask } from '../../../services/apiAgents.js';
import { queuedTaskPath } from '../../cos/crossLinks.js';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import AgentJobProviderFields, { hasRunnableAgentProvider } from '../../cos/AgentJobProviderFields';
import Modal from '../../ui/Modal';
import { SkeletonLines, SkeletonRegion } from '../../ui/Skeleton';
import { PROVIDERS_PAGE_BREADCRUMB } from '../../../../../server/lib/navManifest.js';

export default function GitRecoveryAction({
  appId,
  appName,
  disabled,
  buttonClassName = 'port-btn port-btn-primary min-h-[40px]',
  buttonLabel = 'Resolve with agent',
  modalTitleId,
}) {
  const titleId = modalTitleId || (appId ? `git-recovery-title-${appId}` : 'git-recovery-title');
  const [open, setOpen] = useState(false);
  const [providers, setProviders] = useState([]);
  const [activeProviderId, setActiveProviderId] = useState('');
  const [selection, setSelection] = useState({ providerId: '', model: '', effort: '' });
  const [error, setError] = useState('');
  // null until queued; then { taskId }, with taskId null when the response names no task.
  const [queued, setQueued] = useState(null);
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    getProviders({ silent: true }).then(data => {
      if (cancelled) return;
      setProviders(data?.providers || []);
      setActiveProviderId(data?.activeProvider || '');
      setError(data?.providers?.length ? '' : `No agent providers are configured. Add a coding agent provider in ${PROVIDERS_PAGE_BREADCRUMB}.`);
    }).catch(() => { if (!cancelled) setError('Could not load providers. Close and retry.'); });
    return () => { cancelled = true; };
  }, [open]);
  const runnable = hasRunnableAgentProvider(providers, selection.providerId, activeProviderId);
  const [queue, queueing] = useAsyncAction(async () => {
    if (!runnable || queued || disabled) return;
    const task = await addCosTask({
      description: `Preserve pending work and reconcile the application checkout for ${appName}`,
      prompt: `Investigate and resolve pending Git work in this app's configured checkout so it can safely update to the latest origin default branch (normally main).
Work in this app's actual configured checkout, not a fresh worktree that hides its dirty state. Read its repository instructions and discover its path, origin, default branch and branch protections first. Respect forks: origin is the target, never substitute upstream. Keep scope to this selected app's checkout; inspect other managed or companion repositories only when this app's own repository configuration directly depends on them. Inspect linked worktrees and active agents only to protect ownership, and do not modify or remove unrelated worktrees.
Before changing anything, inspect staged, unstaged, untracked and conflicted files, local commits, stashes, and any in-progress merge/rebase. Do not interfere with active work; if ownership is unclear, preserve it and report a blocker.
Create and verify recoverable local backups of all pending content (including untracked files and the index) and backup refs for local commits before resolving anything. Keep backups outside tracked files and retain them through completion. Never blindly pop/drop stashes, reset --hard, git clean, force push, or discard work based only on filenames.
Fetch origin and compare each pending change against current remote history. Decide whether it is redundant because the current origin already contains an equivalent fix, or whether this app needs a PR for a unique change. Preserve the newer implementation while retaining every unique intended change. Finish only relevant work, run appropriate checks, review the diff for secrets and quality, and commit only relevant files. Push completed work normally; if branch protection requires a PR, create it and satisfy required CI/review gates before merging. Do not bypass protections.
Stashing, local backups, and local-only commits are never an acceptable resting place for unique work: a stash can be lost and nothing can recover it. Every unique pending change (dirty or untracked files, stash entries, unpushed commits) must end up on a named branch pushed to origin with an open PR (or merged). Group unrelated changes into separate branches/PRs. Never "clean up" by stashing the work. Local backups are a safety net taken before resolving, not a deliverable. Every stash entry must end resolved: either published to a branch/PR, or proven redundant against current origin with evidence, and only then dropped by its SHA (the stash list is shared with other worktrees, so never drop entries you did not account for).
Resolve existing rebase/merge conflicts preserving both sides' intent. Integrate the latest origin default branch only after pending work is safely accounted for. Do not replay stale stash contents over the resolved checkout. Do not change unrelated branches or remove other worktrees.
Finally fetch again and verify the actual app checkout is on the default branch, clean including untracked work, has an empty stash list, and matches origin's latest default-branch HEAD, with all unique work pushed on branches with open (or merged) PRs. If blocked, retain backups and report precise remaining work; never claim success from a queued task or a local commit alone. Report preserved/discarded-as-redundant changes with evidence, tests, pushed branches/PR URLs, final Git status and backup locations locally. Do not publish private paths or app data. Do not restart the app; the user can run Update app afterward.`,
      app: appId,
      provider: selection.providerId || activeProviderId,
      model: selection.model || undefined,
      effort: selection.effort || undefined,
      workflow: 'app-checkout-recovery',
      useWorktree: false,
      openPR: false,
      priority: 'high',
    }, { silent: true });
    setQueued({ taskId: task?.id || null });
    setOpen(false);
  }, { errorMessage: 'Could not queue Git recovery' });
  return <>
    {queued ? <Link to={queuedTaskPath(queued.taskId)} className="text-sm text-port-accent underline">Recovery queued · View task</Link> :
      <button disabled={disabled} onClick={() => setOpen(true)} className={buttonClassName}>{buttonLabel}</button>}
    <Modal open={open} onClose={() => !queueing && setOpen(false)} ariaLabelledBy={titleId} panelClassName="bg-port-card border border-port-border rounded-xl" backdropClassName="bg-black/50">
      <div className="p-4 space-y-4">
        <h3 id={titleId} className="font-medium text-port-text">Resolve pending Git work</h3>
        <p className="text-sm text-port-text-muted">An agent will investigate local changes, preserve recoverable copies, finish and publish legitimate work, and reconcile the checkout with the latest origin default branch. Follow its progress before running Update app.</p>
        <AgentJobProviderFields data={selection} providers={providers} activeProviderId={activeProviderId} onChange={patch => setSelection(prev => ({ ...prev, ...patch }))} />
        {error && <p role="alert">{error}</p>}
        {!error && !providers.length && (
          <SkeletonRegion label="Loading available agent providers" className="py-2">
            <SkeletonLines tone="border" widths={['w-2/3', 'w-1/2']} heightClass="h-3.5" />
          </SkeletonRegion>
        )}
        <div className="flex justify-end gap-3">
          <button disabled={queueing} onClick={() => setOpen(false)}>Cancel</button>
          <button disabled={!runnable || queueing || disabled} onClick={queue} className="port-btn port-btn-primary min-h-[44px]">{queueing ? 'Queueing…' : 'Start recovery agent'}</button>
        </div>
      </div>
    </Modal>
  </>;
}
