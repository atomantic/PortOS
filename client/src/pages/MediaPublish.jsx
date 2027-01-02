import { useEffect, useRef, useState } from 'react';
import { TIMELINE_NAME_MAX } from '../../../server/lib/video/videoTimelineConstraints.js';
import { releaseFrameMedia } from '../../../server/lib/musicVideo/musicVideoPublishExports.js';
import { Link, useParams } from '../lib/router/index.js';
import { formatDateTime, formatDurationSec } from '../lib/formatters.js';
import { useSocketResource } from '../hooks/useSocketResource.js';
import useUserTimezone from '../hooks/useUserTimezone.js';
import { carryEarlierMediaRelease, getMediaRelease, listMediaReleases, acknowledgeFilmPartialFill, selectFilmRelease, updateFilmReleaseRender, setMediaReleaseArchived, setMediaReleaseName } from '../services/apiImageVideo.js';
import ListLoadError from '../components/ui/ListLoadError.jsx';
import { ArrowRight, Check, Film } from '../components/icons';
import { isHttpUrl } from '../lib/urlNormalize.js';
import { PUBLISH_TARGETS } from '../components/musicVideo/publish/PublishPostingPanel.jsx';
import ReleaseNativeRenders from '../components/mediaPublish/ReleaseNativeRenders.jsx';
import MediaPublishManager from '../components/mediaPublish/MediaPublishManager.jsx';
import useMusicVideoPublishing from '../components/musicVideo/hooks/useMusicVideoPublishing.js';
import useMusicVideoPublishKit from '../components/musicVideo/stages/useMusicVideoPublishKit.js';

const DETAIL_EVENTS = ['media-publish:changed', 'video-timeline:changed', 'media:history:changed', 'writers-room:work-changed', 'writers-room:film-cuts'];
const LIST_EVENTS = DETAIL_EVENTS;
const sourceLabel = source => source.kind === 'film' ? 'Film' : 'Timeline';

function renderFrameLabel(media) {
  const { width, height } = media || {};
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return 'Aspect ratio unknown';
  // Use the exact ratio, not a nearby preset: near-square landscape is not square.
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a} · ${width} × ${height}`;
}

const RELEASE_STATUS = {
  complete: 'Complete', 'in-progress': 'In progress', 'not-started': 'Not started',
  'no-targets': 'No destinations included', unknown: 'Destination settings unavailable',
};

function ReleaseProgress({ progress }) {
  const { status = 'unknown', included, posted = [], done } = progress || {};
  const receipts = new Map(posted.map(post => [post.target, post]));
  const targets = PUBLISH_TARGETS.filter(({ target }) => receipts.has(target) || included?.includes(target));
  return (
    <div className="mt-2 space-y-1.5">
      <p className="flex flex-wrap items-center gap-2 text-xs">
        <span className={status === 'complete' ? 'font-medium text-port-success' : 'font-medium'}>{RELEASE_STATUS[status]}</span>
        {included?.length > 0 && <span className="text-port-text-muted">{done} of {included.length} included posted</span>}
      </p>
      {targets.length > 0 && <ul aria-label="Release destinations" className="flex flex-wrap gap-1.5">
        {targets.map(({ target, label }) => {
          const receipt = receipts.get(target);
          const excluded = receipt && included && !included.includes(target);
          const description = receipt ? excluded ? 'Posted · not currently included' : 'Posted' : 'To do';
          const chip = <>{receipt && <Check size={12} aria-hidden="true" />}{label}<span className="sr-only"> · {description}</span>{excluded && <span aria-hidden="true"> · excluded</span>}</>;
          const style = `inline-flex max-w-full items-center gap-1 rounded border px-2 py-1 text-xs ${receipt ? 'border-port-success/30 text-port-success' : 'border-port-border text-port-text-muted'}`;
          return <li key={target}>{receipt && isHttpUrl(receipt.url)
            ? <a href={receipt.url} target="_blank" rel="noreferrer" className={`${style} hover:underline`}>{chip}</a>
            : <span className={style}>{chip}</span>}</li>;
        })}
      </ul>}
    </div>
  );
}

function ReleasePreview({ thumbnail }) {
  const [failed, setFailed] = useState(false);
  const hasPreview = thumbnail && !failed;
  return (
    <div className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-port-bg text-port-text-muted">
      {hasPreview ? <img alt="" loading="lazy" decoding="async" className="h-full w-full object-contain"
        src={`/data/video-thumbnails/${encodeURIComponent(thumbnail)}`} onError={() => setFailed(true)} />
        : <span className="flex items-center gap-2 text-xs"><Film size={18} aria-hidden="true" />No preview</span>}
    </div>
  );
}

function ReleaseIndex({ timeZone }) {
  const [offset, setOffset] = useState(0);
  const [view, setView] = useState('active');
  const archived = view === 'archived';
  const [search, setSearch] = useState('');
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(null);
  const { data, loading, error, refetch, updateData } = useSocketResource(
    ({ signal }) => listMediaReleases(offset, { view, search, signal, silent: true }),
    { events: LIST_EVENTS, resourceKey: `${view}:${offset}:${search}`, coalesceMs: 150 },
  );
  // Realtime completion or an archive can shrink the last page. Clamp against
  // the total rather than a captured row list that may already have changed.
  useEffect(() => {
    if (!busy && data && offset > 0 && offset >= data.total) {
      setOffset(Math.max(0, Math.floor((data.total - 1) / data.limit) * data.limit));
    }
  }, [busy, data, offset]);
  const changeArchive = async (id, source) => {
    setBusy(id);
    try {
      await setMediaReleaseArchived(id, !archived, { source: { timelineId: source.timelineId, filename: source.filename } });
      updateData(current => current && current.items.some(item => item.id === id)
        ? { ...current, items: current.items.filter(item => item.id !== id), total: Math.max(0, current.total - 1) }
        : current, { reconcilePending: true });
      await refetch();
    } catch { /* request reports failures; do not remove the row */ }
    finally { setBusy(null); }
  };
  return (
    <div className="@container w-full min-w-0 space-y-4 text-sm">
      <h2 className="text-lg font-semibold">Media Publish</h2>
      <p className="text-port-text-muted">Prepare a finished render or resume a saved release. Completed releases have posted to every included destination. Archived releases keep their renders, drafts and posted links.</p>
      <nav aria-label="Open an editor" className="flex flex-wrap gap-4 text-port-accent">
        <Link to="/film">Film</Link>
        <Link to="/media/timeline">Timeline</Link>
        <Link to="/music-video/publish">Music Video Publish</Link>
      </nav>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div aria-label="Release view" className="flex flex-wrap gap-2">
          {[['active', 'Active'], ['unprepared', 'Unprepared'], ['completed', 'Completed'], ['archived', 'Archived']].map(([value, label]) => <button key={value} type="button" aria-pressed={view === value}
            disabled={!!busy} className={`port-btn ${view === value ? 'port-btn-primary' : 'port-btn-secondary'}`}
            onClick={() => { setView(value); setOffset(0); }}>{label}</button>)}
        </div>
        <form className="flex min-w-0 flex-wrap items-end gap-2" onSubmit={event => {
          event.preventDefault();
          setSearch(draft.trim());
          setOffset(0);
        }}>
          <div className="min-w-0 flex-1">
            <label htmlFor="release-search" className="sr-only">Search releases</label>
            <input type="search" id="release-search" maxLength={120} value={draft} placeholder="Search releases" disabled={!!busy}
              onChange={event => { setDraft(event.target.value); if (!event.target.value) { setOffset(0); setSearch(''); } }}
              className="min-w-0 w-full rounded border border-port-border bg-port-bg px-3 py-2" />
          </div>
          <button type="submit" disabled={!!busy} className="port-btn port-btn-secondary">Search</button>
        </form>
      </div>
      {error && <ListLoadError what="releases" error={error} onRetry={refetch} retrying={loading} />}
      {loading && !data && <p role="status">Loading renders…</p>}
      {data && !data.items.length && <p>{offset ? 'No more renders on this page.' : search ? 'No releases match your search.' : archived ? 'No archived releases.' : view === 'completed' ? 'No completed releases. Post to every included destination to complete a release.' : view === 'unprepared' ? 'No unprepared renders. Render an MP4 in Film or Timeline to start a release.' : 'No active releases. Prepare a render in Unprepared or restore an archived release.'}</p>}
      {data && data.items.length > 0 && (
        <ul className="grid grid-cols-1 gap-4 @[36rem]:grid-cols-2 @[58rem]:grid-cols-3 @[79rem]:grid-cols-4 @[100rem]:grid-cols-5">
          {data.items.map(({ id, source, name, older, started, progress, unavailable, thumbnail, renderMedia, filmVersion, historical }) => (
            <li key={id} className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-port-border bg-port-card">
              <ReleasePreview key={thumbnail} thumbnail={thumbnail} />
              <div className="flex flex-1 flex-col gap-2 p-3">
                <div className="flex flex-wrap items-start gap-2">
                  <div className="min-w-0 grow basis-40">
                    {unavailable && !filmVersion ? <span className="block break-words font-medium">{name}</span>
                      : <Link to={`/media/publish/${encodeURIComponent(id)}`} className="flex items-center gap-2 hover:text-port-accent">
                        <span className="min-w-0 flex-1 break-words font-medium">{name}</span>
                        <span className="shrink-0 text-xs text-port-accent">{started ? 'Resume' : 'Prepare'}</span>
                        <ArrowRight size={16} aria-hidden="true" />
                      </Link>}
                    <p className="text-xs text-port-text-muted">{sourceLabel(source)} · {formatDateTime(source.renderedAt, undefined, { timeZone })}{(filmVersion ? filmVersion.state !== 'current' : older) && ' · Earlier render'}{!started && ' · Unprepared render'}{unavailable && ' · Original render unavailable'}</p>
                  </div>
                  <button type="button" disabled={!!busy} className="port-btn port-btn-secondary"
                    aria-label={`${archived ? 'Restore' : 'Archive'} ${name}`} onClick={() => changeArchive(id, source)}>{busy === id ? 'Saving…' : archived ? 'Restore' : 'Archive'}</button>
                </div>
                {(renderMedia?.durationSec > 0 || renderMedia?.width > 0 && renderMedia?.height > 0) && (
                  <p className="text-xs text-port-text-muted">{[
                    renderMedia.durationSec > 0 && formatDurationSec(renderMedia.durationSec),
                    renderMedia.width > 0 && renderMedia.height > 0 && `${renderMedia.width} × ${renderMedia.height}`,
                  ].filter(Boolean).join(' · ')}</p>
                )}
                {filmVersion && filmVersion.state !== 'current' && <p className="text-xs text-port-warning">Current Film render required before publishing.</p>}
                {!!historical?.length && <p className="text-xs text-port-text-muted">{historical.length} historical release records retained</p>}
                <ReleaseProgress progress={progress} />
              </div>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-3">
        {offset > 0 && <button className="port-btn port-btn-secondary" type="button" disabled={!!busy} onClick={() => setOffset(Math.max(0, offset - 25))}>Previous</button>}
        {data && offset + data.limit < data.total && <button className="port-btn port-btn-secondary" type="button" disabled={!!busy} onClick={() => setOffset(offset + data.limit)}>Next</button>}
      </div>
    </div>
  );
}

function ReleaseName({ project, replaceProject }) {
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const input = useRef(null);
  const renameButton = useRef(null);
  const editing = draft !== null;
  const name = draft?.trim();
  const close = () => { setDraft(null); };
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);
  const save = async event => {
    event.preventDefault();
    if (!name || name.length > TIMELINE_NAME_MAX || saving) return;
    if (name === project.name) { close(); return; }
    setSaving(true);
    try {
      const { timelineId, filename } = project.source;
      const saved = await setMediaReleaseName(project.id, name, { source: { timelineId, filename } });
      replaceProject(current => current && { ...current, name: saved.name }, { reconcilePending: true });
      close();
    } catch { /* request reports the failure; leave the draft available to retry */ }
    finally { setSaving(false); }
  };
  const returnFocus = useRef(false);
  useEffect(() => {
    if (!editing && returnFocus.current) {
      returnFocus.current = false;
      renameButton.current?.focus();
    }
  }, [editing]);
  return editing ? (
    <form className="min-w-0 space-y-2" onSubmit={save}>
      <label htmlFor="release-name" className="block text-xs font-medium">Publish title</label>
      <input ref={input} id="release-name" value={draft} maxLength={TIMELINE_NAME_MAX} disabled={saving}
        className="w-full min-w-0 rounded border border-port-border bg-port-bg px-2 py-2 text-base" onChange={event => setDraft(event.target.value)} />
      <p className="text-xs text-port-text-muted">Names this release and future draft copy. The original film, render and existing posts stay unchanged.</p>
      <div className="flex flex-wrap gap-2">
        <button type="submit" className="port-btn port-btn-primary" disabled={!name || saving}>{saving ? 'Saving…' : 'Save title'}</button>
        <button type="button" className="port-btn port-btn-secondary" disabled={saving} onClick={close}>Cancel</button>
      </div>
    </form>
  ) : (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <h2 className="min-w-0 break-words text-lg font-semibold">{project.name}</h2>
      <button ref={renameButton} type="button" className="port-btn port-btn-secondary" onClick={() => { returnFocus.current = true; setDraft(project.name || ''); }}>Rename release</button>
    </div>
  );
}

function HistoricalReleaseKit({ record, timeZone }) {
  return <div className="py-2 space-y-1">
    <p className="font-medium">{record.name} · {formatDateTime(record.source.renderedAt, undefined, { timeZone })}</p>
    <p className="text-xs break-all">{record.source.filename}</p>
    {Object.entries(record.publishKit?.posts || {}).filter(([, receipt]) => receipt.url || receipt.postedAt).map(([target, receipt]) => <p key={target} className="text-xs">{target}: {isHttpUrl(receipt.url) ? <a className="text-port-accent" href={receipt.url} target="_blank" rel="noreferrer">Posted link</a> : 'Done'} {receipt.reception || ''} {receipt.notes || ''}</p>)}
    {record.publishKit?.postHistory?.map(({ target, receipt }, index) => <p key={`${target}:${index}`} className="text-xs">Earlier {target}: {isHttpUrl(receipt.url) ? <a className="text-port-accent" href={receipt.url} target="_blank" rel="noreferrer">Posted link</a> : 'Done'}</p>)}
    <details><summary className="cursor-pointer text-xs">Saved draft copy and files</summary>
      {Object.entries(record.publishKit?.copy ?? {}).map(([target, copy]) => <div key={target} className="space-y-1 text-xs">
        <p className="font-medium">{target}</p>
        {Object.entries(copy || {}).map(([key, value]) => <p key={key} className="whitespace-pre-wrap break-words"><span className="text-port-text-muted">{key}: </span>{Array.isArray(value) ? value.join(', ') : String(value ?? '')}</p>)}
      </div>)}
      {record.publishKit?.exports?.map(file => <p key={file.filename} className="text-xs break-all">{file.label || file.kind}: {file.filename}</p>)}
      {[['Cover art', record.publishKit?.coverArt?.filename], ['YouTube thumbnail', record.publishKit?.youtubeThumbnail?.filename]]
        .filter(([, filename]) => typeof filename === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_. -]*\.(?:png|jpe?g|webp|avif)$/i.test(filename))
        .map(([label, filename]) => <div key={label} className="text-xs space-y-1">
          <img className="max-w-40 max-h-28 object-contain rounded" loading="lazy" alt={label} src={`/data/video-thumbnails/${encodeURIComponent(filename)}`} />
          <a href={`/data/video-thumbnails/${encodeURIComponent(filename)}`} download className="text-port-accent">Download {label}</a>
        </div>)}
    </details>
  </div>;
}

function FilmReleaseStatus({ project, reload, publishing, timeZone }) {
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [candidateId, setCandidateId] = useState(null);
  const [partialConfirm, setPartialConfirm] = useState(null);
  const version = project.filmVersion;
  if (!version) return null;
  const perform = async action => {
    setBusy(true);
    try { await action(); setConfirm(false); await reload(); }
    catch { /* the request reports failure */ }
    finally { setBusy(false); }
  };
  const isActive = version.canonicalId === project.id;
  const selectedCandidate = version.currentRenders?.find(render => render.releaseId === (candidateId || version.latestReleaseId));
  return (
    <section className="rounded-lg border border-port-border bg-port-card p-3 space-y-2 text-sm" aria-label="Film release version">
      <p className={version.canPublish ? 'text-port-success font-medium' : 'text-port-warning font-medium'}>{version.canPublish ? 'Current Film version' : version.conflict ? 'Choose the single active Film release' : !isActive ? 'Historical Film release · read only' : 'Current Film render required'}</p>
      {!version.canPublish && <p className="text-xs text-port-text-muted">This record names its exact rendered file. Publishing and new preparations are blocked until the latest saved Film version is rendered and deliberately selected.</p>}
      {project.source.workId && <Link className="text-port-accent" to={`/film/${encodeURIComponent(project.source.workId)}`}>Open Film to review or render latest</Link>}
      {version.conflict && project.source.chapterId == null && <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => perform(() => selectFilmRelease(project.id))}>Keep this release active</button>}
      {!version.canPublish && Object.keys(publishing?.drafts || {}).map((target) => (
        <div key={target} className="flex items-center gap-2 text-xs">
          <span>{target} has an earlier draft. Review or discard it before updating the release.</span>
          <button type="button" className="port-btn port-btn-secondary" disabled={!!publishing.busy[target]} onClick={() => publishing.discard(target)}>Discard {target} draft</button>
        </div>
      ))}
      {!version.canPublish && (project.partialReleaseFills || []).map(target => (
        <div key={target} className="space-y-1 text-xs">
          <p>{target} may still have a private upload from this render. Resolve it at the destination first; PortOS will not delete it.</p>
          {partialConfirm === target ? <div className="flex flex-wrap gap-2">
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => perform(() => acknowledgeFilmPartialFill(project.id, { target, expectedRenderHistoryId: project.renderHistoryId }))}>I resolved that private upload</button>
            <button type="button" className="port-btn port-btn-secondary" onClick={() => setPartialConfirm(null)}>Cancel</button>
          </div> : <button type="button" className="port-btn port-btn-secondary" onClick={() => setPartialConfirm(target)}>Resolve partial upload…</button>}
        </div>
      ))}
      {!version.conflict && !isActive && version.canonicalId && <Link className="port-btn port-btn-secondary" to={`/media/publish/${encodeURIComponent(version.canonicalId)}`}>Open active release</Link>}
      {!version.conflict && isActive && version.state === 'earlier' && version.latestReleaseId && (
        <div className="space-y-2">
          <p className="text-xs text-port-text-muted">Latest export: {version.latestFilename} · {formatDateTime(version.latestRenderedAt, undefined, { timeZone })}</p>
          {version.currentRenders?.length > 1 && <label className="block text-xs">Current full-film render
            <select className="w-full bg-port-bg border border-port-border rounded p-2" value={candidateId || version.latestReleaseId} onChange={event => { setCandidateId(event.target.value); setConfirm(false); }}>
              {version.currentRenders.map(render => <option key={render.releaseId} value={render.releaseId}>{render.width} × {render.height} · {render.filename}</option>)}
            </select>
          </label>}
          {selectedCandidate && <video controls playsInline preload="metadata" aria-label="Current Film candidate" className="max-h-52 w-full max-w-md object-contain rounded bg-port-bg" src={`/data/videos/${encodeURIComponent(selectedCandidate.filename)}`} />}
          {confirm ? <div className="space-y-2">
            <p>Keep all prior drafts, artwork and posted receipts in version history, then start a new kit for the exact current render?</p>
            <button type="button" className="port-btn port-btn-primary" disabled={busy || !selectedCandidate} onClick={() => perform(() => { const { timelineId, filename, renderedAt, timelineCutHash, width, height } = selectedCandidate; return updateFilmReleaseRender(project.id, { expectedRenderHistoryId: project.renderHistoryId, latestReleaseId: selectedCandidate.releaseId, expected: { timelineId, filename, renderedAt, timelineCutHash, width, height } }); })}>Confirm current render</button>
            <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={() => setConfirm(false)}>Cancel</button>
          </div> : <button type="button" className="port-btn port-btn-primary" disabled={busy} onClick={() => setConfirm(true)}>Use latest Film render</button>}
        </div>
      )}
      {!version.canPublish && project.publishKit && <details>
        <summary className="cursor-pointer">This render’s saved draft and receipts</summary>
        <HistoricalReleaseKit record={project} timeZone={timeZone} />
      </details>}
      {(version.historical?.length > 0 || project.versionHistory?.length > 0) && <details>
        <summary className="cursor-pointer">Earlier releases and receipts</summary>
        {version.historical?.map(record => <div key={record.id} className="py-2">
          <Link className="text-port-accent" to={`/media/publish/${encodeURIComponent(record.id)}`}>{record.name} · {formatDateTime(record.source.renderedAt, undefined, { timeZone })}</Link>
        </div>)}
        {project.versionHistory?.map(record => <HistoricalReleaseKit key={record.renderHistoryId} record={record} timeZone={timeZone} />)}
      </details>}
    </section>
  );
}

function ReleaseEditor({ project, replaceProject, reload, timeZone }) {
  const { source, earlierRelease } = project;
  const [carrying, setCarrying] = useState(false);
  // The panels seed their form fields once, so filling the release remounts them.
  const [carries, setCarries] = useState(0);
  const carry = async () => {
    setCarrying(true);
    try {
      replaceProject(await carryEarlierMediaRelease(project.id, ...project.filmVersion ? [{ headers: { 'x-portos-release-render': project.renderHistoryId } }] : []));
      setCarries(count => count + 1);
    } catch { /* request reports the refusal */ }
    finally { setCarrying(false); }
  };
  const frameMedia = releaseFrameMedia(project);
  const publishing = useMusicVideoPublishing({ project, replaceProject });
  const publishKit = useMusicVideoPublishKit({ project, replaceProject, reloadProject: getMediaRelease });
  return (
    <>
      <header className="flex flex-wrap items-center gap-4 rounded-lg border border-port-border bg-port-card p-3">
        {!project.sourceUnavailable && <video controls playsInline preload="metadata" aria-label="Release master" className="aspect-video w-full max-w-56 rounded bg-port-bg"
          src={`/data/videos/${encodeURIComponent(source.filename)}`} />}
        <div className="min-w-0 flex-1 basis-56 space-y-2 text-sm">
          <ReleaseName project={project} replaceProject={replaceProject} />
          <p className="text-port-text-muted">{sourceLabel(source)} · {formatDurationSec(frameMedia.durationSec ?? project.audioAnalysis.durationSec)} · {renderFrameLabel(frameMedia)} · Rendered {formatDateTime(source.renderedAt, undefined, { timeZone })}</p>
          <p className="break-all text-xs text-port-text-muted">{source.filename}</p>
          {project.sourceUnavailable && <p className="text-xs text-port-warning">The saved render file is unavailable. Earlier receipts stay here; render the Film again for a new MP4.</p>}
          <div className="flex flex-wrap gap-4 text-port-accent">
            {!source.timelineMissing && <Link to={`/media/timeline/${encodeURIComponent(source.timelineId)}`}>Open timeline</Link>}
            {source.workId && <Link to={`/film/${encodeURIComponent(source.workId)}`}>Open film</Link>}
          </div>
        </div>
      </header>
      <FilmReleaseStatus project={project} reload={reload} publishing={publishing} timeZone={timeZone} />
      {project.filmVersion && !project.filmVersion.conflict && project.filmVersion.canonicalId === project.id && <ReleaseNativeRenders project={project} replaceProject={replaceProject} timeZone={timeZone} />}
      {(!project.filmVersion || project.filmVersion.canPublish) && earlierRelease && (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-port-border bg-port-card p-3 text-sm">
          <button type="button" disabled={carrying} onClick={carry} className="port-btn port-btn-secondary">
            {carrying ? 'Copying…' : 'Use text and artwork from the last release'}
          </button>
          <p className="min-w-0 break-words text-port-text-muted">{earlierRelease.name} · Rendered {formatDateTime(earlierRelease.renderedAt, undefined, { timeZone })}. Posted links and done marks stay with it.</p>
        </div>
      )}
      {(!project.filmVersion || project.filmVersion.canPublish) && <MediaPublishManager key={`${carries}:${project.renderHistoryId}`} board={{ project, replaceProject, publishing, publishKit }} />}
    </>
  );
}

function ReleaseDetail({ id, timeZone }) {
  const { data, error, loading, refetch, updateData } = useSocketResource(
    ({ signal }) => getMediaRelease(id, { signal, silent: true }),
    { events: DETAIL_EVENTS, resourceKey: id, coalesceMs: 150 },
  );
  return (
    <div className="mx-auto max-w-[106rem] space-y-3">
      <Link to="/media/publish" className="text-sm text-port-accent">All releases</Link>
      {error && <ListLoadError what="this render" error={error} onRetry={refetch} retrying={loading} />}
      {loading && !data && <p role="status">Loading release…</p>}
      {data && <ReleaseEditor key={`${data.id}:${data.renderHistoryId}`} project={data} replaceProject={updateData} reload={refetch} timeZone={timeZone} />}
    </div>
  );
}

export default function MediaPublish() {
  const { releaseId } = useParams();
  const timeZone = useUserTimezone();
  return releaseId ? <ReleaseDetail id={releaseId} key={releaseId} timeZone={timeZone} /> : <ReleaseIndex timeZone={timeZone} />;
}
