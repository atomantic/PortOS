import { Clapperboard, Download, Square, Video } from '../icons';
import FilmLivePreview from '../musicVideo/blender/FilmLivePreview.jsx';
import ListLoadError from '../ui/ListLoadError';
import ProgressBar from '../ui/ProgressBar';
import { SkeletonBlock, SkeletonRegion } from '../ui/Skeleton';
import useAsyncAction from '../../hooks/useAsyncAction';
import useMusicVideoBlender from '../../hooks/useMusicVideoBlender.js';
import { useSocketSubscription } from '../../hooks/useSocketSubscription';
import { Link } from '../../lib/router/index.js';
import { blenderShotClip, isBlenderJobActive } from '../../lib/musicVideoBlender.js';
import { BLENDER_NOT_READY, sceneFilmPath } from '../../lib/worldBuilder.js';
import { codeAnimationFilmApi } from '../../services/apiCodeAnimation.js';
import { cancelWorldRun, startWorldRun } from '../../services/apiWorldBuilder.js';
import { activeSceneRun, waitText } from './SceneParts';

/**
 * The scene as it is now: its film once every shot of it is rendered, and pictures of it until then.
 * One button makes a preview of the film, another the video to keep.
 */
export default function WorldSceneFilm({ project, scene, sceneError = null, filmId, arranged, onSaved }) {
  useSocketSubscription('code-animation');
  const { state: film, status, error, refresh } = useMusicVideoBlender(filmId, { api: codeAnimationFilmApi, socketChannel: 'code-animation:film' });
  const [act, busy] = useAsyncAction(async (call) => onSaved(await call()), { errorMessage: 'Could not do that' });
  const mediaUrl = (path) => codeAnimationFilmApi.musicVideoBlenderMediaUrl(filmId, path);

  const shots = film?.manifest?.shots || [];
  const watchable = shots.length > 0 && shots.every((shot) => blenderShotClip(film.renders?.[shot.id])?.stale === false);
  const video = film?.finalStale === false ? film.acceptedOutput : null;
  const stills = scene?.renders || [];

  const run = activeSceneRun(project);
  const last = (project.runs || []).findLast((entry) => entry.kind === 'film');
  // A preview can also come from the film's own page, or go on by itself after a restart.
  const elsewhere = !run && (film?.jobs || []).some(isBlenderJobActive);
  const wait = run ? run.kind !== 'film' && waitText(run)
    : elsewhere ? waitText({ kind: 'film' }) : !project.tool?.ready && BLENDER_NOT_READY;
  const held = busy || Boolean(run || wait) || scene?.dataValid !== true;
  const make = (final) => act(() => startWorldRun(project.id, { kind: 'film', ...(final ? { final } : {}) }, { silent: true }));

  if ((!scene && !sceneError) || status === 'loading') {
    return (
      <SkeletonRegion label="Loading scene film" className="space-y-3">
        <SkeletonBlock className="aspect-video w-full border border-port-border" roundedClass="rounded-lg" />
        <div className="flex flex-wrap items-center gap-2">
          <SkeletonBlock className="h-9 w-36" />
          <SkeletonBlock className="h-9 w-40" />
        </div>
        <SkeletonBlock className="h-4 w-56" />
      </SkeletonRegion>
    );
  }
  if (!scene) return null;
  return (
    <section aria-label="The film" className="@container space-y-3">
      {status === 'error' && <ListLoadError what="the film" error={{ message: error }} onRetry={refresh} />}
      {watchable ? <FilmLivePreview heading={null} state={film} durationSec={film.timeline.durationSec} audioUrl={film.audioUrl} mediaUrl={mediaUrl} />
        : stills.length > 0 ? (
          <ul aria-label="Pictures of the scene" className="grid grid-cols-1 gap-3 @[28rem]:grid-cols-2">
            {stills.map((still) => (
              <li key={still.shotId} className="min-w-0 space-y-1">
                <div className="aspect-video w-full overflow-hidden rounded border border-port-border bg-port-bg">
                  <img src={mediaUrl(still.path)} alt={`${still.label} render of the scene`} className="h-full w-full object-contain" loading="lazy" />
                </div>
                <p className="break-words text-xs text-port-text-muted">{still.label}</p>
              </li>
            ))}
          </ul>
        ) : <p className="text-sm text-port-text-muted">{arranged ? 'Make a preview to see the scene here.' : 'Pictures of the scene appear here once it is arranged.'}</p>}
      {!watchable && run?.kind !== 'film' && stills.some((still) => still.stale) && <p className="text-sm text-port-text-muted">The scene has changed since these pictures. Make a preview to see how it looks now.</p>}

      {run?.kind === 'film' ? <Progress run={run} film={film} shots={shots} busy={busy} onStop={() => act(() => cancelWorldRun(project.id, run.id, { silent: true }))} /> : (
        <div className="flex flex-wrap items-center gap-2">
          {!watchable && (
            <button type="button" className={`port-btn port-btn-${arranged ? 'primary' : 'secondary'}`} disabled={held} onClick={() => make(false)}>
              <Clapperboard size={14} aria-hidden="true" /> Make a preview
            </button>
          )}
          {video ? <a href={video.path} download className="port-btn port-btn-primary"><Download size={14} aria-hidden="true" /> Download the video</a>
            : arranged && (
              <button type="button" className={`port-btn port-btn-${watchable ? 'primary' : 'secondary'}`} disabled={held} onClick={() => make(true)}>
                <Video size={14} aria-hidden="true" /> Make the final video
              </button>
            )}
          {arranged && !watchable && <p className="text-xs text-port-text-muted">A preview is quick and a little rough. The final video is full size and takes longer.</p>}
          {video && (
            <p className="text-xs text-port-text-muted">
              It is in <Link to={`/media/history?preview=${encodeURIComponent(`video:${video.videoId}`)}`} className="text-port-accent hover:underline">Media History</Link> too, so a shot of a music video can use it.
            </p>
          )}
        </div>
      )}
      {wait && <p className="text-xs text-port-text-muted">{wait}</p>}
      {last?.status === 'failed' && !elsewhere && !(last.final ? video : watchable) && (
        <p role="status" className="break-words text-xs text-port-error">Making the {last.final ? 'final video' : 'preview'} failed: {last.error}</p>
      )}
      <p className="text-xs text-port-text-muted">
        To add sound, work on single shots or use one in Film, open <Link to={sceneFilmPath(filmId)} className="text-port-accent hover:underline">the film's own page</Link>.
      </p>
    </section>
  );
}

/** How far a film run is, by the frames of its shots. */
function Progress({ run, film, shots, busy, onStop }) {
  const quality = run.final ? 'final' : 'preview';
  const frames = (list, key) => list.reduce((sum, entry) => sum + (entry[key] || 0), 0);
  const done = shots.filter((shot) => film.renders?.[shot.id]?.[quality]?.complete && !film.renders[shot.id][quality].stale);
  const jobs = (film?.jobs || []).filter(isBlenderJobActive);
  const total = frames(shots, 'frames');
  const at = frames(done, 'frames') + frames(jobs.filter((job) => job.quality === quality && job.shotId), 'index');
  const joining = jobs.some((job) => job.kind === 'cut');
  return (
    <div className="space-y-2">
      <p className="text-sm text-port-text">
        <span role="status">{joining ? 'Joining the shots into one video.' : `Making ${run.final ? 'the final video' : 'a preview'}.`} You can leave this page.</span>
        {!joining && ` ${done.length} of ${shots.length} shots done.`}
      </p>
      <div className="flex items-center gap-3">
        <ProgressBar percent={total > 0 ? (at / total) * 100 : null} label="Film progress" className="min-w-0 flex-1" />
        <button type="button" className="port-btn port-btn-secondary" disabled={busy} onClick={onStop}><Square size={12} aria-hidden="true" /> Stop</button>
      </div>
    </div>
  );
}
