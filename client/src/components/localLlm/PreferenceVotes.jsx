import { useState } from 'react';
import {
  clearPreferenceVotes,
  deletePreferenceVote,
  getPreferenceVotes,
} from '../../services/apiLocalLlm.js';
import { useSocketResource } from '../../hooks/useSocketResource.js';
import useMounted from '../../hooks/useMounted';
import CollapsibleSection from '../ui/CollapsibleSection';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import toast from '../ui/Toast';
import { formatCount, formatPercent, plural } from '../../lib/formatters';
import { LOCAL_RUNTIME_LABELS } from '../../../../server/lib/modelPinMembership.js';

const EVENTS = ['localLlm:preference-votes:changed'];
const fetchVotes = ({ signal }) => getPreferenceVotes({ silent: true, signal });

// The user's own blind Playground votes. Closed until asked for, so nothing is read before then.
export default function PreferenceVotes() {
  return (
    <section className="min-w-0 bg-port-card border border-port-border rounded-lg px-4">
      <CollapsibleSection id="preference-votes" label="Your votes" summary="your own blind comparisons, not benchmarks" size="bar" bodyClassName="pb-4 space-y-2">
        <VoteTally />
      </CollapsibleSection>
    </section>
  );
}

// The tally, with undo and clear.
function VoteTally() {
  const { data, error, loading, refetch, updateData } = useSocketResource(fetchVotes, { events: EVENTS });
  const [saving, setSaving] = useState(false);
  const [confirmingClear, setConfirmingClear] = useState(false);
  const mountedRef = useMounted();

  const change = (send, failure) => {
    setSaving(true);
    send()
      .then((next) => updateData(next))
      .catch((err) => toast.error(err?.message || failure))
      .finally(() => {
        if (!mountedRef.current) return;
        setSaving(false);
        setConfirmingClear(false);
      });
  };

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
                    : <span className="text-port-warning"> · too few to rank</span>}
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
              onConfirm={() => change(() => clearPreferenceVotes({ silent: true }), "Couldn't clear your votes")}
              onCancel={() => setConfirmingClear(false)}
              dismissOnEscape
            />
          ) : (
            <div className="flex flex-wrap gap-2">
              <button type="button" disabled={saving} onClick={() => change(() => deletePreferenceVote(data.latestId, { silent: true }), "Couldn't undo that vote")} className="port-btn port-btn-secondary px-3 py-1.5 text-xs rounded-lg pointer-coarse:min-h-11">
                Undo latest vote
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
