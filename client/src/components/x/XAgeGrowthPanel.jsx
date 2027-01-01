import { useId, useRef, useState } from 'react';
import { formatCount, formatDateTime, formatPercent } from '../../lib/formatters';
import { addXObservation } from '../../services/apiX';

const metrics = [['impressions', 'Impressions'], ['bookmarks', 'Saves (bookmarks)'], ['replies', 'Replies'], ['reposts', 'Reposts']];
const blankCounts = () => Object.fromEntries(metrics.map(([key]) => [key, '']));
const validCount = value => value === '' || /^\d+$/.test(value) && Number(value) <= 2_147_483_647;
const sourceLabel = source => ({ manual: 'Manual analytics', browser: 'Public views', 'browser-profile': 'Profile receipt', 'browser-latest': 'Latest search receipt' })[source] || source;
const formatAge = hours => hours < 2 ? `${Math.round(hours * 60)} min` : `${hours.toFixed(1)}h`;
const formatRate = rate => rate > 0 && rate < 0.01 ? '<0.01%' : formatPercent(rate, { decimals: 2 });
const fieldClass = 'w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-1.5 text-sm text-port-text';
const localInputTime = date => new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 19);
const formatRequirementList = items => (
  items.length <= 1 ? (items[0] || '') : items.length === 2 ? `${items[0]} and ${items[1]}` : `${items.slice(0, -1).join(', ')}, and ${items.at(-1)}`
);

function ObservationRows({ rows, posts }) {
  const postMap = new Map(posts.map(post => [post.remoteId, post]));
  return (
    <div className="space-y-2">
      {rows.map(row => {
        const post = postMap.get(row.remoteId);
        return (
          <article key={row.id} className="min-w-0 rounded border border-port-border p-2 text-xs">
            <div className="flex flex-wrap gap-x-2 gap-y-1 text-port-text-muted">
              <strong className="text-port-text">{formatAge(row.ageHours)} after posting</strong><span>{sourceLabel(row.source)}</span>
              <span>Observed <time dateTime={row.observedAt} title={row.observedAt}>{formatDateTime(row.observedAt)}</time></span>
              {post?.sourceUrl && <a className="text-port-accent hover:underline" href={post.sourceUrl} target="_blank" rel="noreferrer">Open post</a>}
            </div>
            <p className="mt-1 wrap-anywhere text-port-text">{post?.body || `Post ${row.remoteId}`}</p>
            <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-port-text-muted">
              {metrics.map(([key, label]) => <span key={key}>{label}: {formatCount(row[key])}</span>)}
            </div>
          </article>
        );
      })}
    </div>
  );
}

function RecordObservation({ accountId, posts, onSaved, onSubmitting }) {
  const id = useId();
  const [remoteId, setRemoteId] = useState('');
  const [when, setWhen] = useState('');
  const [counts, setCounts] = useState(blankCounts);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const eligible = posts.filter(post => post.remoteCreatedAt && Number.isFinite(Date.parse(post.remoteCreatedAt)));
  const selected = eligible.find(post => post.remoteId === remoteId);
  const observedMs = Date.parse(when);
  const hasValidTimestamp = Boolean(when) && Number.isFinite(observedMs) && observedMs <= Date.now();
  const validTime = Boolean(selected && hasValidTimestamp && observedMs >= Date.parse(selected.remoteCreatedAt));
  const invalidTime = Boolean(when && (!hasValidTimestamp || (selected && !validTime)));
  const whenDetail = invalidTime
    ? (selected ? 'Choose a time after publication and not in the future.' : 'Choose a valid time not in the future.')
    : (validTime ? `${formatAge((observedMs - Date.parse(selected.remoteCreatedAt)) / 3_600_000)} after publication` : '');
  const countsAllValid = Object.values(counts).every(validCount);
  const hasAnyCount = Object.values(counts).some(value => value !== '');
  const validCounts = countsAllValid && hasAnyCount;
  const missingRequirements = [
    !selected && 'select an original post',
    !when ? 'enter an observation time' : (invalidTime && 'fix the observation time'),
    !countsAllValid ? 'fix invalid metric counts' : (!hasAnyCount && 'enter at least one metric count'),
  ].filter(Boolean);
  const missingHint = missingRequirements.length
    ? `To record an observation, ${formatRequirementList(missingRequirements)}.`
    : '';
  const submit = async event => {
    event.preventDefault();
    if (!validTime || !validCounts || saving) return;
    setSaving(true);
    setError('');
    onSubmitting?.();
    try {
      const observation = await addXObservation(accountId, { remoteId, observedAt: new Date(observedMs).toISOString(),
        ...Object.fromEntries(Object.entries(counts).map(([key, value]) => [key, value === '' ? null : Number(value)])) }, { silent: true });
      setCounts(blankCounts());
      setWhen('');
      await onSaved(observation);
    } catch (err) {
      setError(err.message || 'Could not save observation.');
    } finally {
      setSaving(false);
    }
  };
  if (!eligible.length) return <p className="text-sm text-port-text-muted">Capture an original post with its publication time using the existing diagnostic before recording analytics.</p>;
  return (
    <form className="space-y-3" onSubmit={submit} aria-describedby={error ? `${id}-error` : undefined}>
      <p className="text-sm text-port-text-muted">Enter at least one count you actually read in X analytics at the time below. Leave unknown counts blank; use zero only if you saw zero. No data is sent to X.</p>
      <div>
        <label htmlFor={`${id}-post`} className="block text-sm text-port-text">Original post</label>
        <select id={`${id}-post`} className={fieldClass} value={remoteId} onChange={event => { setRemoteId(event.target.value); setError(''); }} disabled={saving}>
          <option value="">Choose a captured post</option>
          {eligible.map(post => <option key={post.remoteId} value={post.remoteId}>{formatDateTime(post.remoteCreatedAt)} · {post.body || post.remoteId}</option>)}
        </select>
      </div>
      <div>
        <label htmlFor={`${id}-when`} className="block text-sm text-port-text">Observed at (local time)</label>
        <div className="flex flex-wrap items-center gap-2">
          <input id={`${id}-when`} type="datetime-local" step="1" className={`${fieldClass} flex-1 basis-40`} value={when} onChange={event => { setWhen(event.target.value); setError(''); }} disabled={saving} aria-invalid={invalidTime} aria-describedby={whenDetail ? `${id}-when-detail` : undefined} />
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={() => { setWhen(localInputTime(new Date())); setError(''); }} disabled={saving}>Use current time</button>
        </div>
        {whenDetail && <p id={`${id}-when-detail`} role={invalidTime ? 'alert' : 'status'} className={`mt-1 text-xs ${invalidTime ? 'text-port-error' : 'text-port-text-muted'}`}>{whenDetail}</p>}
      </div>
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {metrics.map(([key, label]) => <div key={key} className="min-w-0">
          <label htmlFor={`${id}-${key}`} className="block text-xs text-port-text-muted">{label}</label>
          <input id={`${id}-${key}`} type="number" min="0" max="2147483647" step="1" className={fieldClass} value={counts[key]} placeholder="Unknown" onChange={event => { setCounts(prev => ({ ...prev, [key]: event.target.value })); setError(''); }} disabled={saving} aria-invalid={!validCount(counts[key])} aria-describedby={!validCount(counts[key]) ? `${id}-${key}-error` : undefined} />
          {!validCount(counts[key]) && <p id={`${id}-${key}-error`} role="alert" className="text-xs text-port-error">Enter a whole count from 0 to 2,147,483,647.</p>}
        </div>)}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button type="submit" className="port-btn port-btn-primary" disabled={!validTime || !validCounts || saving} aria-describedby={!saving && missingHint ? `${id}-submit-hint` : undefined}>{saving ? 'Saving…' : 'Record observation'}</button>
        {!saving && missingHint && <p id={`${id}-submit-hint`} className="text-xs text-port-text-muted">{missingHint}</p>}
      </div>
      {error && <p id={`${id}-error`} role="alert" className="text-sm text-port-error">{error}</p>}
    </form>
  );
}

export default function XAgeGrowthPanel({ accountId, ageGrowth, onSaved }) {
  const [showForm, setShowForm] = useState(false);
  const [selected, setSelected] = useState(null);
  const noticeIdRef = useRef(0);
  const [saveNotice, setSaveNotice] = useState(null);
  const [retryingNoticeId, setRetryingNoticeId] = useState(null);
  if (!ageGrowth) return null;
  const { posts = [], cohorts = [], recent = [], postLimit } = ageGrowth;
  const selectedCohort = cohorts.find(cohort => `${cohort.source}-${cohort.targetHours}` === selected);
  const hasObservations = recent.length > 0 || cohorts.some(cohort => cohort.sampleCount > 0);
  const retryingRefresh = Boolean(saveNotice && retryingNoticeId === saveNotice.id);

  const runRefresh = async () => {
    if (!onSaved) return { ok: true };
    try {
      const result = await onSaved();
      if (result && (result.ok === false || result.stale)) {
        return { ok: false, error: result.error || 'Could not verify refreshed growth metrics.' };
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err?.message || 'Could not refresh growth metrics.' };
    }
  };

  const handleSubmitting = () => {
    noticeIdRef.current += 1;
    setSaveNotice(null);
    setRetryingNoticeId(null);
  };

  const handleObservationSaved = async observation => {
    const noticeId = ++noticeIdRef.current;
    const refresh = await runRefresh();
    if (noticeIdRef.current !== noticeId) return;
    setSaveNotice({
      id: noticeId,
      observedAt: observation.observedAt,
      refreshError: refresh.ok ? '' : refresh.error,
    });
  };

  const retryRefresh = async () => {
    const targetId = saveNotice?.id;
    if (!targetId || retryingNoticeId === targetId) return;
    setRetryingNoticeId(targetId);
    const refresh = await runRefresh();
    setRetryingNoticeId(prev => (prev === targetId ? null : prev));
    if (noticeIdRef.current !== targetId) return;
    setSaveNotice(prev => (prev && prev.id === targetId ? { ...prev, refreshError: refresh.ok ? '' : refresh.error } : prev));
  };

  return (
    <section aria-label="Age-matched post analytics" className="rounded border border-port-border bg-port-card p-4 space-y-3">
      <div className="flex flex-wrap justify-between gap-2 items-start">
        <div><h2 className="font-semibold text-port-text">Age-matched post analytics</h2>
          <p className="mt-1 text-sm text-port-text-muted">Up to {postLimit} latest captured originals. The nearest recorded observation per post and source is selected in each age window. Public views may be rounded; manual analytics are kept separate.</p>
        </div>
        <button type="button" className="port-btn port-btn-secondary" onClick={() => setShowForm(prev => !prev)} aria-expanded={showForm}>{showForm ? 'Close observation form' : 'Record analytics'}</button>
      </div>
      {showForm && <RecordObservation accountId={accountId} posts={posts} onSaved={handleObservationSaved} onSubmitting={handleSubmitting} />}
      {saveNotice && !saveNotice.refreshError && (
        <p role="status" className="text-sm text-port-success">Observation saved for {formatDateTime(saveNotice.observedAt)}.</p>
      )}
      {saveNotice?.refreshError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded border border-port-warning/40 bg-port-warning/10 p-3 text-sm text-port-warning">
          <span>
            Observation saved for {formatDateTime(saveNotice.observedAt)}, but growth metrics failed to refresh ({saveNotice.refreshError}). Displayed data may be stale.
          </span>
          <button type="button" className="port-btn port-btn-secondary text-xs" onClick={retryRefresh} disabled={retryingRefresh}>
            {retryingRefresh ? 'Refreshing…' : 'Retry refresh'}
          </button>
        </div>
      )}
      {hasObservations ? (
        <>
          <p className="text-xs text-port-text-muted">Each rate is the median of individual post counts divided by impressions, using only paired known counts and positive impressions. These rates are not unique reach, conversions, private shares, or dwell time. No backfill is estimated.</p>
          <div className="grid gap-2 md:grid-cols-3">
            {cohorts.map(cohort => {
              const key = `${cohort.source}-${cohort.targetHours}`;
              return <article key={key} className="rounded border border-port-border p-3 space-y-1">
                <h3 className="text-sm font-semibold text-port-text">{cohort.targetHours}h ± {cohort.toleranceHours}h · {sourceLabel(cohort.source)}</h3>
                <p className="text-sm text-port-text-muted">{cohort.sampleCount} post(s) · median impressions {formatCount(cohort.medianImpressions, { maximumFractionDigits: 1 })} (n={cohort.impressionsCount})</p>
                {metrics.slice(1).map(([metric, label]) => <p key={metric} className="text-xs text-port-text-muted">{label} / impressions: {formatRate(cohort.rates[metric].median)} (n={cohort.rates[metric].count})</p>)}
                <button type="button" className="port-btn port-btn-secondary text-xs" disabled={!cohort.sampleCount} aria-expanded={selected === key} onClick={() => setSelected(prev => prev === key ? null : key)}>{selected === key ? 'Hide samples' : 'View samples'}</button>
              </article>;
            })}
          </div>
          {selectedCohort && <ObservationRows rows={selectedCohort.samples} posts={posts} />}
          <details>
            <summary className="cursor-pointer text-sm text-port-text">Recent observations ({recent.length})</summary>
            <div className="mt-2">{recent.length ? <ObservationRows rows={recent} posts={posts} /> : <p className="text-sm text-port-text-muted">No historical observations yet. Existing latest metrics are not retroactively treated as measurements.</p>}</div>
          </details>
        </>
      ) : (
        <div className="rounded border border-port-border bg-port-bg p-4 space-y-2">
          <p className="text-sm font-medium text-port-text">No age-matched observations yet</p>
          <p className="text-sm text-port-text-muted">
            Record manual analytics or run diagnostics as posts pass the 1h, 24h, and 48h windows to compare median impressions and engagement rates at matching ages. Existing latest metrics are not retroactively treated as historical measurements.
          </p>
          {!showForm && (
            <button type="button" className="port-btn port-btn-tint text-xs" onClick={() => setShowForm(true)}>
              Record first observation
            </button>
          )}
        </div>
      )}
    </section>
  );
}
