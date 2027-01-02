import MediaImage from '../components/MediaImage';
import ConfirmButtonPair from '../components/ui/ConfirmButtonPair';
import FilmRenderCleanup from '../components/film/FilmRenderCleanup.jsx';
import useConfirmDelete from '../hooks/useConfirmDelete';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useSearchParams } from '../lib/router/index.js';
import { Plus, Film, Trash2, Clock, Copy, Settings as SettingsIcon } from '../components/icons';
import TimelineDuplicate from '../components/videoTimeline/TimelineDuplicate.jsx';
import MediaSettingsDrawer from '../components/settings/MediaSettingsDrawer';
import PageSkeleton from '../components/ui/PageSkeleton';
import ListLoadError from '../components/ui/ListLoadError';
import toast from '../components/ui/Toast';
import { useSocketResource } from '../hooks/useSocketResource.js';
import useListResource from '../hooks/useListResource';
import {
  listTimelineProjects,
  getVideoHistoryByIds,
  createTimelineProject,
  earlierTimelineExports,
  timelineStorage,
  deleteTimelineProject,
} from '../services/apiImageVideo.js';
import { focusGroup } from '../lib/a11yKeyboard';
import { formatBytes, formatDateTime, formatDurationSec, plural, timeAgo } from '../lib/formatters';
import { firstProjectClipId, projectSummary } from '../lib/videoTimelineModel';

const loadTimelineProjects = () => listTimelineProjects({ view: 'summary', silent: true });

const EXPORT_EVENTS = ['media:history:changed', 'writers-room:film-cuts', 'media-publish:changed'];

function EarlierExports() {
  const [offset, setOffset] = useState(0);
  const { data, loading, error, refetch } = useSocketResource(
    ({ signal }) => earlierTimelineExports(offset, { signal, silent: true }),
    { events: EXPORT_EVENTS, resourceKey: offset, coalesceMs: 150 },
  );
  if (error) return <ListLoadError what="earlier exports" error={error} onRetry={refetch} retrying={loading} />;
  if (!data) return <p role="status">Checking earlier exports…</p>;
  return (
    <section className="rounded-lg border border-port-border p-3 text-sm space-y-2">
      <h2 className="font-semibold">{plural(data.total, 'earlier export')} · {formatBytes(data.bytes)}</h2>
      <p className="text-port-text-muted">Includes MP4s kept after timeline deletion. Open a file in Media History to review its uses before removing it.</p>
      <ul className="divide-y divide-port-border max-h-72 overflow-y-auto">
        {data.items.map(item => <li key={item.id} className="py-2 break-words">
          <Link className="text-port-accent" to={`/media/history?preview=video%3A${encodeURIComponent(item.id)}`}>{item.name}</Link>
          <p className="text-xs text-port-text-muted">{[item.missingTimeline ? 'No timeline' : 'Earlier render', formatDateTime(item.at),
            item.bytes == null ? 'Unavailable locally' : formatBytes(item.bytes), ...item.reasons].join(' · ')}</p>
        </li>)}
      </ul>
      {offset > 0 && <button type="button" className="port-studio-btn" onClick={() => setOffset(Math.max(0, offset - data.limit))}>Previous</button>}
      {offset + data.limit < data.total && <button type="button" className="port-studio-btn" onClick={() => setOffset(offset + data.limit)}>Next</button>}
    </section>
  );
}

function DeleteTimeline({ project, onDelete, onCancel }) {
  const [inventory, setInventory] = useState(null);
  const [keep, setKeep] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    timelineStorage(project.id, { silent: true, signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) setInventory(result); })
      .catch(() => { if (!controller.signal.aborted) setInventory({ error: true }); });
    return () => controller.abort();
  }, [project.id]);
  const rows = inventory?.rows ?? [];
  const removable = rows.filter(row => !row.reason);
  // "Move to Film" owners use a reserved id namespace (server/lib/film/timelineImportIdentity.js).
  const adopted = !!project.filmWorkId?.startsWith('wr-work-f11e-');
  return (
    <div className="basis-full min-w-0 space-y-2 text-xs">
      {!inventory && <p role="status">Checking exports…</p>}
      {inventory?.error && <p role="alert">Could not verify exports. Cancel and try again.</p>}
      {!!rows.length && (
        <>
          <details>
            <summary className="cursor-pointer">Move {plural(keep ? 0 : removable.length, 'MP4')} to Trash · {formatBytes(keep ? 0 : removable.reduce((sum, row) => sum + row.bytes, 0))} · Keep {keep ? rows.length : rows.length - removable.length}</summary>
            <ul className="max-h-48 overflow-y-auto">{rows.map(row => <li key={row.id} className="break-all">{row.filename} · {formatBytes(row.bytes)} · {row.reason || (keep ? 'Keep' : 'Trash')}</li>)}</ul>
          </details>
          {!!removable.length && <label className="flex gap-2"><input type="checkbox" checked={keep} onChange={event => setKeep(event.target.checked)} />Keep all exports</label>}
          <p>{adopted ? 'Source footage stays in your library.' : 'Source footage and Film versions stay in your library.'}</p>
        </>
      )}
      {adopted && <p>This also removes its Film from the Film library.</p>}
      <ConfirmButtonPair prompt="Delete project?" ariaLabel={`Delete project ${project.name}?`}
        confirmDisabled={!inventory?.preview} onConfirm={() => onDelete(keep ? undefined : inventory.preview)} onCancel={onCancel} className="flex-wrap" />
    </div>
  );
}

export default function VideoTimeline() {
  const { isConfirming, requestDelete, cancelDelete, confirmDelete } = useConfirmDelete();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const settingsOpen = searchParams.get('settings') === '1';
  const openSettings = () => setSearchParams(prev => { const next = new URLSearchParams(prev); next.set('settings', '1'); return next; }, { preserveScroll: true });
  const closeSettings = () => setSearchParams(prev => { const next = new URLSearchParams(prev); next.delete('settings'); return next; }, { replace: true, stepBack: true });
  const projectsResource = useListResource(loadTimelineProjects);
  const {
    items: allProjects, state: projectsState, error: projectsError, retry: retryProjects, setItems: setProjects,
  } = projectsResource;
  const [storageOpen, setStorageOpen] = useState(false);
  const showFilm = searchParams.get('film') === '1';
  const projects = useMemo(() => allProjects.filter(item => showFilm || !item.filmWorkId || item.independent), [allProjects, showFilm]);
  const firstClipIds = useMemo(() => [...new Set(projects.map(firstProjectClipId).filter(Boolean))], [projects]);
  const loadThumbnailClips = useCallback(() => getVideoHistoryByIds(firstClipIds, { silent: true }), [firstClipIds]);
  const thumbnails = useListResource(loadThumbnailClips, { enabled: firstClipIds.length > 0 });
  const {
    items: thumbnailClips, state: thumbnailsState, error: thumbnailsError, retry: retryThumbnails,
  } = thumbnails;
  const loading = projectsState === 'loading';
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');

  const handleCreate = async (e) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    const created = await createTimelineProject(trimmed, { silent: true }).catch((err) => {
      toast.error(`Failed to create: ${err.message}`);
      return null;
    });
    setCreating(false);
    if (created) {
      setName('');
      navigate(`/media/timeline/${created.id}`);
    }
  };

  const listRef = useRef(null);
  const handleDelete = async (project, preview) => {
    focusGroup(listRef.current);
    setProjects((prev) => prev.filter((p) => p.id !== project.id));
    await deleteTimelineProject(project.id, { silent: true, preview }).catch((err) => {
      toast.error(`Failed to delete: ${err.message}`);
      retryProjects();
    });
  };

  const projectStats = useMemo(() => {
    const thumbnailById = new Map(thumbnailClips.map(clip => [clip.id, clip.thumbnail]));
    // The index reads one clip per card. Its duration comes from the authored lane.
    return new Map(projects.map(project => {
      const clipId = firstProjectClipId(project);
      return [project.id, projectSummary(project, id => id === clipId ? thumbnailById.get(id) : null)];
    }));
  }, [projects, thumbnailClips]);

  return (
    <div ref={listRef} role="group" aria-label="Timeline projects" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <form onSubmit={handleCreate} className="flex flex-1 basis-full sm:basis-auto min-w-0 gap-2 items-center">
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="New project name…"
            aria-label="New project name"
            className="min-w-0 flex-1 sm:max-w-sm px-3 py-2 bg-port-card border border-port-border rounded-md text-port-text text-sm placeholder-port-text-muted focus:outline-hidden focus:border-port-accent"
            disabled={creating}
          />
          <button
            type="submit"
            disabled={!name.trim() || creating}
            className="port-btn port-btn-primary flex gap-2 shrink-0"
          >
            <Plus size={16} /> New project
          </button>
        </form>
        {allProjects.some(item => item.filmWorkId && !item.independent) && (
          <button type="button" className="port-btn port-btn-secondary" aria-pressed={showFilm}
            onClick={() => setSearchParams(prev => {
              const next = new URLSearchParams(prev);
              if (showFilm) next.delete('film');
              else next.set('film', '1');
              return next;
            })}>{showFilm ? 'Hide Film cuts' : 'Show Film cuts'}</button>
        )}
        <button type="button" className="port-btn port-btn-secondary" aria-expanded={storageOpen} onClick={() => setStorageOpen(open => !open)}>Earlier exports</button>
        <Link className="port-btn port-btn-tint" to="/media/publish">Publish renders</Link>
        <button
          type="button"
          onClick={openSettings}
          className="port-btn port-btn-secondary flex items-center gap-1.5 shrink-0"
          title="Media settings"
        >
          <SettingsIcon className="w-3.5 h-3.5" aria-hidden="true" /> Settings
        </button>
      </div>

      {storageOpen && <EarlierExports />}
      {loading && <PageSkeleton header="none" label="Loading timeline projects" layout="grid" cards={3} gridColsClass="sm:grid-cols-2 lg:grid-cols-3" />}

      {projectsState === 'error' && (
        <ListLoadError what="timeline projects" error={projectsError} onRetry={retryProjects} />
      )}

      {firstClipIds.length > 0 && thumbnailsState === 'error' && (
        <ListLoadError what="project thumbnails" error={thumbnailsError} onRetry={retryThumbnails} />
      )}

      {!loading && projectsState === 'ready' && projects.length === 0 && (
        <div className="text-center py-12 text-port-text-muted">
          <Film className="w-10 h-10 mx-auto mb-3 opacity-40" />
          <p className="text-sm">{allProjects.length ? 'Film renders live in Film. Choose Show Film cuts to see them here.' : 'No timeline projects yet. Create one above to start compositing clips.'}</p>
        </div>
      )}

      {!loading && projectsState === 'ready' && projects.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
          {projects.map((project) => {
            const { totalSec, blockCount, firstThumb } = projectStats.get(project.id) || { totalSec: 0, blockCount: 0, firstThumb: null };
            return (
              <div key={project.id} className="bg-port-card border border-port-border rounded-xl overflow-hidden hover:border-port-accent/50 transition-colors">
                <Link
                  to={`/media/timeline/${project.id}`}
                  aria-label={`Open ${project.name?.trim() || 'timeline project'}`}
                  className="block w-full aspect-video bg-port-bg relative"
                >
                  {firstThumb ? (
                    <MediaImage thumbnail src={firstThumb} alt="" className="w-full h-full object-cover" />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center text-port-text-muted">
                      <Film className="w-10 h-10" />
                    </div>
                  )}
                </Link>
                <div className="p-3 space-y-1.5">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <Link
                      to={`/media/timeline/${project.id}`}
                      title={project.name}
                      className="flex-1 min-w-0 text-left text-sm font-medium text-port-text hover:text-port-accent transition-colors line-clamp-3 break-words"
                    >
                      {project.name}
                    </Link>
                    {isConfirming(project.id) ? (
                      <DeleteTimeline project={project} onDelete={preview => confirmDelete(() => handleDelete(project, preview))} onCancel={cancelDelete} />
                    ) : (
                      <div className="flex items-center">
                        <TimelineDuplicate
                          projectId={project.id}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-text transition-colors disabled:opacity-40"
                          title="Duplicate project" aria-label={`Duplicate project ${project.name}`}
                        >
                          <Copy className="w-4 h-4" />
                        </TimelineDuplicate>
                        <button
                          type="button"
                          onClick={() => requestDelete(project.id)}
                          className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center p-1 text-port-text-muted hover:text-port-error transition-colors"
                          title="Delete project" aria-label={`Delete project ${project.name}`}
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    )}
                  </div>
                  {project.managed && !project.independent && project.filmChapterId === null && <FilmRenderCleanup projectId={project.id} />}
                  {project.filmWorkId && <Link className="text-xs text-port-accent" to={`/film/${encodeURIComponent(project.filmWorkId)}`}>{project.independent ? 'Film editing copy' : 'Open Film'}</Link>}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-port-text-muted">
                    <span className="flex items-center gap-1"><Film className="w-3 h-3" />{plural(blockCount, 'clip')}</span>
                    <span className="flex items-center gap-1"><Clock className="w-3 h-3" />{formatDurationSec(totalSec)}</span>
                    {project.updatedAt && <span title={timeAgo(project.updatedAt)}>edited {formatDateTime(project.updatedAt)}</span>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <MediaSettingsDrawer open={settingsOpen} onClose={closeSettings} />
    </div>
  );
}
