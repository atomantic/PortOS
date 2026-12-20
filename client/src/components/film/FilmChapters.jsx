// Add named screenplay chapters and prepare or export chapter or full-film timeline cuts.
import { useId, useState } from 'react';
import { Link } from '../../lib/router/index.js';
import useMounted from '../../hooks/useMounted';
import { useSocketResource } from '../../hooks/useSocketResource';
import { createFilmChapterCut, exportFilmOtio, listFilmCuts } from '../../services/apiWritersRoom.js';
import { downloadBlob } from '../../lib/downloadBlob.js';
import { formatDateShort, formatDurationSec } from '../../lib/formatters.js';

const CUT_EVENTS = ['writers-room:film-cuts'];

// The server lists a cut's saved identity; the create response is the whole project, so reduce it to the same row.
const cutRow = project => ({
  projectId: project.id, name: project.name, chapterId: project.source?.chapterId ?? null,
  draftId: project.source?.draftId, contentHash: project.source?.contentHash,
  ...(project.source?.soundtrackRevision !== undefined ? { soundtrackRevision: project.source.soundtrackRevision } : {}),
  ...(project.source?.finishingRevision !== undefined ? { finishingRevision: project.source.finishingRevision } : {}),
  createdAt: project.createdAt, updatedAt: project.updatedAt,
});

export default function FilmChapters({ workId, workTitle, body, plan, disabled, cutDisabled, auditioning, revision, onChange, onJump }) {
  const formId = useId();
  const mounted = useMounted();
  const [cut, setCut] = useState({ pending: false });
  const { data: cuts, updateData: updateCuts } = useSocketResource(
    ({ signal }) => listFilmCuts(workId, { signal, silent: true }),
    { events: CUT_EVENTS, resourceKey: workId, matchesEvent: event => event?.workId === workId },
  );
  const cutBlocked = !revision?.contentHash || cutDisabled || cut.pending || !!plan.issues.length;
  const cutInput = chapter => ({
    target: chapter ? 'chapter' : 'film',
    ...(chapter ? { chapterId: chapter.id } : {}),
    draftId: revision.id,
    contentHash: revision.contentHash,
    soundtrackRevision: revision.soundtrack?.revision ?? null,
    finishingRevision: revision.finishing?.revision ?? null,
  });
  async function prepareCut(chapter) {
    if (cutBlocked) return;
    setCut({ pending: true });
    try {
      const result = await createFilmChapterCut(workId, cutInput(chapter), { silent: true });
      if (mounted.current) {
        setCut({ pending: false });
        updateCuts(previous => [cutRow(result), ...(previous ?? []).filter(item => item.projectId !== result.id)]);
      }
    } catch (error) {
      if (mounted.current) setCut({ error: error.message || 'Could not prepare this cut.' });
    }
  }
  async function exportTimeline(chapter) {
    if (cutBlocked) return;
    setCut({ pending: true });
    try {
      const zip = await exportFilmOtio(workId, cutInput(chapter), { silent: true });
      downloadBlob(zip, `${workTitle} - ${chapter ? chapter.title : 'Full film'} timeline.zip`, 'application/zip');
      if (mounted.current) setCut({});
    } catch (error) {
      if (mounted.current) setCut({ error: error.message || 'Could not export this timeline.' });
    }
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
    <details className="relative">
      <summary className="port-studio-btn cursor-pointer">Chapters</summary>
      <div className="absolute right-0 z-30 mt-1 w-80 max-w-[calc(100vw-1rem)] max-sm:fixed max-sm:inset-x-2 max-sm:top-24 max-sm:w-auto space-y-3 rounded border border-port-border bg-port-card p-3 shadow-lg">
        <div className="space-y-1">
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => prepareCut(null)}>Prepare full-film cut</button>
          <button type="button" className="port-studio-btn" disabled={cutBlocked || !plan.scenes.length} onClick={() => exportTimeline(null)}>Export timeline (.otio)</button>
          <p className="text-xs text-port-text-muted">Creates a new Video Timeline for review and MP4 rendering. Uses first saved takes, soundtrack, Film Look and shot looks. Fades, transitions and glitches render into the MP4; wipes and beat toggles stay preview-only. Export timeline (.otio) downloads a zip with an OpenTimelineIO file and its media for another editor; looks, fades and effects are not included.</p>
          {cutDisabled && <p className="text-xs text-port-warning">Save the script and soundtrack before preparing a cut.</p>}
          {auditioning && <p role="status" className="text-xs text-port-warning">The cut uses each shot's default take.</p>}
          {cut.pending && <p role="status" className="text-xs">Checking takes and soundtrack…</p>}
          {cut.error && <p role="alert" className="text-xs text-port-error">{cut.error}</p>}
          {cuts?.length > 0 && (
            <div className="space-y-1 pt-1">
              <p className="text-xs font-semibold">Cuts of this film</p>
              <ul className="max-h-40 space-y-1 overflow-y-auto">
                {cuts.map(item => {
                  const stale = item.draftId !== revision?.id || item.contentHash !== revision?.contentHash
                    || (item.soundtrackRevision !== undefined && item.soundtrackRevision !== (revision?.soundtrack?.revision ?? null))
                    || (item.finishingRevision !== undefined && item.finishingRevision !== (revision?.finishing?.revision ?? null));
                  return (
                    <li key={item.projectId} className="flex flex-wrap items-center justify-between gap-1 text-xs">
                      <span className="min-w-0 break-words">
                        {item.name} <span className="text-port-text-muted">{formatDateShort(item.createdAt)}</span>
                        {stale && <span className="ml-1 rounded border border-port-warning px-1 text-port-warning" title="The script, soundtrack, or finishing changed since this cut was prepared.">Stale</span>}
                      </span>
                      <span className="flex gap-1">
                        <Link className="port-studio-btn" aria-label={`Open ${item.name}`} to={`/media/timeline/${encodeURIComponent(item.projectId)}`}>Open</Link>
                        {item.lastRender && <Link className="port-studio-btn" aria-label={`Open render of ${item.name}`} to={`/media/history?kind=video&q=${encodeURIComponent(`Timeline: ${item.name}`)}`}>Open render</Link>}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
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
          <p className="text-xs text-port-text-muted">Save script to keep changes. Rename or move chapter notes in the full screenplay.</p>
        </form>
      </div>
    </details>
  );
}
