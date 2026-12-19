import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { formatCount, formatDateTime } from '../../../../lib/formatters';
import { retireBranchReconcileCheckout, retireSupersededBranchReconcileCheckout, refreshBranchReconcileInventory, getBranchReconcileOutcomes } from '../../../../services/apiAgents.js';
import useMounted from '../../../../hooks/useMounted';
import { isHttpUrl } from '../../../../lib/urlNormalize';

const STATUS_LABELS = { drained: 'No remaining work in last scan', incomplete: 'Incomplete', running: 'Sweep running' };

// Only a post-cleanup inventory row carries the exact checkout (path, HEAD and
// lock) a scoped release must name; branch-only holds have nothing to release.
const isInventoriedCheckout = entry => Boolean(!entry.checkoutMissing && entry.path && entry.head && typeof entry.locked === 'boolean');
// A held checkout whose uncommitted edits a SUPERSEDED verdict covers (#21425).
// The row only describes it; the server re-proves the verdict before removal.
const isSupersededHold = entry => entry.delivery === 'superseded' && Boolean(entry.supersededVerdict) && Boolean(entry.branch) && entry.locked === false;
const checkoutKey = (appId, entry) => `${appId}\0${entry.path}\0${entry.head}`;
const NONE = new Set();

function InventoryEntry({ appId, entry, onRetired }) {
  return (
    <li className="break-words border-t border-port-border pt-2">
      <p className="text-gray-300">{entry.branch || (entry.detached ? 'Detached checkout' : entry.issue ? `Issue #${entry.issue}` : 'Repository scan')}: {entry.reason}</p>
      {entry.nextAction && <p>{entry.nextAction}</p>}
      {isHttpUrl(entry.prUrl) && <p><a href={entry.prUrl} target="_blank" rel="noopener noreferrer" className="text-port-accent">Pull request</a></p>}
      {entry.path && <p className="break-all">{entry.path}</p>}
      {(entry.checkoutMissing || entry.branchMissing) && <p>Original checkout or branch no longer exists. It stays unresolved, separate from current local work, until retirement evidence explains it.</p>}
      {entry.head && <p className="break-all">HEAD: {entry.head}</p>}
      {entry.locked && <p>Lock: {entry.lockReason || 'No reason recorded'}</p>}
      {entry.managed === false && <p>Outside managed worktree roots</p>}
      {isSupersededHold(entry) && <SupersededVerdict verdict={entry.supersededVerdict} />}
      {appId !== 'null' && isInventoriedCheckout(entry) && (isSupersededHold(entry)
        ? <RetireCheckout superseded key={JSON.stringify([appId, entry.path, entry.head, entry.branch, entry.locked, entry.lockReason, entry.reason, 'superseded'])} appId={appId} entry={entry} onRetired={onRetired} />
        : <RetireCheckout key={JSON.stringify([appId, entry.path, entry.head, entry.branch, entry.locked, entry.lockReason, entry.reason])} appId={appId} entry={entry} onRetired={onRetired} />)}
    </li>
  );
}

function SupersededVerdict({ verdict }) {
  return (
    <div className="rounded border border-port-border p-2">
      <p className="text-gray-300">Superseded: its uncommitted edits were verified as replaced on the default branch.</p>
      {verdict.replacedBy?.length > 0 && <p className="break-all">Replaced by: {verdict.replacedBy.join(', ')}</p>}
      {verdict.replacedByNote && <p className="break-words">{verdict.replacedByNote}</p>}
    </div>
  );
}

// The confirmation IS the scoped release: it names this row's path, HEAD,
// branch and lock text, and the server refuses if any of them changed since.
function RetireCheckout({ appId, entry, onRetired, superseded = false }) {
  const [state, setState] = useState('idle');
  const [error, setError] = useState(null);
  const release = { appId, path: entry.path, head: entry.head, branch: entry.branch ?? null, locked: entry.locked, lockReason: entry.lockReason ?? null };
  const retire = async () => {
    setState('pending');
    setError(null);
    const result = await (superseded ? retireSupersededBranchReconcileCheckout : retireBranchReconcileCheckout)(release, { silent: true }).catch(err => {
      setError(err?.message || 'Checkout retirement failed');
      return null;
    });
    if (!result) {
      setState('idle');
      return;
    }
    onRetired(checkoutKey(appId, entry));
  };
  if (state === 'idle') {
    return (
      <div className="pt-1">
        <button type="button" className="rounded border border-port-border px-2 py-1 text-port-accent hover:border-port-accent" onClick={() => setState('confirming')}>{superseded ? 'Back up and retire…' : 'Retire checkout…'}</button>
        {error && <p role="alert" className="text-port-error break-words">{error}</p>}
      </div>
    );
  }
  return (
    <div className="mt-1 space-y-1 rounded border border-port-warning/50 p-2">
      {superseded ? (
        <p className="text-gray-300">
          Back up and retire this superseded checkout? Its uncommitted tracked changes and untracked files are saved to a restorable backup first, then the checkout and branch {entry.branch} are removed. Git-ignored files are discarded. A changed HEAD, edit or verdict, a lock or a live owner keeps everything in place.
        </p>
      ) : <p className="text-gray-300">
        Retire this exact merged checkout{entry.locked ? ' and its lock' : ''}?
        {entry.branch ? ` The checkout and branch ${entry.branch} are removed in place.` : ' The checkout is removed in place.'} No checkout archive is created. Uncommitted and untracked files go with it only when its PR merged at this exact HEAD; otherwise a dirty checkout stays in place, as does unmerged work. A changed lock, HEAD or a live owner also keeps everything in place.
      </p>}
      {error && <p role="alert" className="break-words text-port-error">{error}</p>}
      <div className="flex gap-2">
        <button type="button" className="rounded border border-port-border px-2 py-1" disabled={state === 'pending'} onClick={() => setState('idle')}>Cancel</button>
        <button type="button" className="rounded bg-port-error/80 px-2 py-1 text-white disabled:opacity-50" disabled={state === 'pending'} onClick={retire}>
          {state === 'pending' ? 'Retiring…' : superseded ? 'Yes, back up and retire' : 'Yes, retire checkout'}
        </button>
      </div>
    </div>
  );
}

// A persisted scan describes convergence independently of coordinator success.
// Paths and lock text are display data, never executable recovery instructions.
export default function BranchReconcileOutcome({ outcomes, apps }) {
  // Hides a retired row at once. Scoped to the outcomes it was retired from:
  // the schedule event's fresh inventory is authoritative once it arrives.
  const [retired, setRetired] = useState({ source: outcomes, keys: NONE });
  const [refreshed, setRefreshed] = useState({ source: outcomes, values: {} });
  const [refreshStates, setRefreshStates] = useState({ source: outcomes, values: {} });
  const pending = useRef(new Map());
  const latestOutcomes = useRef(outcomes);
  const mounted = useMounted();
  useLayoutEffect(() => { latestOutcomes.current = outcomes; }, [outcomes]);
  // The list carries counts only; a row's full inventory loads once it is opened
  // and again whenever the stored outcome's updatedAt moves past the loaded copy.
  const [openApps, setOpenApps] = useState(NONE);
  const [details, setDetails] = useState({});
  const detailRequests = useRef(new Map());
  useEffect(() => {
    for (const appId of openApps) {
      const stored = outcomes?.[appId];
      if (!stored || details[appId]?.updatedAt === stored.updatedAt || detailRequests.current.get(appId) === stored.updatedAt) continue;
      detailRequests.current.set(appId, stored.updatedAt);
      getBranchReconcileOutcomes(appId, { silent: true })
        .then(result => { if (result?.outcomes?.[appId]) setDetails(current => ({ ...current, [appId]: result.outcomes[appId] })); })
        .catch(() => {})
        .finally(() => { if (detailRequests.current.get(appId) === stored.updatedAt) detailRequests.current.delete(appId); });
    }
  }, [openApps, outcomes, details]);
  const refreshStatus = refreshStates.source === outcomes ? refreshStates.values : {};
  const retiredKeys = retired.source === outcomes ? retired.keys : NONE;
  if (!outcomes || !Object.keys(outcomes).length) return null;
  const markRetired = key => setRetired(current => ({
    source: outcomes, keys: new Set(current.source === outcomes ? current.keys : NONE).add(key),
  }));
  const refresh = async appId => {
    if (pending.current.get(appId) === outcomes) return;
    pending.current.set(appId, outcomes);
    const setStatus = value => setRefreshStates(current => ({ source: outcomes, values: { ...(current.source === outcomes ? current.values : {}), [appId]: value } }));
    setStatus({ pending: true });
    const result = await refreshBranchReconcileInventory(appId, { silent: true })
      .catch(err => ({ error: err?.message || 'Inventory refresh failed' }));
    if (pending.current.get(appId) === outcomes) pending.current.delete(appId);
    if (!mounted.current || latestOutcomes.current !== outcomes) return;
    if (!result?.outcome || result.appId !== appId) {
      setStatus({ error: result?.error || 'Refresh returned no matching inventory; previous inventory retained.' });
      return;
    }
    setRefreshed(current => ({ source: outcomes, values: { ...(current.source === outcomes ? current.values : {}), [appId]: result.outcome } }));
    setRetired(current => ({ source: outcomes, keys: new Set([...(current.source === outcomes ? current.keys : NONE)].filter(key => !key.startsWith(`${appId}\0`))) }));
    setStatus({});
  };
  return (
    <div className="mx-4 mb-3 space-y-2 text-xs">
      {Object.entries(outcomes).map(([appId, storedOutcome]) => {
        const loaded = details[appId]?.updatedAt === storedOutcome.updatedAt ? details[appId] : null;
        const outcome = (refreshed.source === outcomes && refreshed.values[appId]) || loaded || storedOutcome;
        // Counts-only outcome: the arrays have not been loaded for this row yet.
        const summaryOnly = !Array.isArray(outcome.remaining) && typeof outcome.remainingCount === 'number';
        const recorded = Array.isArray(outcome.remaining) ? outcome.remaining.filter(entry => !retiredKeys.has(checkoutKey(appId, entry))) : null;
        const historical = recorded?.filter(entry => entry.checkoutMissing || entry.branchMissing) || [];
        const remaining = recorded?.filter(entry => !entry.checkoutMissing && !entry.branchMissing && entry.reason !== 'remote-branch-held') ?? null;
        const remote = [...(outcome.remoteInventory?.reported || []), ...(recorded?.filter(entry => entry.reason === 'remote-branch-held') || [])];
        // Sweep interruptions and retirement can leave an incomplete outcome
        // with no recorded work. This does not establish a newly drained scan.
        const remainingCount = summaryOnly ? outcome.remainingCount : remaining?.length;
        const historicalCount = summaryOnly ? outcome.historicalCount ?? 0 : historical.length;
        const incompleteEmptyInventory = outcome.status === 'incomplete' && outcome.observedAt && remainingCount === 0 && historicalCount === 0;
        return (
          <details key={appId} className="rounded border border-port-border p-2"
            onToggle={event => {
              const isOpen = event.currentTarget.open;
              setOpenApps(current => (current.has(appId) === isOpen ? current : (next => { if (isOpen) next.add(appId); else next.delete(appId); return next; })(new Set(current))));
            }}>
            <summary className="cursor-pointer text-gray-300">
              {apps?.find(app => app.id === appId)?.name || (appId === 'null' ? 'Repository' : appId)}
              {' · '}{incompleteEmptyInventory ? 'No remaining recorded work' : STATUS_LABELS[outcome.status] || 'Outcome unavailable'}
              {typeof remainingCount === 'number' && ` · ${formatCount(remainingCount)} remaining`}
              {historicalCount > 0 && ` · ${formatCount(historicalCount)} unresolved missing checkouts`}
            </summary>
            <div className="mt-2 space-y-2 text-gray-400">
              <p>{outcome.observedAt ? `Last inventory: ${formatDateTime(outcome.observedAt)}` : 'No readable inventory yet.'}</p>
              {appId !== 'null' && <div className="space-y-1">
                <button type="button" className="rounded border border-port-border px-2 py-1 disabled:opacity-50" disabled={refreshStatus[appId]?.pending} onClick={() => refresh(appId)}>
                  {refreshStatus[appId]?.pending ? 'Refreshing inventory…' : 'Refresh inventory'}
                </button>
                <p>Rescan this repository without deleting checkouts or starting an AI agent. Missing-checkout records are retained.</p>
                {refreshStatus[appId]?.error && <p role="alert" className="break-words text-port-error">{refreshStatus[appId].error}</p>}
              </div>}
              {incompleteEmptyInventory && <p>Last sweep: Incomplete</p>}
              {outcome.reason && <p className="break-words">Reason: {outcome.reason}</p>}
              {outcome.nextAction && <p>{outcome.nextAction}</p>}
              {remote.length > 0 && (
                <details>
                  <summary className="cursor-pointer">Remote-only inventory · {formatCount(remote.length)} informational</summary>
                  <p>Local cleanup status covers this machine’s branches and checkouts. Remote-only refs may belong to another instance.</p>
                  <ul className="max-h-48 overflow-y-auto">
                    {remote.map((entry, index) => <li key={index} className="break-all">
                      {typeof entry === 'string' ? entry : `${entry.branch}: ${entry.reason}`}
                    </li>)}
                  </ul>
                </details>
              )}
              {summaryOnly && <p role="status">Loading inventory…</p>}
              {!summaryOnly && !remaining && <p>Remaining work is unknown.</p>}
              <ul className="space-y-2 max-h-64 overflow-y-auto">
                {(remaining || []).map((entry, index) => <InventoryEntry key={`${entry.path || entry.branch || entry.issue || entry.reason}:${index}`} appId={appId} entry={entry} onRetired={markRetired} />)}
              </ul>
              {historical.length > 0 && <details>
                <summary className="cursor-pointer">Missing checkouts · {formatCount(historical.length)} unresolved</summary>
                <p>These records describe missing originals, not current branches or checkouts. Refreshing does not verify their preservation or clear their evidence.</p>
                <ul className="mt-2 max-h-64 space-y-2 overflow-y-auto">
                  {historical.map((entry, index) => <InventoryEntry key={`${entry.path || entry.branch}:${index}`} appId={appId} entry={entry} onRetired={markRetired} />)}
                </ul>
              </details>}
              {(remaining || []).some(isInventoriedCheckout) && (
                <p>Retiring a checkout is a scoped release of the exact row shown. It needs merged work and no live owner or manual handoff. Git-ignored files are discarded with it; uncommitted or untracked work is discarded only when its PR merged at this exact HEAD, and otherwise keeps the checkout. No checkout archive is created. Lock age, an absent process, and lock text never release a checkout on their own.</p>
              )}
              {Array.isArray(outcome.retired) && outcome.retired.length > 0 && (
                <div>
                  <p className="text-gray-300">Recently retired</p>
                  <ul className="space-y-1">
                    {outcome.retired.map(item => (
                      <li key={`${item.path}:${item.retiredAt}`} className="break-all">
                        {item.branch || 'Detached checkout'} · {formatDateTime(item.retiredAt)}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </details>
        );
      })}
    </div>
  );
}
