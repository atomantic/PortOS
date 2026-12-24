import { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw, ArrowUpCircle, GitBranch, ExternalLink, Check, GitCommit } from '../../icons';
import toast from '../../ui/Toast';
import Pill from '../../ui/Pill';
import ListLoadError from '../../ui/ListLoadError';
import ToggleSwitch from '../../ToggleSwitch';
import BrailleSpinner from '../../BrailleSpinner';
import { getSubmodules, updateSubmodule } from '../../../services/apiGit.js';
import { parseRepoUrl, repoBrowseUrl } from '../../../lib/repoUrl';

/**
 * The pointer is ready to commit as the checkout has it: it is staged but not committed (a commit that failed leaves it so), or the checkout is on the newest remote commit while the repo points at another one. Commit records it with `commitOnly`, which fetches and moves nothing, so a remote that has moved on is never taken in. (`behind` is null when the remote could not be checked.)
 */
const isUncommitted = (sub) => sub.initialized && !sub.conflicted && (sub.pointerStaged || (sub.outOfSync && sub.behind === 0 && sub.currentCommit === sub.latestCommit));

/** Whether a submodule's checkout differs from what its remote default branch has. */
const needsUpdate = (sub) => !isUncommitted(sub) && (sub.behind > 0 || sub.outOfSync || !sub.initialized || sub.conflicted);

/**
 * Browsable URL for a submodule's remote. `.gitmodules` commonly declares the
 * scp-style SSH form (`git@github.com:owner/repo`), which is not a link a
 * browser can follow — normalize it rather than href-ing it raw. Host-generic:
 * a gitlab.com submodule earns the same link.
 */
function repoHref(url) {
  const parsed = parseRepoUrl(url || '');
  if (parsed) return repoBrowseUrl(parsed);
  return /^https?:\/\//i.test(url || '') ? url.replace(/\.git$/, '') : null;
}

/** The status badge a submodule's pointer state earns. `Pill` has no error tone. */
function StatusPill({ sub }) {
  if (!sub.initialized) return <Pill className="shrink-0">not initialized</Pill>;
  if (sub.conflicted) {
    return (
      <Pill tone="bare" className="shrink-0 text-port-error bg-port-error/10 border-port-error/20">
        merge conflict
      </Pill>
    );
  }
  if (sub.pointerStaged) return <Pill tone="warning" className="shrink-0">Pointer staged, not committed</Pill>;
  if (isUncommitted(sub)) return <Pill tone="warning" className="shrink-0">update not committed</Pill>;
  if (sub.outOfSync) return <Pill tone="warning" className="shrink-0">out of sync</Pill>;
  if (sub.behind > 0) return <Pill tone="warning" className="shrink-0">{sub.behind} behind</Pill>;
  if (sub.fetched === false) return <Pill className="shrink-0">not checked</Pill>;
  // The remote was reached, but the branch the row compares with is not on it.
  if (sub.behind === null) return <Pill tone="warning" className="shrink-0">no remote branch</Pill>;
  return <Pill tone="success" icon={Check} className="shrink-0">up to date</Pill>;
}

/**
 * Git submodules for one managed app's repo. Lists each submodule's pointer vs
 * its remote default branch, updates it, and has the server commit the pointer
 * bump on the repo's default branch: with the update when "Commit after update"
 * is on, or afterwards with the row's Commit button.
 */
export default function SubmodulesTab({ repoPath }) {
  const [submodules, setSubmodules] = useState([]);
  const [defaultBranch, setDefaultBranch] = useState('main');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [updating, setUpdating] = useState(null);
  const [commitAfterUpdate, setCommitAfterUpdate] = useState(false);
  // A failed read is not "no submodules": the last good list stays beside a
  // retryable error row.
  const [loadError, setLoadError] = useState(null);
  // The repo the listed submodules belong to: a failed read for a different repo
  // must not leave the old repo's paths behind its Update buttons.
  const listedRepoRef = useRef(null);
  // Each read owns a generation; a refresh superseded by a newer read (or a
  // repo path change) must not overwrite what that newer read shows.
  const loadGenerationRef = useRef(0);
  const batchUpdating = useRef(false);

  const loadSubmodules = useCallback(async (showSpinner = true) => {
    if (!repoPath) return;
    const generation = ++loadGenerationRef.current;
    if (showSpinner) setLoading(true);
    else setRefreshing(true);
    // One call carries both the list and the branch a commit would land on, so
    // the toggle names the same branch the server's commit guard checks.
    let failure = null;
    const data = await getSubmodules(repoPath, { silent: true }).catch((error) => { failure = error; return null; });
    if (generation !== loadGenerationRef.current) return;
    setLoading(false);
    setRefreshing(false);
    if (!data) {
      if (listedRepoRef.current !== repoPath) setSubmodules([]);
      setLoadError(failure instanceof Error ? failure : new Error('Request failed'));
      return;
    }
    listedRepoRef.current = repoPath;
    setLoadError(null);
    setSubmodules(data.submodules || []);
    if (data.defaultBranch) setDefaultBranch(data.defaultBranch);
  }, [repoPath]);

  useEffect(() => { loadSubmodules(); }, [loadSubmodules]);

  // Commit on a row whose pointer is ready records that pointer only (`commitOnly`): the
  // server neither fetches nor moves the checkout, and the row keeps what it knew about the remote.
  // Update moves the checkout to the remote branch, and with the commit switch on it commits that.
  const handleUpdate = async (sub) => {
    const subPath = sub.path;
    const committing = isUncommitted(sub);
    setUpdating(subPath);
    const options = committing
      ? { repoPath, commit: true, commitOnly: true }
      : { repoPath, commit: commitAfterUpdate };
    const result = await updateSubmodule(subPath, options).catch(() => null);
    if (result?.success) {
      // The note comes from the server's own outcome, not from the toggle — the
      // toggle can be flipped mid-batch, and only the server knows what it did.
      const pointerCleared = result.committed || result.commitSkipped === 'no-changes';
      if (!committing) toast.success(`Updated ${subPath} to ${result.newCommit}${result.commitNote ? ` — ${result.commitNote}` : ''}`);
      else if (result.commitSkipped === 'not-on-default-branch') toast.error(`${subPath}: ${result.commitNote}`);
      else toast.success(`${subPath}: ${result.commitNote}`);
      setSubmodules(prev => prev.map(s => {
        if (s.path !== subPath) return s;
        if (committing) return { ...s, outOfSync: result.outOfSync, pointerStaged: pointerCleared ? false : s.pointerStaged };
        return {
          ...s,
          currentCommit: result.newCommit,
          latestCommit: result.newCommit,
          behind: 0,
          fetched: true,
          outOfSync: result.outOfSync,
          pointerStaged: pointerCleared ? false : s.pointerStaged,
          initialized: true,
          conflicted: false
        };
      }));
    }
    if (!batchUpdating.current) setUpdating(null);
  };

  const inUpdateAll = (sub) => needsUpdate(sub) || (commitAfterUpdate && isUncommitted(sub));

  const handleUpdateAll = async () => {
    const outdated = submodules.filter(inUpdateAll);
    if (outdated.length === 0) {
      toast.success('All submodules are up to date');
      return;
    }
    batchUpdating.current = true;
    for (const sub of outdated) {
      await handleUpdate(sub);
    }
    batchUpdating.current = false;
    setUpdating(null);
  };

  if (!repoPath) {
    return (
      <div className="bg-port-card border border-port-border rounded-lg p-8 text-center text-gray-400">
        This app has no repo path configured.
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center h-40">
        <BrailleSpinner text="Loading submodules" />
      </div>
    );
  }

  const hasUpdates = submodules.some(inUpdateAll);

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
        <div className="flex items-center gap-2 text-sm text-gray-300">
          <ToggleSwitch
            size="sm"
            enabled={commitAfterUpdate}
            onChange={() => setCommitAfterUpdate(v => !v)}
            ariaLabel={`Commit submodule updates on ${defaultBranch}`}
          />
          <GitCommit size={14} className="text-port-accent shrink-0" />
          <span>
            Commit the pointer bump on <span className="font-mono text-gray-400">{defaultBranch}</span> after updating
          </span>
        </div>
        <div className="flex gap-2">
          {hasUpdates && (
            <button
              onClick={handleUpdateAll}
              disabled={!!updating}
              className="px-3 sm:px-4 py-2 bg-port-success hover:bg-port-success/80 text-white rounded-lg transition-colors flex items-center gap-2 disabled:opacity-50 text-sm min-h-[40px]"
            >
              <ArrowUpCircle size={16} />
              <span className="hidden sm:inline">Update All</span>
              <span className="sm:hidden">All</span>
            </button>
          )}
          <button
            onClick={() => loadSubmodules(false)}
            disabled={refreshing}
            className="px-3 sm:px-4 py-2 bg-port-card hover:bg-port-border text-white rounded-lg transition-colors flex items-center gap-2 disabled:opacity-50 text-sm border border-port-border min-h-[40px]"
          >
            <RefreshCw size={16} className={refreshing ? 'animate-spin' : ''} />
            <span className="max-sm:sr-only">Refresh</span>
          </button>
        </div>
      </div>

      {loadError && (
        <ListLoadError what="submodules" error={loadError} onRetry={() => loadSubmodules(false)} retrying={refreshing} />
      )}

      {submodules.length === 0 ? (
        loadError ? null : (
          <div className="bg-port-card border border-port-border rounded-lg p-8 text-center text-gray-400">
            No git submodules found in this repository.
          </div>
        )
      ) : (
        <div className="grid gap-4">
          {submodules.map(sub => (
            <div key={sub.path} className="bg-port-card border border-port-border rounded-lg p-4 sm:p-5">
              <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3">
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <GitBranch size={16} className="text-port-accent shrink-0" />
                    <h2 className="text-lg font-semibold text-white truncate">{sub.name}</h2>
                    <StatusPill sub={sub} />
                  </div>
                  <p className="text-sm text-gray-400 font-mono truncate">{sub.path}</p>
                  <div className="flex flex-wrap gap-x-4 gap-y-1 mt-2 text-xs text-gray-500">
                    <span>Current: <span className="font-mono text-gray-400">{sub.currentCommit}</span></span>
                    {sub.trackingRef && (
                      <span>Compared with: <span className="font-mono text-gray-400">{sub.trackingRef}</span></span>
                    )}
                    {sub.latestCommit && (
                      <span>Latest: <span className="font-mono text-gray-400">{sub.latestCommit}</span></span>
                    )}
                  </div>
                  {sub.latestMessage && (
                    <p className="text-sm text-gray-400 mt-1 truncate">{sub.latestMessage}</p>
                  )}
                  {repoHref(sub.url) && (
                    <a
                      href={repoHref(sub.url)}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs text-port-accent hover:underline mt-1"
                    >
                      <ExternalLink size={10} /> Repository
                    </a>
                  )}
                </div>
                <button
                  onClick={() => handleUpdate(sub)}
                  disabled={!!updating || !(needsUpdate(sub) || isUncommitted(sub))}
                  className="port-btn port-btn-primary flex gap-2 shrink-0 min-h-[40px]"
                >
                  {updating === sub.path ? (
                    <RefreshCw size={14} className="animate-spin" />
                  ) : isUncommitted(sub) ? (
                    <GitCommit size={14} />
                  ) : (
                    <ArrowUpCircle size={14} />
                  )}
                  {isUncommitted(sub)
                    ? (updating === sub.path ? 'Committing...' : 'Commit')
                    : (updating === sub.path ? 'Updating...' : 'Update')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
