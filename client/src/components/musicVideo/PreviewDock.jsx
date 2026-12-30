import { useEditorAudio } from '../../hooks/useEditorMonitor.js';
import { hasTemplateBeatReaction } from '../../../../server/lib/musicVideo/musicVideoTemplateEffects.js';
import useAudioLayerPlayback from './useAudioLayerPlayback.js';
import usePreviewSounds from './usePreviewSounds.js';
import { filmScenes, filmTimeline } from '../../../../server/lib/musicVideo/filmTimeline.js';
import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { lazyWithReload } from '../../lib/lazyWithReload';
import { useSearchParams } from '../../lib/router/index.js';
import { ChevronDown, ChevronUp, Maximize2, Minimize2, MonitorPlay } from '../icons';
import CompositionPreviewPlayer from './CompositionPreviewPlayer.jsx';
import StoryboardAnimatic from './StoryboardAnimatic.jsx';
import DraftCoverageNote from './DraftCoverageNote.jsx';
import ShotStepper, { shotSteps } from './shot/ShotStepper.jsx';
import FrameStepper, { captureMediaFrame } from './FrameStepper.jsx';
import { sceneShotName } from '../../lib/musicVideoStages.js';
import { getMusicVideoCompositionPlayback } from '../../services/apiMusicVideo.js';
import { hashString } from '../../lib/hashString.js';
import useSoloPlayback from '../../hooks/useSoloPlayback.js';
import useMediaQuery from '../../hooks/useMediaQuery.js';
import './PreviewDock.css';

// Three.js loads only when the greybox previz is the source being watched.
const PrevizPlayer = lazyWithReload(() => import('./PrevizPlayer.jsx'));

// Coverage is in song seconds. The file clock may begin earlier (a cold open)
// or later (an excerpt) than the song clock.
function VideoPreview({ source, scenes, projectName, seekRequest, collapsed, onEditShot = null }) {
  const videoRef = useRef(null);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(null);
  const pending = useRef(null);
  const applied = useRef(null);
  const { startSec, endSec, fps } = source;
  const clockOffset = source.id === 'final' ? source.clockOffsetSec : startSec;
  // Only expose opening shots for a file that actually contains this opening.
  // Older renders can have a different song placement, and drafts cover song time only.
  const projected = useMemo(() => {
    if (source.id !== 'final' || !(clockOffset < 0)) return null;
    const { songStartSec } = filmTimeline({ scenes });
    if (!songStartSec || Math.abs(songStartSec + clockOffset) > 1 / (fps || 24)) return null;
    return filmScenes({ scenes });
  }, [scenes, clockOffset, source.id, fps]);
  const from = projected ? clockOffset : startSec;
  const lead = projected ? -clockOffset : 0;
  const songEnd = Math.min(endSec ?? Infinity, Number.isFinite(duration) ? clockOffset + duration : Infinity);
  const seekTo = (fileTime, play = false, pause = false) => {
    const video = videoRef.current;
    if (!video) return;
    if (video.readyState >= 1) {
      video.currentTime = Math.min(fileTime, Number.isFinite(video.duration) ? video.duration : fileTime);
      setTime(video.currentTime);
    } else pending.current = fileTime;
    if (play) video.play?.()?.catch?.(() => {});
    else if (pause) video.pause?.();
  };
  useEffect(() => {
    if (!seekRequest || applied.current === seekRequest.n) return;
    applied.current = seekRequest.n;
    if (clockOffset != null && seekRequest.t >= from && seekRequest.t <= songEnd) {
      seekTo(seekRequest.t - clockOffset, !!seekRequest.play, !!seekRequest.pause);
    } else if (seekRequest.pause) videoRef.current?.pause();
  }, [seekRequest, clockOffset, from, songEnd]);
  const range = { startSec: from + lead, endSec: Number.isFinite(songEnd) ? songEnd + lead : null };
  const position = time + (clockOffset + lead);
  const { scene: activeShot, index: shot } = shotSteps(projected || scenes, position, range, !!projected);
  const seek = (t, pause = false) => seekTo(Math.min(Math.max(t - lead, from), songEnd) - clockOffset, false, pause);
  return (
    <div className={`space-y-2 ${collapsed ? 'max-xl:hidden' : ''}`}>
      {/* The height limit caps the width, not the height alone: a capped height
          over a full-width box made it wider than 16:9 and pillarboxed the video. */}
      <video
        data-preview-picture
        ref={videoRef}
        src={source.src}
        controls
        playsInline
        preload="metadata"
        data-song-clock={clockOffset ?? ''}
        data-song-start={from}
        data-song-end={endSec ?? undefined}
        onLoadedMetadata={(e) => {
          setDuration(e.currentTarget.duration);
          if (pending.current != null) { seekTo(pending.current); pending.current = null; }
        }}
        onTimeUpdate={(e) => setTime(e.currentTarget.currentTime)}
        onSeeked={(e) => setTime(e.currentTarget.currentTime)}
        aria-label={source.id === 'final' ? 'Final render preview' : 'Draft excerpt preview'}
        className="mx-auto block aspect-video w-full max-w-[calc(50vh*16/9)] rounded border border-port-border bg-black object-contain"
      />
      {clockOffset == null ? (
        <p className="text-xs text-port-text-muted">Song timing is unavailable for this render. Choose another preview for song-time controls.</p>
      ) : (
        <div data-preview-controls className="space-y-2">
          <ShotStepper
            scenes={projected || scenes}
            precise={!!projected}
            time={position}
            onSeek={seek}
            onEditShot={onEditShot ? (sceneId) => { videoRef.current?.pause?.(); onEditShot(sceneId); } : null}
            range={range}
            keys
          />
          <FrameStepper
            time={position}
            onSeek={(t) => seek(t, true)}
            fps={fps ?? undefined}
            maxSec={range.endSec}
            capture={() => captureMediaFrame(videoRef.current)}
            label={[projectName, activeShot ? sceneShotName(activeShot, { number: shot }) : null].filter(Boolean).join(' · ')}
            keys
          />
        </div>
      )}
    </div>
  );
}

// Rebuild the drawing data when its inputs change; switching sources alone does not ask again.
function useDocumentPlayback(project) {
  const directory = (!project.importedCodeInert && project.composition?.mode === 'document' && project.composition?.document?.directory) || '';
  const target = `${project.id}|${directory}`;
  const revision = hashString(JSON.stringify([directory, project.composition, project.scenes, project.audioAnalysis,
    project.lyricCues, project.lyricMarkers, project.titleCard, project.lyricOverlayEnabled, project.productionReview, project.cameras, project.colorMatch, project.treatment, project.templateEffects]));
  const [playback, setPlayback] = useState(null);
  useEffect(() => {
    if (!directory) { setPlayback(null); return undefined; }
    let active = true;
    // A drawing edit keeps the audio/player mounted while its new data arrives.
    setPlayback(previous => previous?.target === target ? previous : null);
    getMusicVideoCompositionPlayback(project.id, { silent: true })
      .then((result) => { if (active) setPlayback({ target, native: result?.native === true, data: result?.data, reason: result?.reason, file: result?.file }); })
      .catch(() => { if (active) setPlayback({ target, native: false }); });
    return () => { active = false; };
  }, [project.id, directory, target, revision]);
  return playback?.target === target ? playback : null;
}

/**
 * The live composition document. The unmodified shipped template has no
 * authored code, so its scenes play in this browser (smooth on a phone) and
 * the isolated worker only draws paused frames. Any other document, and any
 * the server cannot vouch for, plays in the worker as before. Nothing mounts
 * until the server has answered, so the worker is not started just to be dropped.
 */
function DocumentPreview({ project, playback, audioUrl, seekRequest, collapsed, onEditShot, onProject }) {
  if (project.importedCodeInert) return <p role="status" className="text-xs text-port-warning">Imported document source is inert. Review and trust it before previewing.</p>;
  if (!playback) return <p className={`text-xs text-port-text-muted ${collapsed ? 'max-xl:hidden' : ''}`}>Loading the composition…</p>;
  return playback.native && (playback.data || !hasTemplateBeatReaction(project))
    ? <StoryboardAnimatic project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} variant="document" nativeData={playback.data} />
    : <div className={collapsed ? 'max-xl:hidden' : ''}><CompositionPreviewPlayer project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} shotNav onEditShot={onEditShot} onProject={onProject} /></div>;
}

/**
 * The docked preview card, on every watched step (not Story, Plan or Assets). `MusicVideoLayout` places it: a
 * right-hand column from `xl` up; below it, a folded row above the step that
 * opens into the player. `sources` is `listPreviewSources(…)`; the picked one is the
 * `?play=` param, defaulting to the first playable source (final render, then
 * the live composition, then the newest draft, then the storyboard animatic).
 * A source the current render style cannot play stays in the picker, disabled,
 * with its reason. With nothing to play yet it says what makes something
 * playable. `seekRequest` (`{ t, n }`) is the scene-card seek. `blender` is a
 * Blender film's `useMusicVideoBlender` reading: its live composite plays the
 * shots' renders from that state, so a render that lands shows without a reload.
 * `clockRef` reads the playing source's time and coverage on the song.
 * `compact` drops the title for a page that frames the player itself (the editor).
 * `controlsBeside` keeps the play bar under the picture and stacks the other
 * controls in a column to its right, for a short, wide space (the editor). Each
 * player marks its picture (`data-preview-picture`), its play bar
 * (`data-preview-scrub`) and its other controls (`data-preview-controls`);
 * `.mv-preview-beside` in PreviewDock.css places them.
 */
export default function PreviewDock({ project, sources, audioUrl, seekRequest, collapsed, onToggleCollapsed, expanded = false, onToggleExpanded, onEditShot = null, onProject = null, blender = null, clockRef = null, compact = false, controlsBeside = false }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get('play');
  const playable = sources.filter((entry) => !entry.disabled);
  const source = playable.find((entry) => entry.id === requested) || playable[0] || null;
  const pick = (id) => {
    if (!playable.some((entry) => entry.id === id)) return;
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (id === playable[0].id) next.delete('play');
      else next.set('play', id);
      return next;
    }, { replace: true });
  };
  // The folded row sits in the page, so it opens downward.
  const Chevron = collapsed ? ChevronDown : ChevronUp;
  const SizeIcon = expanded ? Minimize2 : Maximize2;
  // Below xl a folded dock is CSS-hidden; its players are left unmounted so they fetch no media.
  const belowXl = useMediaQuery('(max-width: 1279.98px)');
  const foldedAway = collapsed && belowXl;
  const pickerId = `mv-preview-source-${project.id}`;
  const documentPlayback = useDocumentPlayback(project);
  const film = project.composition?.mode === 'blender';
  // Whatever source plays here takes turns with any other player on the step that plays the song
  // (the Blender film panel's shot player). Muted media (a shot's clip under the song) has no say.
  const dockRef = useRef(null);
  // The timeline's audio layers and the shots' clip sound play over the song live; a render already has them mixed in.
  const monitor = useEditorAudio()?.monitor;
  const previewSounds = usePreviewSounds(project, monitor);
  const baked = source?.kind === 'video';
  useAudioLayerPlayback(dockRef, previewSounds, !!source && !baked && !monitor?.silent);
  // Keep the transport running. Preserve a user's own media mute across
  // recording and solo, including players mounted after a lazy preview loads.
  const quiet = baked ? monitor?.silent : monitor?.quiet('song');
  useLayoutEffect(() => {
    const dock = dockRef.current;
    if (!quiet || !dock) return undefined;
    const previous = new Map();
    const silence = media => {
      if (!media.matches('audio, video[data-song-clock]')) return;
      if (!previous.has(media)) previous.set(media, media.muted);
      if (!media.muted) media.muted = true;
    };
    dock.querySelectorAll('audio, video[data-song-clock]').forEach(silence);
    const check = e => silence(e.target);
    dock.addEventListener('play', check, true);
    dock.addEventListener('volumechange', check, true);
    return () => {
      dock.removeEventListener('play', check, true);
      dock.removeEventListener('volumechange', check, true);
      for (const [media, muted] of previous) media.muted = muted;
    };
  }, [quiet]);
  const solo = useSoloPlayback(() => {
    for (const media of dockRef.current?.querySelectorAll('audio, video') || []) if (!media.muted) media.pause();
  });
  const sounding = (handler) => (event) => { if (!event.target.muted) handler(); };
  // Each player marks the media element that keeps the song's time (`data-song-clock`, its offset on
  // the song), so a reader outside the dock follows whichever source is playing without a re-render.
  useEffect(() => {
    if (!clockRef) return undefined;
    clockRef.current = () => {
      const media = dockRef.current?.querySelector('[data-song-clock]');
      if (!media) return null;
      const unknownSongOffset = media.dataset.songClock === '';
      const offset = Number(media.dataset.songClock);
      const start = media.dataset.songStart == null ? offset : Number(media.dataset.songStart);
      // The opening mix hands off to a second media element. Its file ending
      // at song zero is not the end of the player's seekable range.
      const openingMix = media.tagName === 'AUDIO' && offset < 0;
      const mediaEnd = !openingMix && Number.isFinite(media.duration) ? offset + media.duration : Infinity;
      const end = Math.min(mediaEnd, media.dataset.songEnd == null ? Infinity : Number(media.dataset.songEnd));
      return { t: unknownSongOffset ? null : media.currentTime + offset, playing: !media.paused && !media.ended, ready: media.readyState >= 2 && !media.seeking, ended: media.ended, start, end, unknownSongOffset };
    };
    return () => { clockRef.current = null; };
  }, [clockRef]);
  return (
    // A flex gap, not space-y: space-y puts a margin under the header row even
    // when everything after it is hidden, so the folded dock sat off-center.
    <aside ref={dockRef} aria-label="Preview" className={`@container/mv-preview flex min-w-0 flex-col gap-2 rounded-lg border border-port-border bg-port-card p-2 ${controlsBeside ? 'mv-preview-beside' : ''}`}
      onPlayCapture={sounding(solo.started)} onPauseCapture={sounding(solo.stopped)} onEndedCapture={sounding(solo.stopped)}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-xs text-port-text-muted">
        {/* Compact (the editor): no title row of its own, the source picker is the header. */}
        {!compact && <MonitorPlay size={14} className="shrink-0 text-port-accent" aria-hidden="true" />}
        {!compact && <span className="text-sm font-medium text-port-text">Preview</span>}
        {sources.length > 1 ? (
          <>
            <label htmlFor={pickerId} className="sr-only">Preview source</label>
            <select
              id={pickerId}
              value={source?.id || ''}
              onChange={(e) => pick(e.target.value)}
              className={`${compact ? 'flex-1' : 'order-last basis-full @min-[32rem]/mv-preview:order-none @min-[32rem]/mv-preview:basis-auto @min-[32rem]/mv-preview:flex-1'} min-h-[44px] min-w-0 truncate rounded border border-port-border bg-port-bg px-1.5 py-1 text-xs text-port-text pointer-fine:sm:min-h-[28px]`}
            >
              {sources.map((entry) => (
                <option key={entry.id} value={entry.id} disabled={!!entry.disabled}>
                  {entry.disabled ? `${entry.label} — ${entry.reason}` : entry.label}
                </option>
              ))}
            </select>
          </>
        ) : (
          <span className="order-last min-w-0 basis-full truncate @min-[32rem]/mv-preview:order-none @min-[32rem]/mv-preview:basis-auto">{source ? source.label : 'Nothing to play yet'}</span>
        )}
        {onToggleExpanded && (
          <button
            type="button"
            onClick={onToggleExpanded}
            aria-pressed={expanded}
            aria-label={expanded ? 'Return preview to sidebar' : 'Expand preview into main area'}
            title={expanded ? 'Return preview to sidebar' : 'Expand preview into main area'}
            className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 ml-auto hidden min-h-[28px] min-w-[28px] shrink-0 items-center justify-center rounded border border-port-border text-port-text hover:border-port-accent xl:flex"
          >
            <SizeIcon size={14} aria-hidden="true" />
          </button>
        )}
        <button
          type="button"
          onClick={onToggleCollapsed}
          aria-expanded={!collapsed}
          aria-label={collapsed ? 'Expand preview' : 'Collapse preview'}
          className="ml-auto flex min-h-[44px] min-w-[44px] shrink-0 items-center justify-center rounded xl:hidden"
        >
          <Chevron size={16} aria-hidden="true" />
        </button>
      </div>
      {monitor && baked && !monitor.silent && <p className="text-xs text-port-text-muted">
        This render has a fixed mix. Choose a live preview to hear track edits, mute and solo.
      </p>}
      {!source && (
        <p className={`text-xs text-port-text-muted ${collapsed ? 'max-xl:hidden' : ''}`}>
          {project.trackId || project.uploadedAudioFilename
            ? 'The lyric timing playthrough plays here once the song is analyzed and its words are aligned; the storyboard, drafts and final render join it as you make them.'
            : 'Attach a track to watch the lyric timing playthrough here; the storyboard, drafts and final render join it as you make them.'}
          {sources.filter((entry) => entry.disabled).map((entry) => (
            <span key={entry.id} className="mt-1 block">{entry.label}: {entry.reason}</span>
          ))}
        </p>
      )}
      {/* Folded below xl, the dock is one row: the player and its controls wait for the expand. */}
      {!foldedAway && source?.kind === 'document' && <DocumentPreview project={project} playback={documentPlayback} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} onProject={onProject} />}
      {!foldedAway && source?.kind === 'composite' && (film && !blender?.state ? (
        // The film's renders are not on the project record: the player waits for its state rather than call every shot unrendered.
        <p role="status" className={`text-xs text-port-text-muted ${collapsed ? 'max-xl:hidden' : ''}`}>
          {blender?.status === 'error' ? 'The Blender film could not be loaded. Retry it in Blender film on Shots.' : 'Loading the Blender film…'}
        </p>
      ) : (
        <>
          <StoryboardAnimatic project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} variant="composite" blender={film ? blender.state : null} />
          {/* A Blender film's shots render from its scripts, not as clip takes. */}
          {!film && <DraftCoverageNote project={project} collapsed={collapsed} onEditShot={onEditShot} />}
        </>
      ))}
      {!foldedAway && source?.kind === 'lyrics' && <div className={collapsed ? 'max-xl:hidden' : ''}><CompositionPreviewPlayer project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} lyrics shotNav onEditShot={onEditShot} /></div>}
      {!foldedAway && source?.kind === 'animatic' && <StoryboardAnimatic project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} />}
      {!foldedAway && source?.kind === 'previz' && <Suspense fallback={<p className="text-xs text-port-text-muted">Loading the greybox previz…</p>}>
        <PrevizPlayer project={project} audioUrl={audioUrl} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} />
      </Suspense>}
      {!foldedAway && source?.kind === 'video' && <VideoPreview key={`${source.id}:${source.src}`} source={source} scenes={project.scenes} projectName={project.name} seekRequest={seekRequest} collapsed={collapsed} onEditShot={onEditShot} />}
    </aside>
  );
}
