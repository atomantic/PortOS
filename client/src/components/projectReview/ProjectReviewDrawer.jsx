/**
 * The Request review drawer for a Film or Music Video project: start a review or an agent pass, then act on its findings.
 *
 * Runs on the global default model (the chip in the drawer changes it). The
 * list follows `project-review:changed` for this project: push, not poll.
 */
import { useId, useState } from 'react';
import Drawer from '../Drawer';
import toast from '../ui/Toast';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { useSocketResource } from '../../hooks/useSocketResource';
import {
  applyProjectReviewFindings, cancelProjectReview, decideProjectReviewFinding, getProjectReviews, requestProjectReview,
} from '../../services/apiProjectReviews.js';
import ProjectReviewCard from './ProjectReviewCard';

const EVENTS = ['project-review:changed'];
const NOTE_LIMIT = 2000;
const MODES = [
  { id: 'review', label: 'Review', hint: 'A professional crew reviews the project in detail and recommends edits. Nothing changes until you accept them.' },
  { id: 'action', label: 'Act', hint: 'The agent makes the edits itself: rewrites prompts, reorders or cuts shots, renders new frames and clips, recuts, and opens a pull request for any code fix.' },
];

export default function ProjectReviewDrawer({ open, onClose, kind, targetId, title }) {
  const ids = useId();
  const [mode, setMode] = useState('review');
  const [note, setNote] = useState('');
  // Per-run consent to per-credit renders; never remembered between runs.
  const [paidRenders, setPaidRenders] = useState(false);
  const [starting, setStarting] = useState(false);
  const model = useDefaultModel();
  const { data, error, updateData } = useSocketResource(
    ({ signal }) => getProjectReviews(kind, targetId, { signal, silent: true }),
    { events: EVENTS, resourceKey: `${kind}:${targetId}`, enabled: open, matchesEvent: (payload) => payload?.kind === kind && payload?.targetId === targetId },
  );
  const reviews = data?.reviews || [];
  const busyMode = reviews.some((review) => review.mode === mode && !review.sourceReviewId && ['queued', 'running', 'stopping'].includes(review.status));

  // Put a run the server answered with in place, ahead of the event's refetch.
  const upsert = (review) => updateData((current) => {
    if (!current) return current;
    const rest = current.reviews.filter((entry) => entry.id !== review.id);
    return { ...current, reviews: [review, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  });

  const start = async () => {
    setStarting(true);
    const body = { mode, ...(note.trim() ? { note: note.trim() } : {}), ...(mode === 'action' && paidRenders ? { paidRenders: true } : {}), ...defaultModelSelection(model) };
    const result = await requestProjectReview(kind, targetId, body).catch(() => null);
    setStarting(false);
    if (!result) return;
    upsert(result.review);
    setNote('');
    setPaidRenders(false);
    toast.success(mode === 'review' ? 'Review requested' : 'Agent started');
  };
  const decide = (review, findingId, decision) => decideProjectReviewFinding(kind, targetId, review.id, findingId, decision)
    .then(({ review: next }) => upsert(next), () => {});
  const apply = (review, findingIds) => applyProjectReviewFindings(kind, targetId, review.id, { findingIds, ...(paidRenders ? { paidRenders: true } : {}), ...defaultModelSelection(model) })
    .then(({ review: next }) => { upsert(next); setPaidRenders(false); toast.success(`An agent is making ${findingIds.length} edit${findingIds.length === 1 ? '' : 's'}`); }, () => {});
  const cancel = (review) => cancelProjectReview(kind, targetId, review.id)
    .then(({ review: next }) => upsert(next), () => {});

  const hint = MODES.find((entry) => entry.id === mode).hint;
  return (
    <Drawer open={open} onClose={onClose} title="Request review" subtitle={title} size="md" closeLabel="Close review">
      <section className="space-y-3" aria-label="New review">
        <fieldset>
          <legend className="sr-only">Mode</legend>
          <div className="inline-flex rounded border border-port-border p-0.5">
            {MODES.map((entry) => (
              <label key={entry.id} className={`cursor-pointer rounded px-3 py-1.5 text-sm ${mode === entry.id ? 'bg-port-accent/20 text-port-accent' : 'text-gray-400'}`}>
                <input type="radio" name={`${ids}-mode`} value={entry.id} checked={mode === entry.id} onChange={() => setMode(entry.id)} className="sr-only" />
                {entry.label}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-gray-500">{hint}</p>
        </fieldset>
        <div>
          <label htmlFor={`${ids}-note`} className="text-xs text-gray-400">Focus (optional)</label>
          <LimitedTextarea id={`${ids}-note`} value={note} onChange={(event) => setNote(event.target.value)} limit={NOTE_LIMIT} rows={2}
            placeholder="Anything to look at first, or leave alone"
            className="mt-1 w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm" />
        </div>
        <label className="flex items-start gap-2 text-xs text-gray-400">
          <input type="checkbox" checked={paidRenders} onChange={(event) => setPaidRenders(event.target.checked)} className="mt-0.5" />
          <span>Allow paid renders for this agent run, on renderers the project already uses. Off: it renders only on free or subscription models and recommends any paid render instead.</span>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="port-btn port-btn-primary min-h-[44px] pointer-fine:min-h-0" disabled={starting || busyMode || model.status === 'loading' || isTextOverLimit(note, NOTE_LIMIT)} onClick={start}>
            {starting ? 'Starting…' : mode === 'review' ? 'Request review' : 'Start agent'}
          </button>
          <DefaultModelRunsOn />
        </div>
        {busyMode && <p className="text-xs text-gray-500">{mode === 'review' ? 'A review is already running.' : 'An agent is already working on this project.'} Cancel it below to start another.</p>}
        <p className="text-[11px] text-gray-500">The agent files a PortOS issue for any broken workflow, API or access it runs into.</p>
      </section>
      <section className="mt-4 space-y-3" aria-label="Reviews">
        {error && !data && <p className="text-xs text-port-error" role="status">Could not load reviews: {error.message || String(error)}</p>}
        {data && !reviews.length && <p className="text-xs text-gray-500">No reviews yet.</p>}
        {reviews.map((review) => (
          <ProjectReviewCard key={review.id} review={review} onDecide={decide} onApply={apply} onCancel={cancel} />
        ))}
      </section>
    </Drawer>
  );
}
