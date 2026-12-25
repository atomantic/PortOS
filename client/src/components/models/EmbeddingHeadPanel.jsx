import { useState } from 'react';
import { Link } from '../../lib/router/index.js';
import ConfirmButtonPair from '../ui/ConfirmButtonPair';
import JobProgress from '../ui/JobProgress.jsx';
import useConfirmDelete from '../../hooks/useConfirmDelete';
import { useSocketResource } from '../../hooks/useSocketResource';
import { formatCount, formatDateTime, formatPercent } from '../../lib/formatters';
import { LOCAL_MODEL_ENGINES } from '../../../../server/lib/ui/copyGlossary.js';
import {
  adoptEmbeddingHead, cancelEmbeddingHeadTraining, deleteDecisionExamples, discardEmbeddingHead, getEmbeddingHeads,
  setDecisionExampleCollection, trainEmbeddingHead,
} from '../../services/apiLocalLlm.js';

// Training progress, adoption and discards all announce `jev:heads`; a kept or deleted example, `jev:examples`.
const HEAD_EVENTS = ['jev:heads', 'jev:examples'];
const readHeads = ({ signal }) => getEmbeddingHeads({ silent: true, signal });

const formatRate = (rate) => formatPercent(typeof rate === 'number' ? rate * 100 : null);

const REASONS = {
  'embedding-head-below-zero-shot': 'Not adoptable: it does not beat the zero-shot engine on the held-out split.',
  'embedding-head-below-majority-class': 'Not adoptable: it does not beat always answering the most common option.',
  'embedding-head-metrics-invalid': 'Not adoptable: its held-out numbers could not be read.',
  'embedding-head-guarded-wrong': 'Not adoptable: at the shipped floors it decided a held-out item wrong toward a guarded option.',
  'embedding-head-model-changed': 'Stale: trained on another embeddings model. Retrain it.',
  'embedding-head-options-changed': 'Stale: the decision’s options changed since training. Retrain it.',
  'embedding-head-no-provider': 'No embeddings provider is configured.',
  'embedding-head-no-model': 'No embeddings model is chosen.',
  'embedding-head-provider-not-local': 'The embeddings provider is not on this machine.',
  'embedding-head-corpus-missing': 'There is no corpus for this decision on this machine.',
  'embedding-head-corpus-too-small': 'The corpus is too small: every option needs 20 examples and the held-out split 20 rows.',
  'embedding-head-embedding-failed': 'The embeddings provider failed during training. Check that it is running, then retry.',
  'embedding-head-training-busy': 'Another training run is in progress.',
};
const reasonLabel = (code) => REASONS[code] || `Refused (${code}).`;
const PHASES = { corpus: 'reading the corpus', embedding: 'embedding premises', 'zero-shot': 'measuring the zero-shot engine', fitting: 'fitting the head' };
const MISSING_EMBEDDINGS = new Set(['embedding-head-no-provider', 'embedding-head-no-model', 'embedding-head-provider-not-local']);
const ZERO_SHOT = { jev: LOCAL_MODEL_ENGINES.jev.name, 'embedding-similarity': 'embedding similarity' };

function TrainingStatus({ training, onCancel, cancelling }) {
  if (!training) return null;
  return (
    <JobProgress className="text-xs text-gray-300" icon={null} label={`Training ${training.decisionId}: ${PHASES[training.phase] || training.phase}`}
      detail={training.total > 0 ? `(${formatCount(training.done, { fallback: '0' })} of ${formatCount(training.total, { fallback: '0' })})` : ''}
      onCancel={onCancel} cancelDisabled={cancelling} cancelLabel={cancelling ? 'Cancelling…' : 'Cancel'}
      cancelClassName="min-h-[36px] rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50" />
  );
}

function HeldOut({ row }) {
  const { heldOut } = row;
  return (
    <p className="text-[11px] text-gray-400">
      At the shipped floors: {formatCount(heldOut.decidedRight, { fallback: '0' })} right, {formatCount(heldOut.decidedWrong, { fallback: '0' })} wrong
      ({formatCount(heldOut.decidedWrongGuarded, { fallback: '0' })} toward a guarded option), {formatCount(heldOut.abstained, { fallback: '0' })} abstained
      of {formatCount(heldOut.cases, { fallback: '0' })} held out · trained on {formatCount(row.corpus.trainSize, { fallback: '0' })} with {row.embedding.model}
      {row.trainedAt ? ` · ${formatDateTime(row.trainedAt)}` : ''}
    </p>
  );
}

/**
 * Embedding heads: train a per-decision head on this install's corpus, read its held-out table, adopt or discard it.
 * `status` is the engine's reduced status from the overview.
 */
export default function EmbeddingHeadPanel({ status }) {
  const { data, error, refetch } = useSocketResource(readHeads, { events: HEAD_EVENTS });
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const [selected, setSelected] = useState('');
  const [actionError, setActionError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const corpora = data?.corpora || [];
  const decisionId = selected || corpora[0]?.decisionId || '';
  const collected = corpora.find((corpus) => corpus.decisionId === decisionId)?.collected ?? 0;
  const examplesKey = `examples-${decisionId}`;
  const needsEmbeddings = MISSING_EMBEDDINGS.has(status?.issue?.code);
  const usable = status?.supported === true && !needsEmbeddings;

  const act = (promise) => {
    setActionError('');
    return promise
      .then((result) => {
        if (result && result.ok === false && !result.cancelled) setActionError(reasonLabel(result.code));
        return refetch();
      })
      .catch((err) => { setActionError(reasonLabel(err?.code || 'unknown')); return refetch(); });
  };
  const train = () => act(trainEmbeddingHead(decisionId, { silent: true }));
  const cancel = () => {
    setCancelling(true);
    return act(cancelEmbeddingHeadTraining({ silent: true })).finally(() => setCancelling(false));
  };
  const adopt = (id) => act(adoptEmbeddingHead(id, { silent: true }));
  const discard = (id, adopted) => act(discardEmbeddingHead(id, { adopted }, { silent: true }));
  const setCollection = (collect) => act(setDecisionExampleCollection(collect, { silent: true }));
  const deleteExamples = (id) => act(deleteDecisionExamples(id, { silent: true }));

  return (
    <section className="min-w-0 space-y-4" aria-label="Embedding head">
      <div className="space-y-1">
        <h3 className="font-semibold text-white">Embedding head</h3>
        <p className="text-sm text-gray-300">Teach one recurring decision from examples. No new model download.</p>
        {needsEmbeddings ? (
          <div>
            <p className="text-xs text-port-warning">{status.issue.message}</p>
            <Link to="/models/embeddings" className="inline-flex min-h-11 items-center text-sm text-port-accent underline">Configure local embeddings</Link>
          </div>
        ) : status?.issue && <p className="break-words text-xs text-port-warning">{status.issue.message}</p>}
      </div>

      {error && <p role="alert" className="text-xs text-port-warning">Embedding heads could not be read. <button type="button" onClick={refetch} className="underline">Retry</button></p>}
      {actionError && <p role="alert" className="text-xs text-port-warning">{actionError}</p>}

      <div className="space-y-2">
        <h4 className="text-sm font-medium text-white">1. Choose a decision and train</h4>
        <details className="text-xs text-gray-400">
          <summary className="min-h-8 cursor-pointer py-2">How training and adoption work</summary>
          <div className="max-w-3xl space-y-2">
            <p>Training writes a candidate. Only an adopted head answers a decision, and it is tried first unless a different engine is pinned.</p>
            <p>A candidate has to beat the zero-shot and majority baselines on a held-out split, without any wrong guarded choice. Examples and heads stay on this machine.</p>
            <p>Scope adherence uses repository history. Other decisions train on answers from earlier comparisons or your corrections.</p>
          </div>
        </details>
        {data && (
          <label className="flex min-h-[40px] items-center gap-2 text-xs text-gray-300">
            <input type="checkbox" checked={data.collectExamples === true} onChange={(event) => setCollection(event.target.checked)}
              className="h-4 w-4 accent-port-accent" />
            Keep labelled examples from comparisons
          </label>
        )}
        {data && !corpora.length && <p className="text-xs text-gray-500">No decision has a corpus on this machine.</p>}
        {corpora.length > 0 && (
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-0">
              <label htmlFor="embedding-head-decision" className="mb-1 block text-xs text-gray-300">Decision</label>
              <select id="embedding-head-decision" value={decisionId} onChange={(event) => setSelected(event.target.value)} disabled={!!data?.training}
                className="min-h-[40px] max-w-full rounded border border-port-border bg-port-bg px-2 text-sm text-white disabled:opacity-50">
                {corpora.map((corpus) => (
                  <option key={corpus.decisionId} value={corpus.decisionId}>
                    {corpus.label}{corpus.size === null ? ' (corpus built on training)' : ` (${formatCount(corpus.size, { fallback: '0' })} examples)`}
                  </option>
                ))}
              </select>
            </div>
            <button type="button" onClick={train} disabled={!usable || !decisionId || !!data?.training}
              className="min-h-[40px] rounded border border-port-border px-3 text-sm text-port-accent hover:border-port-accent disabled:opacity-50">
              Train a head
            </button>
            {collected > 0 && (
              <div className="flex flex-wrap items-center gap-2 text-xs text-gray-300">
                <span>{formatCount(collected, { fallback: '0' })} collected examples</span>
                {isConfirming(examplesKey) ? (
                  <ConfirmButtonPair prompt="Delete examples?" confirmText="Delete" className="flex-wrap"
                    onConfirm={() => confirmDelete(() => deleteExamples(decisionId))} onCancel={cancelDelete} />
                ) : (
                  <button type="button" onClick={() => requestDelete(examplesKey)} disabled={!!data?.training}
                    className="min-h-[40px] rounded border border-port-border px-3 text-xs text-gray-300 hover:border-port-accent hover:text-white disabled:opacity-50">
                    Delete examples
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <TrainingStatus training={data?.training} onCancel={cancel} cancelling={cancelling} />
      </div>

      <div className="space-y-2">
        <h4 className="text-sm font-medium text-white">2. Review and adopt</h4>
        {data && !data.heads.length && <p className="text-xs text-gray-500">No head trained on this machine. Every decision is answered as before.</p>}
        {!data && !error && <p className="text-xs text-gray-400">Loading embedding heads…</p>}
        {data?.heads.length > 0 && (
          <div className="overflow-x-auto">
            <table className="w-full text-xs" data-testid="embedding-head-table">
              <thead>
                <tr className="text-left text-gray-400">
                  <th scope="col" className="py-1 pr-3 font-medium">Decision</th>
                  <th scope="col" className="py-1 pr-3 font-medium">Head</th>
                  <th scope="col" className="py-1 pr-3 font-medium">Zero-shot</th>
                  <th scope="col" className="py-1 pr-3 font-medium">Majority</th>
                  <th scope="col" className="py-1 pr-3 font-medium">Actions</th>
                </tr>
              </thead>
              <tbody>
                {data.heads.map((row) => {
                  const key = `${row.decisionId}-${row.adopted}`;
                  return (
                    <tr key={key} className="border-t border-port-border/60 align-top text-gray-300">
                      <th scope="row" className="py-1.5 pr-3 text-left font-normal text-white">
                        {row.label}
                        <span className="block text-[11px] text-gray-500">{row.adopted ? 'Adopted' : 'Candidate'}</span>
                      </th>
                      {row.ok ? (
                        <>
                          <td className="py-1.5 pr-3 text-white">{formatRate(row.metrics.trained)}</td>
                          <td className="py-1.5 pr-3">{formatRate(row.metrics.stockZeroShot)}<span className="block text-[11px] text-gray-500">{ZERO_SHOT[row.zeroShotEngine] || row.zeroShotEngine}</span></td>
                          <td className="py-1.5 pr-3">{formatRate(row.metrics.majorityClass)}</td>
                        </>
                      ) : (
                        <td className="py-1.5 pr-3 text-port-warning" colSpan={3}>Unreadable: {row.code}</td>
                      )}
                      <td className="py-1.5 pr-3">
                        <div className="flex flex-wrap items-center gap-2">
                          {!row.adopted && row.ok && (
                            <button type="button" onClick={() => adopt(row.decisionId)} disabled={!!row.blocker || !!row.stale}
                              className="min-h-[32px] rounded border border-port-border px-2 text-[11px] text-port-accent hover:border-port-accent disabled:opacity-50">
                              Adopt
                            </button>
                          )}
                          {isConfirming(key) ? (
                            <ConfirmButtonPair prompt="Discard head?" confirmText="Discard" className="flex-wrap"
                              onConfirm={() => confirmDelete(() => discard(row.decisionId, row.adopted))} onCancel={cancelDelete} />
                          ) : (
                            <button type="button" onClick={() => requestDelete(key)}
                              className="min-h-[32px] rounded border border-port-border px-2 text-[11px] text-gray-300 pointer-coarse:min-h-11 pointer-coarse:min-w-11">
                              Discard
                            </button>
                          )}
                        </div>
                        {row.ok && row.stale && <p className="mt-1 max-w-xs text-[11px] text-port-warning">{reasonLabel(row.stale)}</p>}
                        {row.ok && row.blocker && <p className="mt-1 max-w-xs text-[11px] text-port-warning">{reasonLabel(row.blocker)}</p>}
                        {row.ok && <HeldOut row={row} />}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
