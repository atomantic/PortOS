import { useEffect, useRef, useState } from 'react';
import { Loader2, RefreshCw, Wand2 } from '../icons';
import InlineConfirmRow from '../ui/InlineConfirmRow';
import ProgressBar from '../ui/ProgressBar';
import toast from '../ui/Toast';
import { subscribeSocketEvent, subscribeSocketReconcile } from '../../hooks/useSocketEvent';
import useMounted from '../../hooks/useMounted';
import { cancelMakeEmptyPanels, getStoryboardMakeEmpty, startStoryboardMakeEmpty } from '../../services/apiStoryboards.js';
import { formatCount, plural } from '../../lib/formatters';

function planQuestion({ panelCount, allCount, steps }, redraw) {
  const parts = steps.map((step) => (step.type === 'image'
    ? `${step.title} makes ${plural(redraw ? 1 : step.frames, 'frame')} each with ${step.model}`
    : `${step.title} ${redraw ? 'rewrites each prompt' : 'runs'} on ${step.model}`));
  return redraw
    ? `Redraw all ${plural(allCount, 'panel')}? ${parts.join('; ')}. Earlier drawings stay as takes.`
    : `Make ${plural(panelCount, 'empty panel')}? ${parts.join('; ')}. Prompts already written are kept.`;
}

/**
 * "Make empty panels" runs the board's recipe on every panel with no art;
 * "Redraw all" runs it on every panel (a new art style, a reworked story):
 * each prompt is rewritten and one frame drawn, which becomes the panel's art
 * unless the user unticks "Select the new drawings". The confirm names each
 * model and the panel count before anything runs; progress arrives on
 * `storyboard:make-batch` (the panels' own frames still arrive on
 * `storyboard:make`, which the page already follows).
 */
export default function MakeEmptyPanels({ boardId, onBatchActive }) {
  const [batch, setBatch] = useState(null);
  const [plan, setPlan] = useState(null);
  const [loading, setLoading] = useState(false);
  const [cancelingRunId, setCancelingRunId] = useState(null);
  const [note, setNote] = useState('');
  const [selectNew, setSelectNew] = useState(true);
  // Bumped by every batch event and every read or mutation: an answer
  // applies only while nothing newer has been heard or asked since it was sent.
  const epoch = useRef(0);
  const mounted = useMounted();
  const isBatchActive = Boolean(batch);
  useEffect(() => {
    onBatchActive?.(isBatchActive);
    return () => { onBatchActive?.(false); };
  }, [isBatchActive, onBatchActive]);

  useEffect(() => {
    let active = true;
    // A batch started in another tab, or before a reload, is still shown. Re-read
    // on reconnect: a terminal event missed while offline, or a server restart that
    // dropped the batch, would otherwise leave the progress bar up for good.
    const read = () => {
      const seen = ++epoch.current;
      getStoryboardMakeEmpty(boardId, { silent: true })
        .then((res) => { if (active && seen === epoch.current) setBatch(res?.batch || null); })
        .catch(() => {});
    };
    read();
    const onBatch = (evt) => {
      if (evt?.storyboardId !== boardId) return;
      epoch.current += 1;
      if (evt.status === 'running' || evt.status === 'canceling') { setBatch(evt); return; }
      setBatch(null);
      if (evt.status === 'canceled') {
        toast.info(evt.redraw ? 'Redraw canceled.' : 'Make empty panels canceled.');
        return;
      }
      const made = evt.done - evt.failed;
      const verb = evt.redraw ? 'Redrew' : 'Made';
      if (evt.failed) toast.error(`${verb} ${plural(made, 'panel')}; ${plural(evt.failed, 'panel')} could not be made. Open one to see why.`);
      else toast.success(`${verb} ${plural(made, 'panel')}.`);
    };
    const stopMakeBatch = subscribeSocketEvent('storyboard:make-batch', onBatch);
    const stopReconcile = subscribeSocketReconcile(read);
    return () => {
      active = false;
      stopMakeBatch();
      stopReconcile();
    };
  }, [boardId]);

  const openConfirm = async (redraw) => {
    setLoading(redraw ? 'redraw' : 'empty');
    setNote('');
    setPlan(null);
    const seen = ++epoch.current;
    const next = await getStoryboardMakeEmpty(boardId).catch(() => null);
    setLoading(false);
    if (!next) return;
    if (next.batch) { if (seen === epoch.current) setBatch(next.batch); return; }
    if (!(redraw ? next.allCount : next.panelCount)) { setNote(redraw ? 'Every panel is already drawing.' : 'Every panel already has art.'); return; }
    if (!next.steps.some((step) => step.type === 'image')) { setNote('The recipe has no Image node, so there is nothing to make.'); return; }
    setPlan({ ...next, redraw });
  };

  const start = async () => {
    const { redraw } = plan;
    setPlan(null);
    const seen = ++epoch.current;
    const res = await startStoryboardMakeEmpty(boardId, redraw ? { redraw: true, selectNew } : {}).catch(() => null);
    // The server emits the batch's events before this answers; a fast batch may already be done.
    if (res?.batch && seen === epoch.current) setBatch(res.batch);
  };
  const cancel = async () => {
    const { runId } = batch;
    const seen = epoch.current;
    setCancelingRunId(runId);
    const res = await cancelMakeEmptyPanels(boardId, runId).catch(() => null);
    if (!mounted.current) return;
    setCancelingRunId((current) => (current === runId ? null : current));
    if (res?.batch) {
      if (seen === epoch.current) epoch.current += 1;
      setBatch((current) => (current?.runId === runId ? res.batch : current));
    }
  };
  const buttonClass = 'min-h-[44px] inline-flex items-center gap-1.5 rounded border border-port-border px-3 text-sm text-gray-200 hover:border-port-accent/60 hover:text-white disabled:opacity-40';

  if (batch) {
    const stopping = batch.status === 'canceling';
    const cancelPending = cancelingRunId !== null && cancelingRunId === batch.runId;
    return (
      <div className="flex min-h-[44px] flex-1 flex-wrap items-center gap-2">
        <ProgressBar percent={(batch.done / batch.total) * 100} label={batch.redraw ? 'Redrawing panels' : 'Making empty panels'} className="min-w-12 flex-1" />
        <span className="shrink-0 text-xs text-gray-400 tabular-nums">{formatCount(batch.done)} of {formatCount(batch.total)}</span>
        <button type="button" onClick={cancel} disabled={stopping || cancelPending} className={buttonClass}>
          {stopping || cancelPending ? 'Canceling…' : 'Cancel'}
        </button>
        {stopping && <p role="status" className="basis-full text-xs text-gray-400">Current work can finish.</p>}
      </div>
    );
  }
  return (
    <>
      <button type="button" onClick={() => openConfirm(false)} disabled={!!loading} className={buttonClass}>
        {loading === 'empty' ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <Wand2 size={16} aria-hidden="true" />} Make empty panels
      </button>
      <button type="button" onClick={() => openConfirm(true)} disabled={!!loading} className={buttonClass}>
        {loading === 'redraw' ? <Loader2 size={16} className="animate-spin" aria-hidden="true" /> : <RefreshCw size={16} aria-hidden="true" />} Redraw all
      </button>
      {note && <p role="status" className="basis-full text-xs text-gray-400">{note}</p>}
      {plan && (
        <div className="basis-full space-y-1">
          <InlineConfirmRow autoFocus aria-label={plan.redraw ? 'Redraw all panels' : 'Make empty panels'} tone="warning"
            confirmText={plan.redraw ? 'Redraw' : 'Make'} question={planQuestion(plan, plan.redraw)} onConfirm={start} onCancel={() => setPlan(null)} />
          {plan.redraw && (
            <label htmlFor="storyboard-redraw-select-new" className="flex min-h-[44px] items-center gap-2 text-sm text-gray-300">
              <input id="storyboard-redraw-select-new" type="checkbox" checked={selectNew} onChange={(event) => setSelectNew(event.target.checked)} />
              Select the new drawings
            </label>
          )}
        </div>
      )}
    </>
  );
}
