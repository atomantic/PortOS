import { useEffect, useState } from 'react';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import { RefreshCw } from '../icons';
import { getAppLaneHealth } from '../../services/apiApps';
import { formatCount, formatDateShort } from '../../lib/formatters';
import InfoTooltip from '../ui/InfoTooltip';

const UNAVAILABLE = {
  'forge-unavailable': 'This app has no GitHub or GitLab tracker, so there is no issue record to read.',
  issues: 'The tracker could not be read.',
};

// A phone cannot fit six columns: the lane name takes its own line above its counts.
// Leaving table display drops table semantics in some browsers, so the roles are explicit.
const PHONE_ROW = 'max-sm:grid max-sm:grid-cols-5 max-sm:items-end';

// A lane's noise is what it got wrong or repeated; filed breaks ties so the
// busiest noisy lane sits first.
const noise = (lane) => lane.notPlanned + lane.reverted + lane.refiled;
const describeFlag = (reason) => {
  if (reason.kind === 'not-planned') return reason.stateReason === 'duplicate' ? 'duplicate' : 'not planned';
  if (reason.kind === 'reverted') return reason.pullRequest != null ? `reverted (PR #${reason.pullRequest})` : 'reverted';
  if (reason.kind === 're-filed') return reason.of != null ? `re-filed after #${reason.of}` : 're-filed';
  return 'flagged';
};
// Server sources arrive as kebab-case tokens; show them as readable words.
const PARTIAL_LABELS = { 'pull-requests': 'pull requests', commits: 'commits' };
const humanizePartial = (partial) => {
  const words = partial.map((token) => PARTIAL_LABELS[token] ?? token).join(' and ');
  return words.charAt(0).toUpperCase() + words.slice(1);
};

/** Per-lane outcome of the issues each audit lane filed (#12088): a read on request, never polled. */
export default function AppLaneHealth({ appId }) {
  return <LaneHealth key={appId} appId={appId} />;
}

function LaneHealth({ appId }) {
  const [state, setState] = useState({ loading: true });
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    let active = true;
    let generation = 0;
    let completion = null;
    const apply = (data) => {
      if (!active) return;
      setState(previous => data.available ? { data } : {
        data: previous.data?.available ? { ...previous.data, refreshing: false } : data,
        error: data.error || UNAVAILABLE[data.reason] || 'Lane health is unavailable.',
      });
    };
    const settled = (event) => {
      if (event.appId !== appId) return;
      completion = event.data;
      apply(completion);
    };
    const read = (force) => {
      const request = ++generation;
      completion = null;
      (force ? getAppLaneHealth(appId, { refresh: true }) : getAppLaneHealth(appId)).then(data => {
        if (!active || request !== generation) return;
        // Completion can arrive before the HTTP response carrying the stale rows.
        if (!completion || (data.available && !completion.available)) apply(data);
        if (completion && !completion.available) apply(completion);
      }).catch(() => {
        if (active && request === generation && !completion) apply({ available: false, error: 'Lane health could not be loaded. Use Refresh lane health to retry.' });
      });
    };
    const reconnect = () => read(false);
    const stopLaneHealth = subscribeSocketEvent('app:lane-health', settled);
    const stopReconcile = subscribeSocketReconcile(reconnect);
    read(refresh > 0);
    return () => {
      active = false;
      stopLaneHealth();
      stopReconcile();
    };
  }, [appId, refresh]);
  const data = state.data;
  const lanes = (data?.lanes || []).filter((lane) => !lane.legacyAuditDomain && lane.filed > 0)
    .sort((a, b) => noise(b) - noise(a) || b.filed - a.filed || a.label.localeCompare(b.label));
  return (
    <section aria-label="Lane health" className="bg-port-card border border-port-border rounded-lg p-4 space-y-3 min-w-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-sm font-medium">
          Lane health
          <InfoTooltip label="About lane health" placement="below" align="start" width={300}>
            What became of the issues each audit lane filed in the last {data?.windowDays ?? 60} days, read from the tracker. Not planned counts issues closed as not planned or duplicate; reverted counts fixes a later <code>Revert</code> commit undid; re-filed counts issues citing a file a closed finding of the same lane cited within {data?.refileDays ?? 30} days. Each lane sees its own row before it runs, so it does not repeat a rejected finding.
          </InfoTooltip>
        </h3>
        <button type="button" aria-label="Refresh lane health" title="Refresh lane health" className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center text-gray-400 hover:text-port-accent" onClick={() => setRefresh((n) => n + 1)}>
          <RefreshCw size={14} aria-hidden="true" />
        </button>
      </div>
      {state.error && <p role="alert">{state.error}</p>}
      {data?.refreshing && <p role="status">Refreshing lane health…</p>}
      {state.loading ? <p role="status">Loading lane health…</p>
        : data?.available === false ? null
        : !lanes.length ? <p className="text-sm text-gray-400">No audit lane filed an issue in the last {data.windowDays} days.</p>
        : <>
          {(data.truncated || data.partial?.length > 0) && <p className="text-xs text-port-warning">
            {data.truncated ? `The tracker read was truncated; counts cover issues filed since ${formatDateShort(data.from)}. ` : ''}
            {data.partial?.length > 0 ? `${humanizePartial(data.partial)} could not be read, so reverted counts are incomplete.` : ''}
          </p>}
          <div className="overflow-x-auto"><table role="table" className="w-full text-left text-sm max-sm:block" aria-label="Audit lane outcomes">
            <thead role="rowgroup" className="text-xs text-gray-400 max-sm:block"><tr role="row" className={PHONE_ROW}>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:sr-only">Lane</th>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:px-1 text-right">Filed</th>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:px-1 text-right">Completed</th>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:px-1 text-right">Not planned</th>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:px-1 text-right">Reverted</th>
              <th scope="col" role="columnheader" className="py-1.5 px-2 max-sm:px-1 text-right">Re-filed</th>
            </tr></thead>
            <tbody role="rowgroup" className="max-sm:block">{lanes.map((lane) => <tr key={lane.id} role="row" className={`${PHONE_ROW} border-t border-port-border${noise(lane) > 0 ? ' bg-port-warning/10' : ''}`}>
              <th scope="row" role="rowheader" className="py-1.5 px-2 font-medium max-sm:col-span-5">
                <span className="inline-flex items-center gap-1.5">
                  {lane.label}
                  {lane.flagged?.length > 0 && <InfoTooltip label={`${lane.label} findings that were rejected, reverted or repeated`} placement="below" align="start" width={320} panelClassName="font-normal">
                    <ul className="space-y-1">{lane.flagged.map((item) => <li key={item.number} className="break-words">
                      {item.url ? <a href={item.url} target="_blank" rel="noreferrer" className="text-port-accent hover:underline">#{item.number}</a> : `#${item.number}`} {item.title} · {item.reasons.map(describeFlag).join('; ')}
                    </li>)}</ul>
                    {lane.flaggedTotal > lane.flagged.length && <p className="mt-1 text-gray-400">{formatCount(lane.flaggedTotal - lane.flagged.length)} more not shown</p>}
                  </InfoTooltip>}
                </span>
              </th>
              <td role="cell" className="py-1.5 px-2 max-sm:px-1 text-right tabular-nums">{formatCount(lane.filed)}</td>
              <td role="cell" className="py-1.5 px-2 max-sm:px-1 text-right tabular-nums">{formatCount(lane.completed)}</td>
              <td role="cell" className="py-1.5 px-2 max-sm:px-1 text-right tabular-nums">{formatCount(lane.notPlanned)}</td>
              <td role="cell" className="py-1.5 px-2 max-sm:px-1 text-right tabular-nums">{formatCount(lane.reverted)}</td>
              <td role="cell" className="py-1.5 px-2 max-sm:px-1 text-right tabular-nums">{formatCount(lane.refiled)}</td>
            </tr>)}</tbody>
          </table></div>
        </>}
    </section>
  );
}
