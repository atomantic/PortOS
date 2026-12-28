import { useState, useEffect } from 'react';
import { Link } from '../../lib/router/index.js';
import { Play, Film, Music } from '../icons';
import MediaImage from '../MediaImage.jsx';
import ScenePreview from './ScenePreview.jsx';
import { selectProjectPreview, previewAspectClass } from '../../lib/creativeDirectorPreview.js';
import { useVideoFileSrc } from '../../hooks/useVideoFileSrc.js';

/**
 * Compact media preview for a Creative Director list card (#2702) — shows what
 * the director actually produced instead of another line of metadata.
 *
 * Grid-weight contract: the card NEVER fetches an mp4 on its own. A video
 * preview renders as its poster <img> only; the mp4 is fetched exclusively when
 * the user hits the play affordance, which swaps in <ScenePreview> (the shared
 * player — missing-media fallback, Retry, cache-bust, open-in-new-tab all live
 * there, so this component hand-rolls nothing).
 *
 * With `to`, the poster is a link and the box takes the project's aspect ratio.
 * Without it the preview is a `ProjectCard` cover: it fills the card's picture box
 * and the card's title link covers it.
 *
 * Click targets are deliberately split. The play button and audio player are
 * SIBLINGS of the link, not descendants (nesting a control inside an <a> is
 * invalid HTML), and `z-10` keeps them above the card's stretched link.
 */
export default function ProjectPreview({ project, to, compactEmpty = false }) {
  const [playing, setPlaying] = useState(false);
  const preview = selectProjectPreview(project);
  const aspectClass = to ? previewAspectClass(project?.aspectRatio) : 'h-full w-full';
  // The player covers the card's title link, so its controls stay usable.
  const playerClass = to ? aspectClass : `relative z-10 ${aspectClass}`;
  const frameClass = to ? 'rounded bg-port-bg border border-port-border' : '';
  const mutedText = to ? 'text-port-text-muted' : 'text-port-text-muted';
  const Frame = to ? Link : 'div';

  // The card keeps its identity across list updates (the grid keys on project
  // id, and start/pause patch a project in place), so this instance outlives a
  // change of preview target — e.g. a scene render lands, or the stitch
  // promotes a finalVideoId. Drop back to the poster when the target moves, or
  // a card left playing would keep showing the previous render. (MediaImage and
  // ScenePreview each own the reset of their own load state.)
  useEffect(() => {
    setPlaying(false);
  }, [preview.jobId, preview.src]);

  // A video id is not necessarily its filename stem (a stitched final cut is
  // `timeline-*.mp4` behind a UUID), so resolve the real file before playing.
  // `enabled` keeps the grid light: this fires only once the user presses play,
  // never for the N cards sitting idle on the page.
  const { src: resolvedSrc, resolving, retry: retryResolve } = useVideoFileSrc(preview.jobId, {
    enabled: playing && preview.kind === 'video',
  });

  if (playing) {
    // Autoplay races the lookup, so hold the frame until it settles — mounting
    // early would autoplay the unresolved guess and flash "media missing".
    if (resolving) {
      return (
        <div className={`${playerClass} ${frameClass} overflow-hidden flex items-center justify-center ${mutedText} text-xs`}>
          loading…
        </div>
      );
    }
    return (
      <ScenePreview
        jobId={preview.jobId}
        src={resolvedSrc}
        onRetry={retryResolve}
        label={`${project?.name || 'Project'} — ${preview.label}`}
        aspectClass={playerClass}
        autoPlay
      />
    );
  }

  if (compactEmpty && to && preview.kind === 'none') {
    return (
      <Link to={to} aria-label={`Open ${project?.name || 'project'}`} className="flex size-11 items-center justify-center rounded-lg bg-port-accent/10 text-port-accent hover:bg-port-accent/20">
        <Film className="size-5" aria-hidden="true" />
      </Link>
    );
  }

  // A `music` commission's output is an audio track, not a frame — render a
  // native <audio controls> so the run is playable/rateable in place (#2772).
  // The player is interactive, so it sits OUTSIDE the navigation <Link> (same
  // "no interactive control inside an <a>" rule as the video play button); the
  // icon + label above it carry the click-to-open target instead.
  if (preview.kind === 'audio') {
    const durationSuffix = preview.durationSec ? ` · ${Math.round(preview.durationSec)}s` : '';
    return (
      <div className={`relative ${aspectClass} ${frameClass} overflow-hidden flex flex-col items-center justify-center gap-2 p-3`}>
        <Frame
          {...(to ? { to, 'aria-label': `Open ${project?.name || 'project'}` } : {})}
          className={`flex flex-col items-center gap-1 ${mutedText} hover:text-port-text focus:outline-hidden focus:ring-2 focus:ring-port-accent rounded`}
        >
          <Music className="w-6 h-6 text-port-accent" aria-hidden="true" />
          <span className="text-[10px]">{preview.label}{durationSuffix}</span>
        </Frame>
        <audio
          controls
          preload="none"
          src={preview.src}
          aria-label={`${project?.name || 'Project'} — ${preview.label}`}
          className="relative z-10 w-full max-w-[95%]"
        />
      </div>
    );
  }

  return (
    <div className={`relative ${aspectClass} ${frameClass} overflow-hidden`}>
      <Frame {...(to ? { to, 'aria-label': `Open ${project?.name || 'project'}` } : {})} className="block w-full h-full">
        {preview.kind === 'image' && (
          <MediaImage
            src={preview.src}
            alt={`${preview.label} — ${project?.name || 'project'}`}
            className="w-full h-full object-cover"
          />
        )}
        {preview.kind === 'video' && (
          // Every render path writes a `<jobId>.jpg` thumbnail (clips via
          // videoGen, stitched finals via the timeline renderer), so a failure
          // here means the poster isn't loadable right now — a pruned history
          // entry, or a federated project whose bytes haven't been pulled yet.
          // MediaImage is the right tool for exactly that: it degrades to a
          // placeholder instead of a broken-image icon AND auto-recovers on
          // `peerSync:asset-arrived`, which a bare <img onError> can't do (it
          // would strand the card on the placeholder until a remount). The play
          // affordance stays regardless — the mp4 can be fine when its poster
          // isn't.
          <MediaImage
            src={preview.poster}
            alt={`${preview.label} — ${project?.name || 'project'}`}
            loading="lazy"
            className="w-full h-full object-cover"
          />
        )}
        {preview.kind === 'none' && (
          <div className={`w-full h-full flex flex-col items-center justify-center gap-1 ${mutedText} text-xs`}>
            <Film className="w-4 h-4 opacity-50" aria-hidden="true" />
            <span>no render yet</span>
          </div>
        )}
      </Frame>
      {preview.kind === 'video' && (
        <button
          type="button"
          onClick={() => setPlaying(true)}
          aria-label={`Play ${preview.label}`}
          title={`Play ${preview.label}`}
          className="pointer-coarse:min-h-11 pointer-coarse:min-w-11 port-media-overlay-strong absolute z-10 top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 w-11 h-11 flex items-center justify-center rounded-full hover:ring-2 hover:ring-port-accent focus:outline-hidden focus:ring-2 focus:ring-port-accent"
        >
          <Play className="w-4 h-4" aria-hidden="true" />
        </button>
      )}
      {preview.kind !== 'none' && (
        <span className="port-media-overlay-strong absolute bottom-1 left-1 px-1.5 py-0.5 rounded text-[10px] pointer-events-none">
          {preview.label}
        </span>
      )}
    </div>
  );
}
