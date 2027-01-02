import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from '../../lib/router/index.js';
import useRecordTitle from '../../hooks/useRecordTitle.js';
import { useAsyncAction } from '../../hooks/useAsyncAction';
import { useSocketResource } from '../../hooks/useSocketResource';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import useMusicVideoBlender from '../../hooks/useMusicVideoBlender.js';
import { listTrackSummaries } from '../../services/apiTracks.js';
import { listCatalogIngredientsForRef } from '../../services/apiCatalog.js';
import { ingredientPath } from '../../lib/ingredientPath.js';
import { uploadFile } from '../../services/apiMedia.js';
import {
  getCodeAnimationProject,
  codeAnimationFilmApi,
  promoteFilm,
  attachAudio,
  patchFilm,
  publishFilmShot,
  trustImportedFilmSource,
  listProductionFilmHistory,
} from '../../services/apiCodeAnimation.js';
import RecordThreadsStrip from '../threads/RecordThreadsStrip.jsx';
import BlenderFilmPanel from '../musicVideo/BlenderFilmPanel.jsx';
import FilmLivePreview from '../musicVideo/blender/FilmLivePreview.jsx';
import AlbumTrackPicker from '../music/AlbumTrackPicker';
import MediaPreview from '../media/MediaPreview.jsx';
import useHydratedPreviewRoute from '../../hooks/useHydratedPreviewRoute.js';
import { BLENDER_TAB_IDS, blenderStillPreviewItems } from '../../lib/musicVideoBlender.js';
import { buttonCls, inputCls, labelCls, primaryCls } from '../musicVideo/blender/blenderStyles.js';
import FilePickerButton from '../ui/FilePickerButton';
import OverflowMenu from '../ui/OverflowMenu';
import Pill from '../ui/Pill';
import { ArrowLeft, Download, Film, Music, Send, Trash2, Upload } from '../icons';
import { formatCount, formatDurationSec, timeAgo } from '../../lib/formatters.js';
import DeleteProductionConfirm from './DeleteProductionConfirm.jsx';
import { useAnnotationMap } from '../../hooks/useMediaAnnotations';
import { CREATIVE_ANNOTATION_KINDS, productionAnnotationKey } from '../../lib/creativeAnnotationKeys.js';
import CreativeRating from '../media/CreativeRating';

const PRODUCTION_RATING_KINDS = [CREATIVE_ANNOTATION_KINDS.production];

const api = { ...codeAnimationFilmApi, promoteFilm, attachAudio, patchFilm, publishFilmShot };

const historyPath = videoId => `/media/history?preview=${encodeURIComponent(`video:${videoId}`)}`;

const EVENTS = ['code-animation:changed'];
const NO_CATALOG_EVENTS = [];

/**
 * Title, length and soundtrack in one card. A soundtrack sets the length (its
 * analysis runs locally when attached); without one the film is silent and the
 * length is typed. No AI provider is called from here.
 */
function FilmDetails({ project, onSave, onAudio, onPickTrack, onUpload, busy }) {
  const [draft, setDraft] = useState({});
  const title = draft.title ?? project.title;
  const durationSec = draft.durationSec ?? project.film.timeline.durationSec;
  const soundtrack = project.film.audio?.filename || null;
  const dirty = title !== project.title || durationSec !== project.film.timeline.durationSec;
  return <section aria-label="Film details" className="min-w-0 rounded-lg border border-port-border bg-port-card p-3">
    <form className="grid min-w-0 items-end gap-3 grid-cols-[minmax(0,1fr)_6rem] sm:grid-cols-[minmax(0,1fr)_8rem_auto]" onSubmit={async event => { event.preventDefault(); const result = await onSave({ title,
      ...(!soundtrack ? { timeline: { durationSec, fps: project.film.settings.fps } } : {}) }); if (result) setDraft({}); }}>
      <div className="min-w-0"><label htmlFor="film-title" className={labelCls}>Title</label><input id="film-title" className={inputCls} value={title} disabled={busy} maxLength={200} required onChange={event => setDraft(current => ({ ...current, title: event.target.value }))} /></div>
      <div><label htmlFor="film-duration" className={labelCls}>Length (s)</label><input id="film-duration" type="number" min={1} max={3600} step="any" className={inputCls}
        disabled={busy || !!soundtrack} value={durationSec} onChange={event => setDraft(current => ({ ...current, durationSec: Number(event.target.value) }))} /></div>
      {dirty && <button type="submit" className={`${primaryCls} col-span-2 sm:col-span-1`} disabled={busy}>Save film details</button>}
    </form>
    <div className="mt-3 flex min-w-0 flex-wrap items-center gap-2 border-t border-port-border pt-3 text-sm">
      <Music size={16} aria-hidden="true" className="shrink-0 text-port-text-muted" />
      {soundtrack
        ? <span className="min-w-0 truncate" title={soundtrack}>{soundtrack}</span>
        : <span className="text-port-text-muted">No soundtrack: the film is silent</span>}
      <span className="ml-auto flex flex-wrap gap-2">
        <button type="button" className={buttonCls} disabled={busy} onClick={onPickTrack}>{soundtrack ? 'Change track' : 'Choose a track'}</button>
        <FilePickerButton accept="audio/*" disabled={busy} onChange={onUpload} ariaLabel="Upload and analyze soundtrack" className={buttonCls}>
          <Upload size={14} aria-hidden="true" /> Upload
        </FilePickerButton>
        {soundtrack && <button type="button" className={buttonCls} disabled={busy} onClick={() => onAudio({ source: 'none' })}>Remove soundtrack</button>}
      </span>
      {busy && <p role="status" className="w-full text-xs text-port-text-muted">Working locally…</p>}
    </div>
  </section>;
}

export default function ProductionFilm() {
  const { filmId, tab = 'shots', shotId } = useParams();
  const navigate = useNavigate();
  useSocketSubscription('code-animation');
  const resource = useSocketResource(({ signal }) => getCodeAnimationProject(filmId, { signal, silent: true }), {
    namespace: 'code-animation', events: EVENTS, resourceKey: filmId, matchesEvent: payload => payload?.id === filmId,
  });
  const catalog = useSocketResource(({ signal }) => listCatalogIngredientsForRef('production-film', filmId, { signal, silent: true }), {
    namespace: 'catalog', events: NO_CATALOG_EVENTS, resourceKey: filmId,
  });
  const history = useSocketResource(({ signal }) => listProductionFilmHistory(filmId, { signal, silent: true }), {
    namespace: 'code-animation', events: EVENTS, resourceKey: `film-history-${filmId}`, matchesEvent: payload => payload?.id === filmId,
  });
  const blender = useMusicVideoBlender(filmId, { api, socketChannel: 'code-animation:film' });
  const previewItems = useMemo(() => blenderStillPreviewItems(blender.state, path => api.musicVideoBlenderMediaUrl(filmId, path)), [blender.state, filmId]);
  const [preview, setPreview] = useHydratedPreviewRoute(previewItems);
  const openPreview = key => setPreview(previewItems.find(item => item.key === key) || null);
  const [act, busy] = useAsyncAction(async operation => operation());
  const [tracks, setTracks] = useState([]);
  const [picker, setPicker] = useState(null);
  const [promotion, setPromotion] = useState(null);
  const [trustReviewed, setTrustReviewed] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const menuRef = useRef(null);
  const ratings = useAnnotationMap({ kinds: PRODUCTION_RATING_KINDS });
  const promote = input => act(async () => {
    const result = await api.promoteFilm(filmId, input, { silent: true });
    setPromotion({ filmId, ...result });
  });
  const pickTrack = mode => act(async () => {
    const rows = await listTrackSummaries({ silent: true });
    setTracks(Array.isArray(rows) ? rows : rows?.tracks || []);
    setPicker({ filmId, mode });
  });
  const attach = input => act(async () => { resource.updateData(await api.attachAudio(filmId, input, { silent: true })); await blender.refresh(); });
  const project = resource.data;
  useRecordTitle(project?.title);
  const base = `/code-animation/production/films/${filmId}`;
  const onTabChange = next => navigate(`${base}/${next}${shotId ? `/${shotId}` : ''}`);
  if (resource.error) return <div role="alert" className="space-y-2">{resource.error.message}<button className={buttonCls} onClick={resource.refetch}>Retry film</button></div>;
  if (!project) return <p role="status">Loading film…</p>;
  if (project.kind !== 'film') return <p>This is a package project. <Link to={`/code-animation/production/${filmId}`}>Open package</Link></p>;
  const audioUrl = blender.state?.audioUrl || null;
  const hasShots = (blender.state?.manifest?.shots?.length || 0) > 0;
  const uploadSoundtrack = event => {
    const file = event.target.files?.[0];
    if (!file) return;
    return act(async () => { const upload = await uploadFile(file, file.name, { silent: true });
      resource.updateData(await api.attachAudio(filmId, { source: 'upload', filename: upload.filename }, { silent: true })); await blender.refresh(); });
  };
  const menuItems = [
    { id: 'export', label: 'Export Film bundle', icon: Download, href: `/api/code-animation/films/${encodeURIComponent(filmId)}/bundle-stream`, download: true },
    { id: 'promote', label: 'Send to Music Video', icon: Send, onSelect: () => pickTrack('promote'), disabled: busy },
    ...(project.promotedTo ? [{ id: 'mv', label: 'Open latest Music Video copy', icon: Film, to: `/music-video/${project.promotedTo}` }] : []),
    { id: 'delete', label: 'Delete production', icon: Trash2, tone: 'danger', onSelect: () => setDeleting(true), disabled: busy },
  ];
  const catalogCount = Array.isArray(catalog.data) ? catalog.data.length : null;
  const historyCount = Array.isArray(history.data) ? history.data.length : null;
  return <div className="min-w-0 space-y-3">
    <header className="space-y-1">
      <Link to="/code-animation/production" className="inline-flex items-center gap-1 text-sm text-port-accent"><ArrowLeft size={14} aria-hidden="true" /> Productions</Link>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h2 className="min-w-0 truncate text-lg font-semibold">{project.title}</h2>
        <Pill size="sm" tone="accent">Film</Pill>
        <span className="text-xs text-port-text-muted">{formatDurationSec(project.film.timeline.durationSec)}</span>
        <CreativeRating annotationKey={productionAnnotationKey(filmId)} annotations={ratings.annotations}
          onUpdate={ratings.updateAnnotation} label={project.title || 'this film'} />
        <span className="ml-auto flex items-center gap-2">
          <RecordThreadsStrip kind="code-animation-film" id={filmId} label={project.title} />
          <OverflowMenu label="Film actions" items={menuItems} triggerRef={menuRef} />
        </span>
      </div>
      {deleting && <DeleteProductionConfirm id={filmId} title={project.title} returnFocusRef={menuRef} onCancel={() => setDeleting(false)} />}
    </header>
    {project.film.importedCodeInert && <div className="space-y-2 rounded border border-port-warning p-3 text-sm">
      <p>Imported source is inert. Review its files before trusting them. Once trusted, a later sync or render can execute them with local access.</p>
      <label><input type="checkbox" checked={trustReviewed} onChange={event => setTrustReviewed(event.target.checked)} /> I reviewed this source and trust it to run locally.</label>
      <button type="button" className={buttonCls} disabled={busy || !trustReviewed} onClick={() => act(async () => {
        const saved = await trustImportedFilmSource(filmId, { silent: true }); resource.updateData(saved); setTrustReviewed(false); await blender.refresh();
      })}>Trust imported source</button>
    </div>}
    {project.bundleImport && <p className="text-xs text-port-text-muted">External project links are retained as source provenance. Source references to files outside the workspace need review before rerendering.</p>}
    {promotion?.filmId === filmId && <div role="status" className="space-y-1 rounded border border-port-accent/40 p-3 text-sm">
      <Link className="text-port-accent" to={`/music-video/${promotion.project.id}`}>Open {promotion.project.name} in Music Video</Link>
      <p>The copy needs song analysis and a shot sync. Sending starts no jobs.</p>
      {promotion.coverageProblems.length > 0 && <ul className="list-disc pl-5">{promotion.coverageProblems.map(problem => <li key={problem}>{problem}</li>)}</ul>}
    </div>}
    <FilmDetails key={`details-${filmId}`} project={project} busy={busy} onPickTrack={() => pickTrack('attach')} onUpload={uploadSoundtrack}
      onSave={input => act(async () => { const saved = await api.patchFilm(filmId, input, { silent: true }); resource.updateData(saved); await blender.refresh(); return saved; })} onAudio={attach} />
    {hasShots && <FilmLivePreview key={`preview-${filmId}`} state={blender.state} durationSec={project.film.timeline.durationSec} audioUrl={audioUrl} mediaUrl={path => api.musicVideoBlenderMediaUrl(filmId, path)} />}
    <BlenderFilmPanel api={api} standalone tab={BLENDER_TAB_IDS.includes(tab) ? tab : 'shots'} onTabChange={onTabChange} shotId={shotId || ''}
      onShotChange={id => navigate(`${base}/shots/${id}`)} board={{ project: { ...project, audioAnalysis: project.film.analysis }, blender, audioUrl, openPreview }} />
    {blender.state?.finalStale && <p className="text-xs text-port-warning">The accepted output is behind the current film. Render current finals and assemble again to replace it.</p>}
    {blender.state?.acceptedOutput && <p className="text-sm"><Link to={historyPath(blender.state.acceptedOutput.videoId)} className="text-port-accent">Open the final in Media History</Link></p>}
    <div className="grid min-w-0 grid-cols-1 gap-3 md:grid-cols-2">
      <details className="min-w-0 rounded border border-port-border p-3 text-sm">
        <summary className="cursor-pointer">Linked Catalog items{catalogCount != null ? ` (${formatCount(catalogCount)})` : ''}</summary>
        {catalog.error && <p role="alert">Could not load linked Catalog items.</p>}
        {catalogCount === 0 && <p className="mt-2 text-port-text-muted">No linked Catalog items.</p>}
        <ul className="mt-2 space-y-1">{(catalog.data || []).map(({ ingredient, role }) => <li key={`${ingredient.id}-${role}`}>
          <Link className="text-port-accent" to={ingredientPath(ingredient)}>{ingredient.name}</Link> · {role}
        </li>)}</ul>
        {project.bundleImport?.catalogReport?.some(item => item.metadataMismatch || item.referenceMismatch) && <p className="text-port-warning">Some linked Catalog records or reference images differ from the source. The packaged source media is retained for review before rerendering.</p>}
      </details>
      <details className="min-w-0 rounded border border-port-border p-3 text-sm">
        <summary className="cursor-pointer">Film video history{historyCount != null ? ` (${formatCount(historyCount)})` : ''}</summary>
        {history.error && <p role="alert">Could not load Film video history.</p>}
        {historyCount === 0 && <p className="mt-2 text-port-text-muted">No published Film videos.</p>}
        <ul className="mt-2 space-y-1">{(history.data || []).map(item => <li key={item.id}><Link className="text-port-accent" to={historyPath(item.id)}>{item.prompt || 'Film video'}</Link> · {item.createdAt ? timeAgo(item.createdAt) : 'Date unknown'}</li>)}</ul>
      </details>
    </div>
    <MediaPreview preview={preview} setPreview={setPreview} items={previewItems} />
    <AlbumTrackPicker open={picker?.filmId === filmId} tracks={tracks.filter(track => track.audioFilename)} single
      title={picker?.mode === 'promote' ? 'Send to Music Video' : 'Attach soundtrack'} onClose={() => setPicker(null)}
      onAdd={selected => picker.mode === 'promote' ? promote({ trackId: selected[0].id }) : attach({ source: 'track', trackId: selected[0].id })} />
  </div>;
}
