// Add named screenplay chapters and prepare or export chapter or full-film timeline cuts.
import { useEffect, useId, useState } from 'react';
import { Link, useNavigate } from '../../lib/router/index.js';
import useMounted from '../../hooks/useMounted';
import { createFilmChapterCut, exportFilmOtio, updateFilmCut } from '../../services/apiFilm.js';
import { renderTimelineProject } from '../../services/apiImageVideo.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import RenderDownloads from '../media/RenderDownloads.jsx';
import toast from '../ui/Toast';
import InlineConfirmRow from '../ui/InlineConfirmRow.jsx';
import { removeFilmChapter, renameFilmChapter } from '../../lib/filmScript.js';
import { copyToClipboard } from '../../lib/clipboard.js';
import { filmChapterText } from '../../../../server/lib/primitives/filmChapterText.js';
import { filmCutFrameDiffers, filmCutIsStale } from '../../lib/filmChecklist.js';
import { formatFilmSize } from '../../lib/filmIngredients.js';
import { frameSize } from '../../../../server/lib/film/filmFrame.js';
import { formatDateTime, formatDurationSec, plural } from '../../lib/formatters.js';
import ExportReviewButton from '../exportReview/ExportReviewButton.jsx';
import FfmpegSettingsLink from '../ui/FfmpegSettingsLink.jsx';

const NEWEST_CUTS = 3;

// The server lists a cut's saved identity; the create response is the whole project, so reduce it to the same row.
const cutRow = project => ({
  projectId: project.id, name: project.name, chapterId: project.source?.chapterId ?? null,
  draftId: project.source?.draftId, contentHash: project.source?.contentHash,
  ...(project.source?.soundtrackRevision !== undefined ? { soundtrackRevision: project.source.soundtrackRevision } : {}),
  ...(project.source?.finishingRevision !== undefined ? { finishingRevision: project.source.finishingRevision } : {}),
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

export default function FilmChapters({ workId, workTitle, body, plan, disabled, cutDisabled, auditioning, revision, frame = revision?.finishing?.frame, onEditFrame, cuts, updateCuts, onChange, onJump, onHoldShots = null, summaryRef }) {
  const formId = useId();
  const mounted = useMounted();
  const targetSize = formatFilmSize(frameSize(frame));
  // `shortShotIds` are the shots a refusal named; `retry` is the cut to run again once Hold last frame has saved.
  const [cut, setCut] = useState({ pending: false });
  const [retry, setRetry] = useState(null);
  const [startingRender, setStartingRender] = useState(false);
  const navigate = useNavigate();
  const [showAllCuts, setShowAllCuts] = useState(false);
  const cutBlocked = !revision?.contentHash || cutDisabled || cut.pending || startingRender || !!plan.issues.length;
  const cutInput = chapter => ({
    target: chapter ? 'chapter' : 'film',
    ...(chapter ? { chapterId: chapter.id } : {}),
    draftId: revision.id,
    contentHash: revision.contentHash,
    soundtrackRevision: revision.soundtrack?.revision ?? null,
    finishingRevision: revision.finishing?.revision ?? null,
  });
  async function prepareCut(chapter, retrying = false) {
    if (cutBlocked && !retrying) return;
    setCut({ pending: true });
    try {
      const result = await createFilmChapterCut(workId, cutInput(chapter), { silent: true });
      if (mounted.current) {
        setCut({ pending: false });
        updateCuts(previous => [cutRow(result), ...(previous ?? []).filter(item => item.projectId !== result.id)]);
      }
    } catch (error) {
      if (mounted.current) setCut({ error: error.message || 'Could not prepare this cut.', shortShotIds: error.context?.shortShotIds, again: { action: 'prepare', chapter } });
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
      if (mounted.current) setCut({ error: error.message || 'Could not update this cut.' });
    }
  }
  // The Video Timeline shows the render's progress and its Cancel.
  async function renderCut(item) {
    if (startingRender) return;
    setStartingRender(true);
    setCut({});
    try {
      await renderTimelineProject(item.projectId, {}, { silent: true }).catch(error => { if (error.code !== 'RENDER_IN_PROGRESS') throw error; });
      if (mounted.current) navigate(`/media/timeline/${encodeURIComponent(item.projectId)}`);
    } catch (error) {
      if (mounted.current) setCut({ error: error.message || 'Could not render this cut.' });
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
      if (mounted.current) setCut({ error: error.message || 'Could not export this timeline.', shortShotIds: error.context?.shortShotIds, again: { action: 'export', chapter } });
    }
  }
  // Ticks Hold last frame on the shots the refusal named, then runs the same cut again against the saved finishing.
  function holdAndRetry() {
    const { shortShotIds, again } = cut;
    if (!onHoldShots || !shortShotIds?.length || !again) return;
    const saving = onHoldShots(shortShotIds);
    setCut({ pending: true });
    if (saving) setRetry({ ...again, fromRevision: revision?.finishing?.revision ?? null });
    else (again.action === 'export' ? exportTimeline : prepareCut)(again.chapter, true);
  }
  // The saved finishing carries a new revision once the hold lands; the retry waits for it so the cut is not refused as stale.
  useEffect(() => {
    if (!retry || cutDisabled || (revision?.finishing?.revision ?? null) === retry.fromRevision) return;
    setRetry(null);
    (retry.action === 'export' ? exportTimeline : prepareCut)(retry.chapter, true);
  // exportTimeline/prepareCut are recreated every render and read only state this effect already tracks.
  }, [retry, cutDisabled, revision?.finishing?.revision]);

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

  return (
    <details>
      <summary ref={summaryRef} className="port-studio-btn cursor-pointer">Chapters</summary>
      <div className="mt-1.5 space-y-3 rounded border border-port-border bg-port-bg/40 p-2">
        <div className="space-y-1">
          <h3 className="text-xs font-semibold">Render &amp; export</h3>
          <p className="flex flex-wrap items-center gap-1 text-xs">
            Next cut · {targetSize}
            {frame?.fit === 'crop' && <span> · Crop to fill</span>}
            {onEditFrame && <button type="button" className="port-studio-btn" onClick={onEditFrame}>Edit frame</button>}
          </p>
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => prepareCut(null)}>Prepare full-film cut</button>
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => exportTimeline(null)}>Export timeline (.otio)</button>
          <p className="text-xs text-port-text-muted">Prepare a cut, then choose Render MP4 beside it. Video Timeline shows progress. Return here to download the finished video.</p>
          <details className="text-xs text-port-text-muted">
            <summary className="cursor-pointer">What’s included</summary>
            The MP4 uses saved takes, soundtrack, Film Look, shot looks, fades, transitions, wipes and glitches. Beat toggles stay preview-only. Export timeline (.otio) downloads a ZIP with an OpenTimelineIO file and its media for another editor. Looks, fades and effects are not included.
          </details>
          {cutDisabled && <p className="text-xs text-port-warning">Save the script, soundtrack and finishing before preparing a cut.</p>}
          {auditioning && <p role="status" className="text-xs text-port-warning">The cut uses the take marked In cut on each shot, not the one you are trying.</p>}
          {cut.pending && <p role="status" className="text-xs">Checking takes and soundtrack…</p>}
          {startingRender && <p role="status" className="text-xs">Starting MP4 render…</p>}
          {cut.error && <p role="alert" className="text-xs text-port-error">{cut.error}<FfmpegSettingsLink error={cut.error} /></p>}
          {cut.error && cut.shortShotIds?.length > 0 && onHoldShots && (
            <button type="button" className="port-studio-btn" onClick={holdAndRetry}>
              Hold the last frame on {cut.shortShotIds.length === 1 ? 'this shot' : `these ${plural(cut.shortShotIds.length, 'shot')}`}
            </button>
          )}
          {cuts?.length > 0 && (
            <div className="space-y-1 pt-1">
              <p className="text-xs font-semibold">Cuts of this film</p>
              {plan.scenes.some(({ sceneId }) => {
                const shot = revision?.finishing?.shots?.[sceneId];
                return shot?.wipeIn || shot?.wipeOut;
              }) && (
                <p className="text-xs text-port-text-muted">
                  Cuts prepared when wipes were preview-only can look current but omit the wipes. Prepare a new cut to render them. Your timeline edits stay in the original cut.
                </p>
              )}
              <ul id={`${formId}-cuts`} className="space-y-1">
                {(showAllCuts ? cuts : cuts.slice(0, NEWEST_CUTS)).map(item => {
                  const stale = filmCutIsStale(item, revision);
                  const differentFrame = filmCutFrameDiffers(item, frame);
                  // The saved revision still matches while a framing change is pending or waiting for Retry.
                  const previous = stale || differentFrame || cutDisabled || auditioning;
                  const older = item.lastRender?.olderCut || previous;
                  return (
                    <li key={item.projectId} className="flex flex-wrap items-center justify-between gap-1 text-xs">
                      <span className="min-w-0 break-words">
                        {item.name} <span className="text-port-text-muted">{formatDateTime(item.createdAt)}</span>
                        {stale && <span className="ml-1 rounded border border-port-warning px-1 text-port-warning" title="The script, soundtrack, or finishing changed since this cut was prepared.">Stale</span>}
                        <span className={`block ${stale || differentFrame ? 'text-port-warning' : 'text-port-text-muted'}`}>
                          Cut · {formatFilmSize(item.canvas)}{differentFrame ? ' · Update to use the project frame' : stale && ' · Update to use the current edit and framing'}
                        </span>
                        {item.lastRender && (
                          <span className={`block ${item.lastRender.olderCut || differentFrame ? 'text-port-warning' : 'text-port-text-muted'}`}>
                            {item.lastRender.olderCut ? 'Older MP4' : 'MP4'} · {formatFilmSize(item.lastRender.canvas)}
                          </span>
                        )}
                      </span>
                      <span className="flex flex-wrap gap-1">
                        {stale && <button type="button" className="port-studio-btn" disabled={cutBlocked} aria-label={`Update ${item.name}`} onClick={() => updateCut(item)}>Update cut</button>}
                        <Link className="port-studio-btn" aria-label={`Open ${item.name}`} to={`/media/timeline/${encodeURIComponent(item.projectId)}`}>Open</Link>
                        {item.lastRender && <Link className="port-studio-btn" aria-label={`Open ${older ? 'older render' : 'render'} of ${item.name}`} title={older ? 'The edit changed since this was rendered.' : undefined} to={item.lastRender.historyId ? `/media/history?preview=${encodeURIComponent(`video:${item.lastRender.historyId}`)}` : `/media/history?kind=video&q=${encodeURIComponent(`Timeline: ${item.name}`)}`}>{older ? 'Open older render' : 'Open render'}</Link>}
                        {(!item.lastRender || item.lastRender.olderCut) && (
                          <button type="button" className="port-studio-btn" disabled={startingRender || cut.pending}
                            aria-label={differentFrame ? `Render ${item.name} at previous size` : previous ? `Render previous cut of ${item.name}` : `Render ${item.name}`} onClick={() => renderCut(item)}>
                            {differentFrame ? 'Render previous size' : previous ? 'Render previous cut' : 'Render MP4'}
                          </button>
                        )}
                        <RenderDownloads name={item.name} lastRender={item.lastRender} stale={previous} />
                        {item.lastRender?.historyId && <ExportReviewButton className="port-studio-btn" historyId={item.lastRender.historyId} title={item.name} badge={item.review ?? null} />}
                      </span>
                    </li>
                  );
                })}
              </ul>
              {cuts.length > NEWEST_CUTS && (
                <button type="button" className="port-studio-btn" aria-expanded={showAllCuts} aria-controls={`${formId}-cuts`} onClick={() => setShowAllCuts(shown => !shown)}>
                  {showAllCuts ? 'Show only the newest cuts' : `Show all ${cuts.length} cuts`}
                </button>
              )}
            </div>
          )}
        </div>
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
      </div>
    </details>
  );
}
