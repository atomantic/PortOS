import { useCallback, useEffect, useState } from 'react';
import {
  clearPreferenceVotes,
  deletePreferenceVote,
  getPreferenceVotes,
} from '../../services/apiLocalLlm.js';
import { useSocketEvent } from '../../hooks/useSocketEvent.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useMounted from '../../hooks/useMounted';
import CollapsibleSection from '../ui/CollapsibleSection';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { formatCount, formatPercent, plural } from '../../lib/formatters';
import { LOCAL_RUNTIME_LABELS } from '../../../../server/lib/modelPinMembership.js';

const EVENTS = ['localLlm:preference-votes:changed'];
const fetchVotes = ({ signal }) => getPreferenceVotes({ silent: true, signal });
const DEFAULT_SUMMARY = 'your own blind comparisons, not benchmarks';

function formatLatestVote(latestVote) {
  if (!latestVote) return '';
  const models = Array.isArray(latestVote.models) ? latestVote.models : [];
  const modelNames = models.map((model) => model.modelId).filter(Boolean).join(' vs ');
  if (latestVote.outcome === 'winner' && latestVote.winner?.modelId) {
    const others = models
      .filter((model) => !(model.backend === latestVote.winner.backend && model.modelId === latestVote.winner.modelId))
      .map((model) => model.modelId)
      .filter(Boolean);
    return others.length > 0
      ? `${latestVote.winner.modelId} over ${others.join(', ')}`
      : `${latestVote.winner.modelId} won`;
  }
  const outcomeLabel = latestVote.outcome === 'tie' ? 'tie' : latestVote.outcome === 'none' ? 'none are good' : latestVote.outcome;
  if (!outcomeLabel) return modelNames;
  return modelNames ? `${outcomeLabel} (${modelNames})` : outcomeLabel;
}

// The user's own blind Playground votes. Closed until asked for, so nothing is read before then.
export default function PreferenceVotes({
  open,
  onOpenChange,
  totalVotes: controlledTotalVotes,
  onTotalVotesChange,
  onVoteDeleted,
} = {}) {
  const [uncontrolledOpen, setUncontrolledOpen] = useState(false);
  const isOpenControlled = typeof open === 'boolean';
  const isOpen = isOpenControlled ? open : uncontrolledOpen;
  const handleOpenChange = (next) => {
    if (!isOpenControlled) setUncontrolledOpen(next);
    onOpenChange?.(next);
  };

  const [uncontrolledTotalVotes, setUncontrolledTotalVotes] = useState(null);
  const isTotalControlled = controlledTotalVotes !== undefined;
  const knownTotalVotes = isTotalControlled ? controlledTotalVotes : uncontrolledTotalVotes;
  const handleTotalChange = useCallback((next) => {
    const normalized = typeof next === 'number' ? next : null;
    if (!isTotalControlled) setUncontrolledTotalVotes(normalized);
    onTotalVotesChange?.(normalized);
  }, [isTotalControlled, onTotalVotesChange]);

  // While collapsed, VoteTally is unmounted so its socket subscription cannot update the cached count.
  // Clear the cached count on external changes without issuing a lazy-violating GET read.
  useSocketEvent(EVENTS[0], () => handleTotalChange(null), { enabled: !isOpen && knownTotalVotes !== null });

  const summary = knownTotalVotes == null
    ? DEFAULT_SUMMARY
    : `${plural(knownTotalVotes, 'vote')} · ${DEFAULT_SUMMARY}`;

  return (
    <section className="min-w-0 bg-port-card border border-port-border rounded-lg px-4">
      <CollapsibleSection
        id="preference-votes"
        label="Your votes"
        summary={summary}
        size="bar"
        open={isOpen}
        onOpenChange={handleOpenChange}
        bodyClassName="pb-4 space-y-2"
      >
        <VoteTally onTotalChange={handleTotalChange} onVoteDeleted={onVoteDeleted} />
      </CollapsibleSection>
    </section>
  );
}

// The tally, with undo and clear.
function VoteTally({ onTotalChange, onVoteDeleted }) {
  const { data, error, loading, refetch, updateData } = useSocketResource(fetchVotes, { events: EVENTS });
  const [saving, setSaving] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const mountedRef = useMounted();

  useEffect(() => {
    if (typeof data?.totalVotes === 'number') onTotalChange?.(data.totalVotes);
  }, [data?.totalVotes, onTotalChange]);

  const change = (send, { failure, success, onSuccess }) => {
    setSaving(true);
    send()
      .then((next) => {
        updateData(next);
        onTotalChange?.(typeof next?.totalVotes === 'number' ? next.totalVotes : null);
        if (success) toast.success(success);
        onSuccess?.(next);
      })
      .catch((err) => toast.error(err?.message || failure))
      .finally(() => {
        if (!mountedRef.current) return;
        setSaving(false);
        setConfirmingClear(false);
      });
  };

  const latestSummary = formatLatestVote(data?.latestVote);

  return (
    <>
      <p className="text-xs text-port-text-muted">
        From your own blind comparisons on this machine. They are not benchmark results and do not change routing or default models.
      </p>
      {error && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-port-error">
          <span role="alert">{error.message}</span>
          <button type="button" onClick={refetch} className="text-port-accent hover:underline pointer-coarse:min-h-11">Retry</button>
        </div>
      )}
      {!data ? loading && !error && <p className="text-sm text-port-text-muted">Loading your votes…</p> : data.totalVotes === 0 ? (
        <p className="text-sm text-port-text-muted">No votes yet. Turn on Hide model names in the Playground's Compare tab to cast one.</p>
      ) : (
        <>
          <ul className="divide-y divide-port-border">
            {data.models.map((row) => (
              <li key={`${row.backend}\n${row.modelId}`} className="flex flex-wrap items-baseline justify-between gap-x-3 py-1.5 text-sm">
                <span className="min-w-0 break-all text-port-text">
                  {row.modelId} <span className="text-xs text-port-text-muted">{LOCAL_RUNTIME_LABELS[row.backend] || row.backend}</span>
                </span>
                <span className="text-port-text-muted">
                  won {formatCount(row.wins)} of {formatCount(row.comparisons)}
                  {row.ranked
                    ? ` (${formatPercent((row.wins / row.comparisons) * 100, { decimals: 0 })})`
                    : (
                      <span className="text-port-warning">
                        {Number.isFinite(data.minComparisonsToRank)
                          ? ` · ${formatCount(row.comparisons)} of ${formatCount(data.minComparisonsToRank)} to rank`
                          : ' · too few to rank'}
                      </span>
                    )}
                </span>
              </li>
            ))}
          </ul>
          {confirmingClear ? (
            <InlineConfirmRow
              question={`Clear all ${plural(data.totalVotes, 'vote')}?`}
              confirmText="Clear all votes"
              confirmDisabled={saving}
              cancelDisabled={saving}
              onConfirm={() => change(() => clearPreferenceVotes({ silent: true }), {
                failure: "Couldn't clear your votes",
                success: 'Cleared all votes',
                onSuccess: () => onVoteDeleted?.(null),
              })}
              onCancel={() => setConfirmingClear(false)}
              dismissOnEscape
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={saving || !data.latestId}
                onClick={() => {
                  const targetId = data.latestId;
                  change(() => deletePreferenceVote(targetId, { silent: true }), {
                    failure: "Couldn't undo that vote",
                    success: 'Vote undone',
                    onSuccess: () => onVoteDeleted?.(targetId),
                  });
                }}
                className="port-btn port-btn-secondary px-3 py-1.5 text-xs rounded-lg text-left whitespace-normal break-words pointer-coarse:min-h-11"
              >
                {latestSummary ? `Undo latest vote: ${latestSummary}` : 'Undo latest vote'}
              </button>
              <button type="button" disabled={saving} onClick={() => setConfirmingClear(true)} className="port-btn port-btn-secondary px-3 py-1.5 text-xs rounded-lg pointer-coarse:min-h-11">
                Clear all votes
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
