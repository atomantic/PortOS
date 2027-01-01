import { useEffect, useRef, useState } from 'react';
import { Link } from '../../../lib/router/index.js';
import { followUpAppUpstreamContribution, getAppUpstreamContributions } from '../../../services/apiApps.js';
import { StackedCardsSkeleton } from '../../ui/TabSkeleton';
import { formatDateTime } from '../../../lib/formatters.js';

const REVIEW = {
  APPROVED: 'Approved by upstream',
  CHANGES_REQUESTED: 'Changes requested',
  REVIEW_REQUIRED: 'Awaiting maintainer review',
};
const CHECK = {
  SUCCESS: 'Checks passed',
  FAILURE: 'Checks failed',
  ERROR: 'Checks failed',
  PENDING: 'Checks pending',
  EXPECTED: 'Checks expected',
};

const sameTopology = (previous, next) => Boolean(
  previous
  && next
  && previous.origin === next.origin
  && previous.upstream === next.upstream
  && previous.originRepositoryId === next.originRepositoryId
  && previous.upstreamRepositoryId === next.upstreamRepositoryId
);

const topologyKey = (snapshot) => (
  snapshot?.enabled
    ? `${snapshot.originRepositoryId ?? ''}:${snapshot.upstreamRepositoryId ?? ''}:${snapshot.origin ?? ''}:${snapshot.upstream ?? ''}`
    : ''
);

const contributionKey = (snapshot, number) => `${topologyKey(snapshot)}:${number}`;

function pruneFollowUpActions(previous, result) {
  const entries = Object.entries(previous);
  if (!entries.length) return previous;
  const nextTopology = topologyKey(result);
  if (!nextTopology) return {};
  const prefix = `${nextTopology}:`;
  const headByNumber = new Map((result.contributions || []).map(row => [row.number, row.headSha]));
  let changed = false;
  const next = {};
  for (const [key, value] of entries) {
    if (!key.startsWith(prefix)) {
      changed = true;
      continue;
    }
    const prNumber = Number(key.slice(prefix.length));
    if (headByNumber.has(prNumber) && headByNumber.get(prNumber) !== value.headSha) {
      changed = true;
      continue;
    }
    next[key] = value;
  }
  return changed ? next : previous;
}

function ContributionRow({ contribution: pr, action, onFollowUp }) {
  const open = pr.state === 'open';
  const label = pr.state === 'merged' ? 'Merged' : pr.state === 'closed' ? 'Closed' : pr.isDraft ? 'Draft' : 'Open';
  return (
    <li className="space-y-1 rounded border border-port-border bg-port-bg p-3">
      <a href={pr.url} target="_blank" rel="noreferrer" className="break-words text-port-accent hover:underline">#{pr.number} {pr.title}</a>
      <div className="flex flex-wrap gap-2 text-xs">
        <span className="rounded bg-port-card px-2 py-1">{label}</span>
        {open && !pr.isDraft && <span className="rounded bg-port-card px-2 py-1">{REVIEW[pr.reviewDecision] || 'Review status unavailable'}</span>}
        {open && <span className="rounded bg-port-card px-2 py-1">{CHECK[pr.checkState] || 'Check status unavailable'}</span>}
        {open && pr.hasFeedback && <span className="rounded bg-port-card px-2 py-1">Feedback available</span>}
      </div>
      {pr.followUpEligible && <div className="flex flex-wrap items-center gap-2">
        {!action?.taskId && <button type="button" className="port-btn port-btn-secondary" disabled={action?.pending}
          onClick={onFollowUp}>{action?.pending ? 'Queuing…' : 'Follow up on fork'}</button>}
        {action?.taskId && (
          <Link className="text-port-accent hover:underline" to={`/cos/tasks?task=${encodeURIComponent(action.taskId)}&source=user`}>
            View follow-up task
          </Link>
        )}
        {action?.queueReason && <span role="status" className="text-xs text-port-text-muted">{action.queueReason}</span>}
        {action?.error && <span role="alert" className="text-xs text-port-warning">{action.error}</span>}
      </div>}
      <div className="break-all text-xs text-port-text-muted">Fork: {pr.headBranch} → Upstream: {pr.baseBranch} · {formatDateTime(pr.updatedAt)}</div>
    </li>
  );
}

/** A read-only view. Existing fork PR actions deliberately never receive upstream PR numbers. */
export default function UpstreamContributions({ appId }) {
  const [data, setData] = useState(null);
  const [actions, setActions] = useState({});
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [request, setRequest] = useState({ cursor: null });
  const generation = useRef(0);
  const latestDataRef = useRef(null);
  const previousAppIdRef = useRef(appId);
  latestDataRef.current = data;

  useEffect(() => {
    if (previousAppIdRef.current !== appId) {
      previousAppIdRef.current = appId;
      setData(null);
      setActions({});
    }
    const current = ++generation.current;
    setLoading(true);
    setError('');
    getAppUpstreamContributions(appId, request.cursor, { silent: true }).then(result => {
      if (generation.current !== current) return;
      setData(previous => {
        if (!request.cursor || !sameTopology(previous, result)) return result;
        const rows = new Map(previous.contributions.map(row => [row.number, row]));
        for (const row of result.contributions) rows.set(row.number, row);
        return { ...result, contributions: [...rows.values()] };
      });
      setActions(previous => pruneFollowUpActions(previous, result));
      setLoading(false);
    }, err => {
      if (generation.current !== current) return;
      setError(err?.message || 'Could not load upstream contributions.');
      setLoading(false);
    });
    return () => { generation.current++; };
  }, [appId, request]);

  const followUp = async (pr, topology) => {
    const expectedTopology = topologyKey(topology);
    const key = contributionKey(topology, pr.number);
    const headSha = pr.headSha;
    const isStillMatching = () => {
      if (previousAppIdRef.current !== appId) return false;
      const latest = latestDataRef.current;
      if (!latest || topologyKey(latest) !== expectedTopology) return false;
      const latestPr = latest.contributions?.find(row => row.number === pr.number);
      return !latestPr || latestPr.headSha === headSha;
    };
    setActions(previous => ({ ...previous, [key]: { headSha, pending: true } }));
    try {
      const result = await followUpAppUpstreamContribution(appId, pr.number, {
        headSha: pr.headSha, headBranch: pr.headBranch, baseBranch: pr.baseBranch,
        originRepo: topology.originRepo, upstreamRepo: topology.upstreamRepo,
        originRepositoryId: topology.originRepositoryId, upstreamRepositoryId: topology.upstreamRepositoryId,
      });
      if (!isStillMatching()) return;
      setActions(previous => ({ ...previous, [key]: { headSha, taskId: result.task?.id, queueReason: result.queueReason } }));
    } catch (err) {
      if (!isStillMatching()) return;
      setActions(previous => ({ ...previous, [key]: { headSha, error: err?.message || 'Could not queue a fork follow-up.' } }));
    }
  };

  const refresh = () => { setRequest({ cursor: null }); };
  const refreshing = loading && Boolean(data) && !request.cursor;
  const showSkeleton = loading && (!data || Boolean(request.cursor));
  return (
    <section aria-label="Upstream Contributions" className="space-y-3 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-port-text">Upstream Contributions</h2>
        <button type="button" className="port-btn port-btn-secondary" disabled={loading} aria-busy={refreshing} onClick={refresh}>
          {refreshing ? 'Refreshing…' : 'Refresh'}
        </button>
      </div>
      <p className="text-sm text-port-text-muted">Pull requests from your configured fork to its verified upstream. Upstream maintainers control review and merging. Open a request to inspect feedback or checks on GitHub.</p>
      {data?.enabled && <p className="break-all text-sm text-port-text">{data.origin} → {data.upstream}</p>}
      {error && (
        <div
          role="alert"
          className={data
            ? 'flex flex-wrap items-center justify-between gap-2 rounded-lg border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning'
            : 'space-y-2 rounded-lg border border-port-warning/30 bg-port-warning/10 p-3 text-sm text-port-warning'}
        >
          <p>{data ? `${error} — showing the last loaded snapshot.` : error}</p>
          <button type="button" className="port-btn port-btn-secondary" disabled={loading} onClick={() => setRequest({ cursor: request.cursor })}>Retry</button>
        </div>
      )}
      {!error && data?.enabled === false && <p className="text-sm text-port-text-muted">Upstream contribution mode is disabled.</p>}
      {data?.contributions.length > 0 && <ul className="space-y-2">{data.contributions.map(pr => (
        <ContributionRow
          key={`${data.originRepositoryId}:${data.upstreamRepositoryId}:${pr.number}`}
          contribution={pr}
          action={actions[contributionKey(data, pr.number)]}
          onFollowUp={() => followUp(pr, data)}
        />
      ))}</ul>}
      {showSkeleton && <StackedCardsSkeleton label="Loading upstream contributions" cards={2} />}
      {!error && data?.enabled && !data.contributions.length && (
        <p role="status" className="text-sm text-port-text-muted">{data.nextCursor
          ? 'No matching contributions in the scanned pages. More upstream history is available.'
          : 'No contributions found in the scanned upstream history.'}</p>
      )}
      {data?.nextCursor && <button type="button" className="port-btn port-btn-secondary" disabled={loading || !!error}
        onClick={() => setRequest({ cursor: data.nextCursor })}>Load more upstream history</button>}
    </section>
  );
}
