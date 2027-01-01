import { useId, useState } from 'react';
import { formatCount, formatDateTime } from '../../lib/formatters';
import LimitedTextarea, { isTextOverLimit } from '../ui/LimitedTextarea';
import { creatorReferenceMetrics } from '../../../../server/lib/xSavedPosts.js';

export const RELEVANCE_LABELS = Object.freeze({
  unassessed: 'Not assessed', relevant: 'Relevant to my audience', adjacent: 'Adjacent community', 'not-relevant': 'Not relevant',
});
export const AGE_LABELS = Object.freeze({
  'under-24h': 'Under 24 hours', '24-72h': '24–72 hours', '3-7d': '3–7 days', '7d-plus': '7 days or more', unknown: 'Unknown age',
});

const field = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-3 py-2 text-sm text-port-text';
const localInput = value => {
  if (!value) return '';
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return '';
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
};
const toInstant = value => value ? new Date(value).toISOString() : null;
const validCount = value => value === '' || (/^\d+$/.test(value) && Number.isSafeInteger(Number(value)));
const fromCount = value => value === '' ? null : Number(value);
const showCount = value => value == null ? 'Unknown' : formatCount(value);
const showRatio = ratio => ratio == null ? 'Unknown' : ratio > 0 && ratio < 0.001 ? '<0.001×' : `${formatCount(ratio, { maximumFractionDigits: 3 })}×`;

function makeDraft(post) {
  const saved = post.creatorReference;
  return {
    relevance: saved?.relevance ?? 'unassessed',
    note: saved?.note ?? '',
    approximate: saved?.approximate ?? true,
    source: saved?.source ?? 'x-public',
    views: saved?.views == null ? '' : String(saved.views),
    followers: saved?.followers == null ? '' : String(saved.followers),
    publishedAt: localInput(saved ? saved.publishedAt : post.remoteCreatedAt),
    observedAt: localInput(saved ? saved.observedAt : Date.now()),
  };
}

export default function XCreatorReference({ post, busy, error = '', onSave }) {
  const [draft, setDraft] = useState(null);
  const [confirming, setConfirming] = useState(false);
  const [pendingAction, setPendingAction] = useState(null);
  const id = useId();
  const saved = post.creatorReference;
  const saving = busy && pendingAction === 'save';
  const removing = busy && pendingAction === 'remove';
  const change = (key, value) => setDraft(previous => ({ ...previous, [key]: value }));
  const datesValid = !draft || [draft.observedAt, draft.publishedAt].every(value => !value || Number.isFinite(Date.parse(value)));
  const valid = draft && !isTextOverLimit(draft.note, 1000) && datesValid && validCount(draft.views) && validCount(draft.followers) &&
    (!draft.observedAt || !draft.publishedAt || Date.parse(draft.publishedAt) <= Date.parse(draft.observedAt));
  const runMutation = (kind, reference, onSaved) => {
    setPendingAction(kind);
    Promise.resolve(onSave(reference, onSaved)).finally(() => setPendingAction(current => (current === kind ? null : current)));
  };
  const submit = event => {
    event.preventDefault();
    if (!valid || busy) return;
    runMutation('save', {
      ...draft,
      views: fromCount(draft.views), followers: fromCount(draft.followers),
      publishedAt: toInstant(draft.publishedAt), observedAt: toInstant(draft.observedAt),
    }, () => setDraft(null));
  };
  const remove = () => {
    if (busy) return;
    runMutation('remove', null, () => setConfirming(false));
  };
  const metrics = saved ? creatorReferenceMetrics(saved) : null;

  return (
    <section className="mt-3 border-t border-port-border pt-3 space-y-2 text-sm" aria-label="Creator reference">
      {saved && !draft && (
        <div className="space-y-1">
          <p className="font-medium text-port-text">Creator reference · {RELEVANCE_LABELS[saved.relevance]}</p>
          {typeof post.authorHandle === 'string' && /^[A-Za-z0-9_]{1,15}$/.test(post.authorHandle) && (
            <a className="text-port-accent hover:underline" href={`https://x.com/${post.authorHandle}`} target="_blank" rel="noreferrer">View @{post.authorHandle} on X</a>
          )}
          <p className="text-port-text-muted">Views: {showCount(saved.views)} · Followers: {showCount(saved.followers)} · Views/followers: {showRatio(metrics.ratio)}{saved.approximate ? ' (approx.)' : ''}</p>
          <p className="text-xs text-port-text-muted">{AGE_LABELS[metrics.ageBand]} at observation{metrics.ageHours !== null && ` (${metrics.ageHours.toFixed(1)}h)`} · Observed {formatDateTime(saved.observedAt, 'unknown')} · {saved.source === 'x-public' ? 'X public counters' : 'Other public reference'} · Entered manually</p>
          {saved.publishedAt && <p className="text-xs text-port-text-muted">Published {formatDateTime(saved.publishedAt)}</p>}
          {saved.note && <p className="whitespace-pre-wrap wrap-anywhere text-port-text">{saved.note}</p>}
          <p className="text-xs text-port-text-muted">Compare ratios within similar post ages. Reach alone is not audience relevance or quality.</p>
        </div>
      )}
      {draft ? (
        <form onSubmit={submit} className="space-y-2">
          <p className="font-medium text-port-text">Record a creator example</p>
          <p className="text-xs text-port-text-muted">Enter public observations for this post and its author at the same time. Blank counters stay unknown. Record why this creator is useful to your community, independently of reach.</p>
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <label htmlFor={`${id}-relevance`}>Audience relevance</label>
              <select id={`${id}-relevance`} className={field} value={draft.relevance} onChange={e => change('relevance', e.target.value)} disabled={busy}>
                {Object.entries(RELEVANCE_LABELS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </div>
            <div>
              <label htmlFor={`${id}-source`}>Observation source</label>
              <select id={`${id}-source`} className={field} value={draft.source} onChange={e => change('source', e.target.value)} disabled={busy}>
                <option value="x-public">X public counters</option>
                <option value="other-public">Other public reference (describe below)</option>
              </select>
            </div>
            {[['views', 'Observed views'], ['followers', 'Observed author followers']].map(([key, label]) => (
              <div key={key}>
                <label htmlFor={`${id}-${key}`}>{label}</label>
                <input id={`${id}-${key}`} type="text" inputMode="numeric" pattern="[0-9]*" maxLength={16} className={field} placeholder="Unknown" value={draft[key]} onChange={e => change(key, e.target.value)} disabled={busy} />
              </div>
            ))}
            {[['publishedAt', 'Published (local time)'], ['observedAt', 'Observed (local time)']].map(([key, label]) => (
              <div className="min-w-0" key={key}>
                <label htmlFor={`${id}-${key}`}>{label}</label>
                <input id={`${id}-${key}`} type="datetime-local" step="1" className={field} value={draft[key]} onChange={e => change(key, e.target.value)} disabled={busy} />
              </div>
            ))}
          </div>
          <label className="flex items-center gap-2"><input type="checkbox" checked={draft.approximate} onChange={e => change('approximate', e.target.checked)} disabled={busy} /> Counts are approximate</label>
          <label className="block" htmlFor={`${id}-note`}>Community, technique or reference notes</label>
          <LimitedTextarea id={`${id}-note`} className={field} rows={2} limit={1000} placeholder="What is relevant here? Where did you observe the numbers?" value={draft.note} onChange={e => change('note', e.target.value)} disabled={busy} />
          {!valid && <p className="text-port-warning text-xs">Enter whole non-negative counts or leave them blank; publication cannot be after observation. Keep notes within the limit.</p>}
          <div className="flex flex-wrap gap-2">
            <button type="submit" className="port-btn port-btn-primary" disabled={!valid || busy}>{saving ? 'Saving…' : 'Save creator reference'}</button>
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
          </div>
        </form>
      ) : (
        <div className="flex flex-wrap gap-2 items-center">
          <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => { setConfirming(false); setDraft(makeDraft(post)); }}>{saved ? 'Edit creator reference' : 'Add creator reference'}</button>
          {saved && (confirming ? (
            <>
              <button type="button" className="port-btn port-btn-danger" disabled={busy} onClick={remove}>{removing ? 'Removing…' : 'Confirm remove reference'}</button>
              <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setConfirming(false)}>Cancel</button>
            </>
          ) : <button type="button" className="text-port-text-muted hover:underline" disabled={busy} onClick={() => setConfirming(true)}>Remove reference</button>)}
        </div>
      )}
      {error && <p role="alert" className="text-sm text-port-error">{error}</p>}
    </section>
  );
}
