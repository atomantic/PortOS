// Add named screenplay chapters and prepare or export chapter or full-film timeline cuts.
import { useEffect, useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useMounted from '../../hooks/useMounted';
import useUserTimezone from '../../hooks/useUserTimezone.js';
import { createFilmChapterCut, renderFilm, exportFilmOtio, updateFilmCut } from '../../services/apiFilm.js';
import { coversWholeFilm, currentFilmCut } from '../../../../server/lib/film/filmCutStatus.js';
import { useTimelineRenderJob } from '../videoTimeline/useTimelineRenderJob.js';
import { renderTimelineProject, keepTimelineRender } from '../../services/apiImageVideo.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import RenderDownloads from '../media/RenderDownloads.jsx';
import toast from '../ui/Toast';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import { removeFilmChapter, renameFilmChapter } from '../../lib/filmScript.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { filmChapterText } from '../../../../server/lib/primitives/filmChapterText.js';
import { filmCutChanges, filmCutFrameDiffers } from '../../lib/filmChecklist.js';
import { formatFilmSize } from '../../lib/filmIngredients.js';
import { frameSize } from '../../../../server/lib/film/filmFrame.js';
import { formatDateTime, formatDurationSec, formatPercent, plural } from '../../lib/formatters.js';
import ExportReviewButton from '../exportReview/ExportReviewButton.jsx';
import FfmpegSettingsLink from '../ui/FfmpegSettingsLink.jsx';
import FilmRenderCleanup from './FilmRenderCleanup.jsx';

// The server lists a cut's saved identity; the create response is the whole project, so reduce it to the same row.
const cutRow = project => ({
  managed: project.source?.managed, independent: project.source?.independent, copy: project.source?.copy,
  projectId: project.id, name: project.name, chapterId: project.source?.chapterId ?? null,
  draftId: project.source?.draftId, contentHash: project.source?.contentHash,
  ...(project.source?.soundtrackRevision !== undefined ? { soundtrackRevision: project.source.soundtrackRevision } : {}),
  ...(project.source?.finishingRevision !== undefined ? { finishingRevision: project.source.finishingRevision } : {}),
  finishingFingerprint: project.source?.finishingFingerprint,
  createdAt: project.createdAt, updatedAt: project.updatedAt, canvas: project.canvas,
});

// What an update could not keep as it was, for the toast. Empty when it kept everything.
function cutUpdateNotes(overlaysPastEnd, detached) {
  const past = overlaysPastEnd.length;
  const names = entries => entries.map(({ label, assetFile }) => label || assetFile).join(', ');
  const removed = detached.filter(({ reason }) => reason === 'removed');
  const pinned = detached.filter(({ reason }) => reason !== 'removed');
  return [
    past && `${plural(past, 'overlay')} now run${past === 1 ? 's' : ''} past the end`,
    pinned.length && `No longer attached to a shot, now pinned to program time: ${names(pinned)}`,
    removed.length && `Attached, but no longer in the film's sound: ${names(removed)}`,
  ].filter(Boolean).join('. ');
}

export default function FilmChapters({ visible = true, workId, workTitle, body, plan, disabled, cutDisabled, auditioning, revision, frame = revision?.finishing?.frame, onEditFrame, cuts, updateCuts, cutsError, retryCuts, onChange, onJump, onHoldShots = null, summaryRef }) {
  const timeZone = useUserTimezone();
  const formId = useId();
  const mounted = useMounted();
  const targetSize = formatFilmSize(frameSize(frame));
  // `shortShotIds` and `missingShotIds` are the shots a refusal named; `retry` is the cut to run again once Hold last frame has saved.
  const [cut, setCut] = useState({ pending: false });
  const [retry, setRetry] = useState(null);
  const [startingRender, setStartingRender] = useState(false);
  const [started, setStarted] = useState(null);
  const active = started?.workId === workId ? started : cuts?.find(item => item.activeRenderJobId);
  const { renderJobId, handleCancel, canceling, renderProgress } = useTimelineRenderJob({
    project: active, projectId: active?.projectId, hasSegments: true,
    onSettled: () => { setStarted(null); retryCuts(); },
  });
  const busy = startingRender || !!renderJobId || cut.pending;

  const [showHistory, setShowHistory] = useState(false);
  const [keeping, setKeeping] = useState(null);
  // The server lists newest first. A later chapter or a cut from another version must not displace this full film.
  const full = cuts?.filter(coversWholeFilm) ?? [];
  const current = revision?.contentHash && !cutsError
    ? currentFilmCut(full, { ...revision, finishing: { ...revision.finishing, frame } })
    : null;
  const previousFull = full.find(item => item.managed) ?? full.find(item => !item.independent);
  const history = cutsError ? [] : cuts?.filter(item => item !== current) ?? [];
  // Previously pinned exports are not changed automatically by this UI cleanup.
  const retainedRenders = cutsError ? [] : (cuts ?? []).flatMap(item => [
    ...(item.kept && item.lastRender?.historyId ? [{ id: item.lastRender.historyId, at: item.lastRender.at }] : []),
    ...(item.keptMasters ?? []),
  ].map(entry => ({ ...entry, projectId: item.projectId, name: item.name })));
  const cutBlocked = !!cutsError || !cuts || !revision?.contentHash || cutDisabled || busy || !!plan.issues.length;
  const cutInput = chapter => ({
    target: chapter ? 'chapter' : 'film',
    ...(chapter ? { chapterId: chapter.id } : {}),
    draftId: revision.id,
    contentHash: revision.contentHash,
    soundtrackRevision: revision.soundtrack?.revision ?? null,
    finishingRevision: revision.finishing?.revision ?? null,
  });
  function showRefusal(error, fallback, again) {
    if (!mounted.current) return;
    const { shortShotIds, missingShotIds } = error.context ?? {};
    setCut({ error: error.message || fallback, missingShotIds, ...(again && { shortShotIds, again }) });
  }
  async function prepareCut(chapter, { retrying = false, render = false } = {}) {
    if (cutBlocked && !retrying) return;
    setCut({ pending: true });
    try {
      const result = render
        ? await renderFilm(workId, cutInput(chapter), { silent: true })
        : { project: await createFilmChapterCut(workId, cutInput(chapter), { silent: true }) };
      if (mounted.current) {
        setCut({ pending: false });
        const row = { ...cutRow(result.project), lastRender: result.lastRender, activeRenderJobId: result.jobId };
        if (result.jobId) setStarted({ ...row, workId });
        else if (render) toast.success('The MP4 is up to date');
        updateCuts(previous => {
          const prior = previous?.find(item => item.projectId === row.projectId);
          const same = prior?.lastRender && prior.lastRender.historyId === row.lastRender?.historyId;
          return [{ ...row, ...(same && { kept: prior.kept, review: prior.review }) }, ...(previous ?? []).filter(item => item.projectId !== row.projectId)];
        });
        if (chapter || !render) setShowHistory(true);
      }
    } catch (error) {
      showRefusal(error, 'Could not prepare this cut.', { action: 'prepare', chapter, render });
    }
  }
  async function updateCut(item) {
    if (cutBlocked) return;
    setCut({ pending: true });
    try {
      const { project, overlaysPastEnd, detached = [], lastRender } = await updateFilmCut(workId, item.projectId, {
        draftId: revision.id, contentHash: revision.contentHash,
        soundtrackRevision: revision.soundtrack?.revision ?? null, finishingRevision: revision.finishing?.revision ?? null,
        expectedUpdatedAt: item.updatedAt,
      }, { silent: true });
      if (!mounted.current) return;
      setCut({ pending: false });
      updateCuts(previous => (previous ?? []).map(row => {
        if (row.projectId !== project.id) return row;
        const latest = lastRender ?? (row.lastRender && { ...row.lastRender, olderCut: true });
        return { ...cutRow(project), lastRender: latest, ...(latest && latest.historyId === row.lastRender?.historyId ? { review: row.review } : {}) };
      }));
      const notes = cutUpdateNotes(overlaysPastEnd, detached);
      if (detached.length) toast.info(notes, { duration: 15_000 });
      else if (notes) toast.info(notes);
      else toast.success('Cut updated');
    } catch (error) {
      showRefusal(error, 'Could not update this cut.');
    }
  }
  async function stopKeepingRender(projectId, id) {
    if (keeping) return;
    setKeeping(id);
    try {
      const result = await keepTimelineRender(projectId, id, false);
      if (result && mounted.current) {
        updateCuts(rows => rows?.map(row => row.projectId === projectId
          ? { ...row, ...(row.lastRender?.historyId === id && { kept: result.kept }), keptMasters: row.keptMasters?.filter(master => master.id !== id) }
          : row));
        toast.success('Render can now follow normal cleanup');
      }
    } catch {
      // API reports the failure; leave the saved retention state unchanged.
    } finally {
      if (mounted.current) setKeeping(null);
    }
  }

  async function renderCut(item) {
    if (busy) return;
    if (item.managed && item === current) return prepareCut(null, { render: true });
    setStartingRender(true);
    setCut({});
    try {
      const { jobId } = await renderTimelineProject(item.projectId, {}, { silent: true }).catch(error => {
        if (error.code === 'RENDER_IN_PROGRESS' && error.context?.jobId) return error.context;
        throw error;
      });
      if (mounted.current) setStarted({ ...item, workId, activeRenderJobId: jobId });
    } catch (error) {
      showRefusal(error, 'Could not render this cut.');
    } finally {
      if (mounted.current) setStartingRender(false);
    }
  }
  async function exportTimeline(chapter, retrying = false) {
    if (cutBlocked && !retrying) return;
    setCut({ pending: true });
    try {
      const zip = await exportFilmOtio(workId, cutInput(chapter), { silent: true });
      downloadBlob(zip, `${workTitle} - ${chapter ? chapter.title : 'Full film'} timeline.zip`, 'application/zip');
      if (mounted.current) setCut({});
    } catch (error) {
      showRefusal(error, 'Could not export this timeline.', { action: 'export', chapter });
    }
  }
  function retryAction(again) {
    if (again.action === 'export') exportTimeline(again.chapter, true);
    else prepareCut(again.chapter, { retrying: true, render: again.render });
  }

  // Ticks Hold last frame on the shots the refusal named, then runs the same cut again against the saved finishing.
  function holdAndRetry() {
    const { shortShotIds, again } = cut;
    if (!onHoldShots || !shortShotIds?.length || !again) return;
    const saving = onHoldShots(shortShotIds);
    setCut({ pending: true });
    if (saving) setRetry({ ...again, fromRevision: revision?.finishing?.revision ?? null });
    else retryAction(again);
  }
  // The saved finishing carries a new revision once the hold lands; the retry waits for it so the cut is not refused as stale.
  useEffect(() => {
    if (!retry || cutDisabled || (revision?.finishing?.revision ?? null) === retry.fromRevision) return;
    setRetry(null);
    retryAction(retry);
  // exportTimeline/prepareCut are recreated every render and read only state this effect already tracks.
  }, [retry, cutDisabled, revision?.finishing?.revision]);

  // The refusal is about the saved script, so a shot can be gone from the text on screen.
  const missingShots = plan.scenes.filter(({ sceneId }) => cut.missingShotIds?.includes(sceneId));

  // The times come from the saved-or-edited script's plan, so a script with timing issues has none to copy.
  const chapterCopy = plan.issues.length ? { text: '', reason: 'Fix the timing notes in the script first.' } : filmChapterText(plan.chapters);

  // One chapter at a time is being renamed ({ id, value }) or confirmed for removal (id).
  const [renaming, setRenaming] = useState(null);
  const [removing, setRemoving] = useState(null);
  const editBlocked = disabled || !!plan.issues.length;
  const renameTitle = renaming?.value.trim() ?? '';
  const validRename = !!renameTitle && renameTitle.length <= 120 && !/[[\]]/.test(renameTitle);

  function saveRename(event) {
    event.preventDefault();
    if (editBlocked || !validRename) return;
    const next = renameFilmChapter(body, renaming.id, renameTitle);
    if (next === null) return;
    onChange(next);
    setRenaming(null);
  }
  function confirmRemove(id) {
    if (editBlocked) return;
    const next = removeFilmChapter(body, id);
    if (next === null) return;
    onChange(next);
    setRemoving(null);
  }

  const [title, setTitle] = useState('');
  const [before, setBefore] = useState('');
  const chapterTitle = title.trim();
  const validTitle = !!chapterTitle && !/[[\]]/.test(chapterTitle);

  function addChapter(event) {
    event.preventDefault();
    if (disabled || !validTitle || plan.issues.length) return;
    const section = before ? plan.sections.find(item => String(item.number) === before) : null;
    if (before && !section) return;
    const at = section?.sourceStart ?? body.length;
    const ids = new Set(plan.chapters.map(item => item.id));
    const stem = chapterTitle.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
    const base = /^[a-z]/.test(stem) ? stem : `chapter${stem ? `-${stem}` : ''}`;
    let id = base;
    for (let index = 2; ids.has(id); index += 1) id = `${base}-${index}`;
    const newline = body.includes('\r\n') ? '\r\n' : '\n';
    const prefix = at > 0 && !body.slice(0, at).endsWith('\n') ? newline : '';
    onChange(`${body.slice(0, at)}${prefix}[[CHAPTER ${id} | ${chapterTitle}]]${newline}${newline}${body.slice(at)}`);
    setTitle('');
    setBefore('');
  }

  function cutItem(item) {
    // A teaser (a cut of chosen shots) is an edit of its own, so later film changes do not date it.
    const changes = item.shotIds ? [] : filmCutChanges(item, revision);
    const stale = changes.length > 0;
    const differentFrame = filmCutFrameDiffers(item, frame);
    // The saved revision still matches while a framing change is pending or waiting for Retry.
    const previous = stale || differentFrame || cutDisabled || auditioning;
    const older = item.lastRender?.olderCut || previous;
    const currentLabel = item === current && !previous && (item.lastRender ? 'Current cut · ' : 'Prepared, not rendered yet · ');
    return (
      <li key={item.projectId} className="min-w-0 space-y-1 text-xs">
        <span className="block min-w-0 break-words">
          <strong>{item === current ? revision.label || item.name : item.name}</strong> <span className="block text-port-text-muted">{currentLabel}{formatDateTime(item.lastRender?.at ?? item.updatedAt ?? item.createdAt, undefined, { timeZone })}</span>
          {stale && <span className="block text-port-text-muted">Earlier edit · {changes.join(', ')}</span>}
          {item !== current && <span className="block text-port-text-muted">Cut · {formatFilmSize(item.canvas)}</span>}
          {item.lastRender && (
            <span className="block text-port-text-muted">
              {older ? 'Older MP4' : 'MP4'} · {formatFilmSize(item.lastRender.canvas)}
            </span>
          )}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {stale && !item.managed && !item.copy && <button type="button" className="port-studio-btn" disabled={cutBlocked} aria-label={`Update ${item.name}`} onClick={() => updateCut(item)}>Update cut</button>}
          {item !== current && <Link className="port-studio-btn" aria-label={`Open separate timeline for ${item.name}`} to={`/media/timeline/${encodeURIComponent(item.projectId)}`}>Open separate timeline</Link>}
          {item.lastRender && <Link className="port-studio-btn" aria-label={`Open ${older ? 'older render' : 'render'} of ${item.name}`} title={older ? 'The edit changed since this was rendered.' : undefined} to={item.lastRender.historyId ? `/media/history?preview=${encodeURIComponent(`video:${item.lastRender.historyId}`)}` : `/media/history?kind=video&q=${encodeURIComponent(`Timeline: ${item.name}`)}`}>{older ? 'Open older render' : 'Open render'}</Link>}
          {!(item.managed && previous) && (!item.lastRender || item.lastRender.olderCut) && (
            <button type="button" className={item === current && !previous ? 'port-btn port-btn-primary text-xs' : 'port-studio-btn'} disabled={!!busy || (item === current && (cutDisabled || auditioning))}
              aria-label={differentFrame ? `Render ${item.name} at previous size` : previous ? `Render previous cut of ${item.name}` : `Render ${item.name}`} onClick={() => renderCut(item)}>
              {differentFrame ? 'Render previous size' : previous ? 'Render previous cut' : 'Render MP4'}
            </button>
          )}
          <RenderDownloads name={item.name} lastRender={item.lastRender} stale={previous || (item !== current && coversWholeFilm(item) && !item.independent)} />
          {item === current && item.lastRender && !older && (
            <button className="port-studio-btn" type="button" disabled={cutBlocked} onClick={() => prepareCut(null, { render: true })}
              title="Reuse a verified MP4 or rebuild from the saved Film if needed">Check or rebuild MP4</button>
          )}
          {item.lastRender?.historyId && <ExportReviewButton className="port-studio-btn" historyId={item.lastRender.historyId} title={item.name} badge={item.review ?? null} />}
        </span>
      </li>
    );
  }

  return (
    <div className="min-w-0 space-y-3 whitespace-normal">
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-1">
          <h3 className="text-sm font-semibold">Full film</h3>
          {onEditFrame && <button type="button" className="port-studio-btn" onClick={onEditFrame}>Edit frame</button>}
        </div>
        <p className="text-xs text-port-text-muted">{targetSize}{frame?.fit === 'crop' && ' · Crop to fill'}</p>
        {cutsError ? (
          <div role="alert" className="text-xs text-port-error">Could not check saved cuts. <button type="button" className="port-studio-btn" onClick={retryCuts}>Retry</button></div>
        ) : !cuts ? (
          <p role="status" className="text-xs">Checking saved cuts…</p>
        ) : current ? (
          <>
            {visible && current.lastRender?.filename && <video className="w-full max-h-72 rounded-lg bg-port-bg" controls playsInline preload="metadata"
              aria-label={current.lastRender.olderCut ? 'Previous MP4' : 'Watch MP4'} src={`/data/videos/${encodeURIComponent(current.lastRender.filename)}`} />}
            <ul>{cutItem(current)}</ul>
          </>
        ) : (
          <div className="space-y-2">
            {previousFull && revision?.contentHash &&
              <p className="text-xs text-port-text-muted">Changes since the last full cut · {filmCutChanges(previousFull, revision).join(', ') || 'frame size'}</p>}
            {previousFull?.lastRender?.filename && <div className="flex flex-wrap gap-1 items-center">
              <span className="text-xs text-port-text-muted">Previous MP4</span>
              <RenderDownloads name={previousFull.name} lastRender={previousFull.lastRender} stale />
            </div>}
            {previousFull && <p className="text-xs text-port-text-muted">Your last MP4 stays available until the new one is ready.</p>}
            <button type="button" className="port-btn port-btn-primary text-xs" disabled={cutBlocked || !plan.scenes.length || auditioning}
              onClick={() => prepareCut(null, { render: true })}>Render MP4</button>
          </div>
        )}
        {cutDisabled && <p className="text-xs text-port-warning">Save the script, soundtrack and finishing before preparing a cut.</p>}
        {auditioning && <p role="status" className="text-xs text-port-warning">The cut uses the take marked In cut on each shot, not the one you are trying.</p>}
        {cut.pending && <p role="status" className="text-xs">Checking takes and soundtrack…</p>}
        {renderJobId && <div className="space-y-1 text-xs">
          <div role="status">Rendering {active?.name} · {formatPercent(renderProgress * 100, { decimals: 0 })}</div>
          {!canceling && <progress aria-label="Rendering MP4" className="h-1.5 w-full accent-port-accent" max={1} value={renderProgress} />}
          <button type="button" className="port-studio-btn" onClick={handleCancel} disabled={canceling}>{canceling ? 'Canceling…' : 'Cancel render'}</button>
        </div>}
        {startingRender && <p role="status" className="text-xs">Starting MP4 render…</p>}
        {cut.error && <p role="alert" className="text-xs text-port-error">{cut.error}<FfmpegSettingsLink error={cut.error} /></p>}
        {cut.error && cut.shortShotIds?.length > 0 && onHoldShots && (
          <button type="button" className="port-studio-btn" onClick={holdAndRetry}>
            Hold the last frame on {cut.shortShotIds.length === 1 ? 'this shot' : `these ${plural(cut.shortShotIds.length, 'shot')}`}
          </button>
        )}
        {missingShots.length > 0 && (
          <div role="group" aria-label="Shots with a missing file" className="flex max-h-32 flex-wrap gap-1 overflow-y-auto">
            {missingShots.map(({ sceneId, number }) => (
              <button key={sceneId} type="button" className="port-studio-btn" onClick={() => onJump(sceneId)}>Go to shot {number}</button>
            ))}
          </div>
        )}
        {/* A cut that records its finishing revision was made after wipes rendered. */}
        {cuts?.some(item => !item.finishingRevision) && plan.scenes.some(({ sceneId }) => {
          const shot = revision?.finishing?.shots?.[sceneId];
          return shot?.wipeIn || shot?.wipeOut;
        }) && (
          <p className="text-xs text-port-text-muted">
            Cuts prepared when wipes were preview-only can look current but omit the wipes. Prepare a new cut to render them. Your timeline edits stay in the original cut.
          </p>
        )}
      </div>
      {history.length > 0 && (
        <div className="space-y-2 border-t border-port-border pt-2">
          <button type="button" className="port-studio-btn" aria-expanded={showHistory} aria-controls={`${formId}-cuts`} onClick={() => setShowHistory(shown => !shown)}>
            {showHistory ? 'Hide other cuts' : `Other cuts (${history.length})`}
          </button>
          <ul hidden={!showHistory} id={`${formId}-cuts`} className="space-y-3 divide-y divide-port-border [&>li+li]:pt-2">
            {showHistory && history.map(cutItem)}
          </ul>
        </div>
      )}
      <details className="space-y-2 text-xs">
        <summary className="cursor-pointer font-semibold">Advanced · Separate timeline and export</summary>
        <div className="flex flex-wrap gap-1">
          {current && <Link className="port-studio-btn" aria-label={`Open separate timeline for ${current.name}`} to={`/media/timeline/${encodeURIComponent(current.projectId)}`}>Open separate timeline</Link>}
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => prepareCut(null)}>Prepare separate full-film cut</button>
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => exportTimeline(null)}>Export timeline (.otio)</button>
        </div>
        <p className="text-port-text-muted">Use the Film editor for your main cut. The separate timeline editor is a legacy, independent editing surface; edits there do not update the Film. Existing other cuts and their edits remain available. Update cut refreshes an existing timeline from this film.</p>
        <p className="text-port-text-muted">The MP4 uses saved takes, soundtrack, Film Look, shot looks, fades, transitions, wipes and glitches. Beat toggles stay preview-only. Export timeline (.otio) downloads a ZIP with an OpenTimelineIO file and its media for another editor. Looks, fades and effects are not included.</p>
      </details>
      {visible && current?.managed && current.lastRender?.historyId && !current.lastRender.olderCut && !cutDisabled && !busy && (
        <FilmRenderCleanup key={current.projectId} projectId={current.projectId} title="Advanced · Review earlier Film renders" />
      )}
      {retainedRenders.length > 0 && (
        <details className="space-y-2 text-xs">
          <summary className="cursor-pointer font-semibold">Advanced · Existing kept renders ({retainedRenders.length})</summary>
          <p className="text-port-text-muted">These MP4s were previously pinned against automatic cleanup. Saved Film versions can be rendered again. Removing a pin allows normal cleanup; it does not delete the file now or change the Film.</p>
          <ul className="space-y-2">
            {retainedRenders.map(entry => <li key={`${entry.projectId}:${entry.id}`} className="flex flex-wrap items-center gap-2">
              <Link className="text-port-accent break-words" to={`/media/history?preview=video%3A${encodeURIComponent(entry.id)}`}>{entry.name}{entry.at ? ` · ${formatDateTime(entry.at, undefined, { timeZone })}` : ''}</Link>
              <button type="button" className="port-studio-btn" disabled={!!busy || Boolean(keeping)} onClick={() => stopKeepingRender(entry.projectId, entry.id)}>
                {keeping === entry.id ? 'Saving…' : 'Remove keep pin'}
              </button>
            </li>)}
          </ul>
        </details>
      )}
      <details className="space-y-2">
        <summary ref={summaryRef} className="cursor-pointer text-xs font-semibold">Chapters</summary>
        <div className="space-y-1">
          <button type="button" className="port-studio-btn" disabled={!chapterCopy.text} aria-describedby={chapterCopy.reason ? `${formId}-copy-reason` : undefined}
            onClick={() => copyToClipboard(chapterCopy.text, 'Chapter times copied')}>Copy chapter times</button>
          {chapterCopy.reason && <p id={`${formId}-copy-reason`} className="text-xs text-port-text-muted">{chapterCopy.reason}</p>}
        </div>
        {plan.chapters.length > 0 && (
          <ol className="max-h-52 space-y-2 overflow-y-auto">
            {plan.chapters.map((chapter) => {
              const first = plan.scenes.find(shot => shot.chapterId === chapter.id);
              return (
                <li key={chapter.sourceStart} className="flex flex-wrap items-center justify-between gap-1 border-b border-port-border/60 pb-1">
                  <div className="min-w-0 break-words text-xs">
                    <p className="font-semibold">{chapter.title}</p>
                    <p className="text-port-text-muted">{chapter.shotCount ? formatDurationSec(chapter.endSec - chapter.startSec) : 'No shots yet'}</p>
                  </div>
                  {first && !plan.issues.length && (
                    <div className="flex flex-wrap gap-1">
                      <button type="button" className="port-studio-btn" onClick={() => onJump(first.sceneId)}>Go to</button>
                      <button type="button" className="port-studio-btn" onClick={() => downloadBlob(body.slice(chapter.sourceStart, chapter.sourceEnd), `${workTitle} - ${chapter.title}.fountain`, 'text/plain')}>Export script</button>
                      {chapter.id && <button type="button" className="port-studio-btn" disabled={cutBlocked || auditioning} onClick={() => prepareCut(chapter, { render: true })}>Render chapter</button>}
                      <button type="button" className="port-studio-btn" disabled={cutBlocked} onClick={() => prepareCut(chapter)}>Prepare cut</button>
                      <button type="button" className="port-studio-btn" disabled={cutBlocked} onClick={() => exportTimeline(chapter)}>Export timeline (.otio)</button>
                    </div>
                  )}
                  {chapter.id !== null && renaming?.id === chapter.id && (
                    <form className="flex w-full flex-wrap items-center gap-1" onSubmit={saveRename}>
                      <label htmlFor={`${formId}-rename`} className="sr-only">New title for {chapter.title}</label>
                      <input id={`${formId}-rename`} maxLength={120} autoFocus value={renaming.value}
                        onChange={(event) => setRenaming({ id: chapter.id, value: event.target.value })}
                        className="min-w-0 flex-1 rounded border border-port-border bg-port-bg p-1 text-xs" />
                      <button type="submit" className="port-studio-btn" disabled={editBlocked || !validRename}>Save</button>
                      <button type="button" className="port-studio-btn" onClick={() => setRenaming(null)}>Cancel</button>
                    </form>
                  )}
                  {chapter.id !== null && renaming?.id !== chapter.id && removing !== chapter.id && (
                    <div className="flex w-full flex-wrap gap-1">
                      <button type="button" className="port-studio-btn" disabled={editBlocked} aria-label={`Rename ${chapter.title}`}
                        onClick={() => { setRemoving(null); setRenaming({ id: chapter.id, value: chapter.title }); }}>Rename</button>
                      <button type="button" className="port-studio-btn" disabled={editBlocked} aria-label={`Remove ${chapter.title}`}
                        onClick={() => { setRenaming(null); setRemoving(chapter.id); }}>Remove</button>
                    </div>
                  )}
                  {chapter.id !== null && removing === chapter.id && (
                    <InlineConfirmRow className="w-full" autoFocus dismissOnEscape aria-label={`Remove chapter ${chapter.title}`}
                      question={`Remove chapter “${chapter.title}”?`}
                      description="Only the chapter marker is removed. Its scenes and shots are kept."
                      confirmText="Remove" onConfirm={() => confirmRemove(chapter.id)} onCancel={() => setRemoving(null)} />
                  )}
                </li>
              );
            })}
          </ol>
        )}
        <form className="space-y-2" onSubmit={addChapter}>
          <label htmlFor={`${formId}-title`} className="block text-xs">Chapter title</label>
          <input id={`${formId}-title`} maxLength={120} value={title} onChange={(event) => setTitle(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg p-2 text-xs" />
          <label htmlFor={`${formId}-before`} className="block text-xs">Position</label>
          <select id={`${formId}-before`} value={before} onChange={(event) => setBefore(event.target.value)}
            className="w-full rounded border border-port-border bg-port-bg p-2 text-xs">
            <option value="">At the end</option>
            {plan.sections.map(section => <option key={section.number} value={section.number}>Before scene {section.number}: {section.label}</option>)}
          </select>
          <button type="submit" className="port-studio-btn" disabled={disabled || !validTitle || !!plan.issues.length}>Add chapter</button>
          <p className="text-xs text-port-text-muted">Save script to keep changes. Rename or remove a chapter above; move chapter notes in the full screenplay.</p>
        </form>
      </details>
    </div>
  );
}
