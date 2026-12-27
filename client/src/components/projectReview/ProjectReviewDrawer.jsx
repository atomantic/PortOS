/**
 * The Request review drawer for a Film or Music Video project: start a review or an agent pass, then act on its findings.
 *
 * Runs on the global default model (the chip in the drawer changes it). The
 * list follows `project-review:changed` for this project: push, not poll.
 *
 * `subjects` (`[{ id, label, scope }]`, the whole project first) lets the
 * director pick what a run looks at, such as the code of one shot. `subject`
 * is the picked id and `onSubject(id)` changes it.
 */
import { useId, useState } from 'react';
import Drawer from '../Drawer';
import toast from '../ui/Toast';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import { DefaultModelRunsOn } from '../models/DefaultModelWidget';
import useDefaultModel, { defaultModelSelection } from '../../hooks/useDefaultModel';
import { useSocketResource } from '../../hooks/useSocketResource';
import { blockingReview, isSameReviewScope } from '../../../../server/lib/projectReview/projectReviewScope.js';
import { formatCount } from '../../lib/formatters.js';
import { pluralize } from '../../lib/textUtils.js';
import {
  applyProjectReviewFindings, cancelProjectReview, decideProjectReviewFinding, getProjectReviews, requestProjectReview,
} from '../../services/apiProjectReviews.js';
import ProjectReviewCard from './ProjectReviewCard';

const EVENTS = ['project-review:changed'];
const NOTE_LIMIT = 2000;
const MODES = [
  { id: 'review', label: 'Review', hint: 'A professional crew reviews the project in detail and recommends edits. Nothing changes until you accept them.',
    codeHint: 'The agent reads the code, looks at the finished clips and recommends changes, with file and line. It never runs the code, and nothing changes until you accept it.' },
  { id: 'action', label: 'Act', hint: 'The agent makes the edits itself: rewrites prompts, reorders or cuts shots, renders new frames and clips on free or subscription models, recuts, and opens a pull request for any code fix. Paid renders come back as priced recommendations.',
    codeHint: 'The agent changes the code itself and lists the shots to draw again. It never runs the code, so the clips stay as they are.' },
];

export default function ProjectReviewDrawer({ open, onClose, kind, targetId, title, subjects = null, subject = null, onSubject = null, onOpenCodeLocation = null }) {
  const ids = useId();
  const [mode, setMode] = useState('review');
  const [note, setNote] = useState('');
  const [starting, setStarting] = useState(false);
  const model = useDefaultModel();
  const { data, error, updateData } = useSocketResource(
    ({ signal }) => getProjectReviews(kind, targetId, { signal, silent: true }),
    { events: EVENTS, resourceKey: `${kind}:${targetId}`, enabled: open, matchesEvent: (payload) => payload?.kind === kind && payload?.targetId === targetId },
  );
  const reviews = data?.reviews || [];
  // A link to a shot that is gone falls back to the whole project.
  const looksAt = subjects?.find((entry) => entry.id === subject) || subjects?.[0] || null;
  const scope = looksAt?.scope || null;
  const blocking = blockingReview(reviews, mode, scope);
  const isAbout = (review) => review === blocking || (review.scope && (!scope.sceneId || isSameReviewScope(review.scope, scope)));
  const shown = scope ? reviews.filter(isAbout) : reviews;
  const others = reviews.length - shown.length;
  const aboutOf = (review) => (review.scope ? subjects?.find((entry) => isSameReviewScope(entry.scope, review.scope))?.label || 'Code this project no longer has' : null);

  // Put a run the server answered with in place, ahead of the event's refetch.
  const upsert = (review) => updateData((current) => {
    if (!current) return current;
    const rest = current.reviews.filter((entry) => entry.id !== review.id);
    return { ...current, reviews: [review, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) };
  });

  const start = async () => {
    setStarting(true);
    const body = { mode, ...(scope ? { scope } : {}), ...(note.trim() ? { note: note.trim() } : {}), ...defaultModelSelection(model) };
    const result = await requestProjectReview(kind, targetId, body).catch(() => null);
    setStarting(false);
    if (!result) return;
    upsert(result.review);
    setNote('');
    toast.success(mode === 'review' ? 'Review requested' : 'Agent started');
  };
  const decide = (review, findingId, decision) => decideProjectReviewFinding(kind, targetId, review.id, findingId, decision)
    .then(({ review: next }) => upsert(next), () => {});
  const apply = (review, findingIds) => applyProjectReviewFindings(kind, targetId, review.id, { findingIds, ...defaultModelSelection(model) })
    .then(({ review: next }) => { upsert(next); toast.success(`An agent is making ${findingIds.length} edit${findingIds.length === 1 ? '' : 's'}`); }, () => {});
  const cancel = (review) => cancelProjectReview(kind, targetId, review.id)
    .then(({ review: next }) => upsert(next), () => {});

  const picked = MODES.find((entry) => entry.id === mode);
  const hint = scope ? picked.codeHint : picked.hint;
  return (
    <Drawer open={open} onClose={onClose} title="Request review" subtitle={title} size="md" closeLabel="Close review">
      <section className="space-y-3" aria-label="New review">
        {subjects && (
          <div>
            <label htmlFor={`${ids}-subject`} className="text-xs text-port-text-muted">Look at</label>
            <select id={`${ids}-subject`} value={looksAt.id} onChange={(event) => onSubject(event.target.value)}
              className="mt-1 min-h-[44px] w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm pointer-fine:min-h-0">
              {subjects.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
            </select>
          </div>
        )}
        <fieldset>
          <legend className="sr-only">Mode</legend>
          <div className="inline-flex rounded border border-port-border p-0.5">
            {MODES.map((entry) => (
              <label key={entry.id} className={`cursor-pointer rounded px-3 py-1.5 text-sm has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-port-accent ${mode === entry.id ? 'bg-port-accent/20 text-port-accent' : 'text-port-text-muted'}`}>
                <input type="radio" name={`${ids}-mode`} value={entry.id} checked={mode === entry.id} onChange={() => setMode(entry.id)} className="sr-only" />
                {entry.label}
              </label>
            ))}
          </div>
          <p className="mt-1 text-xs text-port-text-muted">{hint}</p>
        </fieldset>
        <div>
          <label htmlFor={`${ids}-note`} className="text-xs text-port-text-muted">Focus (optional)</label>
          <LimitedTextarea id={`${ids}-note`} value={note} onChange={(event) => setNote(event.target.value)} limit={NOTE_LIMIT} rows={2}
            placeholder="Anything to look at first, or leave alone"
            className="mt-1 w-full rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" className="port-btn port-btn-primary min-h-[44px] pointer-fine:min-h-0" disabled={starting || !!blocking || model.status === 'loading' || isTextOverLimit(note, NOTE_LIMIT)} onClick={start}>
            {starting ? 'Starting…' : mode === 'review' ? 'Request review' : 'Start agent'}
          </button>
          <DefaultModelRunsOn />
        </div>
        {blocking && <p className="text-xs text-port-text-muted">{mode === 'review' ? 'A review is already running.' : 'An agent is already working on this project.'} Cancel it below to start another.</p>}
        <p className="text-[11px] text-port-text-muted">The agent files a PortOS issue for any broken workflow, API or access it runs into.</p>
      </section>
      <section className="mt-4 space-y-3" aria-label="Reviews">
        {error && !data && <p className="text-xs text-port-error" role="status">Could not load reviews: {error.message || String(error)}</p>}
        {data && !shown.length && <p className="text-xs text-port-text-muted">{scope ? 'No reviews of this code yet.' : 'No reviews yet.'}</p>}
        {shown.map((review) => (
          <ProjectReviewCard key={review.id} review={review} about={aboutOf(review)} onDecide={decide} onApply={apply} onCancel={cancel} onOpenCodeLocation={onOpenCodeLocation} />
        ))}
        {others > 0 && (
          <button type="button" className="min-h-[44px] text-xs text-port-accent hover:underline pointer-fine:min-h-0" onClick={() => onSubject(subjects[0].id)}>
            Show {pluralize(others, 'other review', undefined, formatCount)} of this project
          </button>
        )}
      </section>
    </Drawer>
  );
}
