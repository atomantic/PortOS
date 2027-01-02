// Review one rendered Film or Music Video export: play and loop each required event's window, record timecoded verdicts, and hand off what is open.
import { useEffect, useRef, useState } from 'react';
import Drawer from '../Drawer.jsx';
import { Link } from '../../lib/router/index.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { formatDateTime } from '../../lib/formatters.js';
import {
  addExportReviewItem, getExportListeningSample, getExportMotionFrames, getExportReview, getExportReviewContactSheet, listExportReviews, recordExportVerdict, scanExportMotion, setExportItemTiming, startExportReview,
} from '../../services/apiExportReview.js';
import ExportReviewItem from './ExportReviewItem.jsx';

const STATE_COPY = {
  current: null,
  replaced: 'This export was replaced after the review started. Its verdicts are kept as history and cannot change; review the new export.',
  unavailable: 'The exported file cannot be read, so it cannot be played or judged. Re-render it, then review the new export.',
};

const SCAN_REASON = {
  'ffmpeg-missing': 'ffmpeg was not found. Install it, then scan again.',
  'scan-limit': 'One scan reads up to 10 minutes.',
  'time-limit': 'The scan ran out of time.',
  unreadable: 'Part of the picture could not be read.',
  'many-findings': 'There are many candidates; the scan stopped after the ones listed.',
};

/** What the motion scan covered, so an unread stretch never looks like a clean one. */
function motionScanStatus({ motionScan: scan, durationSec, items }) {
  if (!scan) return { text: 'Not scanned for brief frame repeats or stray frames.' };
  if (scan.status === 'unavailable') return { warn: true, text: `Motion scan unavailable: nothing was checked. ${SCAN_REASON[scan.reason] ?? ''}` };
  const found = items.filter((item) => item.kind === 'motion').length;
  const flagged = found ? `${found} motion ${found === 1 ? 'candidate' : 'candidates'} flagged` : 'nothing flagged';
  if (scan.status === 'complete') return { text: `Motion scanned for all ${durationSec.toFixed(2)} s: ${flagged}.` };
  const ranges = scan.covered.map((range) => `${range.startSec.toFixed(2)}–${range.endSec.toFixed(2)} s`).join(', ');
  return { warn: true, text: `Motion only partly scanned (${ranges} of ${durationSec.toFixed(2)} s): ${flagged} there. ${SCAN_REASON[scan.reason] ?? ''}` };
}

export default function ExportReviewPanel({ open, onClose, historyId, title, onReviewChange }) {
  const [review, setReview] = useState(null);
  const [history, setHistory] = useState([]);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const [sheet, setSheet] = useState(null);
  const [scanning, setScanning] = useState(false);
  const [playhead, setPlayhead] = useState(0);
  const [loopWindow, setLoopWindow] = useState(null);
  const [playbackFailed, setPlaybackFailed] = useState(false);
  const [adding, setAdding] = useState({ kind: 'action', label: '' });
  const [showChecklist, setShowChecklist] = useState(false);
  const [checklistMounted, setChecklistMounted] = useState(false);
  const videoRef = useRef(null);
  const loopRef = useRef(null);

  // Start (or reopen) the review of this export's current revision, and list the earlier ones.
  useEffect(() => {
    if (!open || !historyId) return undefined;
    let live = true;
    setError(null);
    setSheet(null);
    setPlaybackFailed(false);
    setShowChecklist(false);
    setChecklistMounted(false);
    loopRef.current = null;
    setLoopWindow(null);
    setPlayhead(0);
    startExportReview(historyId, { silent: true })
      .then((started) => { if (live) { setReview(started); onReviewChange?.(started); } })
      .catch((failure) => { if (live) setError(failure.message || 'Could not start the review.'); });
    listExportReviews(historyId, { silent: true }).then((list) => { if (live) setHistory(list); }).catch(() => {});
    return () => { live = false; };
  // onReviewChange is a parent callback; the review reloads only when the export or retry changes.
  }, [open, historyId, attempt]);

  const apply = ({ review: next }) => {
    // A motion scan can finish after another review was opened; it must not take its place.
    setReview((shown) => (shown?.id === next.id ? next : shown));
    setHistory((previous) => previous.map((entry) => (entry.id === next.id ? next : entry)));
    onReviewChange?.(next);
  };
  // Resolves whether the write landed; a refusal (stale revision, out-of-bounds range) shows inline.
  const write = (call) => call()
    .then((result) => { setError(null); apply(result); return true; })
    .catch((failure) => { setError(failure.message || 'Could not save.'); return false; });
  const base = () => ({ mediaRevision: review.mediaRevision });

  const play = ({ startSec, endSec }) => {
    const video = videoRef.current;
    if (!video) return;
    loopRef.current = { startSec, endSec };
    setLoopWindow(loopRef.current);
    video.currentTime = startSec;
    setPlayhead(startSec);
    video.play?.()?.catch?.(() => {});
    video.scrollIntoView?.({ block: 'nearest' });
  };
  const seek = (at) => {
    const video = videoRef.current;
    if (!video) return;
    loopRef.current = null;
    setLoopWindow(null);
    video.currentTime = at;
    setPlayhead(at);
    video.scrollIntoView?.({ block: 'nearest' });
  };
  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    const loop = loopRef.current;
    if (loop && video.currentTime >= loop.endSec) video.currentTime = loop.startSec;
    setPlayhead(video.currentTime);
  };
  // Seeking outside the looped window (scrubbing elsewhere) ends the loop.
  const onSeeking = () => {
    const loop = loopRef.current;
    const at = videoRef.current?.currentTime ?? 0;
    if (loop && (at < loop.startSec - 0.05 || at > loop.endSec)) {
      loopRef.current = null;
      setLoopWindow(null);
    }
  };
  const openEarlier = (id) => getExportReview(id, { silent: true }).then((next) => {
    loopRef.current = null;
    setLoopWindow(null);
    setPlaybackFailed(false);
    setPlayhead(0);
    videoRef.current?.pause?.();
    setSheet(null);
    setShowChecklist(false);
    setChecklistMounted(false);
    setReview(next);
  }).catch((failure) => setError(failure.message));

  const scanMotion = () => {
    setScanning(true);
    write(() => scanExportMotion(review.id, base(), { silent: true })).then(() => setScanning(false));
  };

  const scan = review && motionScanStatus(review);
  const writable = review?.state === 'current' && !playbackFailed;
  const summary = review?.summary;
  const sourcePath = review?.subject.kind === 'film' && review.subject.workId ? `/film/${encodeURIComponent(review.subject.workId)}`
    : review?.subject.kind === 'musicVideo' && review.subject.projectId ? `/music-video/${encodeURIComponent(review.subject.projectId)}` : null;
  // Expected actions and cues are a verification checklist, not defects. Keep actual candidates,
  // confirmed missing items and user-authored notes in front; all other intent and prior verdicts
  // remain available in the optional checklist.
  const needsMotionInspection = item => item.kind === 'motion' && (!item.verdict || item.verdict.value === 'unverified');
  const isCorrection = item => item.verdict?.value === 'missing';
  const isReviewerNote = item => item.kind !== 'motion' && !isCorrection(item)
    && (item.added || (item.verdict?.value === 'unverified' && item.verdict.observation));
  const priorityItems = review?.items.filter(item => needsMotionInspection(item) || isCorrection(item) || isReviewerNote(item)) ?? [];
  const priorityIds = new Set(priorityItems.map(item => item.id));
  const checklist = review?.items.filter(item => !priorityIds.has(item.id)) ?? [];
  const motionCount = priorityItems.filter(needsMotionInspection).length;
  const noteCount = priorityItems.filter(isReviewerNote).length;
  const missingIds = new Set(priorityItems.filter(isCorrection).map(item => item.id));
  const corrections = review?.handoff.items.filter(entry => missingIds.has(entry.itemId)) ?? [];
  const renderItem = (item, compact = false) => (
    <ExportReviewItem key={`${review.id}:${item.id}`} item={item} durationSec={review.durationSec} writable={writable} compact={compact} playheadSec={playhead} filmSource={review.subject.kind === 'film'}
      onPlay={play} onSeek={seek}
      onListen={review.state === 'current' ? (itemId) => getExportListeningSample(review.id, itemId, { silent: true }) : null}
      onFrames={review.state === 'current' ? (itemId) => getExportMotionFrames(review.id, itemId, { silent: true }) : null}
      onVerdict={(itemId, body) => write(() => recordExportVerdict(review.id, itemId, { ...base(), ...body }, { silent: true }))}
      onTiming={(itemId, body) => write(() => setExportItemTiming(review.id, itemId, { ...base(), ...body }, { silent: true }))} />
  );
  const copyCorrections = () => copyToClipboard([
    `Confirmed corrections for ${review.subject.label} (${review.filename}, revision ${review.mediaRevision.slice(0, 12)}):`,
    ...(sourcePath ? [`Fix the saved source and re-render: ${sourcePath}`] : []),
    ...corrections.map(entry => `- ${entry.label} — ${entry.reason}${entry.startSec != null ? ` @ ${entry.startSec.toFixed(3)}–${entry.endSec.toFixed(3)} s` : ''}${Object.entries(entry.links ?? {}).filter(([, link]) => link).map(([kind, link]) => ` · ${review.subject.kind === 'film' && kind === 'edit' && link.startsWith('/media/timeline/') ? 'separate timeline' : kind}: ${link}`).join('')}`),
  ].join('\n'), 'Confirmed corrections copied');
  return (
    <Drawer open={open} onClose={onClose} title="Review export" subtitle={title} size="xl" closeLabel="Close review">
      {error && (
        <div role="alert" className="mb-2 flex flex-wrap items-center gap-2 text-xs text-port-error">
          {error}
          {!review && <button type="button" className="port-btn port-btn-secondary" onClick={() => setAttempt((n) => n + 1)}>Try again</button>}
        </div>
      )}
      {!review && !error && <p role="status" className="text-xs">Checking the export…</p>}
      {review && (
        <div className="space-y-3">
          <div className="space-y-1 text-xs">
            <p>
              <span className="font-semibold">{review.subject.label}</span>
              <span className="text-port-text-muted"> · {review.filename} · revision {review.mediaRevision.slice(0, 12)} · {review.durationSec.toFixed(2)} s · {review.hasAudio === false ? 'no audio stream' : review.hasAudio ? 'audio' : 'audio unknown'}</span>
            </p>
            <p role="status">
              {summary.missing} confirmed missing or needing a fix · {motionCount} motion {motionCount === 1 ? 'candidate' : 'candidates'} to inspect · {noteCount} reviewer {noteCount === 1 ? 'note' : 'notes'}
              {summary.partial && <span className="ml-1 rounded border border-port-warning px-1 text-port-warning">Partial review</span>}
            </p>
            <p className="text-port-text-muted">{summary.observed} of {summary.total} checked and observed. {summary.unverified} not yet checked; these are not confirmed defects.</p>
            {STATE_COPY[review.state] && <p role="alert" className="text-port-warning">{STATE_COPY[review.state]}</p>}
            {review.intentChanged && <p className="text-port-warning">The script or shot intent changed since this review started; the items show the intent it was started on.</p>}
            {review.editMap?.status === 'missing' && <p className="text-port-warning">This export was rendered before edit maps were recorded, so every event needs its timing set by hand.</p>}
          </div>
          {playbackFailed
            ? <p role="alert" className="text-xs text-port-error">Playback is unavailable for this export, so nothing in it can be judged here.</p>
            : (
              <video ref={videoRef} src={review.videoUrl} controls playsInline preload="metadata" aria-label="Exported video"
                onTimeUpdate={onTimeUpdate} onSeeking={onSeeking}
                onError={() => setPlaybackFailed(true)}
                className="mx-auto block w-full max-h-[42dvh] rounded border border-port-border bg-black object-contain" />
            )}
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <span className="text-port-text-muted">Playhead {playhead.toFixed(2)} s</span>
            {loopWindow && <span role="status" className="text-port-text-muted">Looping {loopWindow.startSec.toFixed(2)}–{loopWindow.endSec.toFixed(2)} s</span>}
            <button type="button" className="port-btn port-btn-secondary" disabled={!loopWindow} onClick={() => { loopRef.current = null; setLoopWindow(null); }}>Stop looping</button>
            <button type="button" className="port-btn port-btn-secondary" disabled={review.state !== 'current'}
              onClick={() => getExportReviewContactSheet(review.id, { silent: true }).then(setSheet).catch((failure) => setSheet({ error: failure.message }))}>Contact sheet</button>
            {review.motionScan?.status !== 'complete' && (
              <button type="button" className="port-btn port-btn-secondary" disabled={scanning || review.state !== 'current'} onClick={scanMotion}>
                {scanning ? 'Scanning motion…' : review.motionScan?.status === 'partial' ? 'Scan the rest' : 'Scan motion'}
              </button>
            )}
            <span role="status" className={scan.warn ? 'text-port-warning' : 'text-port-text-muted'}>{scan.text}</span>
          </div>
          {sheet?.error && <p role="alert" className="text-xs text-port-warning">Contact sheet unavailable: {sheet.error}</p>}
          {sheet?.url && <img src={sheet.url} alt="Contact sheet of the export" className="w-full rounded border border-port-border" />}

          {writable && (
            <form className="flex flex-wrap items-end gap-1 text-xs" aria-label="Add an item"
              onSubmit={(event) => {
                event.preventDefault();
                const at = Math.min(Math.round(playhead * 1000) / 1000, Math.max(0, review.durationSec - 0.001));
                write(() => addExportReviewItem(review.id, { ...base(), kind: adding.kind, label: adding.label.trim(), startSec: at, endSec: Math.min(review.durationSec, at + 1) }, { silent: true }))
                  .then((saved) => { if (saved) setAdding((previous) => ({ ...previous, label: '' })); });
              }}>
              <label htmlFor="export-review-add-kind" className="sr-only">Kind</label>
              <select id="export-review-add-kind" value={adding.kind} onChange={(event) => setAdding({ ...adding, kind: event.target.value })} className="rounded border border-port-border bg-port-bg p-1">
                <option value="action">Action</option>
                <option value="cue">Cue</option>
                <option value="silence">Quiet</option>
              </select>
              <label htmlFor="export-review-add-label" className="sr-only">What to check</label>
              <input id="export-review-add-label" value={adding.label} maxLength={200} placeholder="Add a review note at the playhead"
                onChange={(event) => setAdding({ ...adding, label: event.target.value })} className="min-w-0 flex-1 rounded border border-port-border bg-port-bg p-1" />
              <button type="submit" className="port-btn port-btn-secondary" disabled={!adding.label.trim()}>Add note</button>
            </form>
          )}

          <section className="space-y-2" aria-label="Review candidates and notes">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-semibold text-sm">Review candidates and notes ({priorityItems.length})</h3>
              {corrections.length > 0 && <button type="button" className="port-btn port-btn-secondary text-xs" onClick={copyCorrections}>Copy confirmed corrections ({corrections.length})</button>}
            </div>
            {sourcePath && <p className="text-xs text-port-text-muted">Make corrections in the saved source, then render again. Review records observations for this rendered revision; it does not edit the cut. <Link to={sourcePath} className="text-port-accent underline">Open source {review.subject.kind === 'film' ? 'Film' : 'Music Video'}</Link></p>}
            <p className="text-xs text-port-text-muted">Inspect the flagged motion, confirmed missing items and your notes. Motion candidates may be deliberate. Select a time to seek, or loop its window before recording a verdict.</p>
            {priorityItems.length ? <ol className="space-y-2">{priorityItems.map(item => renderItem(item, true))}</ol>
              : <p className="text-xs text-port-text-muted">No candidates or notes to inspect here yet. Watch the export, scan motion, or add a note. The expected-action checklist is separate below.</p>}
          </section>
          <section className="space-y-2 border-t border-port-border pt-2" aria-label="Expected review checklist">
            <button type="button" className="port-btn port-btn-secondary text-xs" aria-expanded={showChecklist}
              onClick={() => { setChecklistMounted(true); setShowChecklist(value => !value); }}>
              {showChecklist ? 'Hide expected checklist' : `Show expected checklist (${checklist.length} other checks)`}
            </button>
            <p className="text-xs text-port-text-muted">Full review: {summary.unverified} expected or candidate checks not yet verified. Expand to assess every action, cue, timing, join and earlier verdict, including cleared motion candidates.</p>
            {checklistMounted && <ol hidden={!showChecklist} className="space-y-3">{checklist.map(item => renderItem(item))}</ol>}
          </section>
          <details className="space-y-2 border-t border-port-border pt-2 text-xs">
            <summary className="cursor-pointer font-semibold">Full review handoff ({review.handoff.items.length} remaining checks)</summary>
            <section className="space-y-1" aria-label="Correction handoff">
              <p className="text-port-text-muted">Includes checks that have not been assessed, not just confirmed corrections.</p>
              {review.handoff.items.length === 0 ? <p className="text-port-text-muted">Every item has been observed.</p> : (
                <>
                  <ul className="space-y-0.5">
                    {review.handoff.items.map((entry) => (
                      <li key={entry.itemId}>
                        {entry.label} — {entry.reason}
                        {entry.links?.shot && <> · <Link className="text-port-accent" to={entry.links.shot}>shot</Link></>}
                        {entry.links?.take && <> · <Link className="text-port-accent" to={entry.links.take}>take</Link></>}
                        {entry.links?.edit && <> · <Link className="text-port-accent" to={entry.links.edit}>{review.subject.kind === 'film' && entry.links.edit.startsWith('/media/timeline/') ? 'separate timeline' : 'edit'}</Link></>}
                      </li>
                    ))}
                  </ul>
                  <button type="button" className="port-btn port-btn-secondary" onClick={() => copyToClipboard(review.handoff.text, 'Full review handoff copied')}>Copy full review handoff</button>
                </>
              )}
            </section>
          </details>

          {history.length > 1 && (
            <section className="space-y-1 text-xs" aria-label="Earlier reviews">
              <p className="font-semibold">Reviews of this export</p>
              <ul className="space-y-0.5">
                {history.map((entry) => (
                  <li key={entry.id}>
                    <button type="button" className="text-port-accent underline" onClick={() => openEarlier(entry.id)}>
                      {formatDateTime(entry.createdAt)}
                    </button>
                    {' '}· {entry.state} · {entry.summary.observed} of {entry.summary.total} observed{entry.id === review.id ? ' (shown)' : ''}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </Drawer>
  );
}
