import { useEffect, useRef, useState } from 'react';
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

function ContributionRow({ contribution: pr, appId, topology }) {
  const [action, setAction] = useState(null);
  const followUp = async () => {
    setAction({ pending: true });
    try {
      const result = await followUpAppUpstreamContribution(appId, pr.number, {
        headSha: pr.headSha, headBranch: pr.headBranch, baseBranch: pr.baseBranch,
        originRepo: topology.originRepo, upstreamRepo: topology.upstreamRepo,
        originRepositoryId: topology.originRepositoryId, upstreamRepositoryId: topology.upstreamRepositoryId,
      });
      setAction({ taskId: result.task?.id, queueReason: result.queueReason });
    } catch (err) {
      setAction({ error: err?.message || 'Could not queue a fork follow-up.' });
    }
  };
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
          onClick={followUp}>{action?.pending ? 'Queuing…' : 'Follow up on fork'}</button>}
        {action?.taskId && <a className="text-port-accent hover:underline" href={`/cos/tasks?task=${encodeURIComponent(action.taskId)}&source=user`}>View follow-up task</a>}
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
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [request, setRequest] = useState({ cursor: null });
  const generation = useRef(0);
  useEffect(() => {
    const current = ++generation.current;
    setLoading(true);
    setError('');
    getAppUpstreamContributions(appId, request.cursor, { silent: true }).then(result => {
      if (generation.current !== current) return;
      setData(previous => {
        if (!request.cursor || !previous || previous.origin !== result.origin || previous.upstream !== result.upstream
          || previous.originRepositoryId !== result.originRepositoryId || previous.upstreamRepositoryId !== result.upstreamRepositoryId) return result;
        const rows = new Map(previous.contributions.map(row => [row.number, row]));
        for (const row of result.contributions) rows.set(row.number, row);
        return { ...result, contributions: [...rows.values()] };
      });
      setLoading(false);
    }, err => {
      if (generation.current !== current) return;
      setError(err?.message || 'Could not load upstream contributions.');
      setLoading(false);
    });
    return () => { generation.current++; };
  }, [appId, request]);

  const refresh = () => { setData(null); setRequest({ cursor: null }); };
  return (
    <section aria-label="Upstream Contributions" className="space-y-3 rounded-lg border border-port-border bg-port-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-semibold text-port-text">Upstream Contributions</h2>
        <button type="button" className="port-btn port-btn-secondary" disabled={loading} onClick={refresh}>Refresh</button>
      </div>
      <p className="text-sm text-port-text-muted">Pull requests from your configured fork to its verified upstream. Upstream maintainers control review and merging. Open a request to inspect feedback or checks on GitHub.</p>
      {data?.enabled && <p className="break-all text-sm text-port-text">{data.origin} → {data.upstream}</p>}
      {error && <div role="alert" className="space-y-2 text-sm text-port-warning">
        <p>{error}</p>
        <button type="button" className="port-btn port-btn-secondary" disabled={loading} onClick={() => setRequest({ cursor: request.cursor })}>Retry</button>
      </div>}
      {!loading && !error && data?.enabled === false && <p className="text-sm text-port-text-muted">Upstream contribution mode is disabled.</p>}
      {data?.contributions.length > 0 && <ul className="space-y-2">{data.contributions.map(pr => (
        <ContributionRow key={`${data.originRepositoryId}:${data.upstreamRepositoryId}:${pr.number}:${pr.headSha}`} contribution={pr} appId={appId} topology={data} />
      ))}</ul>}
      {loading && <StackedCardsSkeleton label="Loading upstream contributions" cards={2} />}
      {!loading && !error && data?.enabled && !data.contributions.length && (
        <p role="status" className="text-sm text-port-text-muted">{data.nextCursor
          ? 'No matching contributions in the scanned pages. More upstream history is available.'
          : 'No contributions found in the scanned upstream history.'}</p>
      )}
      {data?.nextCursor && <button type="button" className="port-btn port-btn-secondary" disabled={loading || !!error}
        onClick={() => setRequest({ cursor: data.nextCursor })}>Load more upstream history</button>}
    </section>
  );
}
